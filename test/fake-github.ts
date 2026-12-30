// A pretend GitHub that runs queries against GitHub's real, published schema.
// A query with a wrong field or argument fails here just as it would there.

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
      starredRepositories: ({ first = 0 }: { first?: number }) => ({
        nodes: (u.stars ?? []).slice(0, first).map(([name]) => repo(byName(name))),
        edges: [...(u.stars ?? [])]
          .sort((a, b) => a[1] - b[1])
          .slice(0, first)
          .map(([name, days]) => ({ starredAt: daysAgo(days), node: repo(byName(name)) })),
      }),
      repositories: ({ first }: { first: number }) => ({
        nodes: world.repos.filter((r) => r.name.startsWith(`${found}/`)).slice(0, first).map(repo),
      }),
    };
  };

  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { query, variables } = JSON.parse(body);
    control.queries++;
    if (control.delay) await new Promise((r) => setTimeout(r, control.delay));
    if (control.status !== 200) return res.writeHead(control.status).end('{}');
    if ((query.match(/u\d+: user/g) ?? []).length > control.maxUsersPerQuery) return res.writeHead(502).end();
    const asked = Object.values(variables ?? {}) as string[];
    const isFull = query.includes('created: repositories');
    const { cost } = control;
    if (cost) await new Promise((r) => setTimeout(r, cost(query)));
    if (isFull && asked.some((login) => control.tooSlowFor.includes(login))) return res.writeHead(502).end();
    // As the real one does: counting something for everyone on a page of follows takes too long.
    if (/following\([^{]*\{[^}]*\}\s*nodes \{[^}]*totalCount/.test(query)) return res.writeHead(502).end();
    if (query.includes('starredRepositories') && asked.some((l) => control.unanswerable.includes(l))) return void res.destroy();
    const result = await graphql({
      schema,
      source: query,
      variableValues: variables,
      rootValue: {
        user: ({ login }: { login: string }) => user(login),
        viewer: () => user(world.viewer),
        rateLimit: () => ({ cost: 2, limit: 5000, remaining: control.remaining, resetAt: daysAgo(-0.02) }),
      },
    });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    control,
    close: () => server.close(),
  };
}
