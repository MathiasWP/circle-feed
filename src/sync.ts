// Fetches news from the circle and stores it. One sync runs at a time.

import { getActivity, getFollowing } from './github.ts';
import type { Store } from './store.ts';

const HOUR = 60 * 60 * 1000;
const BATCH_SIZE = 10;

export const MAX_FOLLOWING = Number(process.env.MAX_FOLLOWING ?? 1000); // read per pick
export const MAX_PEOPLE = Number(process.env.MAX_PEOPLE ?? 1500); // checked per sync

export interface SyncStatus {
  running: boolean;
  step: string;
  done: number;
  total: number;
  error: string | null;
}

export class Sync {
  status: SyncStatus = { running: false, step: '', done: 0, total: 0, error: null };
  #store: Store;
  #again = false;

  constructor(store: Store) {
    this.#store = store;
  }

  /** Starts a sync. If one is running, another follows it, to catch changed picks. */
  async start(): Promise<void> {
    if (this.status.running) {
      this.#again = true;
      return;
    }
    this.status = { running: true, step: 'Starting', done: 0, total: 0, error: null };
    try {
      do {
        this.#again = false;
        await this.#run();
      } while (this.#again);
      this.#store.lastSync = Date.now();
    } catch (error) {
      this.status.error = (error as Error).message;
    } finally {
      this.status.running = false;
    }
  }

  async #run() {
    const now = Date.now();

    // Your picks first, so there is something to read quickly.
    const picks = this.#store.getPicks().map((p) => p.login);
    const duePeople = new Set(this.#store.peopleToSync(now - HOUR, MAX_PEOPLE));
    await this.#fetchActivity(picks.filter((login) => duePeople.has(login)), 'Checking your picks');

    const toExpand = this.#store.picksToExpand(now - 24 * HOUR);
    this.#progress('Finding who they follow', 0, toExpand.length);
    for (const login of toExpand) {
      this.#store.saveFollowing(login, await getFollowing(login, MAX_FOLLOWING), now);
      this.status.done++;
    }

    await this.#fetchActivity(this.#store.peopleToSync(now - HOUR, MAX_PEOPLE), 'Checking people they follow');
  }

  async #fetchActivity(logins: string[], step: string) {
    this.#progress(step, 0, logins.length);
    for (let i = 0; i < logins.length && !this.#again; i += BATCH_SIZE) {
      const batch = logins.slice(i, i + BATCH_SIZE);
      const { activity, checkBudget } = await getActivity(batch);
      this.#store.saveActivity(batch, activity, Date.now());
      this.status.done += batch.length;
      checkBudget();
    }
  }

  #progress(step: string, done: number, total: number) {
    Object.assign(this.status, { step, done, total });
  }
}
