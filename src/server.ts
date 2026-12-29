// The web server: a few JSON routes and the static page. No framework.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
if (existsSync(join(ROOT, '.env'))) process.loadEnvFile(join(ROOT, '.env'));

// Loaded after .env, because these read settings from it.
const { getFollowing, hasToken, lookUpPerson } = await import('./github.ts');
const { Store } = await import('./store.ts');
const { Sync } = await import('./sync.ts');
const { buildFeed } = await import('./feed.ts');
type Person = import('./github.ts').Person;
type EventKind = import('./github.ts').EventKind;

const PORT = Number(process.env.PORT ?? 3737);
const AUTO_SYNC_HOURS = Number(process.env.AUTO_SYNC_HOURS ?? 12);
const PAGE_SIZE = 40;
const HOUR = 60 * 60 * 1000;

const store = new Store(process.env.DB_PATH ?? join(ROOT, 'circle-feed.db'));
const sync = new Sync(store);

const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
};

class BadRequest extends Error {}

async function readJson(req: IncomingMessage): Promise<any> {
  // Browsers don't let other websites send this type here, so they can't change your picks.
  if (!req.headers['content-type']?.startsWith('application/json')) throw new BadRequest('Expected JSON.');
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1_000_000) throw new BadRequest('Too much data.');
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new BadRequest('That is not valid JSON.');
  }
}

let myFollowing: { at: number; people: Person[] } | null = null;

async function route(method: string, url: URL, req: IncomingMessage): Promise<unknown> {
  const q = url.searchParams;

  switch (`${method} ${url.pathname}`) {
    case 'GET /api/status':
      return {
        hasToken: hasToken(),
        picks: store.getPicks(),
        circle: store.circleSizes(),
        sync: sync.status,
        lastSync: store.lastSync,
      };

    case 'GET /api/feed': {
      const days = Number(q.get('days')) || 30;
      const signals = store.getSignals({
        reach: q.get('reach') === '1' ? 1 : 2,
        overlap: Number(q.get('overlap')) || 1,
        since: new Date(Date.now() - days * 24 * HOUR).toISOString(),
      });
      const { items, languages } = buildFeed(signals, {
        sort: q.get('sort') === 'new' ? 'new' : 'best',
        kinds: (q.get('kinds') ?? 'star,created').split(',') as EventKind[],
        language: q.get('language') ?? '',
        search: q.get('search') ?? '',
        maxStars: Number(q.get('maxStars')) || 0,
        createdWithinDays: Number(q.get('createdWithin')) || 0,
        hideStarred: q.get('hideStarred') === '1',
      });
      const offset = Number(q.get('offset')) || 0;
      return { total: items.length, languages, items: items.slice(offset, offset + PAGE_SIZE) };
    }

    case 'GET /api/following': {
      if (!myFollowing || Date.now() - myFollowing.at > HOUR) {
        const result = await getFollowing(null, 2000);
        myFollowing = { at: Date.now(), people: result?.people ?? [] };
      }
      return myFollowing.people;
    }

    case 'GET /api/person': {
      const login = (q.get('login') ?? '').trim().replace(/^@/, '');
      if (!/^[a-z\d_-]{1,60}$/i.test(login)) throw new BadRequest('That does not look like a GitHub username.');
      return (await lookUpPerson(login)) ?? { notFound: true };
    }

    case 'PUT /api/picks': {
      const people = await readJson(req);
      const valid =
        Array.isArray(people) &&
        people.every((p) => typeof p?.login === 'string' && typeof p.avatarUrl === 'string');
      if (!valid) throw new BadRequest('Expected a list of people.');
      store.setPicks(people.map((p) => ({ login: p.login, name: p.name ?? null, avatarUrl: p.avatarUrl })));
      void sync.start();
      return { ok: true };
    }

    case 'POST /api/sync':
      await readJson(req);
      void sync.start();
      return { ok: true };
  }
  return undefined;
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer) {
  res.writeHead(status, {
    'content-type': `${type}; charset=utf-8`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy':
      "default-src 'self'; img-src 'self' data: https://avatars.githubusercontent.com; frame-ancestors 'none'",
  });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const json = (status: number, value: unknown) => send(res, status, 'application/json', JSON.stringify(value));
  try {
    // Only answer to this computer's own address, not to a website pointing its domain here.
    const host = req.headers.host ?? '';
    if (host !== `localhost:${PORT}` && host !== `127.0.0.1:${PORT}`) return json(403, { error: 'Unknown host.' });

    const url = new URL(req.url ?? '/', `http://${host}`);
    const file = req.method === 'GET' ? FILES[url.pathname] : undefined;
    if (file) return send(res, 200, file[1], await readFile(join(ROOT, 'public', file[0])));

    const result = await route(req.method ?? 'GET', url, req);
    if (result === undefined) json(404, { error: 'Not found.' });
    else json(200, result);
  } catch (error) {
    json(error instanceof BadRequest ? 400 : 502, { error: (error as Error).message });
  }
});

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') console.error(`Port ${PORT} is taken. Set another PORT in .env.`);
  else console.error(error.message);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Circle Feed is running at http://localhost:${PORT}`);
  if (!hasToken()) console.log('No GitHub token yet. Open the page to see how to add one.');
});

function syncIfOld() {
  const isOld = Date.now() - store.lastSync > AUTO_SYNC_HOURS * HOUR;
  if (hasToken() && isOld && store.getPicks().length) void sync.start();
}
syncIfOld();
setInterval(syncIfOld, HOUR);
