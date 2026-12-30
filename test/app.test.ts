import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { SIZES, standing, support, type Size } from '../src/circle.ts';
import { openDatabase } from '../src/db.ts';
import { buildFeed, peopleBehind, sourcesOf, type FeedOptions } from '../src/feed.ts';
import * as github from '../src/github.ts';
import { Store } from '../src/store.ts';
import { Sync } from '../src/sync.ts';
import { interestsOf, sameCrowd, varied } from '../src/variety.ts';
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
globalThis.fetch = (url, init) => realFetch(String(url).replace('https://api.github.com', fake.url), init);

after(() => fake.close());
beforeEach(() => {
  github.setPace(0);
  github.setToken('test'); // forgets the limits of the last test
  Object.assign(fake.control, { queries: 0, maxUsersPerQuery: Infinity, remaining: 4900, status: 200, tooSlowFor: [], unanswerable: [] });
});

const person = (login: string) => ({ login, name: null, avatarUrl: 'https://a/x' });

let databases = 0;
const newStore = async () => new Store(await openDatabase(`test-${databases++}`));

async function synced(...picks: string[]) {
  const store = await newStore();
  await store.setPicks(picks.map(person));
  const sync = new Sync(store, () => {}, () => 'large', () => true); // releases included
  await sync.start();
  return { store, sync };
}

const defaults: FeedOptions = {
  sort: 'best', kinds: ['star', 'created'], language: '', search: '', from: '', maxStars: 0, createdWithinDays: 0, hideStarred: true,
};
const names = (store: Store, size: Size, options: Partial<FeedOptions> = {}, days = 30) =>
  buildFeed(store.getSignals({ size, since: daysAgo(days) }), { ...defaults, ...options }).items.map((i) => i.repo.name);

test('the circle adds the people your picks follow', async () => {
  const { store, sync } = await synced('alice', 'bob');
  assert.equal(sync.status.error, null);
  assert.deepEqual(names(store, 'picks').sort(), ['alice/own', 'x/huge', 'x/small']);
  assert.deepEqual(names(store, 'small').sort(), ['alice/own', 'x/both', 'x/huge', 'x/one', 'x/small']);
  // dan is followed by both picks, erin by one.
  assert.deepEqual(store.getFriends().map((f) => [f.person.login, f.followedBy.length]), [['dan', 2], ['erin', 1]]);
});

test('private repos and stars on your own repo never show up', async () => {
  const { store } = await synced('alice');
  const signals = store.getSignals({ size: 'picks', since: daysAgo(30) });
  assert.ok(!signals.some((s) => s.repo.name === 'x/secret'));
  assert.deepEqual(signals.filter((s) => s.repo.name === 'alice/own').map((s) => s.kind).sort(), ['created', 'release']);
});

test('small finds rank above famous repos', async () => {
  const { store } = await synced('alice', 'bob');
  const order = names(store, 'picks');
  assert.ok(order.indexOf('x/small') < order.indexOf('x/huge'));
});

test('filters', async () => {
  const { store } = await synced('alice', 'bob');
  assert.deepEqual(names(store, 'picks', { language: 'Rust' }), ['x/small']);
  assert.deepEqual(names(store, 'picks', { search: 'TERMINAL' }), ['x/small']);
  assert.deepEqual(names(store, 'picks', { createdWithinDays: 90 }), ['alice/own']);
  assert.deepEqual(names(store, 'picks', { kinds: ['release'] }), ['alice/own']);
  assert.ok(!names(store, 'picks', { maxStars: 500 }).includes('x/huge'));
  assert.ok(names(store, 'large', { hideStarred: false }).includes('x/mine'));
  assert.ok(names(store, 'picks', {}, 90).includes('x/old'));
});

test('removing a pick removes their circle, and unstarred repos disappear', async () => {
  const { store, sync } = await synced('alice', 'bob');
  await store.setPicks([person('bob')]);
  assert.ok(!names(store, 'large').includes('x/one'));

  const stars = (await github.getStars('bob', 30))!;
  stars.events = stars.events.filter((e) => e.repo.name !== 'x/huge');
  await store.saveStars([{ login: 'bob', stars: { ...stars, oldest: daysAgo(90) } }], Date.now());
  assert.ok(!names(store, 'picks').includes('x/huge'));
  assert.equal(sync.status.running, false);
});

test('requests that are too heavy are split', async () => {
  fake.control.maxUsersPerQuery = 1;
  const made = await github.getMade(['alice', 'bob', 'dan', 'nobody']);
  assert.deepEqual(made.map((m) => m.login), ['alice', 'bob', 'dan']);
});

test('a nearly used up limit pauses the sync but keeps what was fetched', async () => {
  fake.control.remaining = 50;
  const { store, sync } = await synced('alice');
  assert.match(sync.status.error!.message, /resets at/);
  assert.ok(names(store, 'picks').includes('x/small'));

  // Asking again right away doesn't even try.
  fake.control.queries = 0;
  await sync.start();
  assert.equal(fake.control.queries, 0);

  fake.control.remaining = 4900;
  github.setToken('test'); // as if the hour had passed
  await sync.start();
  assert.equal(sync.status.error, null);
  assert.ok(names(store, 'large').includes('x/both'));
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
  assert.ok(names(store, 'large').includes('x/one'));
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
  assert.deepEqual(names(reopened, 'large'), names(store, 'large'));
  assert.ok(reopened.lastSync > 0);

  await reopened.setPicks([person('bob')]);
  await reopened.tidy();
  await store.load();
  await store.setPicks([person('alice'), person('bob')]);
  assert.ok(!names(store, 'large').includes('x/one'));

  await store.clear();
  assert.deepEqual([store.getPicks(), store.lastSync, names(store, 'large')], [[], 0, []]);
});

test('each person is listed once per repo, closest first', async () => {
  const { store } = await synced('alice', 'bob');
  const signals = store.getSignals({ size: 'large', since: daysAgo(30) });
  const { items } = buildFeed(signals, { ...defaults, kinds: ['star', 'created', 'release'] });
  const people = (name: string) => peopleBehind(items.find((i) => i.repo.name === name)!);
  assert.deepEqual(people('alice/own').map((p) => [p.login, p.kind]), [['alice', 'created']]);
  assert.deepEqual(people('x/huge').map((p) => p.login), ['alice', 'bob']);
});

test('someone GitHub is slow for still shows up, with less detail', async () => {
  fake.control.tooSlowFor = ['alice'];
  const { store, sync } = await synced('alice', 'bob');
  assert.equal(sync.status.error, null);
  assert.ok(names(store, 'picks').includes('x/small'));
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
  github.setToken('test');
  await other.store.setPausedUntil(0);
  await other.sync.catchUp();
  assert.equal(other.sync.status.error, null);
  assert.ok(names(other.store, 'large').includes('x/both'));
  assert.deepEqual(names(other.store, 'large'), names(store, 'large'));
});

test('friends rank by trust, shared taste and how they star', async () => {
  const repos = ['gem', 'odd', 'r1', 'r2', 'r3', 'r4', 'r5'].map((name) => ({ name: `x/${name}`, stars: 200 }));
  const steady = (...names: string[]): [string, number][] => names.map((name, i) => [`x/${name}`, 5 + i * 12]);
  Object.assign(world.users, {
    pick: { follows: ['kindred', 'stranger', 'silent', 'hoarder'], stars: [['x/gem', 3], ['x/odd', 4]] },
    kindred: { stars: steady('gem', 'odd', 'r1') },
    stranger: { stars: steady('r1', 'r2', 'r3') },
    silent: { stars: [['x/r1', 200]] },
    hoarder: { stars: Array.from({ length: 30 }, (_, i) => [`x/r${(i % 5) + 1}`, i / 30]) },
  });
  world.repos.push(...repos);
  const { store } = await synced('pick');
  const friends = store.getFriends();
  assert.deepEqual(friends.map((f) => f.person.login), ['kindred', 'stranger', 'hoarder', 'silent']);
  assert.equal(friends[0].shared, 2);

  await store.hide('Kindred');
  assert.ok(!store.getFriends().some((f) => f.person.login === 'kindred'));
  await store.hide(null);
  assert.equal(store.getFriends()[0].person.login, 'kindred');
});

test('a circle never holds more than its size, and only as many as needed are read', async () => {
  const many = Array.from({ length: 300 }, (_, i) => `many${i}`);
  Object.assign(world.users, { hub: { follows: many } }, Object.fromEntries(many.map((name) => [name, { stars: [['x/one', 2]] }])));
  const store = await newStore();
  await store.setPicks([person('hub')]);
  let size: Size = 'small';
  const sync = new Sync(store, () => {}, () => size);
  await sync.start();
  const read = () => store.getFriends().filter((f) => f.person.starsSyncedAt).length;
  assert.deepEqual([store.getCircle('small').length, read()], [SIZES.small, SIZES.small * 2]);
  size = 'medium';
  await sync.catchUp();
  assert.deepEqual([store.getCircle('medium').length, read()], [SIZES.medium, SIZES.medium * 2]);
});

test('repos know which picks led to them', async () => {
  const { store } = await synced('alice', 'bob');
  const feed = buildFeed(store.getSignals({ size: 'large', since: daysAgo(30) }), defaults);
  const sources = (name: string) => sourcesOf(feed.items.find((i) => i.repo.name === name)!);
  // dan starred it, and both picks follow dan. Only alice follows erin.
  assert.deepEqual(sources('x/both'), { logins: ['alice', 'bob'], isFar: false });
  assert.deepEqual(sources('x/one'), { logins: ['alice'], isFar: false });
  assert.deepEqual(sources('x/small').logins, []); // straight from alice
  assert.deepEqual(names(store, 'large', { from: 'bob' }).sort(), ['x/both', 'x/huge']);
  assert.equal(feed.sources.get('bob'), 2);
});

test('someone read before is only asked for news, unless there may be a gap', async () => {
  const names30 = Array.from({ length: 30 }, (_, i) => `y/r${i}`);
  world.repos.push(...names30.map((name) => ({ name })));
  world.users.busy = { stars: names30.slice(20).map((name, i): [string, number] => [name, 10 + i]) };
  const store = await newStore();
  await store.setPicks([person('busy')]);
  const sync = new Sync(store);
  await sync.start();
  const count = () => store.getSignals({ size: 'picks', since: daysAgo(30) }).length;
  assert.equal(count(), 10);

  const again = async () => {
    const [record] = store.getPicks();
    await store.saveStars([{ login: record.login, stars: null }], Date.now() - 3_600_000 * 2); // pretend it was a while ago
    fake.control.queries = 0;
    await sync.start();
    return fake.control.queries;
  };
  world.users.busy.stars!.push(['y/r0', 1]); // one new star: a single small request finds it
  assert.equal(await again(), 1);
  assert.equal(count(), 11);

  world.users.busy.stars!.push(...names30.slice(1, 12).map((name, i): [string, number] => [name, 0.1 + i / 20]));
  assert.equal(await again(), 2); // more than fit in the small one, so it asks for the rest
  assert.equal(count(), 22);
});

test('releases are only read when wanted, and then for everyone', async () => {
  const store = await newStore();
  await store.setPicks([person('alice')]);
  let wanted = false;
  const sync = new Sync(store, () => {}, () => 'picks', () => wanted);
  await sync.start();
  assert.deepEqual(names(store, 'picks', { kinds: ['release'] }), []);
  wanted = true;
  await sync.catchUp();
  assert.deepEqual(names(store, 'picks', { kinds: ['release'] }), ['alice/own']);
});

test('it knows how far along it is, and how long is left', async () => {
  const many = Array.from({ length: 40 }, (_, i) => `left${i}`);
  Object.assign(world.users, { boss: { follows: many } }, Object.fromEntries(many.map((name) => [name, { stars: [['x/one', 2]] }])));
  github.setPace(140);
  fake.control.cost = (ask) => (ask.includes('created:') ? 1500 : ask.includes('following') ? 800 : 100);
  const store = await newStore();
  await store.setPicks([person('boss')]);
  const seen: { progress: number; secondsLeft: number | null; at: number }[] = [];
  const sync = new Sync(store, () => sync.status.running && seen.push({ ...sync.status, at: Date.now() }), () => 'small');
  await sync.start();
  const end = Date.now();
  fake.control.cost = null;
  assert.ok(seen.every((s, i) => !i || s.progress >= seen[i - 1].progress), 'it never goes back');
  assert.ok(seen.at(-1)!.progress > 0.95);
  const halfway = seen.find((s) => s.secondsLeft !== null && s.progress > 0.4)!;
  const actual = (end - halfway.at) / 1000;
  assert.ok(Math.abs(halfway.secondsLeft! - actual) < 4, `said ${halfway.secondsLeft}, was ${actual}`);
  assert.equal(sync.status.secondsLeft, null);
  assert.ok(store.lastUpdate!.requests >= 41 && store.lastUpdate!.timing.stars.count === store.lastUpdate!.people);
});

test('pictures are asked for separately, and kept when a repo is read again', async () => {
  world.repos.find((r) => r.name === 'x/small')!.picture = 'https://repository-images.githubusercontent.com/1';
  const { store } = await synced('alice');
  assert.ok(store.needsPicture('id:x/small'));
  await store.savePictures(await github.getPictures(['id:x/small', 'id:x/huge']));
  assert.ok(!store.needsPicture('id:x/small') && !store.needsPicture('id:x/huge'));
  await store.saveStars([{ login: 'alice', stars: await github.getStars('alice', 30) }], Date.now());
  const pictures = store.getSignals({ size: 'picks', since: daysAgo(30) }).map((s) => [s.repo.name, s.repo.pictureUrl]);
  assert.match(String(new Map(pictures as [string, string][]).get('x/small')), /repository-images/);
});

test('people from one crowd count less together, in the circle and in the feed', () => {
  const repos = (...names: string[]) => names.map((name) => ({ id: name, name: `${name}/x`, topics: [], language: null }) as never);
  const crowd = ['a', 'b', 'c'];
  const loners = Array.from({ length: 20 }, (_, i) => `l${i}`);
  const interests = interestsOf(new Map([
    ...crowd.map((key) => [key, repos('one', 'two', 'three', key)] as const),
    ...loners.map((key) => [key, repos(`${key}1`, `${key}2`)] as const),
  ]));
  assert.ok(sameCrowd(interests.get('a'), interests.get('b')) > 0.9);
  assert.equal(sameCrowd(interests.get('a'), interests.get('l1')), 0);
  // The crowd is a little more valuable, but only the first of them comes first.
  const people = [...crowd.map((key) => ({ key, value: 1.1 })), { key: 'l1', value: 1 }, { key: 'l2', value: 1 }];
  assert.deepEqual(varied(people, (p) => interests.get(p.key), 5).map((p) => p.key), ['a', 'l1', 'l2', 'b', 'c']);
});

test('scouts can bring in someone no pick follows, if enough of them agree', async () => {
  const scouts = ['s1', 's2', 's3', 's4'];
  Object.assign(world.users, {
    root: { follows: scouts, stars: [['x/small', 2]] },
    maker: { stars: [['x/gemstone', 2], ['x/small', 9]] },
    unproven: { stars: [['x/one', 2]] },
  });
  scouts.forEach((name, i) => (world.users[name] = { follows: i < 2 ? ['maker', 'unproven', 'root'] : ['maker'], stars: [['x/both', 3 + i]] }));
  world.repos.push({ name: 'x/gemstone', stars: 40 });

  const { store, sync } = await synced('root');
  const maker = store.getFriends().find((f) => f.person.login === 'maker')!;
  assert.deepEqual(maker.scouts.map((s) => s.login).sort(), scouts);
  assert.deepEqual(maker.followedBy.map((p) => p.login), ['root']); // the pick it goes back to
  assert.ok(!store.getFriends().some((f) => f.person.login === 'unproven')); // only two follow them

  const feed = buildFeed(store.getSignals({ size: 'large', since: daysAgo(30) }), defaults);
  const gem = feed.items.find((i) => i.repo.name === 'x/gemstone')!;
  assert.deepEqual(sourcesOf(gem), { logins: ['root'], isFar: true });

  fake.control.queries = 0;
  await sync.catchUp();
  assert.equal(fake.control.queries, 0); // and it settles, instead of finding more to do each time
});

test('scouts never outvote your picks', () => {
  const votes = (count: number) => Array.from({ length: count }, () => ({ following: 150 }));
  assert.ok(support(votes(30), true) < support(votes(2)));
  assert.ok(support(votes(3), true) < support(votes(1)));
  assert.ok(support(votes(3), true) > support([{ following: 5000 }])); // but they beat a pick who follows everyone
});

test('who gets read does not depend on the alphabet', async () => {
  const many = Array.from({ length: 60 }, (_, i) => `a${i}`);
  Object.assign(world.users, { fan: { follows: ['zoe', ...many] }, zoe: { stars: [['x/one', 1]] } }, Object.fromEntries(many.map((name) => [name, {}])));
  const store = await newStore();
  await store.setPicks([person('fan')]);
  await new Sync(store, () => {}, () => 'small').start();
  assert.ok(store.getFriends().find((f) => f.person.login === 'zoe')!.person.starsSyncedAt > 0);
});

test('some followers is a good sign, fame is not', () => {
  assert.ok(standing(1000) > standing(10));
  assert.ok(standing(1000) > standing(50_000));
  assert.ok(standing(50_000) > standing(500_000));
});

test('followers are learned while reading someone, not from a page of follows', async () => {
  world.users.dan.followers = 1234;
  const { store } = await synced('alice');
  const friends = Object.fromEntries(store.getFriends().map((f) => [f.person.login, f.person.followers]));
  assert.deepEqual(friends, { bob: 100, dan: 1234, erin: 100 });
});

test('it tells which picks add next to nothing', async () => {
  world.users.quiet = {};
  const { store } = await synced('alice', 'quiet');
  assert.deepEqual(store.getSilentPicks().map((p) => p.login), ['quiet']);
});

test('a saved copy gives the same circle and feed, and leaves out the token', async () => {
  const { store } = await synced('alice', 'bob');
  const text = store.toText(Date.now());
  assert.doesNotMatch(text, /token/i);
  const { meta, people, repos } = JSON.parse(text);
  const db = await openDatabase(`test-${databases++}`);
  await db.save({ meta, people, repos });
  const copy = new Store(db);
  await copy.load();
  const circle = (s: Store) => s.getFriends().map((f) => [f.person.login, f.shared]);
  assert.deepEqual(circle(copy), circle(store));
  assert.deepEqual(names(copy, 'large'), names(store, 'large'));
});
