// Turns signals ("alice starred x") into a ranked list of repos.
// The numbers in WEIGHTS decide what the feed feels like. Tweak away.

import type { EventKind } from './github.ts';
import type { Signal } from './store.ts';

export const WEIGHTS = {
  pick: 1, // someone you chose
  perOverlap: 0.25, // someone they follow: this much per pick who follows them...
  maxIndirect: 0.9, // ...but never as much as a pick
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
  maxStars: number; // 0 means no limit
  createdWithinDays: number; // 0 means any age
  hideStarred: boolean;
}

export interface FeedItem {
  name: string;
  description: string | null;
  stars: number;
  language: string | null;
  languageColor: string | null;
  topics: string[];
  createdAt: string;
  latest: string;
  score: number;
  people: { login: string; avatarUrl: string; isPick: boolean; kind: EventKind; at: string; detail: string | null }[];
}

function personWeight(signal: Signal): number {
  return signal.isPick ? WEIGHTS.pick : Math.min(WEIGHTS.maxIndirect, signal.overlap * WEIGHTS.perOverlap);
}

function signalWeight(signal: Signal, now: number): number {
  const ageDays = Math.max(0, now - Date.parse(signal.at)) / DAY;
  return personWeight(signal) * WEIGHTS.kind[signal.kind] * 0.5 ** (ageDays / WEIGHTS.halfLifeDays);
}

export function buildFeed(signals: Signal[], options: FeedOptions, now = Date.now()) {
  const byRepo = new Map<string, Signal[]>();
  for (const signal of signals) {
    if (!options.kinds.includes(signal.kind)) continue;
    const list = byRepo.get(signal.repoId);
    if (list) list.push(signal);
    else byRepo.set(signal.repoId, [signal]);
  }

  const words = options.search.toLowerCase().split(/\s+/).filter(Boolean);
  const languages = new Map<string, number>();
  const items: FeedItem[] = [];

  for (const group of byRepo.values()) {
    const repo = group[0];
    if (options.hideStarred && repo.starredByMe) continue;
    if (options.maxStars && repo.stars > options.maxStars) continue;
    if (options.createdWithinDays && now - Date.parse(repo.createdAt) > options.createdWithinDays * DAY) continue;

    const topics: string[] = JSON.parse(repo.topics);
    const text = [repo.repoName, repo.description ?? '', ...topics].join(' ').toLowerCase();
    if (!words.every((word) => text.includes(word))) continue;

    // Counted before the language filter, so the menu keeps offering the others.
    if (repo.language) languages.set(repo.language, (languages.get(repo.language) ?? 0) + 1);
    if (options.language && repo.language !== options.language) continue;

    // One person counts once per repo, by the strongest thing they did.
    const byPerson = new Map<string, { signal: Signal; weight: number }>();
    for (const signal of group) {
      const weight = signalWeight(signal, now);
      const best = byPerson.get(signal.login);
      if (!best || weight > best.weight) byPerson.set(signal.login, { signal, weight });
    }
    const ranked = [...byPerson.values()].sort((a, b) => b.weight - a.weight);
    const total = ranked.reduce((sum, r) => sum + r.weight, 0);

    items.push({
      name: repo.repoName,
      description: repo.description,
      stars: repo.stars,
      language: repo.language,
      languageColor: repo.languageColor,
      topics,
      createdAt: repo.createdAt,
      latest: ranked.reduce((max, r) => (r.signal.at > max ? r.signal.at : max), ''),
      score: total / Math.log10(repo.stars + 10) ** WEIGHTS.popularity,
      people: ranked.map(({ signal }) => ({
        login: signal.login,
        avatarUrl: signal.avatarUrl,
        isPick: Boolean(signal.isPick),
        kind: signal.kind,
        at: signal.at,
        detail: signal.detail,
      })),
    });
  }

  items.sort((a, b) => (options.sort === 'new' ? b.latest.localeCompare(a.latest) : b.score - a.score));
  return { items, languages: [...languages].sort((a, b) => b[1] - a[1]).map(([name]) => name) };
}
