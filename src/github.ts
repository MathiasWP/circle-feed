// Everything that talks to GitHub, straight from the visitor's browser.
//
// It uses both of GitHub's APIs. What someone starred comes from the REST API, which answers
// quickly, one person at a time. The rest comes from GraphQL, which can ask about many people or
// repos at once, but takes GitHub over a second per person when it includes their stars.

import { LANGUAGE_COLORS } from './languages.ts';

const API = 'https://api.github.com';
const RESERVE = 200; // stop before the hourly allowance is completely gone

export interface Person {
  login: string;
  name: string | null;
  avatarUrl: string;
  followers?: number; // only known once their activity has been read
}

export interface Repo {
  id: string;
  name: string; // owner/repo
  description: string | null;
  stars: number;
  language: string | null;
  languageColor: string | null;
  topics: string[];
  createdAt: string;
  starredByMe: boolean;
  // Added later, so repos saved by older versions lack these until they are read again.
  pictureUrl?: string | null; // only when the owner chose one
  websiteUrl?: string | null;
  pushedAt?: string | null;
  isArchived?: boolean;
}

export type EventKind = 'star' | 'created' | 'release';

export interface RepoEvent {
  kind: EventKind;
  at: string;
  detail: string | null; // the tag, for releases
  repo: Repo;
}

/** The latest stars of one person. */
export interface Stars {
  login: string;
  events: RepoEvent[];
  oldest: string | null; // when the last one in here was starred
  count: number;
}

/** What one person made, and how many follow them. */
export interface Made {
  login: string;
  followers: number;
  events: RepoEvent[];
}

export interface Pictures {
  id: string;
  pictureUrl: string | null;
}

/** An error whose message is written for the person using the app. */
export class GitHubError extends Error {
  kind: 'auth' | 'rate' | 'too-big' | 'network' | 'other';
  until: number | null; // for limits: when it is worth trying again
  constructor(kind: GitHubError['kind'], message: string, until: number | null = null) {
    super(message);
    this.kind = kind;
    this.until = until;
  }
}

interface GraphQLResponse {
  data?: any;
  errors?: { type?: string; message: string }[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/*
  Pace. GitHub allows 5,000 requests an hour to each API, and also limits every minute:
  - REST: 900 requests. A browser sends two for each one here, since it asks for permission
    first, so one every 0.14 seconds stays just below.
  - GraphQL: 60 seconds of computing time, which it suggests estimating from response times.
*/
let restGap = 140;
const GRAPHQL_SECONDS_PER_MINUTE = 50;

type Api = 'rest' | 'graphql';
let gap = restGap;
let nextRest = 0;
let recent: { at: number; seconds: number }[] = [];
let inFlight = 0;
let pausedUntil = 0; // GitHub asked everyone to wait
let spent: Record<Api, { remaining: number; resetAt: number }>;
const nothingSpent = () => ({ rest: { remaining: Infinity, resetAt: 0 }, graphql: { remaining: Infinity, resetAt: 0 } });
spent = nothingSpent();

async function waitForTurn(api: Api) {
  if (api === 'rest') {
    const turn = Math.max(Date.now(), nextRest);
    nextRest = turn + gap;
    if (turn > Date.now()) await sleep(turn - Date.now());
    while (Date.now() < pausedUntil) await sleep(pausedUntil - Date.now());
    return;
  }
  for (;;) {
    const now = Date.now();
    recent = recent.filter((r) => now - r.at < 60_000);
    const average = recent.length ? recent.reduce((sum, r) => sum + r.seconds, 0) / recent.length : 1;
    const busy = recent.reduce((sum, r) => sum + r.seconds, 0) + inFlight * average;
    if (now >= pausedUntil && (busy < GRAPHQL_SECONDS_PER_MINUTE || !inFlight)) return;
    await sleep(Math.max(200, Math.min(2000, pausedUntil - now)));
  }
}

export interface Usage {
  requests: number; // to the REST API, which is where nearly all of them go
  limit: number;
  remaining: number;
  /** How the requests went, to find out what is slow. */
  timing: Record<string, { count: number; seconds: number; slowest: number; failed: number }>;
}
const nothingUsed = (): Usage => ({ requests: 0, limit: 5000, remaining: 5000, timing: {} });
let usage = nothingUsed();

/** What was used since the last time this was called. */
export function takeUsage(): Usage {
  const taken = usage;
  usage = { ...taken, requests: 0, timing: {} };
  return taken;
}

function note(what: string, seconds: number, failed: boolean) {
  const t = (usage.timing[what] ??= { count: 0, seconds: 0, slowest: 0, failed: 0 });
  t.count++;
  t.seconds = Math.round((t.seconds + seconds) * 100) / 100;
  t.slowest = Math.max(t.slowest, Math.round(seconds * 100) / 100);
  if (failed) t.failed++;
}

let token = '';
let onWait: (seconds: number) => void = () => {};

/** Calls back with how long GitHub asks to pause, and with 0 when that is over. */
export function setWaitListener(listener: typeof onWait) {
  onWait = listener;
}

export function setToken(value: string) {
  token = value.trim();
  spent = nothingSpent(); // someone else may have signed in
  gap = restGap;
}

/** Milliseconds between REST requests. Only tests, which don't ask the real GitHub, change it. */
export function setPace(ms: number) {
  restGap = gap = ms;
}

const timeOf = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const usedUp = (resetAt: number) =>
  new GitHubError('rate', `Paused: the hourly GitHub limit is nearly used up. It resets at ${timeOf(resetAt)}.`, resetAt);

interface Call {
  what: string; // for the timing
  api: Api;
  url: string;
  init?: RequestInit;
  tries?: number;
}

/** Sends one request when it is its turn, and deals with everything that isn't an answer. */
async function send({ what, api, url, init = {}, tries = 2 }: Call): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    // Checked before asking, so nothing that was already paid for is lost.
    const { remaining, resetAt } = spent[api];
    if (remaining < RESERVE && Date.now() < resetAt) throw usedUp(resetAt);

    await waitForTurn(api);
    const started = Date.now();
    if (api === 'graphql') inFlight++;
    let response: Response | null = null;
    try {
      response = await fetch(url, {
        ...init,
        headers: { ...init.headers, authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000), // GitHub itself gives up after about 10 seconds
      });
    } catch {
      // Dealt with below.
    }
    const seconds = (Date.now() - started) / 1000;
    note(what, seconds, !response?.ok);
    if (api === 'graphql') {
      inFlight--;
      recent.push({ at: Date.now(), seconds });
    }

    if (!response) {
      if (attempt >= tries) throw new GitHubError('network', 'Could not reach GitHub. Check your connection and try again.');
      await sleep(1000);
      continue;
    }

    const left = response.headers.get('x-ratelimit-remaining');
    const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000;
    if (left !== null && reset) spent[api] = { remaining: Number(left), resetAt: reset };
    if (api === 'rest') {
      usage.requests++;
      if (left !== null) usage.remaining = Number(left);
      usage.limit = Number(response.headers.get('x-ratelimit-limit')) || usage.limit;
    }

    if (response.status === 401) throw new GitHubError('auth', 'GitHub no longer accepts this sign-in. Sign in again.');

    if (response.status === 403 || response.status === 429) {
      if (left === '0' && reset) throw usedUp(reset);
      const wait = Number(response.headers.get('retry-after') ?? 60);
      if (wait > 120 || attempt >= 3) {
        throw new GitHubError('rate', 'GitHub is limiting requests right now. Try again in a while.', Date.now() + 30 * 60_000);
      }
      gap = Math.min(1000, gap * 1.5); // it was too fast, so take it slower from here
      pausedUntil = Math.max(pausedUntil, Date.now() + wait * 1000);
      onWait((pausedUntil - Date.now()) / 1000);
      await sleep(pausedUntil - Date.now());
      onWait(0);
      continue;
    }
    return response;
  }
}

/** Asks the REST API. Null when it isn't there, like someone who left GitHub. */
async function get(what: string, path: string): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    const response = await send({ what, api: 'rest', url: API + path, init: { headers: { accept: 'application/vnd.github.star+json' } } });
    if (response.ok) return response.json();
    if (response.status === 404 || response.status === 451) return null;
    if (response.status >= 500 && attempt < 2) continue;
    if (response.status >= 500) throw new GitHubError('too-big', 'GitHub could not answer this request.');
    throw new GitHubError('other', `GitHub answered with status ${response.status}.`);
  }
}

/** Asks the GraphQL API. */
async function request(what: string, query: string, variables: Record<string, unknown> = {}, tries = 2): Promise<any> {
  const response = await send({
    what,
    api: 'graphql',
    url: `${API}/graphql`,
    init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) },
    tries,
  });

  // GitHub answers a query that took too long with one of these.
  if (response.status === 502 || response.status === 504) throw new GitHubError('too-big', 'GitHub timed out on this request.');
  if (!response.ok) throw new GitHubError('other', `GitHub answered with status ${response.status}.`);

  const body = (await response.json()) as GraphQLResponse;
  const errors = body.errors ?? [];
  if (errors.some((e) => e.type === 'RATE_LIMITED' || e.type === 'RATE_LIMIT')) {
    throw new GitHubError('rate', 'The hourly GitHub limit is used up. Try again in up to an hour.', Date.now() + 60 * 60_000);
  }
  if (errors.some((e) => e.type === 'RESOURCE_LIMITS_EXCEEDED')) {
    throw new GitHubError('too-big', 'GitHub said this request was too large.');
  }
  // Unknown or blocked users come back as null plus an error, which callers handle.
  if (!body.data) throw new GitHubError('other', errors[0]?.message ?? 'GitHub sent an empty answer.');
  const rate = body.data.rateLimit;
  if (rate) spent.graphql = { remaining: rate.remaining, resetAt: Date.parse(rate.resetAt) };
  return body.data;
}

const RATE = 'rateLimit { remaining resetAt }';
const PERSON = 'login name avatarUrl(size: 80)';

export async function lookUpPerson(login: string): Promise<(Person & { following: number }) | null> {
  const data = await request(
    'person',
    `query ($login: String!) { user(login: $login) { ${PERSON} following { totalCount } } }`,
    { login },
  );
  if (!data.user) return null;
  const { following, ...person } = data.user;
  return { ...person, following: following.totalCount };
}

/**
 * Who someone follows, up to `max`. Leave `login` out for the token's owner. Asks for nothing
 * more about them, since GitHub times out on counting followers or stars for a whole page.
 */
export async function getFollowing(
  login: string | null,
  max: number,
): Promise<{ total: number; people: Person[] } | null> {
  const people: Person[] = [];
  let after: string | null = null;
  let total = 0;
  const fields = `{ following(first: 100, after: $after) {
    totalCount pageInfo { hasNextPage endCursor } nodes { ${PERSON} }
  } } ${RATE}`;

  while (people.length < max) {
    const data: any = login
      ? await request('following', `query ($login: String!, $after: String) { owner: user(login: $login) ${fields} }`, { login, after })
      : await request('following', `query ($after: String) { owner: viewer ${fields} }`, { after });

    if (!data.owner) return null;
    const page = data.owner.following;
    total = page.totalCount;
    people.push(...page.nodes.filter(Boolean));
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }

  return { total, people: people.slice(0, max) };
}

const MAX_TOPICS = 6;

/** From the REST API, which doesn't say whether you starred it or what picture it has. */
function toRepo(node: any): Repo {
  return {
    id: node.node_id,
    name: node.full_name,
    description: node.description,
    stars: node.stargazers_count,
    language: node.language,
    languageColor: LANGUAGE_COLORS[node.language] ?? null,
    topics: (node.topics ?? []).slice(0, MAX_TOPICS),
    createdAt: node.created_at,
    starredByMe: false,
    websiteUrl: node.homepage || null,
    pushedAt: node.pushed_at,
    isArchived: node.archived,
  };
}

/** What someone starred lately, newest first. Null if GitHub no longer knows them. */
export async function getStars(login: string, count: number): Promise<Stars | null> {
  const list: { starred_at: string; repo: any }[] | null = await get('stars', `/users/${encodeURIComponent(login)}/starred?per_page=${count}`);
  if (!list) return null;
  const own = `${login.toLowerCase()}/`;
  const events = list
    // A token with wide access could see private repos. They never enter the feed.
    .filter(({ repo }) => repo && !repo.private && !repo.full_name.toLowerCase().startsWith(own))
    .map(({ starred_at, repo }): RepoEvent => ({ kind: 'star', at: starred_at, detail: null, repo: toRepo(repo) }));
  return { login, events, oldest: list.at(-1)?.starred_at ?? null, count: list.length };
}

/** The repos you starred yourself, newest first. */
export async function getMyStars(max = 1000): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; ids.length < max; page++) {
    const list: { repo: any }[] = (await get('my stars', `/user/starred?per_page=100&page=${page}`)) ?? [];
    ids.push(...list.filter(({ repo }) => repo && !repo.private).map(({ repo }) => repo.node_id));
    if (list.length < 100) break;
  }
  return ids;
}

const REPO = `fragment repo on Repository { id nameWithOwner description stargazerCount createdAt isPrivate
  primaryLanguage { name color } homepageUrl pushedAt isArchived usesCustomOpenGraphImage openGraphImageUrl
  repositoryTopics(first: ${MAX_TOPICS}) { nodes { topic { name } } } }`;

const pictureOf = (node: any): string | null => (node.usesCustomOpenGraphImage ? node.openGraphImageUrl : null);

function toMadeRepo(node: any): Repo | null {
  if (!node || node.isPrivate) return null;
  return {
    id: node.id,
    name: node.nameWithOwner,
    description: node.description,
    stars: node.stargazerCount,
    language: node.primaryLanguage?.name ?? null,
    languageColor: node.primaryLanguage?.color ?? null,
    topics: (node.repositoryTopics?.nodes ?? []).filter(Boolean).map((t: any) => t.topic.name),
    createdAt: node.createdAt,
    starredByMe: false,
    pictureUrl: pictureOf(node),
    websiteUrl: node.homepageUrl || null,
    pushedAt: node.pushedAt,
    isArchived: node.isArchived,
  };
}

const OWN = 'ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false';

async function askWhatTheyMade(logins: string[], releases: boolean): Promise<Made[]> {
  const fields = `followers { totalCount }
    created: repositories(first: 3, ${OWN}, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ...repo } }
    ${releases ? `active: repositories(first: 3, ${OWN}, orderBy: { field: PUSHED_AT, direction: DESC }) {
      nodes { ...repo latestRelease { tagName publishedAt } } }` : ''}`;
  const data = await request(
    'made',
    `query (${logins.map((_, i) => `$l${i}: String!`).join(', ')}) {
      ${logins.map((_, i) => `u${i}: user(login: $l${i}) { ${fields} }`).join('\n')} ${RATE} } ${REPO}`,
    Object.fromEntries(logins.map((login, i) => [`l${i}`, login])),
    1, // retrying the same heavy request rarely helps, asking for less does
  );

  return logins.flatMap((login, i) => {
    const user = data[`u${i}`];
    if (!user) return [];
    const events: RepoEvent[] = [];
    for (const node of user.created.nodes) {
      const repo = toMadeRepo(node);
      if (repo) events.push({ kind: 'created', at: repo.createdAt, detail: null, repo });
    }
    for (const node of user.active?.nodes ?? []) {
      const repo = toMadeRepo(node);
      const release = node?.latestRelease;
      if (repo && release?.publishedAt) events.push({ kind: 'release', at: release.publishedAt, detail: release.tagName, repo });
    }
    return [{ login, followers: user.followers.totalCount, events }];
  });
}

/** A browser can show a GitHub timeout as a lost connection, so both count. */
const isTooSlow = (error: unknown) =>
  error instanceof GitHubError && (error.kind === 'too-big' || error.kind === 'network');

/**
 * New repos, releases and followers for a group of people in one request. If that is too much
 * for GitHub, it asks for half the people at a time. People it can't answer for are left out.
 */
export async function getMade(logins: string[], releases = false): Promise<Made[]> {
  try {
    return await askWhatTheyMade(logins, releases);
  } catch (error) {
    if (!isTooSlow(error)) throw error;
  }
  if (logins.length > 1) {
    const middle = Math.ceil(logins.length / 2);
    return [...(await getMade(logins.slice(0, middle), releases)), ...(await getMade(logins.slice(middle), releases))];
  }
  // Is it this person, or the connection? This tiny request fails if it is the connection.
  await request('check', '{ viewer { login } }');
  return [];
}

/** The pictures owners chose for their repos. Nice to have, so a slow answer counts as none. */
export async function getPictures(ids: string[]): Promise<Pictures[]> {
  const data = await request(
    'pictures',
    `query ($ids: [ID!]!) { nodes(ids: $ids) { ... on Repository { id usesCustomOpenGraphImage openGraphImageUrl } } ${RATE} }`,
    { ids },
    1,
  );
  return data.nodes.flatMap((node: any, i: number) => ({ id: ids[i], pictureUrl: node?.id ? pictureOf(node) : null }));
}
