// The only server code: it finishes "Sign in with GitHub".
//
// GitHub requires an app secret to hand out an access token, and a secret can't live in
// a web page. So this swaps GitHub's one-time code for a token and passes the token
// straight to the visitor's browser. Nothing is stored or logged here.

interface Env {
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
}

const COOKIE = 'circle_auth';

/** The app's keys, without the stray spaces that pasting on a phone can add. */
const keys = (env: Env) => ({ id: env.GITHUB_CLIENT_ID?.trim(), secret: env.GITHUB_CLIENT_SECRET?.trim() });

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async (text: string) =>
  base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));

function cookie(url: URL, value: string, maxAge: number) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${value}; Path=/auth; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

function redirect(location: string, headers: Record<string, string> = {}) {
  return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store', ...headers } });
}

/** Sends the visitor to GitHub, remembering a secret so only this browser can finish. */
async function startSignIn(url: URL, env: Env) {
  const { id, secret } = keys(env);
  if (!id || !secret) return redirect(`/?error=${id ? 'no_client_secret' : secret ? 'no_client_id' : 'no_keys'}`);

  const state = random();
  const verifier = random();
  const github = new URL('https://github.com/login/oauth/authorize');
  github.search = new URLSearchParams({
    client_id: id,
    redirect_uri: `${url.origin}/`,
    state,
    code_challenge: await sha256(verifier),
    code_challenge_method: 'S256',
    // No scope on purpose: that gives read access to public information only.
  }).toString();
  return redirect(github.href, { 'set-cookie': cookie(url, `${state}.${verifier}`, 600) });
}

/** Swaps the one-time code for a token. Called by the page GitHub sends the visitor back to. */
async function finishSignIn(request: Request, url: URL, env: Env) {
  const reply = (status: number, body: unknown) =>
    Response.json(body, { status, headers: { 'cache-control': 'no-store', 'set-cookie': cookie(url, '', 0) } });

  if (request.headers.get('origin') !== url.origin) return reply(403, { error: 'Wrong origin.' });

  const body = (await request.json().catch(() => null)) as { code?: unknown; state?: unknown } | null;
  const saved = request.headers.get('cookie')?.match(new RegExp(`(?:^|; )${COOKIE}=([\\w-]+)\\.([\\w-]+)`));
  if (typeof body?.code !== 'string' || !saved || body.state !== saved[1]) {
    return reply(400, { error: 'This sign-in has expired. Try again.' });
  }

  const { id, secret } = keys(env);
  const result: { access_token?: string } = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: id,
      client_secret: secret,
      code: body.code,
      redirect_uri: `${url.origin}/`,
      code_verifier: saved[2],
    }),
  })
    .then((answer) => answer.json())
    .catch(() => ({})); // GitHub is down, or sent something odd
  if (!result.access_token) return reply(502, { error: 'GitHub did not accept this sign-in. Try again.' });
  return reply(200, { token: result.access_token });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/auth/login') return startSignIn(url, env);
    if (request.method === 'POST' && url.pathname === '/auth/token') return finishSignIn(request, url, env);
    return new Response('Not found', { status: 404 });
  },
};
