// Everything that talks to GitHub. One endpoint (GraphQL), four queries.

const ENDPOINT = process.env.GITHUB_GRAPHQL_URL ?? 'https://api.github.com/graphql';
const RESERVE_POINTS = 200; // stop before the hourly budget is completely gone

export interface Person {
  login: string;
  name: string | null;
  avatarUrl: string;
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
  kind: 'auth' | 'rate' | 'too-big' | 'other';
  constructor(kind: GitHubError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

interface GraphQLResponse {
  data?: any;
  errors?: { type?: string; message: string }[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function hasToken(): boolean {
  return Boolean(process.env.GITHUB_TOKEN?.trim());
}

async function request(query: string, variables: Record<string, unknown>, attempt = 1): Promise<any> {
  if (!hasToken()) throw new GitHubError('auth', 'No GitHub token found. Add GITHUB_TOKEN to the .env file and restart.');

  let response: Response;
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${process.env.GITHUB_TOKEN!.trim()}`,
        'content-type': 'application/json',
        'user-agent': 'circle-feed',
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (attempt < 3) {
      await sleep(attempt * 2000);
      return request(query, variables, attempt + 1);
    }
    throw new GitHubError('other', `Could not reach GitHub (${(error as Error).message}).`);
  }

  if (response.status === 401) {
    throw new GitHubError('auth', 'GitHub rejected the token. It may have expired: create a new one and update .env.');
  }

  if (response.status === 403 || response.status === 429) {
    const wait = Number(response.headers.get('retry-after') ?? 60);
    if (wait <= 120 && attempt < 3) {
      await sleep(wait * 1000);
      return request(query, variables, attempt + 1);
    }
    throw new GitHubError('rate', 'GitHub is limiting requests right now. Try again in a while.');
  }

  // GitHub answers a query that took too long with one of these.
  if (response.status === 502 || response.status === 504) {
    throw new GitHubError('too-big', 'GitHub timed out on this request.');
  }

  if (!response.ok) throw new GitHubError('other', `GitHub answered with status ${response.status}.`);

  const body = (await response.json()) as GraphQLResponse;
  const errors = body.errors ?? [];
  if (errors.some((e) => e.type === 'RATE_LIMITED' || e.type === 'RATE_LIMIT')) {
    throw new GitHubError('rate', 'The hourly GitHub limit is used up. Try again in up to an hour.');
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
    throw new GitHubError('rate', `Paused: the hourly GitHub limit is nearly used up. It resets at ${time}.`);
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

/** Who someone follows, up to `max`. Leave `login` out for the token's owner. */
export async function getFollowing(
  login: string | null,
  max: number,
): Promise<{ total: number; people: Person[] } | null> {
  const people: Person[] = [];
  let after: string | null = null;
  let total = 0;

  while (people.length < max) {
    const fields = `following(first: 100, after: $after) {
      totalCount pageInfo { hasNextPage endCursor } nodes { ${PERSON} }
    }`;
    const data: any = login
      ? await request(
          `query ($login: String!, $after: String) {
            owner: user(login: $login) { ${fields} } rateLimit { remaining resetAt }
          }`,
          { login, after },
        )
      : await request(
          `query ($after: String) { owner: viewer { ${fields} } rateLimit { remaining resetAt } }`,
          { after },
        );

    if (!data.owner) return null;
    const page = data.owner.following;
    total = page.totalCount;
    people.push(...page.nodes.filter(Boolean));
    if (!page.pageInfo.hasNextPage) break;
    checkBudget(data.rateLimit);
    after = page.pageInfo.endCursor;
  }

  return { total, people: people.slice(0, max) };
}

const REPO_FRAGMENT = `fragment repo on Repository {
  id nameWithOwner description stargazerCount createdAt isPrivate viewerHasStarred
  primaryLanguage { name color }
  repositoryTopics(first: 8) { nodes { topic { name } } }
}`;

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

/**
 * Recent stars, new repos and releases for a group of people in one request.
 * If GitHub finds the group too heavy, it is split in half and tried again.
 * People GitHub no longer knows are left out of the result.
 */
export async function getActivity(logins: string[]): Promise<{ activity: Activity[]; checkBudget: () => void }> {
  const params = logins.map((_, i) => `$l${i}: String!`).join(', ');
  const users = logins
    .map(
      (_, i) => `u${i}: user(login: $l${i}) {
        starredRepositories(first: 30, orderBy: { field: STARRED_AT, direction: DESC }) {
          edges { starredAt node { ...repo } }
        }
        created: repositories(first: 5, ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false,
          orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ...repo } }
        active: repositories(first: 5, ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false,
          orderBy: { field: PUSHED_AT, direction: DESC }) { nodes { ...repo latestRelease { tagName publishedAt } } }
      }`,
    )
    .join('\n');

  try {
    const data = await request(
      `query (${params}) { ${users} rateLimit { remaining resetAt } } ${REPO_FRAGMENT}`,
      Object.fromEntries(logins.map((login, i) => [`l${i}`, login])),
    );
    const activity = logins.flatMap((login, i) => (data[`u${i}`] ? [toActivity(login, data[`u${i}`])] : []));
    return { activity, checkBudget: () => checkBudget(data.rateLimit) };
  } catch (error) {
    if (!(error instanceof GitHubError) || error.kind !== 'too-big') throw error;
    // One person GitHub can't answer for shouldn't stop everyone else.
    if (logins.length === 1) return { activity: [], checkBudget: () => {} };
    const middle = Math.ceil(logins.length / 2);
    const first = await getActivity(logins.slice(0, middle));
    const second = await getActivity(logins.slice(middle));
    return { activity: [...first.activity, ...second.activity], checkBudget: second.checkBudget };
  }
}
