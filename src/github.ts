// Everything that talks to GitHub, straight from the visitor's browser.
// One endpoint (GraphQL), four queries.

const ENDPOINT = 'https://api.github.com/graphql';
const RESERVE_POINTS = 200; // stop before the hourly budget is completely gone

export interface Person {
  login: string;
  name: string | null;
  avatarUrl: string;
  followers?: number;
  starCount?: number;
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

export interface Activity {
  login: string;
  events: RepoEvent[];
  oldestStarSeen: string | null;
  starsSeen: number;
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
  Pace. GitHub allows many requests at once, but no more than 60 seconds of its computing time
  per minute, and suggests using response times to estimate that. So requests go out side by
  side until the last minute adds up to nearly that much, and then they wait their turn.
*/
const SECONDS_PER_MINUTE = 50;
let recent: { at: number; seconds: number }[] = [];
let inFlight = 0;
let pausedUntil = 0; // GitHub asked everyone to wait

async function waitForTurn() {
  for (;;) {
    const now = Date.now();
    recent = recent.filter((r) => now - r.at < 60_000);
    const average = recent.length ? recent.reduce((sum, r) => sum + r.seconds, 0) / recent.length : 1;
    const busy = recent.reduce((sum, r) => sum + r.seconds, 0) + inFlight * average;
    if (now >= pausedUntil && (busy < SECONDS_PER_MINUTE || !inFlight)) return;
    await sleep(Math.max(200, Math.min(2000, pausedUntil - now)));
  }
}

export interface Usage {
  points: number; // of the hourly allowance
  limit: number;
  remaining: number;
}
let usage: Usage = { points: 0, limit: 0, remaining: 0 };

/** What was used since the last time this was called. */
export function takeUsage(): Usage {
  const taken = usage;
  usage = { ...usage, points: 0 };
  return taken;
}

let token = '';
let onWait: (isWaiting: boolean) => void = () => {};

/** Calls back when GitHub asks for a pause, and again when it is over. */
export function setWaitListener(listener: typeof onWait) {
  onWait = listener;
}

export function setToken(value: string) {
  token = value.trim();
}

async function request(query: string, variables: Record<string, unknown>, tries = 2, attempt = 1): Promise<any> {
  await waitForTurn();
  const started = Date.now();
  inFlight++;
  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15_000), // GitHub itself gives up after about 10 seconds
    });
  } catch {
    if (attempt < tries) {
      await sleep(1000);
      return request(query, variables, tries, attempt + 1);
    }
    throw new GitHubError('network', 'Could not reach GitHub. Check your connection and try again.');
  } finally {
    inFlight--;
    recent.push({ at: Date.now(), seconds: (Date.now() - started) / 1000 });
  }

  if (response.status === 401) {
    throw new GitHubError('auth', 'GitHub no longer accepts this sign-in. Sign in again.');
  }

  if (response.status === 403 || response.status === 429) {
    const wait = Number(response.headers.get('retry-after') ?? 60);
    if (wait <= 120 && attempt < 3) {
      pausedUntil = Math.max(pausedUntil, Date.now() + wait * 1000);
      onWait(true);
      await sleep(pausedUntil - Date.now());
      onWait(false);
      return request(query, variables, tries, attempt + 1);
    }
    throw new GitHubError('rate', 'GitHub is limiting requests right now. Try again in a while.', Date.now() + 30 * 60_000);
  }

  // GitHub answers a query that took too long with one of these.
  if (response.status === 502 || response.status === 504) {
    throw new GitHubError('too-big', 'GitHub timed out on this request.');
  }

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
  if (rate) usage = { points: usage.points + rate.cost, limit: rate.limit, remaining: rate.remaining };
  return body.data;
}

/** Call after storing a result, so nothing already paid for is lost. */
function checkBudget(rateLimit: { remaining: number; resetAt: string } | null | undefined) {
  if (rateLimit && rateLimit.remaining < RESERVE_POINTS) {
    const time = new Date(rateLimit.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    throw new GitHubError('rate', `Paused: the hourly GitHub limit is nearly used up. It resets at ${time}.`, Date.parse(rateLimit.resetAt));
  }
}

const PERSON = 'login name avatarUrl(size: 80)';

export async function lookUpPerson(login: string): Promise<(Person & { following: number }) | null> {
  const data = await request(
    `query ($login: String!) { user(login: $login) { ${PERSON} following { totalCount } } }`,
    { login },
  );
  if (!data.user) return null;
  const { following, ...person } = data.user;
  return { ...person, following: following.totalCount };
}

/** With what helps to judge them. More work for GitHub, so only where it is needed. */
const JUDGED_PERSON = `${PERSON} followers { totalCount } starredRepositories { totalCount }`;

function toPerson(node: any): Person {
  const { login, name, avatarUrl, followers, starredRepositories } = node;
  const person: Person = { login, name, avatarUrl };
  if (followers) person.followers = followers.totalCount;
  if (starredRepositories) person.starCount = starredRepositories.totalCount;
  return person;
}

/** Who someone follows, up to `max`. Leave `login` out for the token's owner. */
export async function getFollowing(
  login: string | null,
  max: number,
): Promise<{ total: number; people: Person[] } | null> {
  const people: Person[] = [];
  let after: string | null = null;
  let total = 0;
  const fieldsWith = (person: string) => `following(first: 100, after: $after) {
    totalCount pageInfo { hasNextPage endCursor } nodes { ${person} }
  }`;
  const ask = (person: string, tries: number) =>
    request(
      `query ($login: String!, $after: String) {
        owner: user(login: $login) { ${fieldsWith(person)} } rateLimit { cost limit remaining resetAt }
      }`,
      { login, after },
      tries,
    );

  while (people.length < max) {
    const data: any = login
      ? await ask(JUDGED_PERSON, 1).catch((error) => {
          if (isTooSlow(error)) return ask(PERSON, 2);
          throw error;
        })
      : await request(
          `query ($after: String) { owner: viewer { ${fieldsWith(PERSON)} } rateLimit { cost limit remaining resetAt } }`,
          { after },
        );

    if (!data.owner) return null;
    const page = data.owner.following;
    total = page.totalCount;
    people.push(...page.nodes.filter(Boolean).map(toPerson));
    if (!page.pageInfo.hasNextPage) break;
    checkBudget(data.rateLimit);
    after = page.pageInfo.endCursor;
  }

  return { total, people: people.slice(0, max) };
}

/** The latest repos you starred yourself, which say most about your taste. */
export async function getMyStars(): Promise<string[]> {
  const data = await askForMyStars().catch((error) => {
    if (isTooSlow(error)) return null; // nice to have, not worth stopping for
    throw error;
  });
  return (data?.viewer.starredRepositories.nodes ?? []).filter(Boolean).map((node: { id: string }) => node.id);
}

const askForMyStars = () =>
  request(
    `{ viewer { starredRepositories(first: 100, orderBy: { field: STARRED_AT, direction: DESC }) { nodes { id } } } }`,
    {},
  );

const REPO_FIELDS = `id nameWithOwner description stargazerCount createdAt isPrivate viewerHasStarred
  primaryLanguage { name color }
  homepageUrl pushedAt isArchived usesCustomOpenGraphImage openGraphImageUrl`;

/** How much to ask about each person. Less is faster, so ask for no more than is of use. */
export interface Ask {
  stars: number;
  created: number;
  releases: number;
  topics: number;
}

export const ASK = {
  pick: { stars: 30, created: 5, releases: 0, topics: 6 },
  friend: { stars: 20, created: 3, releases: 0, topics: 6 },
  /** For people read before, where only the last few things can be new. */
  update: { stars: 6, created: 2, releases: 0, topics: 6 },
  /** For people GitHub is too slow to answer everything about. */
  light: { stars: 10, created: 0, releases: 0, topics: 0 },
} satisfies Record<string, Ask>;

const repoFragment = ({ topics }: Ask) => `fragment repo on Repository { ${REPO_FIELDS}
  ${topics ? `repositoryTopics(first: ${topics}) { nodes { topic { name } } }` : ''} }`;

const userFields = ({ stars, created, releases }: Ask) => `
  starredRepositories(first: ${stars}, orderBy: { field: STARRED_AT, direction: DESC }) {
    edges { starredAt node { ...repo } }
  }
  ${created ? `created: repositories(first: ${created}, ${OWN}, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ...repo } }` : ''}
  ${releases ? `active: repositories(first: ${releases}, ${OWN}, orderBy: { field: PUSHED_AT, direction: DESC }) {
    nodes { ...repo latestRelease { tagName publishedAt } } }` : ''}`;
const OWN = 'ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false';

function toRepo(node: any): Repo | null {
  // A token with wide access could see private repos. They never enter the feed.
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
    starredByMe: node.viewerHasStarred,
    pictureUrl: node.usesCustomOpenGraphImage ? node.openGraphImageUrl : null,
    websiteUrl: node.homepageUrl || null,
    pushedAt: node.pushedAt,
    isArchived: node.isArchived,
  };
}

function toActivity(login: string, user: any): Activity {
  const events: RepoEvent[] = [];
  let oldestStarSeen: string | null = null;

  for (const edge of user.starredRepositories?.edges ?? []) {
    if (!edge) continue;
    if (!oldestStarSeen || edge.starredAt < oldestStarSeen) oldestStarSeen = edge.starredAt;
    const repo = toRepo(edge.node);
    const isOwn = repo?.name.toLowerCase().startsWith(`${login.toLowerCase()}/`);
    if (repo && !isOwn) events.push({ kind: 'star', at: edge.starredAt, detail: null, repo });
  }

  for (const node of user.created?.nodes ?? []) {
    const repo = toRepo(node);
    if (repo) events.push({ kind: 'created', at: repo.createdAt, detail: null, repo });
  }

  for (const node of user.active?.nodes ?? []) {
    const repo = toRepo(node);
    const release = node?.latestRelease;
    if (repo && release?.publishedAt) {
      events.push({ kind: 'release', at: release.publishedAt, detail: release.tagName, repo });
    }
  }

  return { login, events, oldestStarSeen, starsSeen: user.starredRepositories?.edges?.length ?? 0 };
}

interface ActivityResult {
  activity: Activity[];
  checkBudget: () => void;
}

async function askForActivity(logins: string[], ask: Ask): Promise<ActivityResult> {
  const params = logins.map((_, i) => `$l${i}: String!`).join(', ');
  const users = logins.map((_, i) => `u${i}: user(login: $l${i}) { ${userFields(ask)} }`).join('\n');
  const data = await request(
    `query (${params}) { ${users} rateLimit { cost limit remaining resetAt } } ${repoFragment(ask)}`,
    Object.fromEntries(logins.map((login, i) => [`l${i}`, login])),
    1, // retrying the same heavy request rarely helps, asking for less does
  );
  const activity = logins.flatMap((login, i) => (data[`u${i}`] ? [toActivity(login, data[`u${i}`])] : []));
  return { activity, checkBudget: () => checkBudget(data.rateLimit) };
}

/** A browser can show a GitHub timeout as a lost connection, so both count. */
const isTooSlow = (error: unknown) =>
  error instanceof GitHubError && (error.kind === 'too-big' || error.kind === 'network');

/**
 * Recent stars, new repos and releases for a group of people in one request.
 * If that is too much for GitHub, it asks for half the people at a time, then for less about
 * each person. People GitHub no longer knows, or can't answer for, are left out.
 */
export async function getActivity(logins: string[], ask: Ask): Promise<ActivityResult> {
  try {
    return await askForActivity(logins, ask);
  } catch (error) {
    if (!isTooSlow(error)) throw error;
  }

  if (logins.length > 1) {
    const middle = Math.ceil(logins.length / 2);
    const first = await getActivity(logins.slice(0, middle), ask);
    const second = await getActivity(logins.slice(middle), ask);
    return { activity: [...first.activity, ...second.activity], checkBudget: second.checkBudget };
  }

  try {
    return await askForActivity(logins, ASK.light);
  } catch (error) {
    if (!isTooSlow(error)) throw error;
  }
  // Is it this person, or the connection? This tiny request fails if it is the connection.
  await request('{ viewer { login } }', {});
  return { activity: [], checkBudget: () => {} };
}
