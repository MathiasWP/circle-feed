# Circle Feed

A simple feed of GitHub repos, found by people whose taste you trust. You pick a few people, and choose whether to also include the people they follow.

![The feed page, with made-up people and repos](docs/feed.png)

Everyone who visits signs in with GitHub and gets their own feed. It runs in the visitor's browser and asks GitHub directly, using their own hourly limit. There is no database: picks and results stay in that browser. The only server code is a small sign-in step.

## Put it online for free

It runs on Cloudflare's free Workers plan. Page views are free and unlimited there, and the sign-in step fits well within the free 100,000 requests a day. Stay on the free plan and there is nothing to be billed for.

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up). Everything below works in a browser, also on a phone.

**1. Deploy the site**

In the [Cloudflare dashboard](https://dash.cloudflare.com), open Workers & Pages, choose Create application, then GitHub, and pick this repo. Keep the name `circle-feed` and the suggested settings, and choose Save and Deploy. You get an address such as `https://circle-feed.your-name.workers.dev`.

From then on, every change to `main` is published by itself.

**2. Register it with GitHub**

[Create an OAuth app](https://github.com/settings/applications/new) and use your address for both the homepage URL and the authorization callback URL. Then generate a client secret on the app's page. If GitHub offers expiring tokens, leave them off.

**3. Give the site its keys**

In Cloudflare, open the `circle-feed` Worker, then Settings, and find Variables and Secrets. Add two with the type Secret, then choose Deploy:

- `GITHUB_CLIENT_ID`
- `GITHUB_CLIENT_SECRET`

They are stored by Cloudflare, never in this repo. Sign-in works right away.

**From a terminal instead.** With [Node.js](https://nodejs.org) 22.19 or newer, run `npm install`, `npx wrangler login` and `npm run deploy` for step 1, and `npx wrangler secret put <name>` for each key in step 3.

## Run it on your computer

```bash
npm install
npm run dev
```

Open the address it prints and choose "Use a token instead". The page links to where you create one. Sign in with GitHub only works on the deployed site.

If GitHub refuses to list who people follow or star with a fine-grained token, use a [classic token](https://github.com/settings/tokens/new) with no scopes ticked.

## How it works

**What it reads.** For each person: their 30 latest stars, 5 newest repos, and the latest release of the 5 repos they pushed to last. Results are kept for a year, so the feed's history grows over time.

**When it updates.** When you save your picks, when you press Update, and when you open the page and the last update is over 12 hours old. The page has to stay open while it updates. If you close it or lose your connection, it carries on when you come back.

**How far out.** Drag along the line of faces to go from your picks only, to people followed by at least 5, 4, 3 or 2 of your picks, to anyone they follow.

**How it ranks.** A repo scores higher when more people starred it, when those people are closer to you, and when it happened recently. Repos that are already famous are pushed down. All the numbers are in `WEIGHTS` at the top of `src/feed.ts`.

**Limits.** It reads up to 1,000 follows per pick and includes up to 1,500 people, starting with those most of your picks follow. If GitHub's hourly limit is close, it pauses and tells you when the limit resets.

**Privacy.** Signing in asks for no permissions, so GitHub only allows reading public information. The access token goes to the visitor's browser and is not stored on the server. Signing out removes the token, picks and feed from the browser. Picks don't follow you to another browser or device.

**Shortcuts.** `j` and `k` move between repos and Enter opens one. `/` searches, `r` updates and `d` switches between light and dark.

## Code

| File | What it does |
| --- | --- |
| `src/app.ts` | The page |
| `src/rail.ts` | The line of faces you drag along to choose how far out to go |
| `src/github.ts` | Queries to GitHub |
| `src/sync.ts` | Decides who to check, and when |
| `src/store.ts`, `src/db.ts` | What the app knows, saved in the browser |
| `src/feed.ts` | Ranking and filters |
| `src/theme.ts`, `public/theme.js` | Light and dark |
| `src/session.ts` | Signing in, browser side |
| `worker/index.ts` | Signing in, server side |

The fonts are [Mona Sans](https://github.com/github/mona-sans) and [Monaspace](https://github.com/githubnext/monaspace), and many small design details are inspired by [Anthony Fu's design layer](https://github.com/antfu/design).

Run the tests with `npm test` and `npm run check`. They use a pretend GitHub built from GitHub's published schema.
