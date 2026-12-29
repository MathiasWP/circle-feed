# Circle Feed

A simple feed of GitHub repos, found by people whose taste you trust. You pick a few people, and choose whether to also include the people they follow.

![The feed page, with made-up people and repos](docs/feed.png)

Everyone who visits signs in with GitHub and gets their own feed. It runs in the visitor's browser and asks GitHub directly, using their own hourly limit. There is no database: picks and results stay in that browser. The only server code is a small sign-in step.

## Put it online for free

It runs on Cloudflare's free Workers plan. Page views are free and unlimited there, and the sign-in step fits well within the free 100,000 requests a day. Stay on the free plan and there is nothing to be billed for.

You need [Node.js](https://nodejs.org) 22.19 or newer and a free [Cloudflare account](https://dash.cloudflare.com/sign-up).

**1. Deploy the site**

```bash
npm install
npx wrangler login
npm run deploy
```

The last command prints your address, such as `https://circle-feed.your-name.workers.dev`.

**2. Register it with GitHub**

[Create an OAuth app](https://github.com/settings/applications/new) and use your address for both the homepage URL and the authorization callback URL. Then generate a client secret on the app's page. If GitHub offers expiring tokens, leave them off.

**3. Give the site its keys**

Each command asks you to paste a value. They are stored by Cloudflare, never in this repo.

```bash
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```

Sign-in works right away. To publish later changes, run `npm run deploy` again.

## Run it on your computer

```bash
npm install
npm run dev
```

Open the address it prints and choose "Use a token instead". The page links to where you create one. Sign in with GitHub only works on the deployed site.

If GitHub refuses to list who people follow or star with a fine-grained token, use a [classic token](https://github.com/settings/tokens/new) with no scopes ticked.

## How it works

**What it reads.** For each person: their 30 latest stars, 5 newest repos, and the latest release of the 5 repos they pushed to last. Results are kept for a year, so the feed's history grows over time.

**When it updates.** When you save your picks, when you press Update, and when you open the page and the last update is over 12 hours old. The page has to stay open while it updates. If you close it, it carries on next time.

**How far out.** The slider goes from your picks only, to people followed by at least 5, 4, 3 or 2 of your picks, to anyone they follow.

**How it ranks.** A repo scores higher when more people starred it, when those people are closer to you, and when it happened recently. Repos that are already famous are pushed down. All the numbers are in `WEIGHTS` at the top of `src/feed.ts`.

**Limits.** It reads up to 1,000 follows per pick and includes up to 1,500 people, starting with those most of your picks follow. If GitHub's hourly limit is close, it pauses and tells you when the limit resets.

**Privacy.** Signing in asks for no permissions, so GitHub only allows reading public information. The access token goes to the visitor's browser and is not stored on the server. Signing out removes the token, picks and feed from the browser. Picks don't follow you to another browser or device.

## Code

| File | What it does |
| --- | --- |
| `src/app.ts` | The page |
| `src/github.ts` | Queries to GitHub |
| `src/sync.ts` | Decides who to check, and when |
| `src/store.ts`, `src/db.ts` | What the app knows, saved in the browser |
| `src/feed.ts` | Ranking and filters |
| `src/session.ts` | Signing in, browser side |
| `worker/index.ts` | Signing in, server side |

Run the tests with `npm test` and `npm run check`. They use a pretend GitHub built from GitHub's published schema.
