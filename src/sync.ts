// Fetches news from the circle and stores it. One sync runs at a time, across tabs too.

import { SCOUTS, type Size } from './circle.ts';
import { ASK, getActivity, getFollowing, getMyStars, GitHubError, setWaitListener, takeUsage, type Ask } from './github.ts';
import type { PersonRecord, Store } from './store.ts';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
/** How long before someone is worth checking again. Asking for an update is less patient. */
const PATIENCE = {
  automatic: { picks: HOUR, circle: 12 * HOUR },
  asked: { picks: 5 * MINUTE, circle: 6 * HOUR },
};

const MAX_BATCH = 10;
const SIDE_BY_SIDE = 6; // requests at once. github.ts holds them back if GitHub gets busy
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

/** Where each step starts and ends on the progress bar. The last two run in the background. */
const STEPS = {
  'Checking your picks': [0, 0.1],
  'Finding people': [0.1, 0.2],
  'Reading your circle': [0.2, 1],
  'Asking your circle': [1, 1],
  'Reading who they found': [1, 1],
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
  #wantsReleases: () => boolean;

  /** `size` is the circle in use now, since nobody outside it is worth checking. */
  constructor(store: Store, onChange: () => void = () => {}, size: () => Size = () => 'large', wantsReleases = () => false) {
    this.#size = size;
    this.#wantsReleases = wantsReleases;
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
      this.#store.peopleToSync(now - circle, this.#size(), this.#wantsReleases()).length ||
      this.#store.scoutsToExpand(now - 7 * 24 * HOUR, this.#size()).length;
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
    const started = Date.now();
    takeUsage(); // start counting from zero
    try {
      await onlyOneTab(async () => {
        await this.#store.load(); // another tab may have been here since
        do {
          this.#again = false;
          await this.#run();
        } while (this.#again);
        await this.#store.tidy();
        const people = this.status.checked;
        const seconds = Math.round((Date.now() - started) / 1000);
        await this.#store.setLastSync(Date.now(), people ? { ...takeUsage(), people, seconds } : undefined);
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

    const releases = this.#wantsReleases();

    // Your picks first, so there is something to read quickly.
    const picks = this.#store.peopleToSync(now - patience.picks, 'picks', releases);
    this.#begin('Checking your picks', picks.length);
    await this.#sideBySide(picks, () => 1, ([pick]) => this.#read([pick], ASK.pick));

    const toExpand = this.#store.picksToExpand(now - 24 * HOUR);
    this.#begin('Finding people', toExpand.length);
    await Promise.all([
      this.#readMyStars(now),
      this.#sideBySide(toExpand, () => 1, async ([login]) => {
        await this.#store.saveFollowing(login, await getFollowing(login, MAX_FOLLOWING), now);
        this.#advance(1);
      }),
    ]);

    await this.#readCircle('Reading your circle', now - patience.circle);

    // Now that the best of them are known, see who they follow. The feed is ready to read by
    // now, so this part stays in the background.
    this.#update({ quiet: true });
    const scouts = this.#store.scoutsToExpand(now - 7 * 24 * HOUR, this.#size());
    this.#begin('Asking your circle', scouts.length);
    await this.#sideBySide(scouts, () => 1, async ([login]) => {
      const following = await getFollowing(login, SCOUTS.follows);
      await this.#store.saveFollowing(login, following, now, SCOUTS.follows);
      this.#advance(1);
    });
    await this.#readCircle('Reading who they found', now - patience.circle);
  }

  async #readCircle(step: keyof typeof STEPS, syncedBefore: number) {
    const crowd = this.#store
      .peopleToSync(syncedBefore, this.#size(), this.#wantsReleases())
      .filter((p) => !this.#store.isPick(p.key));
    this.#begin(step, crowd.length);
    // Groups grow while GitHub answers quickly and shrink when it doesn't.
    let size = 6;
    await this.#sideBySide(crowd, () => size, async (group) => {
      const started = performance.now();
      await this.#read(group, ASK.friend);
      const seconds = (performance.now() - started) / 1000;
      if (seconds > 5) size = Math.max(1, Math.floor(size / 2));
      else if (seconds < 2.5) size = Math.min(MAX_BATCH, size + 1);
    });
  }

  async #readMyStars(now: number) {
    if (this.#store.myStarsAt < now - 24 * HOUR) await this.#store.setMyStars(await getMyStars(), now);
  }

  /** Works through a list in groups, several at a time, in order. Stops at the first problem. */
  async #sideBySide<T>(list: T[], groupSize: () => number, work: (group: T[]) => Promise<void>) {
    let next = 0;
    let failure: unknown = null;
    const lane = async () => {
      while (next < list.length && !failure && !this.#again) {
        const group = list.slice(next, next + groupSize());
        next += group.length;
        await work(group).catch((error) => (failure ??= error));
      }
    };
    await Promise.all(Array.from({ length: SIDE_BY_SIDE }, lane));
    if (failure) throw failure;
  }

  /** Reads what people did. Those read before are only asked for their latest few things. */
  async #read(people: PersonRecord[], ask: Ask) {
    const releases = this.#wantsReleases();
    const isKnown = (p: PersonRecord) => p.activitySyncedAt > 0 && (!releases || Boolean(p.hasReleases));
    const known = people.filter(isKnown);
    const others = people.filter((p) => !isKnown(p));

    if (known.length) {
      const activity = await this.#fetch(known, ASK.update, releases);
      // If everything it returned is new, there may be more in between.
      for (const person of known) {
        const newest = person.events.reduce((max, e) => (e.kind === 'star' && e.at > max ? e.at : max), '');
        const stars = activity.find((a) => a.login.toLowerCase() === person.key);
        if (stars && stars.starsSeen === ASK.update.stars && stars.oldestStarSeen! > newest) others.push(person);
      }
    }
    if (others.length) await this.#fetch(others, ask, releases);
    this.#advance(people.length);
    this.status.checked += people.length;
  }

  async #fetch(people: PersonRecord[], ask: Ask, releases: boolean) {
    const logins = people.map((p) => p.login);
    const { activity, checkBudget } = await getActivity(logins, releases ? { ...ask, releases: 3 } : ask);
    await this.#store.saveActivity(logins, activity, Date.now(), releases);
    checkBudget();
    return activity;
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
