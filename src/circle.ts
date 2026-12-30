// Decides who belongs in your circle. Everyone your picks follow is a candidate. The best of
// those act as scouts: someone several of them follow is a candidate too, even if none of your
// picks knows them. This ranks everyone by how much their stars are likely to be worth to you.
//
// First by who follows them (support), to choose whose stars to read at all. Then again with
// what was read: how known they are (standing), whether they star what you and your picks star
// (taste), and how they star (habits).

import type { Repo } from './github.ts';

const DAY = 24 * 60 * 60 * 1000;

/** How many friends each circle size holds. Twice as many are read, and the best half stay. */
export const SIZES = { picks: 0, small: 25, medium: 75, large: 200 };
export type Size = keyof typeof SIZES;
export const READ_FACTOR = 2;

/** How many friends act as scouts, how many of their follows are read, how many must agree, their say, and
 * how many of their finds are read, as a share of the circle. */
export const SCOUTS = { count: 30, follows: 100, agree: 3, say: 1.5, places: 0.3 };

/** Someone who vouches for a person by following them. */
export interface Vote {
  following: number | null; // how many people they follow
  weight?: number; // how much of a say they have, where a pick has 1
}

export interface Star {
  at: string;
  repo: Repo;
}

/** A shared star on a small repo says more about taste than one everybody has. */
export const rarity = (stars: number) => 1 / Math.log10(stars + 10) ** 1.5;

/**
 * Support: a follow is a vote. A vote from someone who follows few people counts more than one
 * from someone who follows thousands. There are many scouts, so together they never count for
 * more than about two picks, however many agree.
 */
export function support(votes: Vote[], fromScouts = false): number {
  const sum = votes.reduce((sum, { following, weight = 1 }) => sum + weight / Math.log(Math.E + (following ?? 300) / 100), 0);
  return fromScouts ? (SCOUTS.say * sum) / (sum + 3) : sum;
}

/** Standing: a bit of a following is a good sign. Being famous says little about you and them. */
export function standing(followers: number | undefined): number {
  if (followers === undefined) return 0.85; // about what most people get
  const known = Math.min(1, 0.5 + Math.log10(1 + followers) / 6);
  return followers > 5000 ? known / (1 + Math.log10(followers / 5000)) : known;
}

/** Taste: how much of what they star is also starred by you or your picks. */
export function taste(stars: Star[], liked: Map<string, number>) {
  let shared = 0;
  let score = 0;
  for (const { repo } of stars) {
    const weight = liked.get(repo.id);
    if (!weight) continue;
    shared++;
    score += weight * rarity(repo.stars);
  }
  return { shared, score: stars.length ? score / Math.sqrt(stars.length) : 0 };
}

/** Habits: people who starred something lately count, and those who star everything count less. */
export function habits(stars: Star[], now: number): number {
  const recent = stars.filter((s) => now - Date.parse(s.at) < 90 * DAY);
  if (!recent.length) return 0.1;
  const oldest = Math.min(...recent.map((s) => Date.parse(s.at)));
  const perDay = recent.length / Math.max(1, (now - oldest) / DAY);
  return Math.min(1, 0.5 + recent.length / 10) / (1 + perDay / 5);
}

/** The final ranking. Shared taste can lift someone to two and a half times their trust, which is support and standing. */
export const value = (trust: number, tasteScore: number, typicalTaste: number, habits: number) =>
  trust * (1 + 1.5 * (tasteScore ? tasteScore / (tasteScore + typicalTaste) : 0)) * habits;
