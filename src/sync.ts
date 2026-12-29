// Fetches news from the circle and stores it. One sync runs at a time, across tabs too.

import { getActivity, getFollowing, GitHubError, setWaitListener } from './github.ts';
import type { Store } from './store.ts';

const HOUR = 60 * 60 * 1000;
const MAX_BATCH = 10;
const MAX_FOLLOWING = 1000; // read per pick

export interface SyncStatus {
  running: boolean;
  step: string;
  done: number;
  total: number;
  waiting: boolean; // GitHub asked for a pause
  error: Error | null;
}

/** Runs the work unless another tab is already doing it. */
async function onlyOneTab(work: () => Promise<void>) {
  const locks = globalThis.navigator?.locks;
  if (!locks) return work();
  await locks.request('circle-feed-sync', { ifAvailable: true }, async (lock) => {
    if (!lock) throw new GitHubError('other', 'The feed is updating in another tab.');
    await work();
  });
}

export class Sync {
  status: SyncStatus = { running: false, step: '', done: 0, total: 0, waiting: false, error: null };
  #store: Store;
  #onChange: () => void;
  #again = false;

  constructor(store: Store, onChange: () => void = () => {}) {
    this.#store = store;
    this.#onChange = onChange;
    setWaitListener((waiting) => this.#update({ waiting }));
  }

  /** Starts a sync. If one is running, another follows it, to catch changed picks. */
  async start(): Promise<void> {
    if (this.status.running) {
      this.#again = true;
      return;
    }
    this.#update({ running: true, step: 'Starting', done: 0, total: 0, waiting: false, error: null });
    let error: Error | null = null;
    try {
      await onlyOneTab(async () => {
        await this.#store.load(); // another tab may have been here since
        do {
          this.#again = false;
          await this.#run();
        } while (this.#again);
        await this.#store.tidy();
        await this.#store.setLastSync(Date.now());
      });
    } catch (reason) {
      error = reason as Error;
    }
    this.#update({ running: false, waiting: false, error });
  }

  async #run() {
    const now = Date.now();

    // Your picks first, so there is something to read quickly.
    const due = new Set(this.#store.peopleToSync(now - HOUR));
    const picks = this.#store.getPicks().map((p) => p.login);
    await this.#checkPicks(picks.filter((login) => due.has(login)));

    const toExpand = this.#store.picksToExpand(now - 24 * HOUR);
    this.#update({ step: 'Finding who they follow', done: 0, total: toExpand.length });
    for (const login of toExpand) {
      await this.#store.saveFollowing(login, await getFollowing(login, MAX_FOLLOWING), now);
      this.#update({ done: this.status.done + 1 });
    }

    await this.#checkCrowd(this.#store.peopleToSync(now - HOUR));
  }

  /** Picks are few and matter most, so ask about each one separately and all at once. */
  async #checkPicks(logins: string[]) {
    this.#update({ step: 'Checking your picks', done: 0, total: logins.length });
    const waiting = [...logins];
    const work = async () => {
      for (let login = waiting.shift(); login && !this.#again; login = waiting.shift()) await this.#check([login]);
    };
    const results = await Promise.allSettled(Array.from({ length: 5 }, work));
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /**
   * Everyone else, in groups and one request at a time, which is what GitHub asks of apps.
   * Groups grow while GitHub answers quickly and shrink when it doesn't.
   */
  async #checkCrowd(logins: string[]) {
    this.#update({ step: 'Checking people they follow', done: 0, total: logins.length });
    let size = 4;
    for (let i = 0; i < logins.length && !this.#again; ) {
      const batch = logins.slice(i, i + size);
      const started = performance.now();
      await this.#check(batch);
      const seconds = (performance.now() - started) / 1000;
      if (seconds > 5) size = Math.max(1, Math.floor(size / 2));
      else if (seconds < 2.5) size = Math.min(MAX_BATCH, size + 2);
      i += batch.length;
    }
  }

  async #check(logins: string[]) {
    const { activity, checkBudget } = await getActivity(logins);
    await this.#store.saveActivity(logins, activity, Date.now());
    this.#update({ done: this.status.done + logins.length });
    checkBudget();
  }

  #update(change: Partial<SyncStatus>) {
    this.status = { ...this.status, ...change };
    this.#onChange();
  }
}
