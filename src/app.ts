// The page: sign-in, the feed, and choosing people.

import { READ_FACTOR, SIZES, type Size } from './circle.ts';
import { openDatabase } from './db.ts';
import { buildFeed, peopleBehind, sourcesOf, type FeedItem, type FeedPerson } from './feed.ts';
import { getFollowing, getPictures, GitHubError, lookUpPerson, setToken, type EventKind, type Person, type Repo } from './github.ts';
import { finishSignIn, forgetToken, getToken, saveToken } from './session.ts';
import { Store, type Friend } from './store.ts';
import { Sync } from './sync.ts';

const HOUR = 60 * 60 * 1000;
const PAGE_SIZE = 40;

// ---------- Helpers ----------

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const github = (path: string) => `https://github.com/${path}`;

/** el('a', { href }, 'text', otherElement). Text is always set as text, never as HTML. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string | null)[]
) {
  const node = document.createElement(tag);
  Object.assign<HTMLElement, object>(node, props);
  node.append(...children.filter((c) => c !== null));
  return node;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

const AGES: [size: number, unit: string, short: string][] = [
  [60, 'minute', 'm'], [24, 'hour', 'h'], [30, 'day', 'd'], [12, 'month', 'mo'], [Infinity, 'year', 'y'],
];

/** How long since: { long: '3 days', short: '3d' }, or null for less than a minute. */
function age(date: string | number) {
  let value = Math.max(0, (Date.now() - new Date(date).getTime()) / 60_000);
  if (value < 1) return null;
  for (const [size, unit, short] of AGES) {
    if (value < size) return { long: plural(Math.floor(value), unit), short: `${Math.floor(value)}${short}` };
    value /= size;
  }
  return null;
}
const ago = (date: string | number) => (age(date) ? `${age(date)!.long} ago` : 'just now');

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

/** Small drawings, as paths on a 16 by 16 grid. */
function icon(path: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  return svg;
}
const STAR = 'm8 1.8 1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z';
const CROSS = 'm3.5 3.5 9 9m0-9-9 9';

/** Everyday news goes under the title. Problems get their own box, with room to explain. */
function setStatus(text: string, isBad = false) {
  $('status').textContent = isBad ? '' : text;
  $('notice').textContent = isBad ? text : '';
  $('notice').hidden = !isBad;
}

/** The line under the header fills up as an update goes along. */
function showProgress(progress: number | null) {
  $('progress').classList.toggle('on', progress !== null);
  if (progress !== null) $('progress').style.scale = `${Math.max(0.03, progress)} 1`;
}

/** Grey shapes where content is about to appear. */
const placeholders = (count: number) =>
  Array.from({ length: count }, () =>
    el('li', { className: 'placeholder', ariaHidden: 'true' }, ...Array.from({ length: 4 }, () => el('i'))),
  );

/** What went wrong, in words. An ended sign-in also takes you back to the start page. */
function explain(error: unknown): string {
  if (error instanceof GitHubError && error.kind === 'auth') {
    forgetToken();
    showSignIn(error.message);
  }
  return error instanceof Error ? error.message : String(error);
}

// ---------- Syncing ----------

if (location.search.includes('code=')) {
  setStatus('Signing you in…');
  showProgress(0);
}
const store = new Store(
  await openDatabase().catch((error) => {
    setStatus('This browser does not let Circle Feed save anything. Private browsing can cause that.', true);
    throw error;
  }),
);
const sync = new Sync(store, onSyncChange, currentSize, () => isChecked('release'));

let wasQuiet = false;

/** Shows progress, and refreshes the feed now and then as results come in. */
function onSyncChange() {
  if (!getToken()) return;
  showStatus();
  const { running, quiet, error } = sync.status;
  if (error) setStatus(explain(error), true);
  if (location.hash === '#people' || !getToken()) return;

  // With little to read, show repos as they come in. Otherwise the list changes when the circle
  // has been read, and once more if scouts found something.
  const isReady = quiet && !wasQuiet;
  wasQuiet = running && quiet;
  if (running && items.length >= 10 && !isReady) return;
  if (isReading()) announceNews();
  else showFeed();
}

// The list never moves while someone is reading it. A button offers the new results instead.
const isReading = () => window.scrollY > 320;

function announceNews() {
  const known = new Set(items.map((item) => item.repo.id));
  found = findFeed().items.map((item) => item.repo.id).filter((id) => !known.has(id));
  $('news').textContent = `Show ${plural(found.length, 'new repo')}`;
  $('news').hidden = !found.length;
}

// New repos can rank anywhere, so after tapping the button they come first, under their own
// heading. They stay there until you change what the feed shows.
let found: string[] = [];
let onTop = new Set<string>();

$('news').onclick = () => {
  onTop = new Set(found);
  showFeed();
  const isFar = window.scrollY > 4000 || matchMedia('(prefers-reduced-motion: reduce)').matches;
  $('feed').scrollIntoView({ block: 'start', behavior: isFar ? 'auto' : 'smooth' });
};

/** "40 sec left", in steps large enough that it doesn't flicker. */
function timeLeft(seconds: number) {
  if (seconds < 8) return 'Almost done';
  if (seconds < 55) return `${Math.ceil(seconds / 10) * 10} sec left`;
  return `${Math.ceil(seconds / 60 - 0.1)} min left`;
}

function showStatus() {
  const { running, quiet, waiting, progress, secondsLeft, checked } = sync.status;
  const isBusy = running && !quiet;
  const picks = store.getPicks();
  const button = $<HTMLButtonElement>('sync');
  button.disabled = isBusy || !picks.length;
  button.classList.toggle('busy', isBusy);
  $('people-link').ariaLabel = `People, ${picks.length} picked`;
  $('people-link').replaceChildren(
    ...(picks.length ? [faces(picks.slice(0, 3)), String(picks.length)] : ['Choose people']),
  );
  showProgress(running ? progress : null);
  $('progress').classList.toggle('quiet', quiet);

  if (waiting) setStatus('GitHub asked for a short break');
  else if (running) setStatus(secondsLeft === null ? (quiet ? 'Catching up' : 'Updating') : timeLeft(secondsLeft));
  else if (sync.status.step && !checked) setStatus('Up to date');
  else setStatus(store.lastSync ? (age(store.lastSync) ? `Updated ${age(store.lastSync)!.short} ago` : 'Up to date') : '');
  // Working out the circle takes a moment, so not for every person read.
  const moment = running ? `${sync.status.step} ${quiet} ${waiting}` : '';
  if (running && moment === lastMoment) return;
  lastMoment = moment;
  showCircle();
  explainOrder();
}
let lastMoment = '';

/** The line above the list: how it is sorted, or what is going on while it grows. */
function explainOrder() {
  const { running, quiet, step, waiting } = sync.status;
  const from = field('from').value;
  let text = from ? `What ${from} brings in, directly or through people they follow.` : ORDERS[field('sort').value];
  if (waiting) text = 'GitHub asked for a short break. This carries on by itself in about a minute.';
  else if (running && !quiet) {
    // More people are read than fit, so say why the numbers differ.
    const room = SIZES[currentSize()];
    const candidates = Math.min(room * READ_FACTOR, store.getFriends().length);
    if (step === 'Reading your circle' && candidates > room) text = `Reading ${candidates} people to find the best ${room} for your circle.`;
    else if (step === 'Reading your circle') text = 'Reading what your circle starred.';
    else text = 'Finding the people your picks follow.';
    if (items.length >= 10) text += ' New repos show up when this is done.';
  }
  const all = el('button', { type: 'button', className: 'inline', onclick: () => showOnlyFrom('') }, 'Show all');
  $('order').replaceChildren(text, ...(from ? [' ', all] : []));
}

/** Background updates stay out of the way, unless there is nothing to read yet. */
function catchUp(quiet = items.length > 0) {
  if (getToken() && store.getPicks().length) void sync.catchUp(quiet);
}

$('sync').onclick = () => void sync.start();
setInterval(() => catchUp(), HOUR);

// Phones cut the connection when the screen locks or you switch app. If that stopped an update,
// carry on when you're back. Otherwise coming back changes nothing.
function resume() {
  const { error, running } = sync.status;
  const wasCutOff = error instanceof GitHubError && error.kind === 'network';
  if (document.visibilityState === 'visible' && wasCutOff && !running) catchUp();
}
document.addEventListener('visibilitychange', resume);
window.addEventListener('online', resume);

// ---------- Filters ----------

const filters = $<HTMLFormElement>('filters');
const field = (name: string) => filters.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
const isChecked = (name: string) => (field(name) as HTMLInputElement).checked;
const fieldNames = ['size', 'from', 'sort', 'days', 'search', 'language', 'maxStars', 'createdWithin', 'star', 'created', 'release', 'alreadyStarred', 'pictures'];

const saved: Record<string, string | boolean> = (() => {
  try {
    return JSON.parse(localStorage.getItem('filters') ?? '{}');
  } catch {
    return {};
  }
})();

function restoreFilters() {
  if (saved.language) setLanguages([], String(saved.language));
  setPickOptions(new Map());
  for (const name of fieldNames) {
    const input = field(name);
    if (!(name in saved)) continue;
    if (input.type === 'checkbox') (input as HTMLInputElement).checked = Boolean(saved[name]);
    else input.value = String(saved[name]);
  }
}

function saveFilters() {
  for (const name of fieldNames) saved[name] = field(name).type === 'checkbox' ? isChecked(name) : field(name).value;
  localStorage.setItem('filters', JSON.stringify(saved));
}

// ---------- Your circle ----------

function currentSize(): Size {
  const { value } = field('size');
  return value in SIZES ? (value as Size) : 'medium';
}

/** Who the feed is made of right now, and how many. */
function showCircle() {
  const picks = store.getPicks();
  const circle = store.getCircle(currentSize());
  const people = [...picks, ...circle.map((f) => f.person)];
  const shown = people.slice(0, 9);
  const key = shown.map((p) => p.login).join();
  if ($('circle-faces').dataset.key !== key) {
    $('circle-faces').dataset.key = key;
    $('circle-faces').replaceChildren(faces(shown));
  }
  $('circle-count').textContent = plural(people.length, 'person', 'people');
}

/** "Followed by alice and 2 more picks", or by people in your circle if no pick does. */
function reasonFor({ followedBy, scouts }: Friend) {
  if (scouts.length) return `Followed by ${scouts.length} people in your circle, like ${scouts[0].login}`;
  const [first, ...rest] = followedBy;
  if (!rest.length) return `Followed by ${first.login}`;
  return `Followed by ${first.login} and ${rest.length === 1 ? rest[0].login : `${rest.length} more picks`}`;
}

function showFriends() {
  const circle = store.getCircle(currentSize());
  $('friends').replaceChildren(
    ...circle.map((friend) => {
      const { person } = friend;
      const row = el(
        'li',
        {},
        el('img', { src: person.avatarUrl, alt: '', loading: 'lazy' }),
        el('div', {}, personLink(person), el('p', {}, reasonFor(friend)), friend.shared ? el('p', {}, `${plural(friend.shared, 'star')} in common`) : null),
        el('button', { type: 'button', ariaLabel: `Add ${person.login} to your picks`, onclick: () => void promote(friend) }, 'Pick'),
        el('button', { type: 'button', className: 'plain', ariaLabel: `Hide ${person.login}`, title: 'Hide', onclick: () => void hide(person.login) }, icon(CROSS)),
      );
      return row;
    }),
  );
  if (!circle.length) $('friends').replaceChildren(el('li', { className: 'none' }, 'Only your picks are in the feed. Choose a bigger circle to see who joins.'));
  const last = store.lastUpdate;
  const count = (n: number) => n.toLocaleString('en');
  $('usage').textContent = last
    ? `The last update read ${plural(last.people, 'person', 'people')} in ${plural(last.seconds, 'second')}. It used ${count(last.requests)} of the ${count(last.limit)} requests GitHub gives you for free every hour, and ${count(last.remaining)} are left.`
    : '';
  $('unhide').hidden = !store.hiddenCount;
  $('unhide').textContent = `Bring back ${store.hiddenCount} hidden`;
}

/** Redraws after someone joined, left or came back. */
function circleChanged() {
  showFriends();
  showStatus();
  showFeed();
}

async function promote({ person }: Friend) {
  await store.setPicks([...store.getPicks(), person]);
  circleChanged();
  void sync.start();
}

async function hide(login: string | null) {
  await store.hide(login);
  circleChanged();
  catchUp();
}

const circleSheet = $<HTMLDialogElement>('circle-sheet');
$('open-circle').onclick = () => {
  showFriends();
  circleSheet.showModal();
};
$('close-circle').onclick = () => circleSheet.close();
$('unhide').onclick = () => void hide(null);
$('save-data').onclick = () => {
  const url = URL.createObjectURL(new Blob([store.toText(Date.now())], { type: 'application/json' }));
  el('a', { href: url, download: 'circle-feed.json' }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000); // Safari asks first, and needs it until then
};
circleSheet.onclick = (event) => {
  if (event.target === circleSheet) circleSheet.close(); // tapped outside
};

function setLanguages(languages: string[], selected: string) {
  const select = field('language');
  if (document.activeElement === select) return; // it may be open right now
  const names = selected && !languages.includes(selected) ? [selected, ...languages] : languages;
  select.replaceChildren(new Option('Any', ''), ...names.map((n) => new Option(n, n)));
  select.value = selected;
}

const FILTER_FIELDS = ['from', 'search', 'language', 'maxStars', 'createdWithin'];
const activeFilters = () => FILTER_FIELDS.filter((name) => !['', '0'].includes(field(name).value)).length;

function clearFilters() {
  onTop.clear();
  (document.activeElement as HTMLElement | null)?.blur();
  for (const name of FILTER_FIELDS) field(name).value = ['maxStars', 'createdWithin'].includes(name) ? '0' : '';
  saveFilters();
  showFeed();
}
$('clear-filters').onclick = clearFilters;

/** The picks to choose from, with how many repos each one led to. */
function setPickOptions(counts: Map<string, number>) {
  const select = field('from') as HTMLSelectElement;
  if (document.activeElement === select) return; // it may be open right now
  const { value } = select;
  const label = (login: string) => (counts.has(login) ? `${login} (${counts.get(login)!.toLocaleString('en')})` : login);
  select.replaceChildren(new Option('Any pick', ''), ...store.getPicks().map(({ login }) => new Option(label(login), login)));
  select.value = value;
  if (select.selectedIndex < 0) select.value = ''; // no longer one of your picks
}

/** Shows only what one pick brings in, or everything again. */
function showOnlyFrom(login: string) {
  onTop.clear();
  field('from').value = login;
  saveFilters();
  showFeed();
  window.scrollTo(0, 0);
}

let typing: ReturnType<typeof setTimeout>;
filters.addEventListener('input', (event) => {
  onTop.clear();
  saveFilters();
  clearTimeout(typing);
  // A bigger circle, or releases, may need people to be read who haven't been yet.
  if (['size', 'release'].includes((event.target as HTMLInputElement).name)) {
    showCircle();
    typing = setTimeout(() => {
      showFeed();
      catchUp(false);
    });
    return;
  }
  typing = setTimeout(showFeed, (event.target as HTMLInputElement).type === 'search' ? 200 : 0);
});
filters.addEventListener('submit', (event) => {
  event.preventDefault();
  sheet.close(); // the Done key on a phone's keyboard
});

const sheet = $<HTMLDialogElement>('sheet');
$('open-filters').onclick = () => sheet.showModal();
$('close-filters').onclick = () => sheet.close();
sheet.onclick = (event) => {
  if (event.target === sheet) sheet.close(); // tapped outside
};

// ---------- Feed ----------

const KINDS: EventKind[] = ['created', 'release', 'star'];
const VERBS: Record<EventKind, string> = { created: 'created by', release: 'released by', star: 'starred by' };

let items: FeedItem[] = [];
let shown = 0;

/** GitHub sends emoji as codes like :rocket:, which read badly as text. */
const withoutEmojiCodes = (text: string) => text.replace(/:[a-z\d_+-]+:/g, '').replace(/\s+/g, ' ').trim();

const faces = (people: { avatarUrl: string }[]) =>
  el('div', { className: 'faces' }, ...people.map((p) => el('img', { src: p.avatarUrl, alt: '', loading: 'lazy' })));

function personLink({ login }: { login: string }) {
  return el('a', { href: github(login), target: '_blank', rel: 'noopener' }, login);
}

/** Joins parts as in "a, b and c". */
const joined = (parts: (Node | string)[]) =>
  parts.flatMap((part, i) => (i === 0 ? [part] : [i === parts.length - 1 ? ' and ' : ', ', part]));

/** Your picks by name, and a count of the people around them. */
function whoDid(people: FeedPerson[]) {
  const picks = people.filter((p) => p.isPick);
  const others = people.length - picks.length;
  if (!picks.length && others === 1) return [personLink(people[0])];

  const parts: (Node | string)[] = picks.slice(0, 2).map(personLink);
  const more = people.length - parts.length;
  if (more) parts.push(picks.length ? `${more} more` : `${more} people in your circle`);
  return joined(parts);
}

/** "Created by alice, starred by bob, carol and 3 more" */
function why(people: FeedPerson[]) {
  const text = el('p');
  for (const kind of KINDS) {
    const some = people.filter((p) => p.kind === kind);
    if (!some.length) continue;
    const tag = kind === 'release' && some[0].detail;
    const verb = tag ? `${tag} ${VERBS[kind]}` : VERBS[kind];
    if (text.childNodes.length) text.append(`, ${verb} `);
    else text.append(tag ? `${verb} ` : `${verb[0].toUpperCase()}${verb.slice(1)} `);
    text.append(...whoDid(some));
  }
  return text;
}

/** "Followed by antfu and huntabyte". Tapping a name shows everything that pick brings in. */
function through(item: FeedItem) {
  const { logins, isFar } = sourcesOf(item);
  if (!logins.length) return null;
  const parts: (Node | string)[] = logins
    .slice(0, 2)
    .map((login) => el('button', { type: 'button', className: 'inline', title: `Show what ${login} brings in`, onclick: () => showOnlyFrom(login) }, login));
  if (logins.length > 2) parts.push('others');
  return el('p', {}, isFar ? 'Found through ' : 'Followed by ', ...joined(parts));
}

/** The website's address, if it is a real one and not GitHub itself. */
function websiteOf(repo: Repo): URL | null {
  if (!repo.websiteUrl) return null;
  const text = /^https?:/i.test(repo.websiteUrl) ? repo.websiteUrl : `https://${repo.websiteUrl}`;
  const url = URL.canParse(text) ? new URL(text) : null;
  return url && url.hostname.includes('.') && url.hostname !== 'github.com' ? url : null;
}

/** What to know before opening it: language, age, where to try it, and whether it is still alive. */
function facts(repo: Repo) {
  const parts: HTMLElement[] = [];
  if (repo.language) {
    const dot = el('i', { className: 'dot' });
    if (repo.languageColor) dot.style.background = repo.languageColor;
    parts.push(el('span', {}, dot, repo.language));
  }

  const quietFor = repo.pushedAt ? Date.now() - Date.parse(repo.pushedAt) : 0;
  if (repo.isArchived) parts.push(el('span', {}, 'Archived'));
  else if (quietFor > 180 * 24 * HOUR) parts.push(el('span', {}, `Quiet for ${age(repo.pushedAt!)!.long}`));
  else parts.push(el('span', { title: `Created ${ago(repo.createdAt)}` }, age(repo.createdAt) ? `${age(repo.createdAt)!.long} old` : 'Brand new'));

  const website = websiteOf(repo);
  if (website) {
    const name = website.hostname.replace(/^www\./, '');
    parts.push(el('a', { href: website.href, target: '_blank', rel: 'noopener nofollow' }, name));
  }
  return el('div', { className: 'facts' }, ...parts);
}

const rows = new Map<string, { version: string; row: HTMLElement }>();

/** The row for a repo, reused while nothing about it has changed. */
function rowFor(item: FeedItem) {
  const { stars, pictureUrl, websiteUrl } = item.repo;
  const { logins, isFar } = sourcesOf(item);
  const version = [item.latest, item.signals.length, stars, pictureUrl, websiteUrl, isFar, ...logins].join();
  const known = rows.get(item.repo.id);
  if (known?.version === version) {
    known.row.classList.remove('fresh'); // only fade in the first time
    return known.row;
  }
  const row = repoRow(item);
  rows.set(item.repo.id, { version, row });
  return row;
}

function showTime(time: HTMLTimeElement) {
  time.textContent = age(time.dateTime)?.short ?? 'now';
}

// Times keep counting while the page is open.
setInterval(() => {
  if (document.hidden || !getToken()) return;
  document.querySelectorAll('time').forEach(showTime);
  if (!sync.status.running && !sync.status.error) showStatus();
}, 60_000);

/** A picture that quietly leaves if it can't be shown. */
function picture(className: string, src: string) {
  const image = el('img', { className, src, alt: '', loading: 'lazy' });
  image.onerror = () => image.remove();
  return image;
}

function repoRow(item: FeedItem) {
  const { repo } = item;
  const people = peopleBehind(item);
  const [owner, name] = repo.name.split('/');
  const description = withoutEmojiCodes(repo.description ?? '');

  const link = el('a', { className: 'repo', href: github(repo.name), target: '_blank', rel: 'noopener' }, `${owner}/`, el('b', {}, name));
  const time = el('time', { dateTime: item.latest, title: new Date(item.latest).toLocaleString() });
  showTime(time);

  return el(
    'li',
    { className: 'item fresh' },
    el(
      'div',
      { className: 'head' },
      link,
      el('span', { className: 'stars', title: plural(repo.stars, 'star') }, icon(STAR), compact.format(repo.stars).toLowerCase()),
    ),
    description ? el('p', { className: 'description' }, description) : null,
    repo.pictureUrl ? picture('picture', repo.pictureUrl) : null,
    facts(repo),
    repo.topics.length ? el('div', { className: 'tags' }, ...repo.topics.map((topic) => el('span', {}, topic))) : null,
    el('div', { className: 'who' }, faces(people.slice(0, 3)), el('div', {}, why(people), through(item)), time),
  );
}

/** Headings for a feed sorted by time. */
function dayOf(date: string) {
  const today = new Date().setHours(0, 0, 0, 0);
  const days = Math.round((today - new Date(date).setHours(0, 0, 0, 0)) / (24 * HOUR));
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return new Date(date).toLocaleDateString('en', { weekday: 'long' });
  if (days < 14) return 'Last week';
  if (days < 31) return 'Earlier this month';
  return new Date(date).toLocaleDateString('en', { month: 'long', year: 'numeric' });
}

/** Which heading a place in the list belongs under, if any. */
function headingAt(index: number): string | null {
  const item = items[index];
  if (!item) return null;
  if (onTop.has(item.repo.id)) return 'New';
  if (field('sort').value === 'new') return dayOf(item.latest);
  return onTop.has(items[0].repo.id) ? 'Everything else' : null;
}

/** Rows for a stretch of the list, with a heading wherever a new part starts. */
function rowsFor(from: number, to: number): HTMLElement[] {
  return items.slice(from, to).flatMap((item, i) => {
    const heading = headingAt(from + i);
    const isNew = heading && heading !== headingAt(from + i - 1);
    return isNew ? [el('li', { className: 'heading' }, heading), rowFor(item)] : [rowFor(item)];
  });
}

const ORDERS: Record<string, string> = {
  best: 'What your circle likes most lately. Lesser-known repos get a boost.',
  new: 'Everything your circle starred or made, in the order it happened.',
};

function findFeed() {
  const days = Number(field('days').value);
  const signals = store.getSignals({ size: currentSize(), since: new Date(Date.now() - days * 24 * HOUR).toISOString() });
  return buildFeed(signals, {
    sort: field('sort').value === 'new' ? 'new' : 'best',
    kinds: KINDS.filter(isChecked),
    search: field('search').value,
    from: field('from').value,
    language: field('language').value,
    maxStars: Number(field('maxStars').value),
    createdWithinDays: Number(field('createdWithin').value),
    hideStarred: !isChecked('alreadyStarred'),
  });
}

function showFeed() {
  const feed = findFeed();
  const isOnTop = (item: FeedItem) => onTop.has(item.repo.id);
  items = [...feed.items.filter(isOnTop), ...feed.items.filter((item) => !isOnTop(item))];
  shown = Math.min(PAGE_SIZE, items.length);
  $('news').hidden = true;
  $('feed').classList.toggle('no-pictures', !isChecked('pictures'));

  const wanted = rowsFor(0, shown);
  const list = $('feed');
  const isSame = wanted.length === list.children.length && wanted.every((row, i) => row.isSameNode(list.children[i]) || (row.className === 'heading' && row.isEqualNode(list.children[i])));
  if (!isSame) list.replaceChildren(...wanted);
  offerMore();
  explainOrder();
  setLanguages(feed.languages, field('language').value);
  setPickOptions(feed.sources);

  const active = activeFilters();
  $('filter-count').textContent = String(active);
  $('filter-count').hidden = !active;
  $('open-filters').ariaLabel = active ? `Filters, ${active} on` : 'Filters';
  $('close-filters').textContent = items.length ? `Show ${plural(items.length, 'repo')}` : 'No repos match';
  $('clear-filters').hidden = !active;
  if (!items.length) showEmpty(active > 0);
  $('empty').hidden = items.length > 0 || sync.status.running;
  filters.hidden = !store.getPicks().length;
}

// Asked for as repos are about to be shown, since most of a long feed never is.
let isFetchingPictures = false;
async function fetchPictures() {
  if (isFetchingPictures || !isChecked('pictures')) return;
  const soon = items.slice(0, shown + PAGE_SIZE).map((item) => item.repo.id);
  const missing = soon.filter((id) => store.needsPicture(id)).slice(0, 80);
  if (!missing.length) return;
  isFetchingPictures = true;
  try {
    await store.savePictures(await getPictures(missing));
    const latest = new Map(findFeed().items.map((item) => [item.repo.id, item]));
    for (const id of missing) {
      const old = rows.get(id)?.row;
      const item = latest.get(id);
      if (!old?.isConnected || !item?.repo.pictureUrl) continue;
      items[items.findIndex((i) => i.repo.id === id)] = item;
      const row = rowFor(item);
      row.classList.remove('fresh');
      old.replaceWith(row);
    }
  } catch {
    return; // nice to have, so try again another time
  } finally {
    isFetchingPictures = false;
  }
  void fetchPictures();
}

function offerMore() {
  if (!sync.status.running || sync.status.quiet) void fetchPictures();

  const more = $('more');
  more.hidden = shown >= items.length;
  // Look again, in case the end of the list is still on screen.
  nearEnd.unobserve(more);
  if (!more.hidden) nearEnd.observe(more);
}

function showMore() {
  $('feed').append(...rowsFor(shown, shown + PAGE_SIZE));
  shown += PAGE_SIZE;
  offerMore();
}
$('more').onclick = showMore;

/** Adds more repos before you reach the end. The button is there if this can't run. */
const nearEnd = new IntersectionObserver(([entry]) => entry.isIntersecting && showMore(), { rootMargin: '800px' });

function showEmpty(isFiltered: boolean) {
  if (sync.status.running) {
    if (!$('feed').children.length) $('feed').replaceChildren(...placeholders(5));
    return;
  }
  let message: (string | Node)[] = ['Nothing in this period. Try a longer one, or a bigger circle.'];
  if (!store.getPicks().length) message = [el('a', { className: 'button primary', href: '#people' }, 'Choose people to start')];
  else if (isFiltered) {
    message = [el('p', {}, 'No repos match these filters.'), el('button', { type: 'button', onclick: clearFilters }, 'Clear filters')];
  }
  $('empty').replaceChildren(...message);
}

// ---------- Choosing people ----------

let chosen = new Map<string, Person & { problem?: string | null }>(); // by lowercase login
let following: Person[] | null = null;

const key = (login: string) => login.toLowerCase();
const cleanInput = () => $<HTMLInputElement>('find-input').value.trim().replace(/^@/, '');

function toggle(person: Person) {
  if (!chosen.delete(key(person.login))) chosen.set(key(person.login), person);
  renderPeople();
}

function renderPeople() {
  const shownBefore = new Set([...$('chosen').children].map((li) => (li as HTMLElement).dataset.login));
  $('chosen').replaceChildren(
    ...[...chosen.values()].map((person) => {
      const item = el(
        'li',
        { className: shownBefore.has(person.login) ? '' : 'fresh' },
        el(
          'button',
          { type: 'button', title: person.problem ?? '', ariaLabel: `Remove ${person.login}`, onclick: () => toggle(person) },
          el('img', { src: person.avatarUrl, alt: '' }),
          el('span', {}, person.problem ? 'Not found' : person.login),
          icon(CROSS),
        ),
      );
      item.dataset.login = person.login;
      return item;
    }),
    // Empty places to fill, which also keep the page from jumping as you pick.
    ...Array.from({ length: Math.max(0, 5 - chosen.size) }, () => el('li', { className: 'slot', ariaHidden: 'true' }, el('i'))),
  );

  const silent = store.getSilentPicks().filter((p) => chosen.has(p.key)).map((p) => p.login);
  $('silent').textContent = silent.length
    ? `You'll see little from ${new Intl.ListFormat('en').format(silent)}: no stars in the last year, and nobody they follow.`
    : '';

  const search = key(cleanInput());
  const known = following ?? [];
  $('candidates').replaceChildren(
    ...known
      .filter((p) => key(`${p.login} ${p.name ?? ''}`).includes(search))
      .map((person) => {
        const box = el('input', { type: 'checkbox', checked: chosen.has(key(person.login)), onchange: () => toggle(person) });
        box.dataset.login = person.login;
        const name = person.name ? el('span', {}, person.name) : null;
        const label = el('div', {}, el('b', {}, person.login), name);
        return el('li', {}, el('label', {}, el('img', { src: person.avatarUrl, alt: '', loading: 'lazy' }), label, box));
      }),
  );

  $('save').textContent = chosen.size ? `Save ${plural(chosen.size, 'pick')}` : 'Save';
  $('add').hidden = !search || chosen.has(search) || known.some((p) => key(p.login) === search);
  $('add').ariaLabel = `Add ${cleanInput()}`;
}

$('candidates').addEventListener('change', (event) => {
  // The list was redrawn, so put keyboard focus back on the same person.
  const { login } = (event.target as HTMLElement).dataset;
  document.querySelector<HTMLElement>(`#candidates [data-login="${CSS.escape(login ?? '')}"]`)?.focus();
});

$('find-input').oninput = () => {
  $('find-message').textContent = '';
  renderPeople();
};

$('find').onsubmit = async (event) => {
  event.preventDefault();
  if ($('add').hidden) return;
  const login = cleanInput();
  const add = $<HTMLButtonElement>('add');
  add.disabled = true;
  try {
    const person = await lookUpPerson(login);
    if (!person) {
      $('find-message').textContent = `No GitHub user called ${login}. Organizations can't be added, only people.`;
      return;
    }
    chosen.set(key(person.login), person);
    $<HTMLInputElement>('find-input').value = '';
    $('find-message').textContent = `Added ${person.login}, who follows ${plural(person.following, 'person', 'people')}.`;
    renderPeople();
  } catch (error) {
    $('find-message').textContent = explain(error);
  } finally {
    add.disabled = false;
  }
};

$('save').onclick = async () => {
  try {
    await store.setPicks([...chosen.values()]);
    // Browsers may clear a site's data after a while. This asks them to keep the picks.
    void navigator.storage?.persist?.().catch(() => {});
    void sync.start();
    location.hash = '';
  } catch (error) {
    $('find-message').textContent = explain(error);
  }
};

async function openPeople() {
  chosen = new Map(store.getPicks().map((p) => [p.key, p]));
  $<HTMLInputElement>('find-input').value = '';
  $('find-message').textContent = following ? '' : 'Loading the people you follow…';
  renderPeople();
  if (following) return;
  $('candidates').replaceChildren(...placeholders(6));
  try {
    following = (await getFollowing(null, 2000))?.people ?? [];
    $('find-message').textContent = '';
    renderPeople();
  } catch (error) {
    $('candidates').replaceChildren();
    $('find-message').textContent = `Could not load the people you follow. ${explain(error)}`;
  }
}

// ---------- Signing in and out ----------

function showView(view: 'sign-in' | 'people' | 'feed') {
  for (const name of ['sign-in', 'people', 'feed']) $(`${name}-view`).hidden = name !== view;
  $('people-link').hidden = $('sync').hidden = view !== 'feed';
  $('sign-out').hidden = view !== 'people';
  $('news').hidden = true;
  window.scrollTo(0, 0);
}

function showSignIn(message: string | null) {
  following = null; // the next person to sign in may be someone else
  showView('sign-in');
  showProgress(null);
  setStatus(message ?? '', Boolean(message));
}

$('token-form').onsubmit = (event) => {
  event.preventDefault();
  const input = $<HTMLInputElement>('token');
  saveToken(input.value.trim());
  input.value = '';
  show();
  catchUp();
};

$('sign-out').onclick = async () => {
  if (!confirm('Sign out? Your picks and feed will be removed from this browser.')) return;
  localStorage.clear();
  await store.clear().catch(() => {});
  location.replace('/'); // a fresh page, so nothing is left in memory
};

// ---------- Keyboard ----------

/** Moves between repos. Enter opens the one in focus, as for any link. */
function step(by: number) {
  const links = [...document.querySelectorAll<HTMLElement>('.repo')];
  const now = links.indexOf(document.activeElement as HTMLElement);
  const next = links[now < 0 ? 0 : Math.min(links.length - 1, Math.max(0, now + by))];
  next?.focus({ preventScroll: true });
  next?.closest('li')?.scrollIntoView({ block: 'nearest' });
}

document.addEventListener('keydown', (event) => {
  const isTyping = (event.target as HTMLElement).matches('input:not([type=radio], [type=checkbox], [type=range]), select');
  if (isTyping || event.metaKey || event.ctrlKey || event.altKey) return;
  if ($('feed-view').hidden || sheet.open || circleSheet.open) return;
  if (event.key === 'j') step(1);
  else if (event.key === 'k') step(-1);
  else if (event.key === 'r') $('sync').click();
  else if (event.key === '/') {
    event.preventDefault();
    sheet.showModal();
    field('search').focus();
  }
});

// ---------- Start ----------

function show() {
  const token = getToken();
  if (!token) return showSignIn(null);
  setToken(token);
  const view = location.hash === '#people' ? 'people' : 'feed';
  showView(view);
  showStatus();
  if (view === 'people') void openPeople();
  else showFeed();
}

document.addEventListener('touchstart', () => {}, { passive: true }); // lets iPhones show pressed states
const problem = await finishSignIn();
await store.load();
restoreFilters();
window.addEventListener('hashchange', () => {
  if (document.startViewTransition) document.startViewTransition(show);
  else show();
});
show();
if (problem && !getToken()) showSignIn(problem);
catchUp();
