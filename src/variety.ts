// Tells how alike people are by what they star, so one crowd doesn't decide everything. It needs
// no list of crowds: people into the same things share repos, owners and topics.

import type { Repo } from './github.ts';

/** What someone is into, as a direction: feature to weight, with length 1. */
export type Interests = Map<string, number>;

export const VARIETY = {
  circle: 0.3, // how much each person already in a circle keeps out others from the same crowd
  votes: 0.25, // how much less it means when people from the same crowd star the same repo
  leads: 0.33, // how much each repo in the feed holds back others found by the same crowd
  /** How much each further repo in the feed counts, for sharing one of these with one above it. */
  feed: { owner: 0.75, topic: 0.9, language: 0.95 },
};

const ownerOf = (repo: Repo) => repo.name.split('/')[0].toLowerCase();

/** Works out everyone's interests at once, since what few people star says more than what all do. */
export function interestsOf(people: Map<string, Repo[]>): Map<string, Interests> {
  const all = new Map<string, Interests>();
  const spread = new Map<string, number>(); // how many people have each feature
  for (const [key, repos] of people) {
    const found: Interests = new Map();
    const add = (feature: string, weight: number) => found.set(feature, (found.get(feature) ?? 0) + weight);
    for (const repo of repos) {
      add(`repo ${repo.id}`, 1);
      add(`owner ${ownerOf(repo)}`, 0.7);
      for (const topic of repo.topics) add(`topic ${topic}`, 0.7);
      if (repo.language) add(`language ${repo.language}`, 0.5);
    }
    for (const feature of found.keys()) spread.set(feature, (spread.get(feature) ?? 0) + 1);
    all.set(key, found);
  }

  for (const interests of all.values()) {
    let length = 0;
    for (const [feature, amount] of interests) {
      const weight = Math.sqrt(amount) * Math.log(all.size / spread.get(feature)!);
      interests.set(feature, weight);
      length += weight * weight;
    }
    length = Math.sqrt(length) || 1;
    for (const [feature, weight] of interests) interests.set(feature, weight / length);
  }
  return all;
}

/**
 * How much two people are the same crowd, from 0 to 1. Any two people have a little in common,
 * which doesn't count. People who work on the same project overlap by 10 to 20 percent.
 */
export function sameCrowd(a: Interests | undefined, b: Interests | undefined): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.size > b.size) [a, b] = [b, a];
  let overlap = 0;
  for (const [feature, weight] of a) overlap += weight * (b.get(feature) ?? 0);
  return crowdFrom(overlap);
}

const crowdFrom = (overlap: number) => Math.max(0, Math.min(1, (overlap - 0.03) / 0.1));

/** Orders by value, but each next one counts less the more of their crowd are already chosen. */
export function varied<T extends { value: number }>(list: T[], interestsOf: (item: T) => Interests | undefined, count: number): T[] {
  const left = [...list].sort((a, b) => b.value - a.value);
  const chosen: T[] = [];
  const company = new Map<T, number>(); // how many of their crowd were chosen already

  // Who has each interest, so only people who share something are compared.
  const having = new Map<string, [item: T, weight: number][]>();
  for (const item of left) {
    for (const [feature, weight] of interestsOf(item) ?? []) {
      const others = having.get(feature);
      if (others) others.push([item, weight]);
      else having.set(feature, [[item, weight]]);
    }
  }

  while (left.length && chosen.length < count) {
    let best = 0;
    let bestValue = -1;
    // Company only lowers the value, so further down than this nobody can win any more.
    for (let i = 0; i < left.length && left[i].value > bestValue; i++) {
      const value = left[i].value / (1 + VARIETY.circle * (company.get(left[i]) ?? 0));
      if (value > bestValue) [best, bestValue] = [i, value];
    }
    const [next] = left.splice(best, 1);
    chosen.push(next);

    const overlaps = new Map<T, number>();
    for (const [feature, weight] of interestsOf(next) ?? []) {
      for (const [item, other] of having.get(feature)!) overlaps.set(item, (overlaps.get(item) ?? 0) + weight * other);
    }
    for (const [item, overlap] of overlaps) {
      const crowd = crowdFrom(overlap);
      if (crowd) company.set(item, (company.get(item) ?? 0) + crowd);
    }
  }
  return [...chosen, ...left];
}
