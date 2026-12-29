// The page: sign-in, the feed, and choosing people.

import { openDatabase } from './db.ts';
import { buildFeed, peopleBehind, type FeedItem, type FeedPerson } from './feed.ts';
import { getFollowing, GitHubError, lookUpPerson, setToken, type EventKind, type Person } from './github.ts';
import { Rail } from './rail.ts';
import { finishSignIn, forgetToken, getToken, saveToken } from './session.ts';
import { Store } from './store.ts';
import { Sync } from './sync.ts';
import { toggleTheme } from './theme.ts';

const HOUR = 60 * 60 * 1000;
const AUTO_SYNC_HOURS = 12;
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

/** "1.2k" or "4h", with the unit in a quieter tone. */
function quantity(text: string) {
  const [, number, unit] = text.match(/^([\d.,]+)(.*)$/) ?? ['', text, ''];
  return el('span', { className: 'num' }, number, unit ? el('i', {}, unit.toLowerCase()) : null);
}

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
const sync = new Sync(store, onSyncChange);

let lastFeedUpdate = 0;

/** Shows progress, and refreshes the feed now and then as results come in. */
function onSyncChange() {
  if (!getToken()) return;
  showStatus();
  const { running, error } = sync.status;
  if (error) setStatus(explain(error), true);
  if (location.hash === '#people' || !getToken()) return;

  // Often at first, then every few seconds so the list stays calm.
  const pause = items.length < 10 ? 0 : 6000;
  if (running && Date.now() - lastFeedUpdate < pause) return;
  lastFeedUpdate = Date.now();
  if (isReading()) announceNews();
  else showFeed();
}

// The list never moves while someone is reading it. A button offers the new results instead.
const isReading = () => window.scrollY > 320;

function announceNews() {
  const known = new Set(items.map((item) => item.repo.id));
  const count = findFeed().items.filter((item) => !known.has(item.repo.id)).length;
  $('news').textContent = `Show ${plural(count, 'new repo')}`;
  $('news').hidden = !count;
}

$('news').onclick = () => {
  showFeed();
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  window.scrollTo({ top: 0, behavior: calm ? 'auto' : 'smooth' });
};

function showStatus() {
  const { running, step, done, total, waiting, progress, checked } = sync.status;
  const picks = store.getPicks();
  const button = $<HTMLButtonElement>('sync');
  button.disabled = running || !picks.length;
  button.classList.toggle('busy', running);
  $('people-link').ariaLabel = `People, ${picks.length} picked`;
  $('people-link').replaceChildren(
    ...(picks.length ? [faces(picks.slice(0, 3)), quantity(String(picks.length))] : ['Choose people']),
  );
  showProgress(running ? progress : null);

  if (waiting) setStatus('GitHub asked for a short break');
  else if (running && progress > 0.25) setStatus(`${done.toLocaleString('en')} of ${total.toLocaleString('en')} people`);
  else if (running) setStatus(step);
  else if (sync.status.step && !checked) setStatus('Up to date');
  else setStatus(store.lastSync ? (age(store.lastSync) ? `Updated ${age(store.lastSync)!.short} ago` : 'Up to date') : '');
  updateReach();
}

function syncIfOld() {
  const isOld = Date.now() - store.lastSync > AUTO_SYNC_HOURS * HOUR;
  if (getToken() && isOld && store.getPicks().length) void sync.start();
}

$('sync').onclick = () => void sync.start();
setInterval(syncIfOld, HOUR);

// Phones cut the connection when the screen locks or you switch app. Carry on when you're back.
function resume() {
  if (document.visibilityState !== 'visible' || !getToken()) return;
  const { error } = sync.status;
  if (error instanceof GitHubError && error.kind === 'network') void sync.start();
  else syncIfOld();
}
document.addEventListener('visibilitychange', resume);
window.addEventListener('online', resume);

// ---------- Filters ----------

const filters = $<HTMLFormElement>('filters');
const field = (name: string) => filters.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
const isChecked = (name: string) => (field(name) as HTMLInputElement).checked;
const fieldNames = ['sort', 'days', 'search', 'language', 'maxStars', 'createdWithin', 'star', 'created', 'release', 'alreadyStarred'];

const saved: Record<string, string | boolean> & { reach?: string } = (() => {
  try {
    return JSON.parse(localStorage.getItem('filters') ?? '{}');
  } catch {
    return {};
  }
})();

function restoreFilters() {
  if (saved.language) setLanguages([], String(saved.language));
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

interface ReachStep {
  reach: 1 | 2;
  overlap: number;
  people: number;
  text: string;
}

/** Every distance the circle offers, nearest first. */
function allReachSteps(): ReachStep[] {
  const { picks, byOverlap } = store.circleSizes();
  const further = byOverlap.map(
    (n, i): ReachStep => ({
      reach: 2,
      overlap: i + 1,
      people: picks + n,
      text: i ? `Followed by ${i + 1} or more picks` : 'Followed by any pick',
    }),
  );
  return [{ reach: 1, overlap: 0, people: picks, text: 'Your picks only' }, ...further.reverse()];
}

/** The same, without steps that would not add anyone. */
function reachSteps() {
  return allReachSteps().filter((step, i, all) => !i || step.people > all[i - 1].people);
}

const reachId = (step: ReachStep) => `${step.reach}:${step.overlap}`;

function currentReach(): ReachStep {
  const steps = reachSteps();
  const wanted = allReachSteps().find((step) => reachId(step) === (saved.reach ?? '2:2'));
  return steps.find((step) => step.people === wanted?.people) ?? steps.at(-1)!;
}

const rail = new Rail($('rail'), (index) => {
  saved.reach = reachId(reachSteps()[index]);
  describeReach();
  clearTimeout(typing);
  typing = setTimeout(() => {
    saveFilters();
    showFeed();
  }, 80); // let the line move first
});

function describeReach() {
  const { people, text } = currentReach();
  $('reach-count').replaceChildren(quantity(people.toLocaleString('en')), people === 1 ? ' person' : ' people');
  $('reach-text').textContent = text;
}

function updateReach() {
  const steps = reachSteps();
  const current = currentReach();
  describeReach();
  rail.update(
    store.peopleByDistance(steps.map((step) => step.overlap), 5),
    steps.findIndex((step) => reachId(step) === reachId(current)),
    `${current.text}, ${plural(current.people, 'person', 'people')}`,
  );
}

function setLanguages(languages: string[], selected: string) {
  const select = field('language');
  if (document.activeElement === select) return; // it may be open right now
  const names = selected && !languages.includes(selected) ? [selected, ...languages] : languages;
  select.replaceChildren(new Option('Any', ''), ...names.map((n) => new Option(n, n)));
  select.value = selected;
}

const FILTER_FIELDS = ['search', 'language', 'maxStars', 'createdWithin'];
const activeFilters = () => FILTER_FIELDS.filter((name) => !['', '0'].includes(field(name).value)).length;

function clearFilters() {
  (document.activeElement as HTMLElement | null)?.blur();
  for (const name of FILTER_FIELDS) field(name).value = field(name) instanceof HTMLSelectElement && name !== 'language' ? '0' : '';
  saveFilters();
  showFeed();
}
$('clear-filters').onclick = clearFilters;

let typing: ReturnType<typeof setTimeout>;
filters.addEventListener('input', (event) => {
  saveFilters();
  clearTimeout(typing);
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

/** "Created by alice, starred by bob, carol and 3 others" */
function why(people: FeedPerson[]) {
  const text = el('p');
  for (const kind of KINDS) {
    const some = people.filter((p) => p.kind === kind);
    if (!some.length) continue;
    const tag = kind === 'release' && some[0].detail;
    const verb = tag ? `${tag} ${VERBS[kind]}` : VERBS[kind];
    if (text.childNodes.length) text.append(`, ${verb} `);
    else text.append(tag ? `${verb} ` : `${verb[0].toUpperCase()}${verb.slice(1)} `);

    const named = some.slice(0, 2);
    const others = some.length - named.length;
    named.forEach((person, i) => {
      if (i) text.append(others ? ', ' : ' and ');
      text.append(personLink(person));
    });
    if (others) text.append(` and ${plural(others, 'other')}`);
  }
  return text;
}

const rows = new Map<string, { version: string; row: HTMLElement }>();

/** The row for a repo, reused while nothing about it has changed. */
function rowFor(item: FeedItem) {
  const version = [item.latest, item.signals.length, item.repo.stars].join();
  const known = rows.get(item.repo.id);
  if (known?.version === version) {
    known.row.classList.remove('fresh'); // only fade in the first time
    return known.row;
  }
  const row = repoRow(item);
  rows.set(item.repo.id, { version, row });
  return row;
}

/** "4h", in green while it is less than a day old. */
function showTime(time: HTMLTimeElement) {
  time.replaceChildren(quantity(age(time.dateTime)?.short ?? 'now'));
  time.classList.toggle('fresh', Date.now() - Date.parse(time.dateTime) < 24 * HOUR);
}

// Times keep counting while the page is open.
setInterval(() => {
  if (document.hidden || !getToken()) return;
  document.querySelectorAll('time').forEach(showTime);
  if (!sync.status.running && !sync.status.error) showStatus();
}, 60_000);

function repoRow(item: FeedItem) {
  const { repo } = item;
  const people = peopleBehind(item);
  const [owner, name] = repo.name.split('/');
  const description = withoutEmojiCodes(repo.description ?? '');
  const old = age(repo.createdAt);

  const link = el('a', { className: 'repo', href: github(repo.name), target: '_blank', rel: 'noopener' }, `${owner}/`, el('b', {}, name));
  const time = el('time', { dateTime: item.latest, title: new Date(item.latest).toLocaleString() });
  showTime(time);
  const language = el('i', { className: 'dot' });
  if (repo.languageColor) language.style.background = repo.languageColor;

  return el(
    'li',
    { className: 'item fresh' },
    el('div', { className: 'title' }, link, el('span', { title: plural(repo.stars, 'star') }, icon(STAR), quantity(compact.format(repo.stars)))),
    description ? el('p', { className: 'description' }, description) : null,
    el(
      'div',
      { className: 'facts' },
      repo.language ? el('span', {}, language, repo.language) : null,
      el('span', { title: `Created ${ago(repo.createdAt)}` }, old ? `${old.long} old` : 'Brand new'),
      repo.topics.length ? el('span', { className: 'topics' }, repo.topics.slice(0, 3).join(', ')) : null,
    ),
    el('div', { className: 'who' }, faces(people.slice(0, 3)), why(people), time),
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

/** Rows for a stretch of the list, with a heading wherever a new day starts. */
function rowsFor(from: number, to: number): HTMLElement[] {
  if (field('sort').value !== 'new') return items.slice(from, to).map(rowFor);
  return items.slice(from, to).flatMap((item, i) => {
    const day = dayOf(item.latest);
    const before = items[from + i - 1];
    const isNewDay = !before || dayOf(before.latest) !== day;
    return isNewDay ? [el('li', { className: 'day' }, day), rowFor(item)] : [rowFor(item)];
  });
}

function findFeed() {
  const { reach, overlap } = currentReach();
  const days = Number(field('days').value);
  const signals = store.getSignals({ reach, overlap, since: new Date(Date.now() - days * 24 * HOUR).toISOString() });
  return buildFeed(signals, {
    sort: field('sort').value === 'new' ? 'new' : 'best',
    kinds: KINDS.filter(isChecked),
    search: field('search').value,
    language: field('language').value,
    maxStars: Number(field('maxStars').value),
    createdWithinDays: Number(field('createdWithin').value),
    hideStarred: !isChecked('alreadyStarred'),
  });
}

function showFeed() {
  const feed = findFeed();
  items = feed.items;
  shown = Math.min(PAGE_SIZE, items.length);
  $('news').hidden = true;

  const wanted = rowsFor(0, shown);
  const list = $('feed');
  const isSame = wanted.length === list.children.length && wanted.every((row, i) => row.isSameNode(list.children[i]) || (row.className === 'day' && row.isEqualNode(list.children[i])));
  if (!isSame) list.replaceChildren(...wanted);
  offerMore();
  setLanguages(feed.languages, field('language').value);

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

function offerMore() {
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
  let message: (string | Node)[] = ['Nothing in this period. Try a longer one, or reach further out.'];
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

/** Lets the parts of a page arrive one after another, once, when it opens. */
function settle(view: string) {
  const page = $(`${view}-view`);
  const parts = page.querySelectorAll<HTMLElement>(':scope > :not(form, ol), .reach, .controls, .item');
  parts.forEach((part, i) => part.style.setProperty('--i', String(Math.min(i, 12))));
  page.classList.add('settling');
  setTimeout(() => page.classList.remove('settling'), 1200);
}

function showSignIn(message: string | null) {
  following = null; // the next person to sign in may be someone else
  showView('sign-in');
  showProgress(null);
  settle('sign-in');
  setStatus(message ?? '', Boolean(message));
}

$('token-form').onsubmit = (event) => {
  event.preventDefault();
  const input = $<HTMLInputElement>('token');
  saveToken(input.value.trim());
  input.value = '';
  show();
  syncIfOld();
};

$('sign-out').onclick = async () => {
  if (!confirm('Sign out? Your picks and feed will be removed from this browser.')) return;
  localStorage.clear();
  await store.clear().catch(() => {});
  location.replace('/'); // a fresh page, so nothing is left in memory
};

// ---------- Theme and keyboard ----------

$('theme').onclick = (event) => {
  const box = $('theme').getBoundingClientRect();
  void toggleTheme(event.clientX || box.x + box.width / 2, event.clientY || box.y + box.height / 2);
};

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
  if (event.key === 'd') return $('theme').click();
  if ($('feed-view').hidden || sheet.open) return;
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
  settle(view);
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
syncIfOld();
