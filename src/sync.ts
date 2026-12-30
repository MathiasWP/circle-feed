// Fetches news from the circle and stores it. One sync runs at a time, across tabs too.

import { READ_FACTOR, SCOUTS, SIZES, type Size } from './circle.ts';
import { getFollowing, getMade, getMyStars, getStars, GitHubError, setWaitListener, takeUsage } from './github.ts';
import type { PersonRecord, Store } from './store.ts';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const MADE_PATIENCE = 24 * HOUR; // people star far more often than they make something
/** How long before someone is worth checking again. Asking for an update is less patient. */
const PATIENCE = {
  automatic: { picks: HOUR, circle: 12 * HOUR },
  asked: { picks: 5 * MINUTE, circle: 6 * HOUR },
};

const SIDE_BY_SIDE = 4; // groups at once. github.ts holds them back if GitHub gets busy
const GROUP = 10; // people
const MAX_FOLLOWING = 1000; // read per pick
/** How many stars to read. Someone read before is only asked for the latest few. */
const STARS = { pick: 30, friend: 20, update: 10 };

export interface SyncStatus {
  running: boolean;
  quiet: boolean; // started by itself, so no need to draw attention to it
  step: string;
  progress: number; // of the whole sync, from 0 to 1
  secondsLeft: number | null; // about. Null until there is something to go by
  checked: number; // people asked about so far
  waiting: boolean; // GitHub asked for a pause
  error: Error | null;
}

const IDLE: SyncStatus = {
  running: false, quiet: false, step: '', progress: 0, secondsLeft: null, checked: 0, waiting: false, error: null,
};

/**
 * The steps, in order, with about how many seconds each person or list takes. Those guesses only
 * weigh the steps against each other: the time left goes by how fast this update is going.
 */
const STEPS = {
  'Checking your picks': 0.2,
  'Finding people': 1,
  'Reading your circle': 0.15,
  'Checking what they made': 0.1,
  'Asking your circle': 0.3,
  'Reading who they found': 0.15,
};
type Step = keyof typeof STEPS;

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
  #todo = new Map<Step, number>(); // people or lists left, for steps now and later
  #finished = 0; // expected seconds of what is done
  #started = 0;
  #pause = 0; // until when GitHub asked to wait

  /** `size` is the circle in use now, since nobody outside it is worth checking. */
  constructor(store: Store, onChange: () => void = () => {}, size: () => Size = () => 'large', wantsReleases = () => false) {
    this.#size = size;
    this.#wantsReleases = wantsReleases;
    this.#store = store;
    this.#onChange = onChange;
    setWaitListener((seconds) => {
      this.#pause = Date.now() + seconds * 1000;
      this.#update({ waiting: seconds > 0 });
    });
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
      this.#store.peopleToSync(now - circle, this.#size()).length ||
      this.#store.peopleToAskAboutRepos(now - MADE_PATIENCE, this.#size(), this.#wantsReleases()).length ||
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
    const started = (this.#started = Date.now());
    this.#finished = 0;
    this.#todo.clear();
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
    this.#update({ running: false, waiting: false, secondsLeft: null, error });
  }

  async #run() {
    const now = Date.now();
    const patience = this.status.quiet ? PATIENCE.automatic : PATIENCE.asked;
    const size = this.#size();
    const releases = this.#wantsReleases();

    const picks = this.#store.peopleToSync(now - patience.picks, 'picks');
    const toExpand = this.#store.picksToExpand(now - 24 * HOUR);
    this.#expect(picks.length, toExpand.length, size, now - patience.circle);

    // Your picks first, so there is something to read quickly.
    await this.#readStars('Checking your picks', picks);

    this.#begin('Finding people', toExpand.length);
    const mine = this.#readMyStars(now);
    mine.catch(() => {}); // reported below, once the others are done too
    await this.#sideBySide(toExpand, 1, async ([login]) => {
      await this.#store.saveFollowing(login, await getFollowing(login, MAX_FOLLOWING), now);
      this.#advance(1);
    }).finally(() => mine.catch(() => {}));
    await mine;

    await this.#readCircle('Reading your circle', size, now - patience.circle);

    // The feed is ready to read by now, so the rest stays in the background. Every answer can
    // change a little who is in the circle, and who the best in it are, so look again until
    // nobody new turns up.
    this.#update({ quiet: true });
    for (let round = 0; round < 4 && !this.#again; round++) {
      const before = this.#finished;
      await this.#readWhatTheyMade(now, size, releases);
      await this.#askScouts(now, size);
      await this.#readCircle('Reading who they found', size, now - patience.circle);
      if (this.#finished === before) break;
    }
  }

  /** The best people your picks follow say who else is worth it. */
  async #askScouts(now: number, size: Size) {
    const scouts = this.#store.scoutsToExpand(now - 7 * 24 * HOUR, size);
    this.#begin('Asking your circle', scouts.length);
    await this.#sideBySide(scouts, 1, async ([login]) => {
      const following = await getFollowing(login, SCOUTS.follows);
      await this.#store.saveFollowing(login, following, now, SCOUTS.follows);
      this.#advance(1);
    });
  }

  async #readWhatTheyMade(now: number, size: Size, releases: boolean) {
    const people = this.#store.peopleToAskAboutRepos(now - MADE_PATIENCE, size, releases);
    this.#begin('Checking what they made', people.length);
    await this.#sideBySide(people, GROUP, async (group) => {
      const logins = group.map((p) => p.login);
      await this.#store.saveMade(logins, await getMade(logins, releases), Date.now(), releases);
      this.#advance(group.length);
    });
  }

  async #readCircle(step: Step, size: Size, syncedBefore: number) {
    const people = this.#store.peopleToSync(syncedBefore, size).filter((p) => !this.#store.isPick(p.key));
    await this.#readStars(step, people);
  }

  async #readMyStars(now: number) {
    if (this.#store.myStarsAt < now - 24 * HOUR) await this.#store.setMyStars(await getMyStars(), now);
  }

  /** Reads what people starred. */
  async #readStars(step: Step, people: PersonRecord[]) {
    this.#begin(step, people.length);
    // Picks show up one by one. Others are saved in groups, which is less work for the phone.
    const group = step === 'Checking your picks' ? 1 : GROUP;
    await this.#sideBySide(people, group, async (some) => {
      const answers = await Promise.all(some.map(async (person) => {
        const { login, starsSyncedAt, events, key } = person;
        const all = this.#store.isPick(key) ? STARS.pick : STARS.friend;
        const newest = events.reduce((max, e) => (e.kind === 'star' && e.at > max ? e.at : max), '');
        const isKnown = starsSyncedAt > 0 && newest !== '';
        let stars = await getStars(login, isKnown ? STARS.update : all);
        // If everything it returned is new, there may be more in between.
        if (isKnown && stars?.count === STARS.update && stars.oldest! > newest) stars = await getStars(login, all);
        this.#advance(1);
        return { login, stars };
      }));
      await this.#store.saveStars(answers, Date.now());
      this.status.checked += some.length;
      this.#update({});
    });
  }

  /** Works through a list in groups, several at a time, in order. Stops at the first problem. */
  async #sideBySide<T>(list: T[], groupSize: number, work: (group: T[]) => Promise<void>) {
    let next = 0;
    let failure: unknown = null;
    const lane = async () => {
      while (next < list.length && !failure && !this.#again) {
        const group = list.slice(next, next + groupSize);
        next += group.length;
        await work(group).catch((error) => (failure ??= error));
      }
    };
    await Promise.all(Array.from({ length: SIDE_BY_SIDE }, lane));
    if (failure) throw failure;
  }

  /** Guesses how much each step will have to do. Each step sets it right when it starts. */
  #expect(picks: number, toExpand: number, size: Size, circleBefore: number) {
    const room = SIZES[size];
    // New picks bring in people nobody has heard of yet, so count on a full circle.
    const circle = toExpand ? room * READ_FACTOR : this.#store.peopleToSync(circleBefore, size).length - picks;
    const scouts = room && (toExpand ? SCOUTS.count : this.#store.scoutsToExpand(Date.now() - 7 * 24 * HOUR, size).length);
    this.#todo = new Map<Step, number>([
      ['Checking your picks', picks],
      ['Finding people', toExpand],
      ['Reading your circle', Math.max(0, circle)],
      ['Asking your circle', scouts],
      ['Reading who they found', scouts],
      ['Checking what they made', toExpand ? room : this.#store.peopleToAskAboutRepos(Date.now() - MADE_PATIENCE, size).length],
    ]);
  }

  #begin(step: Step, total: number) {
    // What earlier steps expected to do but didn't have to is no longer left.
    for (const before of Object.keys(STEPS) as Step[]) {
      if (before === step) break;
      this.#todo.delete(before);
    }
    this.#todo.set(step, total);
    this.#update({ step });
  }

  #advance(by: number) {
    const step = this.status.step as Step;
    this.#todo.set(step, Math.max(0, (this.#todo.get(step) ?? 0) - by));
    this.#finished += by * STEPS[step];
    this.#update({});
  }

  /** How far along it is, and how long it will take at the speed it has been going. */
  #estimate(): Pick<SyncStatus, 'progress' | 'secondsLeft'> {
    const left = [...this.#todo].reduce((sum, [step, count]) => sum + count * STEPS[step], 0);
    const progress = Math.max(this.status.progress, this.#finished / (this.#finished + left || 1));
    const passed = (Date.now() - this.#started) / 1000;
    if (passed < 2 || this.#finished < 2) return { progress, secondsLeft: null };
    const pause = Math.max(0, this.#pause - Date.now()) / 1000;
    return { progress, secondsLeft: pause + left * (passed / this.#finished) };
  }

  #update(change: Partial<SyncStatus>) {
    this.status = { ...this.status, ...change };
    if (this.status.running) Object.assign(this.status, this.#estimate());
    this.#onChange();
  }
}
