// Everything the app knows, held in memory and saved to the browser's database.

import { habits, READ_FACTOR, SCOUTS, SIZES, standing, support, taste, value, type Size, type Star } from './circle.ts';
import type { Database } from './db.ts';
import { interestsOf, varied, type Interests } from './variety.ts';
import type { EventKind, Made, Person, Pictures, Repo, RepoEvent, Stars, Usage } from './github.ts';

const DAY = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 366; // the longest period the feed offers
export const DATA_VERSION = 5; // raise it when people or repos gain new details, and all are read again once

export interface PersonRecord extends Person {
  key: string; // lowercase login
  following: number | null;
  follows: string[]; // keys of the people they follow, only read for picks
  problem: string | null;
  followingSyncedAt: number;
  followsRead?: number; // at most this many of their follows were read. Missing means plenty
  starsSyncedAt: number;
  madeSyncedAt?: number; // when their own repos and followers were read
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

// Not needed to work out a circle or a feed, so left out of the copy people can save.
const NOT_SAVED = new Set(['avatarUrl', 'pictureUrl', 'websiteUrl', 'description', 'problem']);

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
  isFar: boolean; // no pick follows them, but several in your circle do
  interests?: Interests; // of the person
  repo: Repo;
}

/** Someone around your picks, and why they rank where they do. */
export interface Friend {
  person: PersonRecord;
  followedBy: PersonRecord[]; // your picks
  scouts: PersonRecord[]; // people in your circle who led to them, when no pick follows them
  shared: number; // stars in common with you and your picks
  support: number; // how strongly they are vouched for, known before reading them
  value: number;
}

const toKey = (login: string) => login.toLowerCase();
const byValue = (a: Friend, b: Friend) => b.value - a.value || (a.person.key < b.person.key ? -1 : 1);

export class Store {
  #db: Database;
  #people = new Map<string, PersonRecord>();
  #repos = new Map<string, Repo>();
  #meta: Meta = EMPTY;
  #friends: Friend[] | null = null; // worked out once, until something changes
  #interests = new Map<string, Interests>(); // worked out along with them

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
      this.#meta = { ...this.#meta, lastSync: 0, lastUpdate: undefined, version: DATA_VERSION };
      if (this.#meta.myStars) this.#meta.myStars = { ...this.#meta.myStars, at: 0 };
      for (const [key, person] of this.#people) this.#people.set(key, { ...person, starsSyncedAt: 0, madeSyncedAt: 0, followingSyncedAt: 0 });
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
  #remember({ login, name, avatarUrl }: Person): PersonRecord {
    const key = toKey(login);
    const known: PersonRecord = this.#people.get(key) ?? {
      login, name, avatarUrl,
      key, following: null, follows: [], problem: null, followingSyncedAt: 0, starsSyncedAt: 0, events: [],
    };
    const person: PersonRecord = { ...known, login, name, avatarUrl };
    this.#people.set(key, person);
    return person;
  }

  isPick(key: string) {
    return this.#meta.picks.includes(key);
  }

  getPicks(): PersonRecord[] {
    return this.#meta.picks.flatMap((key) => this.#people.get(key) ?? []);
  }

  /** Picks who add next to nothing, because they follow nobody and haven't starred anything in a year. */
  getSilentPicks(): PersonRecord[] {
    return this.getPicks().filter((p) => p.starsSyncedAt && p.following === 0 && !p.events.some((e) => e.kind === 'star'));
  }

  async setPicks(people: Person[]) {
    const saved = people.map((p) => this.#remember(p));
    this.#meta = { ...this.#meta, picks: [...new Set(saved.map((p) => p.key))].sort() };
    this.#friends = null;
    await this.#db.save({ people: saved, meta: this.#meta });
  }

  /**
   * Everyone around your picks, most valuable first, with some variety among those who fit in a
   * circle. See circle.ts and variety.ts for how.
   */
  getFriends(): Friend[] {
    if (this.#friends) return this.#friends;
    const skip = new Set([...this.#meta.picks, ...(this.#meta.hidden ?? [])]);
    const judge = this.#makeJudge();
    this.#interests = this.#findInterests();
    const order = (friends: Friend[], count: number) => varied(friends.sort(byValue), (f) => this.#interests.get(f.person.key), count);

    const near = order([...this.#followedBy(this.getPicks(), skip)].flatMap(([key, picks]) => judge(key, support(picks), picks, [])), SCOUTS.count);

    // Scouts only bring in new people. Voting on those your picks follow too would favour
    // whichever pick has the largest, most tightly knit crowd.
    const scouts = near.slice(0, SCOUTS.count);
    const best = Math.max(...scouts.map((s) => s.value)) || 1;
    const say = new Map(scouts.map((s) => [s.person.key, 0.3 + 0.7 * (s.value / best)]));
    for (const friend of near) skip.add(friend.person.key);
    const far = [...this.#followedBy(scouts.map((s) => s.person), skip)].flatMap(([key, by]) => {
      if (by.length < SCOUTS.agree) return [];
      const votes = by.map(({ following, key }) => ({ following, weight: say.get(key) }));
      const picks = this.getPicks().filter((pick) => by.some((scout) => pick.follows.includes(scout.key)));
      return judge(key, support(votes, true), picks, by);
    });

    this.#friends = order([...near, ...far], SIZES.large);
    return this.#friends;
  }

  #findInterests() {
    const starred = [...this.#people.values()].map((person): [string, Repo[]] => [
      person.key,
      person.events.flatMap((e) => (e.kind === 'star' && this.#repos.get(e.repoId)) || []),
    ]);
    return interestsOf(new Map(starred.filter(([, repos]) => repos.length)));
  }

  /** Who each person is followed by, among the given people. */
  #followedBy(people: PersonRecord[], skip: Set<string>) {
    const result = new Map<string, PersonRecord[]>();
    for (const person of people) {
      for (const key of person.follows) {
        if (skip.has(key)) continue;
        const list = result.get(key);
        if (list) list.push(person);
        else result.set(key, [person]);
      }
    }
    return result;
  }

  /** Prepares what everyone is compared with: the taste of you and your picks. */
  #makeJudge() {
    const picks = this.getPicks();
    const liked = new Map<string, number>();
    const like = (id: string, weight: number) => liked.set(id, (liked.get(id) ?? 0) + weight);
    for (const pick of picks) for (const e of pick.events) if (e.kind === 'star') like(e.repoId, 1);
    for (const id of (this.#meta.myStars?.ids ?? []).slice(0, 100)) like(id, 2); // the latest say most

    const starsOf = (person: PersonRecord): Star[] =>
      person.events.flatMap((e) => {
        const repo = e.kind === 'star' && this.#repos.get(e.repoId);
        return repo ? [{ at: e.at, repo }] : [];
      });

    // Only from people your picks follow, so finding others doesn't reshuffle them.
    const nearby = new Set(picks.flatMap((pick) => pick.follows));
    const tastes = [...nearby].flatMap((key) => {
      const person = this.#people.get(key);
      return (person?.events.length && taste(starsOf(person), liked).score) || [];
    });
    const typical = tastes.reduce((sum, t) => sum + t, 0) / (tastes.length || 1) || 1;
    const now = Date.now();

    return (key: string, support: number, followedBy: PersonRecord[], scouts: PersonRecord[]): Friend[] => {
      const person = this.#people.get(key);
      if (!person) return [];
      const stars = starsOf(person);
      const { shared, score } = taste(stars, liked);
      // Someone who hasn't been read adds nothing yet, so they come after those who have.
      const habit = person.starsSyncedAt ? habits(stars, now) : 0.1;
      const total = value(support * standing(person.followers), score, typical, habit);
      return [{ person, followedBy, scouts, shared, support, value: total }];
    };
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
    const mine = new Set(ids);
    const repos = [...this.#repos.values()].filter((r) => r.starredByMe !== mine.has(r.id)).map((r) => ({ ...r, starredByMe: mine.has(r.id) }));
    for (const repo of repos) this.#repos.set(repo.id, repo);
    await this.#db.save({ repos, meta: this.#meta });
  }

  picksToExpand(syncedBefore: number): string[] {
    // A scout who became a pick has had only some of their follows read.
    const isPartial = (p: PersonRecord) => p.followsRead !== undefined && p.followsRead < (p.following ?? 0) && p.followsRead <= SCOUTS.follows;
    return this.getPicks().filter((p) => p.followingSyncedAt < syncedBefore || isPartial(p)).map((p) => p.login);
  }

  /** The best people your picks follow, whose own follows haven't been read lately. */
  scoutsToExpand(syncedBefore: number, size: Size): string[] {
    return this.getFriends()
      .filter((f) => !f.scouts.length)
      .slice(0, Math.min(SCOUTS.count, SIZES[size]))
      .filter((f) => f.person.followingSyncedAt < syncedBefore)
      .map((f) => f.person.login);
  }

  /**
   * People whose stars to read, picks first. For friends it goes by support alone, which doesn't
   * shift as they are read, and reads some more than fit so the best of them can be chosen.
   */
  peopleToSync(syncedBefore: number, size: Size): PersonRecord[] {
    // Many are equally well vouched for. Then it goes by their place in your picks' lists,
    // since going by name would leave out everyone late in the alphabet.
    const place = new Map<string, number>();
    for (const { follows } of this.getPicks()) {
      follows.forEach((key, i) => place.set(key, Math.min(i, place.get(key) ?? Infinity)));
    }
    const placeOf = ({ person }: Friend) => place.get(person.key) ?? Infinity;
    const friends = [...this.getFriends()]
      .sort((a, b) => b.support - a.support || placeOf(a) - placeOf(b) || (a.person.key < b.person.key ? -1 : 1));
    const room = SIZES[size];
    // Scouts' finds have places of their own, or those your picks follow would take them all.
    const near = friends.filter((f) => !f.scouts.length).slice(0, room * READ_FACTOR);
    const found = friends.filter((f) => f.scouts.length).slice(0, room * SCOUTS.places);
    return [...this.getPicks(), ...[...near, ...found].map((f) => f.person)].filter((p) => p.starsSyncedAt < syncedBefore);
  }

  /** Whose own repos and followers to read: only those in the circle, as that is slower. */
  peopleToAskAboutRepos(syncedBefore: number, size: Size, releases = false): PersonRecord[] {
    return [...this.getPicks(), ...this.getCircle(size).map((f) => f.person)].filter(
      (p) => (p.madeSyncedAt ?? 0) < syncedBefore || (releases && !p.hasReleases),
    );
  }

  async saveFollowing(login: string, result: { total: number; people: Person[] } | null, now: number, followsRead?: number) {
    const person = this.#people.get(toKey(login));
    if (!person) return;
    const changed = (result?.people ?? []).map((p) => this.#remember(p));
    const updated: PersonRecord = result
      ? {
          ...this.#people.get(person.key)!,
          following: result.total,
          follows: [...new Set(changed.map((p) => p.key))], // pages can overlap
          problem: null,
          followingSyncedAt: now,
          followsRead,
        }
      : { ...person, problem: 'GitHub can no longer find this user', followingSyncedAt: now };
    this.#people.set(person.key, updated);
    this.#friends = null;
    await this.#db.save({ people: [...changed, updated] });
  }

  /** `null` for people GitHub no longer knows. They are marked too, so they aren't retried every time. */
  async saveStars(answers: { login: string; stars: Stars | null }[], now: number) {
    await this.#saveEvents(answers.map(({ login, stars }) => ({
      login,
      change: { starsSyncedAt: now },
      // Replace the stretch of stars we just saw, so repos they have unstarred disappear.
      keep: (e) => e.kind !== 'star' || !stars?.oldest || e.at < stars.oldest,
      events: stars?.events ?? [],
    })), now);
  }

  async saveMade(asked: string[], answers: Made[], now: number, hasReleases = false) {
    const found = new Map(answers.map((a) => [toKey(a.login), a]));
    await this.#saveEvents(asked.map((login) => {
      const made = found.get(toKey(login));
      const change: Partial<PersonRecord> = { madeSyncedAt: now };
      if (hasReleases) change.hasReleases = true;
      if (made) change.followers = made.followers;
      return { login, change, keep: () => true, events: made?.events ?? [] };
    }), now);
  }

  async #saveEvents(
    changes: { login: string; change: Partial<PersonRecord>; keep: (e: PersonRecord['events'][number]) => boolean; events: RepoEvent[] }[],
    now: number,
  ) {
    const oldest = new Date(now - KEEP_DAYS * DAY).toISOString();
    const mine = new Set(this.#meta.myStars?.ids);
    const people: PersonRecord[] = [];
    const repos = new Map<string, Repo>();

    for (const { login, change, keep, events: news } of changes) {
      const person = this.#people.get(toKey(login));
      if (!person) continue;
      const id = (e: { kind: string; repoId: string }) => `${e.kind} ${e.repoId}`;
      const events = new Map(person.events.filter(keep).map((e) => [id(e), e]));
      for (const { kind, at, detail, repo } of news) {
        if (at < oldest) continue;
        events.set(id({ kind, repoId: repo.id }), { kind, at, detail, repoId: repo.id });
        // Keep what this answer didn't include, like the picture.
        repos.set(repo.id, { ...this.#repos.get(repo.id), ...repos.get(repo.id), ...repo, starredByMe: mine.has(repo.id) });
      }
      const updated = { ...person, ...change, events: [...events.values()].filter((e) => e.at >= oldest) };
      this.#people.set(person.key, updated);
      people.push(updated);
    }

    for (const [id, repo] of repos) this.#repos.set(id, repo);
    this.#friends = null;
    await this.#db.save({ people, repos: [...repos.values()] });
  }

  /** The REST API doesn't say what picture a repo has, so those are asked for when needed. */
  needsPicture(id: string) {
    return this.#repos.get(id)?.pictureUrl === undefined;
  }

  async savePictures(pictures: Pictures[]) {
    const repos = pictures.flatMap(({ id, pictureUrl }) => {
      const repo = this.#repos.get(id);
      return repo ? [{ ...repo, pictureUrl }] : [];
    });
    for (const repo of repos) this.#repos.set(repo.id, repo);
    await this.#db.save({ repos });
  }

  /** Forgets people who are no longer in reach, and repos nobody points to. */
  async tidy() {
    const keep = new Set(this.#meta.picks);
    for (const pick of this.getPicks()) for (const key of pick.follows) keep.add(key);
    for (const friend of this.getFriends()) keep.add(friend.person.key);
    for (const key of this.#meta.hidden ?? []) keep.add(key);
    const removePeople = [...this.#people.keys()].filter((key) => !keep.has(key));
    for (const key of removePeople) this.#people.delete(key);

    const used = new Set([...this.#people.values()].flatMap((p) => p.events.map((e) => e.repoId)));
    const removeRepos = [...this.#repos.keys()].filter((id) => !used.has(id));
    for (const id of removeRepos) this.#repos.delete(id);

    if (removePeople.length || removeRepos.length) await this.#db.save({ removePeople, removeRepos });
  }

  /** All that is known, as text for a file. The GitHub token is kept elsewhere, so it is never in here. */
  toText(now: number): string {
    const all = { savedAt: new Date(now).toISOString(), meta: this.#meta, people: [...this.#people.values()], repos: [...this.#repos.values()] };
    return JSON.stringify(all, (key, value) => (value === null || NOT_SAVED.has(key) ? undefined : value));
  }

  /** Everything your picks and circle did, one person at a time. */
  getSignals(options: { size: Size; since: string }): Signal[] {
    const circle = this.getCircle(options.size);
    const best = circle[0]?.value || 1;
    const members = [
      ...this.getPicks().map((person) => ({ person, isPick: true, isFar: false, weight: 1, via: [person.login] })),
      // The best friend counts almost as much as a pick, the last one about a quarter.
      ...circle.map(({ person, value, followedBy, scouts }) => ({
        person, isPick: false, isFar: scouts.length > 0, weight: 0.25 + 0.65 * (value / best), via: followedBy.map((pick) => pick.login),
      })),
    ];

    const signals: Signal[] = [];
    for (const { person, isPick, isFar, weight, via } of members) {
      for (const { kind, at, detail, repoId } of person.events) {
        if (at < options.since) continue;
        const repo = this.#repos.get(repoId);
        if (repo) signals.push({ kind, at, detail, person, interests: this.#interests.get(person.key), isPick, isFar, weight, via, repo });
      }
    }
    return signals;
  }
}
