// Turns signals ("alice starred x") into a ranked list of repos.
// The numbers in WEIGHTS decide what the feed feels like. Tweak away.

import type { EventKind, Repo } from './github.ts';
import type { Signal } from './store.ts';
import { sameCrowd, VARIETY, type Interests } from './variety.ts';

export const WEIGHTS = {
  kind: { star: 1, created: 1.2, release: 0.4 } satisfies Record<EventKind, number>,
  halfLifeDays: 14, // a signal counts half as much after this long
  popularity: 1.5, // higher pushes already famous repos further down. 0 turns it off
};

const DAY = 24 * 60 * 60 * 1000;

export interface FeedOptions {
  sort: 'best' | 'new';
  kinds: EventKind[];
  language: string;
  search: string;
  from: string; // only what this pick led to, by login. Empty means all picks
  maxStars: number; // 0 means no limit
  createdWithinDays: number; // 0 means any age
  hideStarred: boolean;
}

export interface FeedItem {
  repo: Repo;
  latest: string;
  score: number;
  lead: Signal; // the one that counted most
  signals: Signal[];
}

export interface FeedPerson {
  login: string;
  avatarUrl: string;
  isPick: boolean;
  kind: EventKind;
  detail: string | null;
}

/**
 * Starring someone else's repo recommends it. Making one doesn't, until others star it: most new
 * repos are experiments and bug reports. From 0.2 without stars up to 1 at twenty.
 */
const proof = (stars: number) => 0.2 + 0.8 * Math.min(1, Math.log10(1 + stars) / Math.log10(21));

/** Repos with up to a few hundred stars are all about equally new to you. Famous ones aren't. */
const fame = (stars: number) => (Math.log10(stars + 100) / 2) ** WEIGHTS.popularity;

function signalWeight({ weight, kind, at, repo }: Signal, now: number): number {
  const ageDays = Math.max(0, now - Date.parse(at)) / DAY;
  return (kind === 'created' ? proof(repo.stars) : 1) * weight * WEIGHTS.kind[kind] * 0.5 ** (ageDays / WEIGHTS.halfLifeDays);
}

/** One person counts once per repo, by the strongest thing they did. Strongest person first. */
function strongest(signals: Signal[], now: number) {
  const byPerson = new Map<string, { signal: Signal; weight: number }>();
  for (const signal of signals) {
    const weight = signalWeight(signal, now);
    const best = byPerson.get(signal.person.login);
    if (!best || weight > best.weight) byPerson.set(signal.person.login, { signal, weight });
  }
  return [...byPerson.values()].sort((a, b) => b.weight - a.weight);
}

/** Who is behind a repo. Worked out when it is shown, since most of a long feed never is. */
export function peopleBehind(item: FeedItem, now = Date.now()): FeedPerson[] {
  return strongest(item.signals, now).map(({ signal: { person, isPick, kind, detail } }) => ({
    login: person.login,
    avatarUrl: person.avatarUrl,
    isPick,
    kind,
    detail,
  }));
}

/**
 * Which picks led to a repo through others, the most responsible first. `isFar` when none of
 * them follows anyone who starred it, but people in your circle do.
 */
export function sourcesOf(item: FeedItem): { logins: string[]; isFar: boolean } {
  const others = item.signals.filter((s) => !s.isPick); // picks are already named as the ones who did it
  const near = others.filter((s) => !s.isFar);
  const people = new Map<string, Set<string>>();
  for (const { via, person } of near.length ? near : others) {
    for (const login of via) people.set(login, (people.get(login) ?? new Set()).add(person.login));
  }
  const logins = [...people].sort((a, b) => b[1].size - a[1].size).map(([login]) => login);
  return { logins, isFar: !near.length };
}

/** How many repos each pick led to, before any other filter. */
function countSources(signals: Signal[]) {
  const repos = new Map<string, Set<string>>();
  for (const { via, repo } of signals) {
    for (const login of via) {
      const set = repos.get(login);
      if (set) set.add(repo.id);
      else repos.set(login, new Set([repo.id]));
    }
  }
  return new Map([...repos].map(([login, set]) => [login, set.size]));
}

/** Counts how many earlier repos were found by the same person, or someone from their crowd. */
function makeCrowdCounter() {
  const finders = new Map<string, { interests?: Interests; found: number; crowd: Map<string, number> }>();
  return ({ person, interests }: Signal) => {
    let me = finders.get(person.login);
    if (!me) {
      me = { interests, found: 0, crowd: new Map() };
      for (const [login, other] of finders) {
        const crowd = sameCrowd(interests, other.interests);
        if (!crowd) continue;
        me.crowd.set(login, crowd);
        other.crowd.set(person.login, crowd);
      }
      finders.set(person.login, me);
    }
    let count = me.found++;
    for (const [login, crowd] of me.crowd) count += crowd * (finders.get(login)!.found);
    return count;
  };
}

export function buildFeed(signals: Signal[], options: FeedOptions, now = Date.now()) {
  const byRepo = new Map<string, Signal[]>();
  for (const signal of signals) {
    if (!options.kinds.includes(signal.kind)) continue;
    if (options.from && !signal.via.includes(options.from)) continue;
    const list = byRepo.get(signal.repo.id);
    if (list) list.push(signal);
    else byRepo.set(signal.repo.id, [signal]);
  }

  const words = options.search.toLowerCase().split(/\s+/).filter(Boolean);
  const languages = new Map<string, number>();
  const items: FeedItem[] = [];

  for (const group of byRepo.values()) {
    const { repo } = group[0];
    if (options.hideStarred && repo.starredByMe) continue;
    if (options.maxStars && repo.stars > options.maxStars) continue;
    if (options.createdWithinDays && now - Date.parse(repo.createdAt) > options.createdWithinDays * DAY) continue;
    if (words.length) {
      const text = [repo.name, repo.description ?? '', ...repo.topics].join(' ').toLowerCase();
      if (!words.every((word) => text.includes(word))) continue;
    }

    // Counted before the language filter, so the menu keeps offering the others.
    if (repo.language) languages.set(repo.language, (languages.get(repo.language) ?? 0) + 1);
    if (options.language && repo.language !== options.language) continue;

    const people = strongest(group, now);
    // Ten people from one crowd say less than a few who have little else in common.
    const total = people.reduce((sum, { signal, weight }, i) => {
      let company = 0;
      for (let j = 0; j < i; j++) company += sameCrowd(signal.interests, people[j].signal.interests);
      return sum + weight / (1 + VARIETY.votes * company);
    }, 0);

    items.push({
      repo,
      latest: group.reduce((latest, { at }) => (at > latest ? at : latest), ''),
      score: total / fame(repo.stars),
      lead: people[0].signal,
      signals: group,
    });
  }

  // ISO dates sort correctly as plain text.
  if (options.sort === 'new') items.sort((a, b) => (a.latest < b.latest ? 1 : a.latest > b.latest ? -1 : 0));
  else {
    // Without this, the top fills up with the same person's finds, or the same kind of repo.
    const byScore = (a: FeedItem, b: FeedItem) => b.score - a.score;
    const seen = new Map<string, number>();
    const again = (what: string, factor: number) => {
      const before = seen.get(what) ?? 0;
      seen.set(what, before + 1);
      return factor ** before;
    };
    const { owner, topic, language } = VARIETY.feed;
    const held = makeCrowdCounter();
    for (const item of items.sort(byScore)) {
      const { repo, lead } = item;
      item.score /= 1 + VARIETY.leads * held(lead);
      item.score *= again(`owner ${repo.name.split('/')[0]}`, owner);
      if (repo.language) item.score *= again(`language ${repo.language}`, language);
      if (repo.topics.length) item.score *= Math.min(...repo.topics.map((t) => again(`topic ${t}`, topic)));
    }
    items.sort(byScore);
  }

  return {
    items,
    languages: [...languages].sort((a, b) => b[1] - a[1]).map(([name]) => name),
    sources: countSources(signals.filter((s) => options.kinds.includes(s.kind))),
  };
}
