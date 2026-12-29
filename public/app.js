const $ = (id) => document.getElementById(id);
const filters = $('filters');
const github = (path) => `https://github.com/${path}`;

let status = null;
let shown = 0;

// ---------- Helpers ----------

/** el('a', { href }, 'text', otherElement). Text is always set as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

async function api(path, options = {}) {
  const response = await fetch(`/api/${path}`, {
    ...options,
    headers: options.body ? { 'content-type': 'application/json' } : {},
  }).catch(() => {
    throw new Error('The app is not running. Start it again with npm start.');
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

function ago(date) {
  const minutes = Math.max(0, (Date.now() - new Date(date)) / 60_000);
  const steps = [[60, 'minute'], [24, 'hour'], [30, 'day'], [12, 'month'], [Infinity, 'year']];
  let value = minutes;
  if (value < 1) return 'just now';
  for (const [size, unit] of steps) {
    if (value < size) return `${plural(Math.floor(value), unit)} ago`;
    value /= size;
  }
}

function setStatus(text, isBad = false) {
  $('status').textContent = text;
  $('status').classList.toggle('bad', isBad);
}

// ---------- Status and syncing ----------

let polling = false;

async function refreshStatus() {
  status = await api('status');
  const { sync, picks, lastSync } = status;
  $('sync').disabled = sync.running || !picks.length;
  $('people-link').textContent = picks.length ? `People (${picks.length})` : 'People';

  if (sync.running) setStatus(sync.total ? `${sync.step}: ${sync.done} of ${sync.total}` : `${sync.step}…`);
  else if (sync.error) setStatus(sync.error, true);
  else setStatus(lastSync ? `Updated ${ago(lastSync)}` : '');

  updateReach();
  if (sync.running && !polling) poll();
}

/** Follows a running sync, refreshing the feed as results come in. */
async function poll() {
  polling = true;
  try {
    let lastStep = status.sync.step;
    let rounds = 0;
    while (status.sync.running) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await refreshStatus();
      const isReading = shown > 40 || window.scrollY > 200;
      if (location.hash !== '#people' && !isReading && (status.sync.step !== lastStep || ++rounds % 8 === 0)) {
        await loadFeed();
      }
      lastStep = status.sync.step;
    }
    if (location.hash !== '#people' && window.scrollY <= 200) await loadFeed();
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    polling = false;
  }
}

$('sync').onclick = async () => {
  try {
    await api('sync', { method: 'POST', body: '{}' });
    await refreshStatus();
  } catch (error) {
    setStatus(error.message, true);
  }
};

// ---------- Feed ----------

const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem('filters')) ?? {};
  } catch {
    return {};
  }
})();

function restoreFilters() {
  for (const field of filters.elements) {
    if (!(field.name in saved)) continue;
    if (field.type === 'checkbox') field.checked = saved[field.name];
    else field.value = saved[field.name];
  }
  if (saved.language) setLanguages([], saved.language);
}

function saveFilters() {
  for (const field of filters.elements) {
    if (field.name) saved[field.name] = field.type === 'checkbox' ? field.checked : field.value;
  }
  localStorage.setItem('filters', JSON.stringify(saved));
}

/** Every distance the slider offers, nearest first. */
function allReachSteps() {
  const { picks, byOverlap } = status.circle;
  const further = byOverlap.map((n, i) => ({
    value: `2:${i + 1}`,
    people: picks + n,
    text: i ? `Your picks, and anyone at least ${i + 1} of them follow` : 'Your picks, and anyone they follow',
  }));
  return [{ value: '1', people: picks, text: 'Your picks only' }, ...further.reverse()];
}

/** The same, without steps that would not add anyone. */
function reachSteps() {
  return allReachSteps().filter((step, i, all) => !i || step.people > all[i - 1].people);
}

function currentReach() {
  const steps = reachSteps();
  const wanted = allReachSteps().find((step) => step.value === (saved.reach ?? '2:2'));
  return steps.find((step) => step.people === wanted?.people) ?? steps.at(-1);
}

function updateReach() {
  const steps = reachSteps();
  const current = currentReach();
  const index = steps.findIndex((step) => step.value === current.value);
  const last = steps.length - 1;
  const slider = $('reach');
  slider.max = last;
  slider.value = index;
  slider.disabled = !last;
  slider.setAttribute('aria-valuetext', `${current.text}, ${plural(current.people, 'person', 'people')}`);
  slider.parentElement.style.setProperty('--fill', last ? index / last : 0);
  $('ticks').replaceChildren(...steps.map((_, i) => el('i', { className: i <= index ? 'on' : '' })));
  $('reach-count').textContent = plural(current.people, 'person', 'people');
  $('reach-text').textContent = current.text;
}

$('reach').addEventListener('input', () => {
  saved.reach = reachSteps()[$('reach').value].value;
  updateReach();
});

function setLanguages(languages, selected) {
  if (document.activeElement === filters.elements.language) return;
  const names = selected && !languages.includes(selected) ? [selected, ...languages] : languages;
  filters.elements.language.replaceChildren(new Option('Any', ''), ...names.map((n) => new Option(n, n)));
  filters.elements.language.value = selected;
}

function feedQuery() {
  const f = filters.elements;
  const [reach, overlap = '1'] = currentReach().value.split(':');
  return {
    reach,
    overlap,
    sort: f.sort.value,
    days: f.days.value,
    search: f.search.value,
    language: f.language.value,
    maxStars: f.maxStars.value,
    createdWithin: f.createdWithin.value,
    kinds: ['star', 'created', 'release'].filter((kind) => f[kind].checked).join(',') || 'none',
    hideStarred: f.alreadyStarred.checked ? '0' : '1',
  };
}

const VERBS = { created: 'created by', release: 'released by', star: 'starred by' };

function personLink(person) {
  return el('a', { href: github(person.login), target: '_blank', rel: 'noopener' }, person.login);
}

/** "Created by alice, starred by bob, carol and 3 others, 2 days ago" */
function why(item) {
  const text = el('span');
  for (const kind of ['created', 'release', 'star']) {
    const people = item.people.filter((p) => p.kind === kind);
    if (!people.length) continue;
    const tag = kind === 'release' && people[0].detail;
    const verb = tag ? `${tag} released by` : VERBS[kind];
    text.append(text.childNodes.length ? `, ${verb} ` : tag ? `${verb} ` : `${verb[0].toUpperCase()}${verb.slice(1)} `);
    const named = people.slice(0, 2);
    const others = people.length - named.length;
    named.forEach((person, i) => {
      if (i) text.append(others ? ', ' : ' and ');
      text.append(personLink(person));
    });
    if (others) text.append(` and ${plural(others, 'other')}`);
  }
  text.append(', ', el('span', { className: 'when' }, ago(item.latest)));
  const faces = item.people
    .slice(0, 3)
    .map((p) => el('img', { src: p.avatarUrl, alt: '', loading: 'lazy' }));
  return el('div', { className: 'why split small' }, text, el('div', { className: 'faces' }, ...faces));
}

function repoRow(item) {
  const [owner, name] = item.name.split('/');
  let language = null;
  if (item.language) {
    const dot = el('i', { className: 'dot' });
    if (item.languageColor) dot.style.background = item.languageColor;
    language = el('span', {}, dot, item.language);
  }
  return el(
    'li',
    {},
    el(
      'div',
      { className: 'split title' },
      el('a', { className: 'repo', href: github(item.name), target: '_blank', rel: 'noopener' }, `${owner}/`, el('b', {}, name)),
      el('span', { className: 'stars small' }, plural(item.stars, 'star')),
    ),
    item.description ? el('p', {}, item.description) : null,
    el(
      'div',
      { className: 'facts small' },
      language,
      el('span', {}, `Started ${ago(item.createdAt)}`),
      item.topics.length ? el('span', { className: 'topics' }, item.topics.slice(0, 3).join(', ')) : null,
    ),
    why(item),
  );
}

let latestRequest = 0;

async function loadFeed(offset = 0) {
  const request = ++latestRequest;
  try {
    const query = feedQuery();
    const feed = await api(`feed?${new URLSearchParams({ ...query, offset })}`);
    if (request !== latestRequest) return; // a newer choice was made meanwhile

    const rows = feed.items.map(repoRow);
    if (offset) $('feed').append(...rows);
    else $('feed').replaceChildren(...rows);
    shown = offset + rows.length;
    $('more').hidden = shown >= feed.total;
    setLanguages(feed.languages, query.language);

    const active = [query.search, query.language, +query.maxStars, +query.createdWithin].filter(Boolean).length;
    $('filter-count').textContent = active ? `${active} on` : '';
    showEmpty(feed.total === 0, active > 0);
  } catch (error) {
    setStatus(error.message, true);
  }
}

function showEmpty(isEmpty, isFiltered) {
  $('empty').hidden = !isEmpty;
  $('feed').hidden = isEmpty;
  filters.hidden = !status.picks.length;
  if (!isEmpty) return;
  let message = 'Nothing in this period. Try a longer one, or reach further out.';
  if (!status.picks.length) message = el('a', { className: 'button primary', href: '#people' }, 'Choose people to start');
  else if (status.sync.running) message = 'Repos will show up here in a moment.';
  else if (isFiltered) message = 'No repos match these filters.';
  $('empty').replaceChildren(message);
}

let typing;
filters.addEventListener('input', (event) => {
  saveFilters();
  clearTimeout(typing);
  typing = setTimeout(loadFeed, event.target.type === 'search' ? 250 : 0);
});
filters.addEventListener('submit', (event) => event.preventDefault());
$('more').onclick = () => loadFeed(shown);

// ---------- Choosing people ----------

let chosen = new Map(); // lowercase login -> person
let following = [];

const key = (login) => login.toLowerCase();
const cleanInput = () => $('find-input').value.trim().replace(/^@/, '');

function toggle(person) {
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
  const matches = following.filter((p) => key(`${p.login} ${p.name ?? ''}`).includes(search));
  $('candidates').replaceChildren(
    ...matches.map((person) => {
      const box = el('input', { type: 'checkbox', checked: chosen.has(key(person.login)), onchange: () => toggle(person) });
      box.dataset.login = person.login;
      return el(
        'li',
        {},
        el('label', {}, box, el('img', { src: person.avatarUrl, alt: '', loading: 'lazy' }), el('div', {}, el('b', {}, person.login), person.name ? el('span', { className: 'small' }, person.name) : null)),
      );
    }),
  );

  const isKnown = chosen.has(search) || following.some((p) => key(p.login) === search);
  $('add').hidden = !search || isKnown;
  $('add').ariaLabel = `Add ${cleanInput()}`;
}

$('candidates').addEventListener('change', (event) => {
  // The list was redrawn, so put keyboard focus back on the same person.
  document.querySelector(`#candidates [data-login="${CSS.escape(event.target.dataset.login)}"]`)?.focus();
});

$('find-input').oninput = () => {
  $('find-message').textContent = '';
  renderPeople();
};

$('find').onsubmit = async (event) => {
  event.preventDefault();
  if ($('add').hidden) return;
  const login = cleanInput();
  $('add').disabled = true;
  try {
    const person = await api(`person?${new URLSearchParams({ login })}`);
    if (person.notFound) {
      $('find-message').textContent = `No GitHub user called ${login}. Organizations can't be added, only people.`;
      return;
    }
    chosen.set(key(person.login), person);
    $('find-input').value = '';
    $('find-message').textContent = `Added ${person.login}, who follows ${plural(person.following, 'person', 'people')}.`;
    renderPeople();
  } catch (error) {
    $('find-message').textContent = error.message;
  } finally {
    $('add').disabled = false;
  }
};

$('save').onclick = async () => {
  $('save').disabled = true;
  try {
    await api('picks', { method: 'PUT', body: JSON.stringify([...chosen.values()]) });
    location.hash = '';
  } catch (error) {
    $('find-message').textContent = error.message;
  } finally {
    $('save').disabled = false;
  }
};

async function openPeople() {
  chosen = new Map(status.picks.map((p) => [key(p.login), p]));
  $('find-input').value = '';
  $('find-message').textContent = following.length ? '' : 'Loading the people you follow…';
  renderPeople();
  try {
    following = await api('following');
    $('find-message').textContent = '';
    renderPeople();
  } catch (error) {
    $('find-message').textContent = `Could not load the people you follow. ${error.message}`;
  }
}

// ---------- Views ----------

async function show() {
  try {
    await refreshStatus();
  } catch (error) {
    return setStatus(error.message, true);
  }
  const view = !status.hasToken ? 'setup' : location.hash === '#people' ? 'people' : 'feed';
  for (const name of ['setup', 'people', 'feed']) $(`${name}-view`).hidden = name !== view;
  $('people-link').hidden = $('sync').hidden = view !== 'feed';
  window.scrollTo(0, 0);
  if (view === 'people') await openPeople();
  if (view === 'feed') await loadFeed();
}

restoreFilters();
window.addEventListener('hashchange', show);
show();
