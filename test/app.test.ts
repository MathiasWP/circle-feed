import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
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
process.env.GITHUB_GRAPHQL_URL = fake.url;
process.env.GITHUB_TOKEN = 'test';
const github = await import('../src/github.ts');
const { Store } = await import('../src/store.ts');
const { Sync } = await import('../src/sync.ts');
const { buildFeed } = await import('../src/feed.ts');
type FeedOptions = import('../src/feed.ts').FeedOptions;

after(() => fake.close());
beforeEach(() => Object.assign(fake.control, { queries: 0, maxUsersPerQuery: Infinity, remaining: 4900, status: 200 }));

const person = (login: string) => ({ login, name: null, avatarUrl: 'https://a/x' });

async function synced(...picks: string[]) {
  const store = new Store(':memory:');
  store.setPicks(picks.map(person));
  const sync = new Sync(store);
  await sync.start();
  return { store, sync };
}

const defaults: FeedOptions = {
  sort: 'best', kinds: ['star', 'created'], language: '', search: '', maxStars: 0, createdWithinDays: 0, hideStarred: true,
};
type Store = InstanceType<typeof Store>;
const names = (store: Store, reach: 1 | 2, overlap = 1, options: Partial<FeedOptions> = {}, days = 30) =>
  buildFeed(store.getSignals({ reach, overlap, since: daysAgo(days) }), { ...defaults, ...options }).items.map((i) => i.name);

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
  assert.ok(!signals.some((s) => s.repoName === 'x/secret'));
  assert.deepEqual(signals.filter((s) => s.repoName === 'alice/own').map((s) => s.kind).sort(), ['created', 'release']);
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
  store.setPicks([person('bob')]);
  assert.ok(!names(store, 2).includes('x/one'));

  const { activity } = await github.getActivity(['bob']);
  activity[0].events = activity[0].events.filter((e) => e.repo.name !== 'x/huge');
  activity[0].oldestStarSeen = daysAgo(90);
  store.saveActivity(['bob'], activity, Date.now());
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
  assert.match(sync.status.error!, /resets at/);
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
  const store = new Store(':memory:');
  store.setPicks([person('bob')]);
  const sync = new Sync(store);
  const running = sync.start();
  store.setPicks([person('alice')]);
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
  assert.match(sync.status.error!, /rejected the token/);
});
