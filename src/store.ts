// Local storage. A single SQLite file, using the database built into Node.

import { DatabaseSync } from 'node:sqlite';
import type { Activity, EventKind, Person } from './github.ts';

export interface Pick extends Person {
  following: number | null;
  problem: string | null;
}

/** One reason a repo is in the feed: this person did this, then. */
export interface Signal {
  kind: EventKind;
  at: string;
  detail: string | null;
  login: string;
  avatarUrl: string;
  isPick: boolean;
  overlap: number; // how many of your picks follow this person
  repoId: string;
  repoName: string;
  description: string | null;
  stars: number;
  language: string | null;
  languageColor: string | null;
  topics: string;
  createdAt: string;
  starredByMe: number;
}

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS people (
    login TEXT PRIMARY KEY COLLATE NOCASE,
    name TEXT,
    avatar_url TEXT NOT NULL,
    following INTEGER,
    problem TEXT,
    following_synced_at INTEGER NOT NULL DEFAULT 0,
    activity_synced_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS picks (login TEXT PRIMARY KEY COLLATE NOCASE);
  CREATE TABLE IF NOT EXISTS follows (
    follower TEXT NOT NULL COLLATE NOCASE,
    followee TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (follower, followee)
  );
  CREATE TABLE IF NOT EXISTS repos (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    stars INTEGER NOT NULL,
    language TEXT,
    language_color TEXT,
    topics TEXT NOT NULL,
    created_at TEXT NOT NULL,
    starred_by_me INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS events (
    kind TEXT NOT NULL,
    login TEXT NOT NULL COLLATE NOCASE,
    repo_id TEXT NOT NULL,
    at TEXT NOT NULL,
    detail TEXT,
    PRIMARY KEY (login, kind, repo_id)
  );
  CREATE INDEX IF NOT EXISTS events_at ON events (at);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

// Your picks, plus everyone they follow, with how many picks follow each one.
const CIRCLE = `
  circle AS (
    SELECT login, 1 AS is_pick, 0 AS overlap FROM picks
    UNION ALL
    SELECT f.followee, 0, COUNT(*) FROM follows f
    JOIN picks p ON p.login = f.follower
    WHERE f.followee NOT IN (SELECT login FROM picks)
    GROUP BY f.followee
  )`;

export class Store {
  #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(SCHEMA);
  }

  #transaction(work: () => void) {
    this.#db.exec('BEGIN');
    try {
      work();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #savePeople(people: Person[]) {
    const save = this.#db.prepare(`
      INSERT INTO people (login, name, avatar_url) VALUES (?, ?, ?)
      ON CONFLICT (login) DO UPDATE SET name = excluded.name, avatar_url = excluded.avatar_url`);
    for (const p of people) save.run(p.login, p.name, p.avatarUrl);
  }

  getPicks(): Pick[] {
    return this.#db
      .prepare(
        `SELECT p.login, p.name, p.avatar_url AS avatarUrl, p.following, p.problem
         FROM picks JOIN people p ON p.login = picks.login ORDER BY p.login`,
      )
      .all() as unknown as Pick[];
  }

  setPicks(people: Person[]) {
    this.#transaction(() => {
      this.#savePeople(people);
      this.#db.exec('DELETE FROM picks');
      const add = this.#db.prepare('INSERT OR IGNORE INTO picks (login) VALUES (?)');
      for (const p of people) add.run(p.login);
    });
  }

  picksToExpand(syncedBefore: number): string[] {
    return (
      this.#db
        .prepare(
          `SELECT p.login FROM picks JOIN people p ON p.login = picks.login
           WHERE p.following_synced_at < ? ORDER BY p.login`,
        )
        .all(syncedBefore) as { login: string }[]
    ).map((row) => row.login);
  }

  saveFollowing(login: string, result: { total: number; people: Person[] } | null, now: number) {
    this.#transaction(() => {
      if (!result) {
        this.#db
          .prepare('UPDATE people SET problem = ?, following_synced_at = ? WHERE login = ?')
          .run('GitHub can no longer find this user', now, login);
        return;
      }
      this.#savePeople(result.people);
      this.#db.prepare('DELETE FROM follows WHERE follower = ?').run(login);
      const add = this.#db.prepare('INSERT OR IGNORE INTO follows (follower, followee) VALUES (?, ?)');
      for (const p of result.people) add.run(login, p.login);
      this.#db
        .prepare('UPDATE people SET following = ?, problem = NULL, following_synced_at = ? WHERE login = ?')
        .run(result.total, now, login);
    });
  }

  /** People to check, most relevant first, so a sync that gets cut short did the useful part. */
  peopleToSync(syncedBefore: number, max: number): string[] {
    return (
      this.#db
        .prepare(
          `WITH ${CIRCLE}, nearest AS (
             SELECT c.login, c.is_pick, c.overlap, p.activity_synced_at AS synced_at
             FROM circle c JOIN people p ON p.login = c.login
             ORDER BY c.is_pick DESC, c.overlap DESC, c.login LIMIT ?
           )
           SELECT login FROM nearest WHERE synced_at < ?
           ORDER BY is_pick DESC, overlap DESC, synced_at, login`,
        )
        .all(max, syncedBefore) as { login: string }[]
    ).map((row) => row.login);
  }

  saveActivity(asked: string[], activity: Activity[], now: number) {
    const saveRepo = this.#db.prepare(`
      INSERT INTO repos (id, name, description, stars, language, language_color, topics, created_at, starred_by_me)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, description = excluded.description,
        stars = excluded.stars, language = excluded.language, language_color = excluded.language_color,
        topics = excluded.topics, starred_by_me = excluded.starred_by_me`);
    const saveEvent = this.#db.prepare(`
      INSERT INTO events (kind, login, repo_id, at, detail) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (login, kind, repo_id) DO UPDATE SET at = excluded.at, detail = excluded.detail`);
    const forgetStars = this.#db.prepare(`DELETE FROM events WHERE login = ? AND kind = 'star' AND at >= ?`);
    const markSynced = this.#db.prepare('UPDATE people SET activity_synced_at = ? WHERE login = ?');

    this.#transaction(() => {
      for (const { login, events, oldestStarSeen } of activity) {
        // Replace the stretch we just saw, so repos they have unstarred disappear.
        if (oldestStarSeen) forgetStars.run(login, oldestStarSeen);
        for (const { kind, at, detail, repo } of events) {
          saveRepo.run(
            repo.id, repo.name, repo.description, repo.stars, repo.language, repo.languageColor,
            JSON.stringify(repo.topics), repo.createdAt, Number(repo.starredByMe),
          );
          saveEvent.run(kind, login, repo.id, at, detail);
        }
      }
      // Includes people GitHub had nothing for, so they aren't retried every time.
      for (const login of asked) markSynced.run(now, login);
    });
  }

  getSignals(options: { reach: 1 | 2; overlap: number; since: string }): Signal[] {
    return this.#db
      .prepare(
        `WITH ${CIRCLE}
         SELECT e.kind, e.at, e.detail, c.login, p.avatar_url AS avatarUrl,
           c.is_pick AS isPick, c.overlap,
           r.id AS repoId, r.name AS repoName, r.description, r.stars, r.language,
           r.language_color AS languageColor, r.topics, r.created_at AS createdAt,
           r.starred_by_me AS starredByMe
         FROM events e
         JOIN circle c ON c.login = e.login
         JOIN people p ON p.login = c.login
         JOIN repos r ON r.id = e.repo_id
         WHERE e.at >= ? AND (c.is_pick = 1 OR (? = 2 AND c.overlap >= ?))`,
      )
      .all(options.since, options.reach, options.overlap) as unknown as Signal[];
  }

  /** How many people are in reach at each "followed by at least N" setting. */
  circleSizes(): { picks: number; byOverlap: number[] } {
    const picks = (this.#db.prepare('SELECT COUNT(*) AS n FROM picks').get() as { n: number }).n;
    const rows = this.#db
      .prepare(`WITH ${CIRCLE} SELECT overlap, COUNT(*) AS n FROM circle WHERE is_pick = 0 GROUP BY overlap`)
      .all() as { overlap: number; n: number }[];
    const byOverlap = Array.from({ length: Math.min(picks, 5) }, (_, i) =>
      rows.filter((r) => r.overlap >= i + 1).reduce((sum, r) => sum + r.n, 0),
    );
    return { picks, byOverlap };
  }

  get lastSync(): number {
    const row = this.#db.prepare(`SELECT value FROM meta WHERE key = 'last_sync'`).get() as { value: string } | undefined;
    return Number(row?.value ?? 0);
  }

  set lastSync(time: number) {
    this.#db
      .prepare(`INSERT INTO meta VALUES ('last_sync', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
      .run(String(time));
  }
}
