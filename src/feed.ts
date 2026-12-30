// Turns signals ("alice starred x") into a ranked list of repos.
// The numbers in WEIGHTS decide what the feed feels like. Tweak away.

import type { EventKind, Repo } from './github.ts';
import type { Signal } from './store.ts';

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
  signals: Signal[];
}

export interface FeedPerson {
  login: string;
  avatarUrl: string;
  isPick: boolean;
  kind: EventKind;
  detail: string | null;
}

function signalWeight({ weight, kind, at }: Signal, now: number): number {
  const ageDays = Math.max(0, now - Date.parse(at)) / DAY;
  return weight * WEIGHTS.kind[kind] * 0.5 ** (ageDays / WEIGHTS.halfLifeDays);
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

    const total =
      group.length === 1
        ? signalWeight(group[0], now) // most repos, so worth the shortcut
        : strongest(group, now).reduce((sum, { weight }) => sum + weight, 0);

    items.push({
      repo,
      latest: group.reduce((latest, { at }) => (at > latest ? at : latest), ''),
      score: total / Math.log10(repo.stars + 10) ** WEIGHTS.popularity,
      signals: group,
    });
  }

  // ISO dates sort correctly as plain text.
  if (options.sort === 'new') items.sort((a, b) => (a.latest < b.latest ? 1 : a.latest > b.latest ? -1 : 0));
  else items.sort((a, b) => b.score - a.score);
  return {
    items,
    languages: [...languages].sort((a, b) => b[1] - a[1]).map(([name]) => name),
    sources: countSources(signals.filter((s) => options.kinds.includes(s.kind))),
  };
}
