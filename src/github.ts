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
  }

  if (response.status === 401) {
    throw new GitHubError('auth', 'GitHub no longer accepts this sign-in. Sign in again.');
  }

  if (response.status === 403 || response.status === 429) {
    const wait = Number(response.headers.get('retry-after') ?? 60);
    if (wait <= 120 && attempt < 3) {
      onWait(true);
      await sleep(wait * 1000);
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
        owner: user(login: $login) { ${fieldsWith(person)} } rateLimit { remaining resetAt }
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
          `query ($after: String) { owner: viewer { ${fieldsWith(PERSON)} } rateLimit { remaining resetAt } }`,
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

const FULL_QUERY = {
  repo: `fragment repo on Repository { ${REPO_FIELDS} repositoryTopics(first: 8) { nodes { topic { name } } } }`,
  user: `starredRepositories(first: 30, orderBy: { field: STARRED_AT, direction: DESC }) {
      edges { starredAt node { ...repo } }
    }
    created: repositories(first: 5, ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false,
      orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ...repo } }
    active: repositories(first: 5, ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false,
      orderBy: { field: PUSHED_AT, direction: DESC }) { nodes { ...repo latestRelease { tagName publishedAt } } }`,
};

/** For people GitHub is too slow to answer everything about. */
const LIGHT_QUERY = {
  repo: `fragment repo on Repository { ${REPO_FIELDS} }`,
  user: `starredRepositories(first: 10, orderBy: { field: STARRED_AT, direction: DESC }) {
      edges { starredAt node { ...repo } }
    }`,
};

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

  return { login, events, oldestStarSeen };
}

interface ActivityResult {
  activity: Activity[];
  checkBudget: () => void;
}

async function askForActivity(logins: string[], query: typeof FULL_QUERY): Promise<ActivityResult> {
  const params = logins.map((_, i) => `$l${i}: String!`).join(', ');
  const users = logins.map((_, i) => `u${i}: user(login: $l${i}) { ${query.user} }`).join('\n');
  const data = await request(
    `query (${params}) { ${users} rateLimit { remaining resetAt } } ${query.repo}`,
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
export async function getActivity(logins: string[]): Promise<ActivityResult> {
  try {
    return await askForActivity(logins, FULL_QUERY);
  } catch (error) {
    if (!isTooSlow(error)) throw error;
  }

  if (logins.length > 1) {
    const middle = Math.ceil(logins.length / 2);
    const first = await getActivity(logins.slice(0, middle));
    const second = await getActivity(logins.slice(middle));
    return { activity: [...first.activity, ...second.activity], checkBudget: second.checkBudget };
  }

  try {
    return await askForActivity(logins, LIGHT_QUERY);
  } catch (error) {
    if (!isTooSlow(error)) throw error;
  }
  // Is it this person, or the connection? This tiny request fails if it is the connection.
  await request('{ viewer { login } }', {});
  return { activity: [], checkBudget: () => {} };
}
