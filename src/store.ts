// Everything the app knows, held in memory and saved to the browser's database.

import { habits, READ_FACTOR, SIZES, taste, trust, value, type Size, type Star } from './circle.ts';
import type { Database } from './db.ts';
import type { Activity, EventKind, Person, Repo, Usage } from './github.ts';

const DAY = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 366; // the longest period the feed offers
const DATA_VERSION = 3; // raise it when people or repos gain new details, and all are read again once

export interface PersonRecord extends Person {
  key: string; // lowercase login
  following: number | null;
  follows: string[]; // keys of the people they follow, only read for picks
  problem: string | null;
  followingSyncedAt: number;
  activitySyncedAt: number;
  hasReleases?: boolean; // read while releases were wanted
  events: { kind: EventKind; at: string; detail: string | null; repoId: string }[];
}

/** What the last update that read anyone took. */
export interface LastUpdate extends Usage {
  people: number;
  seconds: number;
}

export interface Meta {
  picks: string[];
  lastSync: number;
  version?: number;
  lastUpdate?: LastUpdate;
  myStars?: { ids: string[]; at: number };
  hidden?: string[]; // people you don't want in your circle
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
  weight: number; // how much this person counts, where a pick is 1
  via: string[]; // the picks who led here: the ones following this person, or the pick itself
  repo: Repo;
}

/** Someone your picks follow, and why they rank where they do. */
export interface Friend {
  person: PersonRecord;
  followedBy: PersonRecord[];
  shared: number; // stars in common with you and your picks
  trust: number;
  value: number;
}

const toKey = (login: string) => login.toLowerCase();

export class Store {
  #db: Database;
  #people = new Map<string, PersonRecord>();
  #repos = new Map<string, Repo>();
  #meta: Meta = EMPTY;
  #friends: Friend[] | null = null; // worked out once, until something changes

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
      for (const [key, person] of this.#people) this.#people.set(key, { ...person, activitySyncedAt: 0, followingSyncedAt: 0 });
    }
    this.#friends = null;
  }

  async clear() {
    await this.#db.clear();
    await this.load();
  }

  get lastSync() {
    return this.#meta.lastSync;
  }

  get lastUpdate() {
    return this.#meta.lastUpdate;
  }

  async setLastSync(lastSync: number, lastUpdate = this.#meta.lastUpdate) {
    this.#meta = { ...this.#meta, lastSync, lastUpdate };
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
  #remember({ login, name, avatarUrl, followers, starCount }: Person): PersonRecord {
    const key = toKey(login);
    const known: PersonRecord = this.#people.get(key) ?? {
      login, name, avatarUrl,
      key, following: null, follows: [], problem: null, followingSyncedAt: 0, activitySyncedAt: 0, events: [],
    };
    const person: PersonRecord = {
      ...known, login, name, avatarUrl,
      followers: followers ?? known.followers,
      starCount: starCount ?? known.starCount,
    };
    this.#people.set(key, person);
    return person;
  }

  isPick(key: string) {
    return this.#meta.picks.includes(key);
  }

  getPicks(): PersonRecord[] {
    return this.#meta.picks.flatMap((key) => this.#people.get(key) ?? []);
  }

  async setPicks(people: Person[]) {
    const saved = people.map((p) => this.#remember(p));
    this.#meta = { ...this.#meta, picks: [...new Set(saved.map((p) => p.key))].sort() };
    this.#friends = null;
    await this.#db.save({ people: saved, meta: this.#meta });
  }

  /** Everyone your picks follow, most valuable first. See circle.ts for how. */
  getFriends(): Friend[] {
    if (this.#friends) return this.#friends;
    const picks = this.getPicks();
    const skip = new Set([...this.#meta.picks, ...(this.#meta.hidden ?? [])]);
    const followedBy = new Map<string, PersonRecord[]>();
    for (const pick of picks) {
      for (const key of pick.follows) {
        if (skip.has(key)) continue;
        const list = followedBy.get(key);
        if (list) list.push(pick);
        else followedBy.set(key, [pick]);
      }
    }

    const liked = new Map<string, number>();
    const like = (id: string, weight: number) => liked.set(id, (liked.get(id) ?? 0) + weight);
    for (const pick of picks) for (const e of pick.events) if (e.kind === 'star') like(e.repoId, 1);
    for (const id of this.#meta.myStars?.ids ?? []) like(id, 2);

    const now = Date.now();
    const judged = [...followedBy].flatMap(([key, by]) => {
      const person = this.#people.get(key);
      if (!person) return [];
      const stars: Star[] = person.events.flatMap((e) => {
        const repo = e.kind === 'star' && this.#repos.get(e.repoId);
        return repo ? [{ at: e.at, repo }] : [];
      });
      return {
        person,
        followedBy: by,
        trust: trust({ votes: by.map((p) => p.following), followers: person.followers, starCount: person.starCount }),
        taste: taste(stars, liked),
        // Not read yet: assume the middle, so they neither lead nor fall behind.
        habits: person.activitySyncedAt ? habits(stars, now) : 0.5,
      };
    });

    const tastes = judged.map((j) => j.taste.score).filter(Boolean);
    const typical = tastes.reduce((sum, t) => sum + t, 0) / (tastes.length || 1) || 1;
    this.#friends = judged
      .map(({ person, followedBy, trust, taste, habits }) => ({
        person, followedBy, trust, shared: taste.shared, value: value(trust, taste.score, typical, habits),
      }))
      .sort((a, b) => b.value - a.value || (a.person.key < b.person.key ? -1 : 1));
    return this.#friends;
  }

  /** The friends who make it into a circle of this size. */
  getCircle(size: Size): Friend[] {
    return this.getFriends().slice(0, SIZES[size]);
  }

  /** Keeps someone out of your circle, or lets everyone back in. */
  async hide(login: string | null) {
    this.#meta = { ...this.#meta, hidden: login ? [...(this.#meta.hidden ?? []), toKey(login)] : [] };
    this.#friends = null;
    await this.#db.save({ meta: this.#meta });
  }

  get hiddenCount() {
    return this.#meta.hidden?.length ?? 0;
  }

  get myStarsAt() {
    return this.#meta.myStars?.at ?? 0;
  }

  async setMyStars(ids: string[], at: number) {
    this.#meta = { ...this.#meta, myStars: { ids, at } };
    this.#friends = null;
    await this.#db.save({ meta: this.#meta });
  }

  picksToExpand(syncedBefore: number): string[] {
    return this.getPicks().filter((p) => p.followingSyncedAt < syncedBefore).map((p) => p.login);
  }

  /**
   * People whose stars to read, picks first. For friends it goes by trust alone, which doesn't
   * shift as stars come in, and reads some more than fit so the best of them can be chosen.
   */
  peopleToSync(syncedBefore: number, size: Size, releases = false): PersonRecord[] {
    const friends = [...this.getFriends()]
      .sort((a, b) => b.trust - a.trust || (a.person.key < b.person.key ? -1 : 1))
      .slice(0, SIZES[size] * READ_FACTOR)
      .map((f) => f.person);
    return [...this.getPicks(), ...friends].filter(
      (p) => p.activitySyncedAt < syncedBefore || (releases && !p.hasReleases),
    );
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
    this.#friends = null;
    await this.#db.save({ people: [...changed, updated] });
  }

  async saveActivity(asked: string[], activity: Activity[], now: number, hasReleases = false) {
    const found = new Map(activity.map((a) => [toKey(a.login), a]));
    const oldest = new Date(now - KEEP_DAYS * DAY).toISOString();
    const people: PersonRecord[] = [];
    const repos = new Map<string, Repo>();

    for (const login of asked) {
      const person = this.#people.get(toKey(login));
      if (!person) continue;
      // Marked as checked even if GitHub had nothing, so they aren't retried every time.
      const updated: PersonRecord = { ...person, activitySyncedAt: now, hasReleases: hasReleases || person.hasReleases };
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
    this.#friends = null;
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

  /** Everything your picks and circle did, one person at a time. */
  getSignals(options: { size: Size; since: string }): Signal[] {
    const circle = this.getCircle(options.size);
    const best = circle[0]?.value || 1;
    const members = [
      ...this.getPicks().map((person) => ({ person, isPick: true, weight: 1, via: [person.login] })),
      // The best friend counts almost as much as a pick, the last one about a quarter.
      ...circle.map(({ person, value, followedBy }) => ({
        person, isPick: false, weight: 0.25 + 0.65 * (value / best), via: followedBy.map((pick) => pick.login),
      })),
    ];

    const signals: Signal[] = [];
    for (const { person, isPick, weight, via } of members) {
      for (const { kind, at, detail, repoId } of person.events) {
        if (at < options.since) continue;
        const repo = this.#repos.get(repoId);
        if (repo) signals.push({ kind, at, detail, person, isPick, weight, via, repo });
      }
    }
    return signals;
  }
}
