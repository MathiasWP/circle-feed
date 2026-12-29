// Everything the app knows, held in memory and saved to the browser's database.

import type { Database } from './db.ts';
import type { Activity, EventKind, Person, Repo } from './github.ts';

const DAY = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 366; // the longest period the feed offers
const DATA_VERSION = 2; // raise it when repos gain new details, and everyone is read again once

export const MAX_PEOPLE = 1500; // how many people the feed can reach, nearest first

export interface PersonRecord extends Person {
  key: string; // lowercase login
  following: number | null;
  follows: string[]; // keys of the people they follow, only read for picks
  problem: string | null;
  followingSyncedAt: number;
  activitySyncedAt: number;
  events: { kind: EventKind; at: string; detail: string | null; repoId: string }[];
}

export interface Meta {
  picks: string[];
  lastSync: number;
  version?: number;
  pausedUntil?: number; // GitHub's limit was reached, so leave it alone until then
}

const EMPTY: Meta = { picks: [], lastSync: 0, version: DATA_VERSION };

/** One reason a repo is in the feed: this person did this, then. */
export interface Signal {
  kind: EventKind;
  at: string;
  detail: string | null;
  person: Person;
  isPick: boolean;
  overlap: number; // how many of your picks follow this person
  repo: Repo;
}

interface Member {
  key: string;
  isPick: boolean;
  overlap: number;
}

const toKey = (login: string) => login.toLowerCase();

export class Store {
  #db: Database;
  #people = new Map<string, PersonRecord>();
  #repos = new Map<string, Repo>();
  #meta: Meta = EMPTY;
  #circle: Member[] | null = null; // worked out once, until picks or follows change

  constructor(db: Database) {
    this.#db = db;
  }

  async load() {
    const before = this.#meta;
    const { people, repos, meta } = await this.#db.load();
    if (this.#meta !== before) return; // changed meanwhile, so memory is the newer version
    this.#people = new Map(people.map((p) => [p.key, p]));
    this.#repos = new Map(repos.map((r) => [r.id, r]));
    this.#meta = meta ?? EMPTY;
    if (this.#meta.version !== DATA_VERSION) {
      this.#meta = { ...this.#meta, lastSync: 0, version: DATA_VERSION };
      for (const [key, person] of this.#people) this.#people.set(key, { ...person, activitySyncedAt: 0 });
    }
    this.#circle = null;
  }

  async clear() {
    await this.#db.clear();
    await this.load();
  }

  get lastSync() {
    return this.#meta.lastSync;
  }

  async setLastSync(lastSync: number) {
    this.#meta = { ...this.#meta, lastSync };
    await this.#db.save({ meta: this.#meta });
  }

  get pausedUntil() {
    return this.#meta.pausedUntil ?? 0;
  }

  async setPausedUntil(pausedUntil: number) {
    this.#meta = { ...this.#meta, pausedUntil };
    await this.#db.save({ meta: this.#meta });
  }

  /** Adds or refreshes someone's name and picture, keeping what is known about them. */
  #remember({ login, name, avatarUrl }: Person): PersonRecord {
    const key = toKey(login);
    const known = this.#people.get(key) ?? {
      key, following: null, follows: [], problem: null, followingSyncedAt: 0, activitySyncedAt: 0, events: [],
    };
    const person = { ...known, login, name, avatarUrl };
    this.#people.set(key, person);
    return person;
  }

  getPicks(): PersonRecord[] {
    return this.#meta.picks.flatMap((key) => this.#people.get(key) ?? []);
  }

  async setPicks(people: Person[]) {
    const saved = people.map((p) => this.#remember(p));
    this.#meta = { ...this.#meta, picks: [...new Set(saved.map((p) => p.key))].sort() };
    this.#circle = null;
    await this.#db.save({ people: saved, meta: this.#meta });
  }

  /** Your picks, then the people they follow, those followed by most picks first. */
  #getCircle(): Member[] {
    if (this.#circle) return this.#circle;
    const picks = new Set(this.#meta.picks);
    const overlaps = new Map<string, number>();
    for (const pick of this.getPicks()) {
      for (const key of pick.follows) {
        if (!picks.has(key)) overlaps.set(key, (overlaps.get(key) ?? 0) + 1);
      }
    }
    const others = [...overlaps]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([key, overlap]) => ({ key, isPick: false, overlap }));
    const nearest = this.getPicks().map(({ key }) => ({ key, isPick: true, overlap: 0 }));
    this.#circle = [...nearest, ...others].filter((m) => this.#people.has(m.key)).slice(0, MAX_PEOPLE);
    return this.#circle;
  }

  /** How many people are in reach at each "followed by at least N" setting. */
  circleSizes(): { picks: number; byOverlap: number[] } {
    const picks = this.getPicks().length;
    const others = this.#getCircle().filter((m) => !m.isPick);
    const byOverlap = Array.from({ length: Math.min(picks, 5) }, (_, i) => others.filter((m) => m.overlap > i).length);
    return { picks, byOverlap };
  }

  /** Up to `max` people at each distance: your picks, then those followed by `overlaps[i]` or more. */
  peopleByDistance(overlaps: number[], max: number): Person[][] {
    const rings: Person[][] = overlaps.map(() => []);
    for (const { key, isPick, overlap } of this.#getCircle()) {
      const ring = rings[isPick ? 0 : overlaps.findIndex((least, i) => i > 0 && overlap >= least)];
      if (ring && ring.length < max) ring.push(this.#people.get(key)!);
    }
    return rings;
  }

  picksToExpand(syncedBefore: number): string[] {
    return this.getPicks().filter((p) => p.followingSyncedAt < syncedBefore).map((p) => p.login);
  }

  /**
   * People to check, most relevant first, so a sync that gets cut short did the useful part.
   * Besides your picks, only those followed by at least `overlap` of them.
   */
  peopleToSync(syncedBefore: number, overlap = 1): string[] {
    return this.#getCircle()
      .filter((m) => m.isPick || m.overlap >= overlap)
      .map((m) => this.#people.get(m.key)!)
      .filter((person) => person.activitySyncedAt < syncedBefore)
      .map((person) => person.login);
  }

  async saveFollowing(login: string, result: { total: number; people: Person[] } | null, now: number) {
    const person = this.#people.get(toKey(login));
    if (!person) return;
    const changed = (result?.people ?? []).map((p) => this.#remember(p));
    const updated: PersonRecord = result
      ? {
          ...this.#people.get(person.key)!,
          following: result.total,
          follows: changed.map((p) => p.key),
          problem: null,
          followingSyncedAt: now,
        }
      : { ...person, problem: 'GitHub can no longer find this user', followingSyncedAt: now };
    this.#people.set(person.key, updated);
    this.#circle = null;
    await this.#db.save({ people: [...changed, updated] });
  }

  async saveActivity(asked: string[], activity: Activity[], now: number) {
    const found = new Map(activity.map((a) => [toKey(a.login), a]));
    const oldest = new Date(now - KEEP_DAYS * DAY).toISOString();
    const people: PersonRecord[] = [];
    const repos = new Map<string, Repo>();

    for (const login of asked) {
      const person = this.#people.get(toKey(login));
      if (!person) continue;
      // Marked as checked even if GitHub had nothing, so they aren't retried every time.
      const updated = { ...person, activitySyncedAt: now };
      const news = found.get(person.key);
      if (news) {
        const id = (e: { kind: string; repoId: string }) => `${e.kind} ${e.repoId}`;
        const events = new Map(
          person.events
            // Replace the stretch of stars we just saw, so repos they have unstarred disappear.
            .filter((e) => e.kind !== 'star' || !news.oldestStarSeen || e.at < news.oldestStarSeen)
            .map((e) => [id(e), e]),
        );
        for (const { kind, at, detail, repo } of news.events) {
          if (at < oldest) continue;
          events.set(id({ kind, repoId: repo.id }), { kind, at, detail, repoId: repo.id });
          repos.set(repo.id, repo);
        }
        updated.events = [...events.values()].filter((e) => e.at >= oldest);
      }
      this.#people.set(person.key, updated);
      people.push(updated);
    }

    for (const [id, repo] of repos) this.#repos.set(id, repo);
    await this.#db.save({ people, repos: [...repos.values()] });
  }

  /** Forgets people who are no longer in reach, and repos nobody points to. */
  async tidy() {
    const keep = new Set(this.#meta.picks);
    for (const pick of this.getPicks()) for (const key of pick.follows) keep.add(key);
    const removePeople = [...this.#people.keys()].filter((key) => !keep.has(key));
    for (const key of removePeople) this.#people.delete(key);

    const used = new Set([...this.#people.values()].flatMap((p) => p.events.map((e) => e.repoId)));
    const removeRepos = [...this.#repos.keys()].filter((id) => !used.has(id));
    for (const id of removeRepos) this.#repos.delete(id);

    if (removePeople.length || removeRepos.length) await this.#db.save({ removePeople, removeRepos });
  }

  /** Everything that happened in reach, one person at a time. */
  getSignals(options: { reach: 1 | 2; overlap: number; since: string }): Signal[] {
    const signals: Signal[] = [];
    for (const { key, isPick, overlap } of this.#getCircle()) {
      if (!isPick && (options.reach === 1 || overlap < options.overlap)) continue;
      const person = this.#people.get(key)!;
      for (const { kind, at, detail, repoId } of person.events) {
        if (at < options.since) continue;
        const repo = this.#repos.get(repoId);
        if (repo) signals.push({ kind, at, detail, person, isPick, overlap, repo });
      }
    }
    return signals;
  }
}
