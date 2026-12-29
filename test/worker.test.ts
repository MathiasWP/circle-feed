import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/index.ts';

const env = { GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'top-secret' };
const site = 'https://feed.example';
const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

async function start() {
  const response = await worker.fetch(new Request(`${site}/auth/login`), env);
  const cookie = response.headers.get('set-cookie')!;
  return { response, cookie, target: new URL(response.headers.get('location')!) };
}

const finish = (body: unknown, headers: Record<string, string>) =>
  worker.fetch(new Request(`${site}/auth/token`, { method: 'POST', headers, body: JSON.stringify(body) }), env);

test('sign-in asks GitHub for public access only', async () => {
  const { response, cookie, target } = await start();
  assert.equal(response.status, 302);
  assert.equal(target.origin + target.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(target.searchParams.get('redirect_uri'), `${site}/`);
  assert.equal(target.searchParams.get('scope'), null);
  assert.equal(target.searchParams.get('code_challenge')!.length, 43);
  assert.match(cookie, /HttpOnly; SameSite=Lax; Secure/);
  assert.ok(!target.href.includes('top-secret'));
});

test('a matching code is swapped for a token', async () => {
  const { cookie, target } = await start();
  let sent: any;
  globalThis.fetch = async (_url, init) => {
    sent = JSON.parse(String(init!.body));
    return Response.json({ access_token: 'gho_test' });
  };
  const response = await finish(
    { code: 'abc', state: target.searchParams.get('state') },
    { origin: site, cookie: `other=1; ${cookie.split(';')[0]}` },
  );
  assert.deepEqual(await response.json(), { token: 'gho_test' });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('set-cookie')!, /Max-Age=0/);

  // The proof we send must match the challenge GitHub was given at the start.
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sent.code_verifier));
  assert.equal(Buffer.from(hash).toString('base64url'), target.searchParams.get('code_challenge'));
});

test('wrong state, missing cookie and other websites are refused without asking GitHub', async () => {
  const { cookie, target } = await start();
  globalThis.fetch = async () => assert.fail('should not call GitHub');
  const state = target.searchParams.get('state');
  const pair = cookie.split(';')[0];
  assert.equal((await finish({ code: 'abc', state: 'wrong' }, { origin: site, cookie: pair })).status, 400);
  assert.equal((await finish({ code: 'abc', state }, { origin: site })).status, 400);
  assert.equal((await finish({ code: 'abc', state }, { origin: 'https://evil.example', cookie: pair })).status, 403);
  assert.equal((await finish(null, { origin: site, cookie: pair })).status, 400);
});

test('a code GitHub refuses gives a clear answer', async () => {
  const { cookie, target } = await start();
  globalThis.fetch = async () => Response.json({ error: 'bad_verification_code' });
  const response = await finish({ code: 'x', state: target.searchParams.get('state') }, { origin: site, cookie: cookie.split(';')[0] });
  assert.equal(response.status, 502);
});

test('GitHub being unreachable gives a clear answer', async () => {
  const { cookie, target } = await start();
  globalThis.fetch = async () => Promise.reject(new Error('down'));
  const response = await finish({ code: 'x', state: target.searchParams.get('state') }, { origin: site, cookie: cookie.split(';')[0] });
  assert.equal(response.status, 502);
});

test('sign-in names the key that is missing, and forgives pasted spaces', async () => {
  const login = async (keys: Partial<typeof env>) =>
    (await worker.fetch(new Request(`${site}/auth/login`), keys)).headers.get('location')!;
  assert.equal(await login({}), '/?error=no_keys');
  assert.equal(await login({ GITHUB_CLIENT_ID: 'id' }), '/?error=no_client_secret');
  assert.equal(await login({ GITHUB_CLIENT_SECRET: 's' }), '/?error=no_client_id');
  const target = new URL(await login({ GITHUB_CLIENT_ID: ' id\n', GITHUB_CLIENT_SECRET: 's ' }));
  assert.equal(target.searchParams.get('client_id'), 'id');
});
