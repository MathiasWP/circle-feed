import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { openDatabase } from '../src/db.ts';
import { buildFeed, peopleBehind, type FeedOptions } from '../src/feed.ts';
import * as github from '../src/github.ts';
import { Store } from '../src/store.ts';
import { Sync } from '../src/sync.ts';
import { startFakeGitHub, daysAgo, type World } from './fake-github.ts';

const world: World = {
  viewer: 'me',
  users: {
    me: { follows: ['alice', 'bob', 'carol'] },
    alice: { follows: ['bob', 'dan', 'erin'], stars: [['x/small', 1], ['x/huge', 1], ['x/secret', 1], ['alice/own', 1]] },
    bob: { follows: ['dan'], stars: [['x/huge', 2], ['x/old', 80]] },
    carol: {},
    dan: { stars: [['x/both', 1]] },
    erin: { stars: [['x/one', 1], ['x/mine', 1]] },
  },
  repos: [
    { name: 'x/small', stars: 50, language: 'Rust', topics: ['terminal'] },
    { name: 'x/huge', stars: 200_000, language: 'TypeScript' },
    { name: 'x/secret', isPrivate: true },
    { name: 'x/old' },
    { name: 'x/both', stars: 100 },
    { name: 'x/one', stars: 100 },
    { name: 'x/mine', starredByMe: true },
    { name: 'alice/own', createdDaysAgo: 3, release: { tag: 'v1.0', daysAgo: 1 } },
  ],
};

const fake = await startFakeGitHub(world);
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => realFetch(String(url).startsWith('https://api.github.com/') ? fake.url : url, init);

after(() => fake.close());
beforeEach(() => Object.assign(fake.control, { queries: 0, maxUsersPerQuery: Infinity, remaining: 4900, status: 200, tooSlowFor: [], unanswerable: [] }));

const person = (login: string) => ({ login, name: null, avatarUrl: 'https://a/x' });

let databases = 0;
const newStore = async () => new Store(await openDatabase(`test-${databases++}`));

async function synced(...picks: string[]) {
  const store = await newStore();
  await store.setPicks(picks.map(person));
  const sync = new Sync(store);
  await sync.start();
  return { store, sync };
}

const defaults: FeedOptions = {
  sort: 'best', kinds: ['star', 'created'], language: '', search: '', maxStars: 0, createdWithinDays: 0, hideStarred: true,
};
const names = (store: Store, reach: 1 | 2, overlap = 1, options: Partial<FeedOptions> = {}, days = 30) =>
  buildFeed(store.getSignals({ reach, overlap, since: daysAgo(days) }), { ...defaults, ...options }).items.map((i) => i.repo.name);

test('distance and overlap decide who is in the feed', async () => {
  const { store, sync } = await synced('alice', 'bob');
  assert.equal(sync.status.error, null);
  assert.deepEqual(names(store, 1).sort(), ['alice/own', 'x/huge', 'x/small']);
  assert.deepEqual(names(store, 2, 2).sort(), ['alice/own', 'x/both', 'x/huge', 'x/small']);
  assert.deepEqual(names(store, 2, 1).sort(), ['alice/own', 'x/both', 'x/huge', 'x/one', 'x/small']);
  assert.deepEqual(store.circleSizes(), { picks: 2, byOverlap: [2, 1] });
});

test('private repos and stars on your own repo never show up', async () => {
  const { store } = await synced('alice');
  const signals = store.getSignals({ reach: 1, overlap: 1, since: daysAgo(30) });
  assert.ok(!signals.some((s) => s.repo.name === 'x/secret'));
  assert.deepEqual(signals.filter((s) => s.repo.name === 'alice/own').map((s) => s.kind).sort(), ['created', 'release']);
});

test('small finds rank above famous repos', async () => {
  const { store } = await synced('alice', 'bob');
  const order = names(store, 1);
  assert.ok(order.indexOf('x/small') < order.indexOf('x/huge'));
});

test('filters', async () => {
  const { store } = await synced('alice', 'bob');
  assert.deepEqual(names(store, 1, 1, { language: 'Rust' }), ['x/small']);
  assert.deepEqual(names(store, 1, 1, { search: 'TERMINAL' }), ['x/small']);
  assert.deepEqual(names(store, 1, 1, { createdWithinDays: 90 }), ['alice/own']);
  assert.deepEqual(names(store, 1, 1, { kinds: ['release'] }), ['alice/own']);
  assert.ok(!names(store, 1, 1, { maxStars: 500 }).includes('x/huge'));
  assert.ok(names(store, 2, 1, { hideStarred: false }).includes('x/mine'));
  assert.ok(names(store, 1, 1, {}, 90).includes('x/old'));
});

test('removing a pick removes their circle, and unstarred repos disappear', async () => {
  const { store, sync } = await synced('alice', 'bob');
  await store.setPicks([person('bob')]);
  assert.ok(!names(store, 2).includes('x/one'));

  const { activity } = await github.getActivity(['bob']);
  activity[0].events = activity[0].events.filter((e) => e.repo.name !== 'x/huge');
  activity[0].oldestStarSeen = daysAgo(90);
  await store.saveActivity(['bob'], activity, Date.now());
  assert.ok(!names(store, 1).includes('x/huge'));
  assert.equal(sync.status.running, false);
});

test('requests that are too heavy are split', async () => {
  fake.control.maxUsersPerQuery = 1;
  const { activity } = await github.getActivity(['alice', 'bob', 'dan', 'nobody']);
  assert.deepEqual(activity.map((a) => a.login), ['alice', 'bob', 'dan']);
});

test('a nearly used up limit pauses the sync but keeps what was fetched', async () => {
  fake.control.remaining = 50;
  const { store, sync } = await synced('alice');
  assert.match(sync.status.error!.message, /resets at/);
  assert.ok(names(store, 1).includes('x/small'));

  fake.control.remaining = 4900;
  await sync.start();
  assert.equal(sync.status.error, null);
  assert.ok(names(store, 2).includes('x/both'));
});

test('a second sync right away asks for nothing', async () => {
  const { sync } = await synced('alice', 'bob');
  fake.control.queries = 0;
  await sync.start();
  assert.equal(fake.control.queries, 0);
});

test('changing picks during a sync includes the new pick', async () => {
  const store = await newStore();
  await store.setPicks([person('bob')]);
  const sync = new Sync(store);
  const running = sync.start();
  await store.setPicks([person('alice')]);
  void sync.start();
  await running;
  assert.ok(names(store, 2).includes('x/one'));
});

test('bad tokens and unknown people give clear answers', async () => {
  assert.equal(await github.lookUpPerson('nobody'), null);
  const { store } = await synced('alice', 'ghost');
  assert.match(store.getPicks().find((p) => p.login === 'ghost')!.problem!, /can no longer find/);
  fake.control.status = 401;
  const { sync } = await synced('alice');
  assert.match(sync.status.error!.message, /Sign in again/);
});

test('everything survives closing the page, and tidying removes what is out of reach', async () => {
  const name = `test-${databases++}`;
  const store = new Store(await openDatabase(name));
  await store.setPicks([person('alice'), person('bob')]);
  await new Sync(store).start();

  const reopened = new Store(await openDatabase(name));
  await reopened.load();
  assert.deepEqual(names(reopened, 2), names(store, 2));
  assert.ok(reopened.lastSync > 0);

  await reopened.setPicks([person('bob')]);
  await reopened.tidy();
  await store.load();
  await store.setPicks([person('alice'), person('bob')]);
  assert.ok(!names(store, 2).includes('x/one'));

  await store.clear();
  assert.deepEqual([store.getPicks(), store.lastSync, names(store, 2)], [[], 0, []]);
});

test('each person is listed once per repo, closest first', async () => {
  const { store } = await synced('alice', 'bob');
  const signals = store.getSignals({ reach: 2, overlap: 1, since: daysAgo(30) });
  const { items } = buildFeed(signals, { ...defaults, kinds: ['star', 'created', 'release'] });
  const people = (name: string) => peopleBehind(items.find((i) => i.repo.name === name)!);
  assert.deepEqual(people('alice/own').map((p) => [p.login, p.kind]), [['alice', 'created']]);
  assert.deepEqual(people('x/huge').map((p) => p.login), ['alice', 'bob']);
});

test('someone GitHub is slow for still shows up, with less detail', async () => {
  fake.control.tooSlowFor = ['alice'];
  const { store, sync } = await synced('alice', 'bob');
  assert.equal(sync.status.error, null);
  assert.ok(names(store, 1).includes('x/small'));
});

test('someone GitHub cannot answer for does not stop the rest', async () => {
  fake.control.unanswerable = ['alice'];
  const { store, sync } = await synced('alice', 'bob');
  assert.equal(sync.status.error, null);
  assert.deepEqual(names(store, 1), ['x/huge']);
});

test('catching up asks for nothing until someone is due, and respects a pause', async () => {
  const { store, sync } = await synced('alice', 'bob');
  fake.control.queries = 0;
  for (let i = 0; i < 5; i++) await sync.catchUp();
  assert.equal(fake.control.queries, 0);

  // An update cut short by the limit is not retried until the limit resets.
  fake.control.remaining = 50;
  const other = await synced('alice', 'bob');
  assert.ok(other.store.pausedUntil > Date.now());
  fake.control.queries = 0;
  for (let i = 0; i < 5; i++) await other.sync.catchUp();
  assert.equal(fake.control.queries, 0);

  // Then it only checks who is left.
  fake.control.remaining = 4900;
  await other.store.setPausedUntil(0);
  await other.sync.catchUp();
  assert.ok(names(other.store, 2).includes('x/both'));
  assert.deepEqual(names(other.store, 2), names(store, 2));
});

test('only people within reach are checked', async () => {
  const store = await newStore();
  await store.setPicks([person('alice'), person('bob')]);
  let overlap = 2;
  const sync = new Sync(store, () => {}, () => overlap);
  await sync.start();
  assert.ok(names(store, 2).includes('x/both'));
  assert.ok(!names(store, 2).includes('x/one'));
  overlap = 1;
  await sync.catchUp();
  assert.ok(names(store, 2).includes('x/one'));
});
