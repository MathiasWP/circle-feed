// Decides who belongs in your circle. Everyone your picks follow is a candidate. The best of
// those act as scouts: someone several of them follow is a candidate too, even if none of your
// picks knows them. This ranks everyone by how much their stars are likely to be worth to you.
//
// First with what is known up front (trust), to choose whose stars to read at all. Then again
// with what those stars say about them (taste, and how they star).

import type { Repo } from './github.ts';

const DAY = 24 * 60 * 60 * 1000;

/** How many friends each circle size holds. Twice as many are read, and the best half stay. */
export const SIZES = { picks: 0, small: 25, medium: 75, large: 200 };
export type Size = keyof typeof SIZES;
export const READ_FACTOR = 2;

/** How many friends act as scouts, how many of their follows are read, and how many must agree. */
export const SCOUTS = { count: 30, follows: 100, agree: 3 };

export interface Known {
  /** Everyone who vouches for them by following them: how many people they follow, and their say. */
  votes: { following: number | null; weight?: number }[];
  isFar?: boolean; // found by scouts, not followed by a pick
  followers?: number;
  starCount?: number;
}

export interface Star {
  at: string;
  repo: Repo;
}

/** A shared star on a small repo says more about taste than one everybody has. */
export const rarity = (stars: number) => 1 / Math.log10(stars + 10) ** 1.5;

/**
 * Trust: each pick who follows them is a vote. A vote from someone who follows few people
 * counts more than one from someone who follows thousands.
 */
export function trust({ votes, isFar, followers, starCount }: Known): number {
  let support = votes.reduce((sum, { following, weight = 1 }) => sum + weight / Math.log(Math.E + (following ?? 300) / 100), 0);
  // There are many scouts, so together they would outvote your picks. However many agree, they
  // never count for more than about one and a half picks.
  if (isFar) support = (1.2 * support) / (support + 3);

  // A bit of a following is a good sign. Being famous says little about you and them.
  let standing = 1;
  if (followers !== undefined) {
    standing = Math.min(1, 0.5 + Math.log10(1 + followers) / 6);
    // Everybody follows the famous, so scouts agreeing on them says even less.
    if (followers > 5000) standing /= (1 + Math.log10(followers / 5000) / 3) ** (isFar ? 2 : 1);
  }
  // No use to a feed of stars if they never star anything.
  const usefulness = starCount !== undefined && starCount < 10 ? 0.2 : 1;
  return support * standing * usefulness;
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

/** The final ranking. Shared taste can lift someone to two and a half times their trust. */
export const value = (trust: number, tasteScore: number, typicalTaste: number, habits: number) =>
  trust * (1 + 1.5 * (tasteScore ? tasteScore / (tasteScore + typicalTaste) : 0)) * habits;
