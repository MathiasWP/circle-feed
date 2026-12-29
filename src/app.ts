// The page: sign-in, the feed, and choosing people.

import { openDatabase } from './db.ts';
import { buildFeed, peopleBehind, type FeedItem } from './feed.ts';
import { getFollowing, GitHubError, lookUpPerson, setToken, type EventKind, type Person } from './github.ts';
import { finishSignIn, forgetToken, getToken, saveToken } from './session.ts';
import { Store } from './store.ts';
import { Sync } from './sync.ts';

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

function ago(date: string | number) {
  let value = Math.max(0, (Date.now() - new Date(date).getTime()) / 60_000);
  if (value < 1) return 'just now';
  const steps: [size: number, unit: string][] = [[60, 'minute'], [24, 'hour'], [30, 'day'], [12, 'month']];
  for (const [size, unit] of steps) {
    if (value < size) return `${plural(Math.floor(value), unit)} ago`;
    value /= size;
  }
  return `${plural(Math.floor(value), 'year')} ago`;
}

function setStatus(text: string, isBad = false) {
  $('status').textContent = text;
  $('status').classList.toggle('bad', isBad);
}

/** What went wrong, in words. An ended sign-in also takes you back to the start page. */
function explain(error: unknown): string {
  if (error instanceof GitHubError && error.kind === 'auth') {
    forgetToken();
    showSignIn(error.message);
  }
  return error instanceof Error ? error.message : String(error);
}

// ---------- Syncing ----------

const store = new Store(await openDatabase());
const sync = new Sync(store, onSyncChange);

let lastStep = '';
let lastFeedUpdate = 0;

/** Shows progress, and refreshes the feed now and then as results come in. */
function onSyncChange() {
  if (!getToken()) return;
  showStatus();
  const { running, step, error } = sync.status;
  if (error) setStatus(explain(error), true);
  if (location.hash === '#people' || !getToken()) return;

  const isEmpty = !items.length;
  if (running && step === lastStep && !isEmpty && Date.now() - lastFeedUpdate < 8000) return;
  lastStep = step;
  lastFeedUpdate = Date.now();
  if (isReading()) hasNews = true;
  else showFeed();
}

// Never move the list while someone is reading it. New results wait until they scroll back up.
let hasNews = false;
const isReading = () => window.scrollY > 200;
window.addEventListener('scroll', () => {
  if (hasNews && !isReading() && !$('feed-view').hidden) showFeed();
}, { passive: true });

function showStatus() {
  const { running, step, done, total, waiting } = sync.status;
  const picks = store.getPicks();
  $<HTMLButtonElement>('sync').disabled = running || !picks.length;
  $('people-link').textContent = picks.length ? `People (${picks.length})` : 'People';
  if (waiting) setStatus('GitHub asked for a short break. Carrying on in about a minute.');
  else if (running) setStatus(total ? `${step}: ${done} of ${total}` : `${step}…`);
  else setStatus(store.lastSync ? `Updated ${ago(store.lastSync)}` : '');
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

/** Every distance the slider offers, nearest first. */
function allReachSteps(): ReachStep[] {
  const { picks, byOverlap } = store.circleSizes();
  const further = byOverlap.map(
    (n, i): ReachStep => ({
      reach: 2,
      overlap: i + 1,
      people: picks + n,
      text: i ? `Your picks, and anyone at least ${i + 1} of them follow` : 'Your picks, and anyone they follow',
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

function updateReach() {
  const steps = reachSteps();
  const current = currentReach();
  const index = steps.findIndex((step) => reachId(step) === reachId(current));
  const last = steps.length - 1;
  const people = plural(current.people, 'person', 'people');
  const slider = $<HTMLInputElement>('reach');
  slider.max = String(last);
  slider.value = String(index);
  slider.parentElement!.hidden = !last; // nothing to choose until we know who they follow
  slider.setAttribute('aria-valuetext', `${current.text}, ${people}`);
  slider.parentElement!.style.setProperty('--fill', String(last ? index / last : 0));
  $('ticks').replaceChildren(...steps.map((_, i) => el('i', { className: i <= index ? 'on' : '' })));
  $('reach-count').textContent = people;
  $('reach-text').textContent = current.text;
}

$('reach').addEventListener('input', () => {
  saved.reach = reachId(reachSteps()[Number($<HTMLInputElement>('reach').value)]);
  updateReach();
});

function setLanguages(languages: string[], selected: string) {
  const select = field('language');
  if (document.activeElement === select) return; // it may be open right now
  const names = selected && !languages.includes(selected) ? [selected, ...languages] : languages;
  select.replaceChildren(new Option('Any', ''), ...names.map((n) => new Option(n, n)));
  select.value = selected;
}

let typing: ReturnType<typeof setTimeout>;
filters.addEventListener('input', (event) => {
  saveFilters();
  clearTimeout(typing);
  typing = setTimeout(showFeed, (event.target as HTMLInputElement).type === 'search' ? 250 : 0);
});
filters.addEventListener('submit', (event) => event.preventDefault());

// ---------- Feed ----------

const KINDS: EventKind[] = ['created', 'release', 'star'];
const VERBS: Record<EventKind, string> = { created: 'created by', release: 'released by', star: 'starred by' };

let items: FeedItem[] = [];
let shown = 0;

function personLink({ login }: { login: string }) {
  return el('a', { href: github(login), target: '_blank', rel: 'noopener' }, login);
}

/** "Created by alice, starred by bob, carol and 3 others, 2 days ago" */
function why(item: FeedItem) {
  const everyone = peopleBehind(item);
  const text = el('span');
  for (const kind of KINDS) {
    const people = everyone.filter((p) => p.kind === kind);
    if (!people.length) continue;
    const tag = kind === 'release' && people[0].detail;
    const verb = tag ? `${tag} ${VERBS[kind]}` : VERBS[kind];
    if (text.childNodes.length) text.append(`, ${verb} `);
    else text.append(tag ? `${verb} ` : `${verb[0].toUpperCase()}${verb.slice(1)} `);

    const named = people.slice(0, 2);
    const others = people.length - named.length;
    named.forEach((person, i) => {
      if (i) text.append(others ? ', ' : ' and ');
      text.append(personLink(person));
    });
    if (others) text.append(` and ${plural(others, 'other')}`);
  }
  text.append(', ', el('span', { className: 'when' }, ago(item.latest)));
  const faces = everyone.slice(0, 3).map((p) => el('img', { src: p.avatarUrl, alt: '', loading: 'lazy' }));
  return el('div', { className: 'why split small' }, text, el('div', { className: 'faces' }, ...faces));
}

function repoRow(item: FeedItem) {
  const { repo } = item;
  const [owner, name] = repo.name.split('/');
  let language = null;
  if (repo.language) {
    const dot = el('i', { className: 'dot' });
    if (repo.languageColor) dot.style.background = repo.languageColor;
    language = el('span', {}, dot, repo.language);
  }
  return el(
    'li',
    {},
    el(
      'div',
      { className: 'split title' },
      el('a', { className: 'repo', href: github(repo.name), target: '_blank', rel: 'noopener' }, `${owner}/`, el('b', {}, name)),
      el('span', { className: 'stars small' }, plural(repo.stars, 'star')),
    ),
    repo.description ? el('p', {}, repo.description) : null,
    el(
      'div',
      { className: 'facts small' },
      language,
      el('span', {}, `Started ${ago(repo.createdAt)}`),
      repo.topics.length ? el('span', { className: 'topics' }, repo.topics.slice(0, 3).join(', ')) : null,
    ),
    why(item),
  );
}

function showFeed() {
  hasNews = false;
  const { reach, overlap } = currentReach();
  const days = Number(field('days').value);
  const signals = store.getSignals({ reach, overlap, since: new Date(Date.now() - days * 24 * HOUR).toISOString() });
  const search = field('search').value;
  const language = field('language').value;
  const maxStars = Number(field('maxStars').value);
  const createdWithinDays = Number(field('createdWithin').value);

  const feed = buildFeed(signals, {
    sort: field('sort').value === 'new' ? 'new' : 'best',
    kinds: KINDS.filter(isChecked),
    search,
    language,
    maxStars,
    createdWithinDays,
    hideStarred: !isChecked('alreadyStarred'),
  });
  items = feed.items;
  shown = 0;
  $('feed').replaceChildren();
  showMore();
  setLanguages(feed.languages, language);

  const active = [search, language, maxStars, createdWithinDays].filter(Boolean).length;
  $('filter-count').textContent = active ? `${active} on` : '';
  showEmpty(active > 0);
}

function showMore() {
  $('feed').append(...items.slice(shown, shown + PAGE_SIZE).map(repoRow));
  shown += PAGE_SIZE;
  $('more').hidden = shown >= items.length;
}
$('more').onclick = showMore;

function showEmpty(isFiltered: boolean) {
  const hasPicks = store.getPicks().length > 0;
  $('empty').hidden = items.length > 0;
  $('feed').hidden = !items.length;
  filters.hidden = !hasPicks;
  if (items.length) return;
  let message: string | Node = 'Nothing in this period. Try a longer one, or reach further out.';
  if (!hasPicks) message = el('a', { className: 'button primary', href: '#people' }, 'Choose people to start');
  else if (sync.status.running) message = 'Repos will show up here in a moment.';
  else if (isFiltered) message = 'No repos match these filters.';
  $('empty').replaceChildren(message);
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
  $('chosen').replaceChildren(
    ...[...chosen.values()].map((person) =>
      el(
        'li',
        {},
        el(
          'button',
          { type: 'button', title: person.problem ?? '', ariaLabel: `Remove ${person.login}`, onclick: () => toggle(person) },
          el('img', { src: person.avatarUrl, alt: '' }),
          person.problem ? `${person.login} (not found)` : person.login,
          el('span', { ariaHidden: 'true' }, '×'),
        ),
      ),
    ),
  );

  const search = key(cleanInput());
  const known = following ?? [];
  $('candidates').replaceChildren(
    ...known
      .filter((p) => key(`${p.login} ${p.name ?? ''}`).includes(search))
      .map((person) => {
        const box = el('input', { type: 'checkbox', checked: chosen.has(key(person.login)), onchange: () => toggle(person) });
        box.dataset.login = person.login;
        const name = person.name ? el('span', { className: 'small' }, person.name) : null;
        const label = el('div', {}, el('b', {}, person.login), name);
        return el('li', {}, el('label', {}, box, el('img', { src: person.avatarUrl, alt: '', loading: 'lazy' }), label));
      }),
  );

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
  try {
    following = (await getFollowing(null, 2000))?.people ?? [];
    $('find-message').textContent = '';
    renderPeople();
  } catch (error) {
    $('find-message').textContent = `Could not load the people you follow. ${explain(error)}`;
  }
}

// ---------- Signing in and out ----------

function showView(view: 'sign-in' | 'people' | 'feed') {
  for (const name of ['sign-in', 'people', 'feed']) $(`${name}-view`).hidden = name !== view;
  $('people-link').hidden = $('sync').hidden = view !== 'feed';
  $('sign-out').hidden = view !== 'people';
  window.scrollTo(0, 0);
}

function showSignIn(message: string | null) {
  following = null; // the next person to sign in may be someone else
  showView('sign-in');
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

const problem = await finishSignIn();
await store.load();
restoreFilters();
window.addEventListener('hashchange', show);
show();
if (problem && !getToken()) showSignIn(problem);
syncIfOld();
