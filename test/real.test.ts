// Checks the ranking on a real circle: six picks, 516 people around them, and 6,000 repos.
// These say what a good feed is, so they should hold whatever the formulas in circle.ts and
// feed.ts look like. If one fails after a change, look at the feed before changing the test.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import 'fake-indexeddb/auto';
import { SIZES, type Size } from '../src/circle.ts';
import { openDatabase } from '../src/db.ts';
import { buildFeed, peopleBehind, sourcesOf, type FeedItem, type FeedOptions } from '../src/feed.ts';
import { setPace, type Repo } from '../src/github.ts';
import { DATA_VERSION, Store, type PersonRecord } from '../src/store.ts';
import { Sync } from '../src/sync.ts';
import { sameCrowd, VARIETY } from '../src/variety.ts';
import { startFakeGitHub, daysAgo, type World } from './fake-github.ts';

type Event = [isCreated: 0 | 1, hoursAgo: number, repo: number];
interface RealCircle {
  picks: number; // the first people are the picks
  myStars: number[];
  people: [following: number | null, follows: number[], followers: number | null, isRead: 0 | 1, events: Event[]][];
  repos: [owner: number, stars: number, language: string | null, starredByMe: 0 | 1][];
}
const real: RealCircle = JSON.parse(readFileSync(new URL('./real-circle.json', import.meta.url), 'utf8'));

const login = (i: number) => (i < real.picks ? `pick${i}` : `person${i}`);
const repoName = (i: number) => (real.repos[i][0] < 0 ? `someone${i}/repo${i}` : `${login(real.repos[i][0])}/repo${i}`);
const picks = Array.from({ length: real.picks }, (_, i) => login(i));

async function loadStore() {
  const now = Date.now();
  const people = real.people.map(([following, follows, followers, isRead, events], i): PersonRecord => ({
    key: login(i), login: login(i), name: null, avatarUrl: '', problem: null,
    following, follows: follows.map(login), followers: followers ?? undefined,
    followingSyncedAt: following === null ? 0 : now, starsSyncedAt: isRead ? now : 0,
    events: events.map(([isCreated, hours, repo]) => ({
      kind: isCreated ? 'created' : 'star', at: daysAgo(hours / 24), detail: null, repoId: repoName(repo),
    })),
  }));
  const repos = real.repos.map(([, stars, language, starredByMe], i): Repo => ({
    id: repoName(i), name: repoName(i), stars, language, starredByMe: Boolean(starredByMe),
    description: null, languageColor: null, topics: [], createdAt: daysAgo(100),
  }));
  const db = await openDatabase('real');
  await db.save({ people, repos, meta: { picks, lastSync: now, version: DATA_VERSION, myStars: { ids: real.myStars.map(repoName), at: now } } });
  const store = new Store(db);
  await store.load();
  return store;
}

const options: FeedOptions = {
  sort: 'best', kinds: ['star', 'created'], language: '', search: '', from: '', maxStars: 0, createdWithinDays: 0, hideStarred: true,
};
const top = (store: Store, size: Size, count = 30) =>
  buildFeed(store.getSignals({ size, since: daysAgo(30) }), options).items.slice(0, count);
const sizes = ['small', 'medium', 'large'] as const;
const countBy = <T>(list: T[], names: (item: T) => Iterable<string>) => {
  const counts = new Map<string, number>();
  for (const item of list) for (const name of new Set(names(item))) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
};
/** Everyone picked who had a part in this repo being here. */
const picksBehind = (item: FeedItem) => [...sourcesOf(item).logins, ...peopleBehind(item).filter((p) => p.isPick).map((p) => p.login)];

let store: Store;
let active: string[];
before(async () => {
  store = await loadStore();
  const silent = store.getSilentPicks().map((p) => p.login);
  assert.equal(silent.length, 1); // one of them follows nobody and stars nothing
  active = picks.filter((pick) => !silent.includes(pick));
});

for (const size of sizes) {
  test(`${size}: the top is recommended by others, not only by who made it`, () => {
    const unproven = top(store, size).filter((item) => item.repo.stars < 3 && peopleBehind(item).every((p) => p.kind === 'created'));
    assert.ok(unproven.length <= 1, `${unproven.length} new repos nobody has starred`);
  });

  test(`${size}: nobody fills the top on their own`, () => {
    const most = Math.max(...countBy(top(store, size, 20), (item) => [item.lead.person.login]).values());
    assert.ok(most <= 4, `one person leads ${most} of the first 20`);
  });

  test(`${size}: every active pick brings in something`, () => {
    const inFeed = countBy(top(store, size), picksBehind);
    const inCircle = countBy(store.getCircle(size), (friend) => friend.followedBy.map((p) => p.login));
    for (const pick of active) {
      assert.ok((inFeed.get(pick) ?? 0) >= 3, `${pick} is behind ${inFeed.get(pick) ?? 0} of the first 30 repos`);
      assert.ok((inCircle.get(pick) ?? 0) >= 2, `${pick} follows ${inCircle.get(pick) ?? 0} people in the circle`);
    }
  });

  test(`${size}: small finds lead, and what everyone talks about is there too`, () => {
    const all = buildFeed(store.getSignals({ size, since: daysAgo(30) }), options).items;
    const items = all.slice(0, 30);
    const stars = items.map((item) => item.repo.stars).sort((a, b) => a - b);
    assert.ok(stars[15] < 500, `half of them have more than ${stars[15]} stars`);
    const talkedAbout = all.reduce((most, item) => (peopleBehind(item).length > peopleBehind(most).length ? item : most));
    assert.ok(items.slice(0, 10).includes(talkedAbout), `starred by ${peopleBehind(talkedAbout).length}, but not in the first 10`);
  });

  test(`${size}: whoever several picks follow comes first`, () => {
    const first = store.getCircle(size).slice(0, 10);
    assert.ok(first.filter((friend) => friend.followedBy.length > 1).length >= 8);
  });
}

test('the top holds many kinds of repos', () => {
  for (const size of sizes) {
    const languages = countBy(top(store, size), (item) => (item.repo.language ? [item.repo.language] : []));
    assert.ok(languages.size >= 9, `${size}: ${languages.size} languages in the first 30`);
    assert.ok(Math.max(...languages.values()) <= 12, `${size}: ${Math.max(...languages.values())} in one language`);
  }
});

test('no crowd of people who are into the same things takes over', async () => {
  /** How many others from their own crowd people have around them, on average. */
  const company = () => {
    const leads = top(store, 'medium').map((item) => item.lead.interests);
    const pairs = leads.flatMap((a, i) => leads.slice(0, i).map((b) => sameCrowd(a, b)));
    return pairs.reduce((sum, p) => sum + p, 0) / leads.length;
  };
  const withVariety = company();
  const before = { ...VARIETY };
  Object.assign(VARIETY, { circle: 0, votes: 0, leads: 0.0001 });
  await store.hide(null); // works everything out again
  const without = company();
  Object.assign(VARIETY, before);
  await store.hide(null);
  assert.ok(withVariety < without * 0.7, `${withVariety.toFixed(2)} with, ${without.toFixed(2)} without`);
});

test('the circle is people who are active and star some of the same things', () => {
  const circle = store.getCircle('medium');
  const recent = circle.filter((f) => f.person.events.some((e) => e.at > daysAgo(30)));
  assert.ok(recent.length > circle.length * 0.8, `${recent.length} of ${circle.length} did something this month`);
  assert.ok(circle.filter((f) => f.shared).length > circle.length * 0.85);
});

test('scouts find people, without crowding out the ones your picks follow', () => {
  const found = (size: Size) => store.getCircle(size).filter((f) => f.scouts.length).length;
  assert.equal(found('small'), 0);
  assert.ok(found('large') >= 3, `${found('large')} found`);
  assert.ok(found('large') < SIZES.large * 0.15, `${found('large')} found`);
});

test('reading this circle from the start is quick, settles, and gives about the same feed', async () => {
  const world: World = { viewer: 'me', users: { me: { follows: picks } }, repos: [] };
  const everyone = Math.max(...real.people.flatMap(([, follows]) => follows), real.people.length - 1) + 1;
  for (let i = 0; i < everyone; i++) {
    const [, follows, followers, , events] = real.people[i] ?? [null, [], null, 0, []];
    world.users[login(i)] = {
      follows: follows.map(login),
      followers: followers ?? undefined,
      stars: events.filter(([isCreated]) => !isCreated).map(([, hours, repo]) => [repoName(repo), hours / 24]),
    };
  }
  const created = new Map(real.people.flatMap(([, , , , events]) => events.filter(([c]) => c).map(([, hours, repo]) => [repo, hours / 24])));
  world.repos = real.repos.map(([, stars, language, starredByMe], i) => ({
    name: repoName(i), stars, language: language ?? undefined, starredByMe: Boolean(starredByMe), createdDaysAgo: created.get(i) ?? 1000,
  }));

  const fake = await startFakeGitHub(world);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => realFetch(String(url).replace('https://api.github.com', fake.url), init);
  after(() => {
    globalThis.fetch = realFetch;
    fake.close();
  });

  setPace(0);
  const fresh = new Store(await openDatabase('fresh'));
  await fresh.setPicks(picks.map((pick) => ({ login: pick, name: null, avatarUrl: '' })));
  const sync = new Sync(fresh, () => {}, () => 'large');
  await sync.start();
  assert.equal(sync.status.error, null);
  // One for each of 400 people, and a few dozen for everything else. An hour allows 5,000.
  assert.ok(fake.control.queries < 550, `${fake.control.queries} requests`);

  fake.control.queries = 0;
  await sync.catchUp();
  assert.equal(fake.control.queries, 0);

  const saved = new Set(top(store, 'large').map((item) => item.repo.name));
  const same = top(fresh, 'large').filter((item) => saved.has(item.repo.name)).length;
  assert.ok(same >= 20, `${same} of 30 the same`);
});
