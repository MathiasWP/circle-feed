// Fetches news from the circle and stores it. One sync runs at a time, across tabs too.

import type { Size } from './circle.ts';
import { getActivity, getFollowing, getMyStars, GitHubError, setWaitListener } from './github.ts';
import type { Store } from './store.ts';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
/** How long before someone is worth checking again. Asking for an update is less patient. */
const PATIENCE = {
  automatic: { picks: HOUR, circle: 12 * HOUR },
  asked: { picks: 5 * MINUTE, circle: 6 * HOUR },
};

const MAX_BATCH = 10;
const MAX_FOLLOWING = 1000; // read per pick

export interface SyncStatus {
  running: boolean;
  quiet: boolean; // started by itself, so no need to draw attention to it
  step: string;
  done: number;
  total: number;
  progress: number; // of the whole sync, from 0 to 1
  checked: number; // people asked about so far
  waiting: boolean; // GitHub asked for a pause
  error: Error | null;
}

const IDLE: SyncStatus = {
  running: false, quiet: false, step: '', done: 0, total: 0, progress: 0, checked: 0, waiting: false, error: null,
};

/** Where each step starts and ends on the progress bar. Most of the time goes to the last one. */
const STEPS = {
  'Checking your picks': [0, 0.15],
  'Finding people': [0.15, 0.25],
  'Checking people they follow': [0.25, 1],
} as const;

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
  status: SyncStatus = IDLE;
  #store: Store;
  #onChange: () => void;
  #again = false;
  #size: () => Size;

  /** `size` is the circle in use now, since nobody outside it is worth checking. */
  constructor(store: Store, onChange: () => void = () => {}, size: () => Size = () => 'large') {
    this.#size = size;
    this.#store = store;
    this.#onChange = onChange;
    setWaitListener((waiting) => this.#update({ waiting }));
  }

  /** Starts a sync you asked for. If one is running, another follows it, to catch changed picks. */
  start() {
    return this.#start(false);
  }

  /** Catches up in the background, if anyone is due and GitHub's limit allows it. */
  async catchUp(quiet = true) {
    const { picks, circle } = PATIENCE.automatic;
    const now = Date.now();
    const isDue =
      this.#store.picksToExpand(now - 24 * HOUR).length ||
      this.#store.peopleToSync(now - picks, 'picks').length ||
      this.#store.peopleToSync(now - circle, this.#size()).length;
    if (isDue && !this.status.running && now > this.#store.pausedUntil) await this.#start(quiet);
  }

  async #start(quiet: boolean): Promise<void> {
    if (this.status.running) {
      this.#again = true;
      this.#update({ quiet: this.status.quiet && quiet });
      return;
    }
    this.#update({ ...IDLE, running: true, quiet, step: 'Checking your picks' });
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
      if (error instanceof GitHubError && error.until) await this.#store.setPausedUntil(error.until).catch(() => {});
    }
    this.#update({ running: false, waiting: false, error });
  }

  async #run() {
    const now = Date.now();
    const patience = this.status.quiet ? PATIENCE.automatic : PATIENCE.asked;

    // Your picks first, so there is something to read quickly.
    const due = new Set(this.#store.peopleToSync(now - patience.picks, 'picks'));
    const picks = this.#store.getPicks().map((p) => p.login);
    await this.#checkPicks(picks.filter((login) => due.has(login)));

    const toExpand = this.#store.picksToExpand(now - 24 * HOUR);
    this.#begin('Finding people', toExpand.length);
    if (this.#store.myStarsAt < now - 24 * HOUR) await this.#store.setMyStars(await getMyStars(), now);
    for (const login of toExpand) {
      await this.#store.saveFollowing(login, await getFollowing(login, MAX_FOLLOWING), now);
      this.#advance(1);
    }

    await this.#checkCrowd(this.#store.peopleToSync(now - patience.circle, this.#size()));
  }

  /** Picks are few and matter most, so ask about each one separately and all at once. */
  async #checkPicks(logins: string[]) {
    this.#begin('Checking your picks', logins.length);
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
    this.#begin('Checking people they follow', logins.length);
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
    this.#advance(logins.length);
    this.status.checked += logins.length;
    checkBudget();
  }

  #begin(step: keyof typeof STEPS, total: number) {
    this.#update({ step, done: 0, total, progress: STEPS[step][0] });
  }

  #advance(by: number) {
    const [from, to] = STEPS[this.status.step as keyof typeof STEPS];
    const done = this.status.done + by;
    this.#update({ done, progress: from + (to - from) * (done / this.status.total) });
  }

  #update(change: Partial<SyncStatus>) {
    this.status = { ...this.status, ...change };
    this.#onChange();
  }
}
