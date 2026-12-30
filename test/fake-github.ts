// A pretend GitHub that runs queries against GitHub's real, published schema.
// A query with a wrong field or argument fails here just as it would there. It also answers the
// two REST addresses the app uses.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildSchema, graphql } from 'graphql';
import { schema as github } from '@octokit/graphql-schema';

// The schema itself has a deprecation mismatch that the library is strict about.
const schema = buildSchema(github.idl, { assumeValid: true });

export interface FakeRepo {
  name: string;
  stars?: number;
  language?: string;
  color?: string;
  topics?: string[];
  description?: string;
  createdDaysAgo?: number;
  isPrivate?: boolean;
  starredByMe?: boolean;
  website?: string;
  picture?: string;
  pushedDaysAgo?: number;
  release?: { tag: string; daysAgo: number };
}
export interface FakeUser {
  name?: string;
  follows?: string[];
  stars?: [repo: string, daysAgo: number][];
  followers?: number;
}
export interface World {
  viewer: string;
  users: Record<string, FakeUser>;
  repos: FakeRepo[];
}

export const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

export async function startFakeGitHub(world: World) {
  const control = { queries: 0, maxUsersPerQuery: Infinity, remaining: 4900, status: 200, delay: 0, tooSlowFor: [] as string[], unanswerable: [] as string[], cost: null as null | ((query: string) => number) };

  const byName = (name: string) => world.repos.find((r) => r.name === name)!;
  const repo = (r: FakeRepo) => ({
    __typename: 'Repository',
    id: `id:${r.name}`,
    nameWithOwner: r.name,
    owner: { __typename: 'User', avatarUrl: `https://avatars.githubusercontent.com/${r.name.split('/')[0]}` },
    homepageUrl: r.website ?? '',
    usesCustomOpenGraphImage: Boolean(r.picture),
    openGraphImageUrl: r.picture ?? 'https://opengraph.githubassets.com/x',
    pushedAt: daysAgo(r.pushedDaysAgo ?? 1),
    isArchived: false,
    description: r.description ?? null,
    stargazerCount: r.stars ?? 10,
    createdAt: daysAgo(r.createdDaysAgo ?? 400),
    isPrivate: r.isPrivate ?? false,
    viewerHasStarred: r.starredByMe ?? false,
    primaryLanguage: r.language ? { name: r.language, color: r.color ?? '#3178c6' } : null,
    repositoryTopics: { nodes: (r.topics ?? []).map((name) => ({ topic: { name } })) },
    latestRelease: r.release ? { tagName: r.release.tag, publishedAt: daysAgo(r.release.daysAgo) } : null,
  });

  const restRepo = (r: FakeRepo) => ({
    node_id: `id:${r.name}`,
    full_name: r.name,
    private: r.isPrivate ?? false,
    description: r.description ?? null,
    stargazers_count: r.stars ?? 10,
    language: r.language ?? null,
    topics: r.topics ?? [],
    created_at: daysAgo(r.createdDaysAgo ?? 400),
    homepage: r.website ?? '',
    pushed_at: daysAgo(r.pushedDaysAgo ?? 1),
    archived: false,
  });

  /** Answers a REST address, or gives undefined if it doesn't exist. */
  const rest = (url: URL) => {
    const count = Number(url.searchParams.get('per_page') ?? 30);
    const start = (Number(url.searchParams.get('page') ?? 1) - 1) * count;
    if (url.pathname === '/user/starred') {
      return world.repos.filter((r) => r.starredByMe).slice(start, start + count).map((r) => ({ starred_at: daysAgo(1), repo: restRepo(r) }));
    }
    const login = url.pathname.match(/^\/users\/([^/]+)\/starred$/)?.[1].toLowerCase();
    const found = login && Object.keys(world.users).find((k) => k.toLowerCase() === login);
    if (!found) return undefined;
    return [...(world.users[found].stars ?? [])]
      .sort((a, b) => a[1] - b[1])
      .slice(start, start + count)
      .map(([name, days]) => ({ starred_at: daysAgo(days), repo: restRepo(byName(name)) }));
  };

  const user = (login: string): any => {
    const found = Object.keys(world.users).find((k) => k.toLowerCase() === login.toLowerCase());
    if (!found) return null;
    const u = world.users[found];
    return {
      login: found,
      name: u.name ?? null,
      avatarUrl: `https://avatars.githubusercontent.com/${found}`,
      following: ({ first, after }: { first: number; after?: string }) => {
        const all = u.follows ?? [];
        const start = Number(after ?? 0);
        const end = start + first;
        return {
          totalCount: all.length,
          nodes: all.slice(start, end).map(user),
          pageInfo: { hasNextPage: end < all.length, endCursor: String(end) },
        };
      },
      followers: () => ({ totalCount: u.followers ?? 100 }),
      repositories: ({ first }: { first: number }) => ({
        nodes: world.repos.filter((r) => r.name.startsWith(`${found}/`)).slice(0, first).map(repo),
      }),
    };
  };

  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    control.queries++;
    if (control.delay) await new Promise((r) => setTimeout(r, control.delay));
    if (control.status !== 200) return res.writeHead(control.status).end('{}');

    const limits = {
      'content-type': 'application/json',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': String(control.remaining),
      'x-ratelimit-reset': String(Math.floor(Date.parse(daysAgo(-0.02)) / 1000)),
    };
    const { cost } = control;
    if (req.method === 'GET') {
      if (cost) await new Promise((r) => setTimeout(r, cost(req.url!)));
      if (control.unanswerable.some((login) => req.url!.startsWith(`/users/${login}/`))) return void res.destroy();
      const answer = rest(new URL(req.url!, 'http://localhost'));
      return res.writeHead(answer ? 200 : 404, limits).end(JSON.stringify(answer ?? {}));
    }

    const { query, variables } = JSON.parse(body);
    if ((query.match(/u\d+: user/g) ?? []).length > control.maxUsersPerQuery) return res.writeHead(502).end();
    // As the real one does: counting something for everyone on a page of follows takes too long.
    if (/following\([^{]*\{[^}]*\}\s*nodes \{[^}]*totalCount/.test(query)) return res.writeHead(502).end();
    if (cost) await new Promise((r) => setTimeout(r, cost(query)));
    if (query.includes('created: repositories') && Object.values(variables).some((l) => control.tooSlowFor.includes(l as string))) return res.writeHead(502).end();
    const result = await graphql({
      schema,
      source: query,
      variableValues: variables,
      rootValue: {
        user: ({ login }: { login: string }) => user(login),
        viewer: () => user(world.viewer),
        nodes: ({ ids }: { ids: string[] }) => ids.map((id) => repo(byName(id.replace('id:', '')))),
        rateLimit: () => ({ cost: 2, limit: 5000, remaining: control.remaining, resetAt: daysAgo(-0.02) }),
      },
    });
    res.writeHead(200, limits).end(JSON.stringify(result));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    control,
    close: () => server.close(),
  };
}
