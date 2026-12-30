# Circle Feed

A simple feed of GitHub repos, found by people whose taste you trust. You pick a few people, and it finds the most valuable people around them.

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

**What it reads.** The latest 30 stars of each pick and 20 of everyone else, their newest repos, and releases if you turn those on. Someone read before is only asked for their latest few things. Results are kept for a year, so the feed's history grows over time.

**How it stays fast.** What people starred comes from GitHub's REST API, one quick request per person, about seven a second. That stays just below its limit of 900 a minute, since a browser sends two for each. New repos, followers, pictures and who follows whom come from the GraphQL API, which can ask about many at once but gets 60 seconds of GitHub's computing time per minute. While it updates, the top of the page shows about how long is left. The circle list shows how long the last update took and how much of the free hourly allowance it used.

**When it updates.** When you save your picks or press Update. It also catches up quietly when you open the page: picks after an hour, everyone else after 12. Only people who could be in your circle are checked. The page has to stay open meanwhile, and it carries on where it left off if it was cut short.

**Your circle.** Everyone your picks follow is a candidate, and the most valuable 25, 75 or 200 of them make it in. Someone ranks higher when more of your picks follow them (a pick who follows few people counts more), when they star the same repos as you and your picks (shared small repos count more than famous ones), and when they star regularly without starring everything. Having some followers helps, being famous doesn't. The 30 best of them also act as scouts: someone at least 3 of them follow becomes a candidate too, even if none of your picks follows them. The app reads twice as many people as fit, then keeps the best half. Tap the faces to see who is in and why, to turn someone into a pick, or to hide them. The numbers are in `src/circle.ts`.

**Variety.** People who star the same repos, owners and topics are seen as one crowd. The more of a crowd is in your circle, the harder it gets for the next one to join. When a crowd stars the same repo, each further person adds a little less, and in the feed, repos found by the same crowd, or with the same owner, topic or language, make room for others. It works this out from the stars alone, without a list of crowds. The numbers are in `src/variety.ts`.

**Where repos come from.** Each repo shows which of your picks led to it through people around them. Tap a pick's name to see only what they bring in.

**How it ranks.** A repo scores higher when more people starred it, when those people are closer to you, and when it happened recently. Repos that are already famous are pushed down. Making a repo only counts for much once others have starred it. All the numbers are in `WEIGHTS` at the top of `src/feed.ts`.

**Limits.** It reads up to 1,000 follows per pick. If GitHub's hourly limit is close, it pauses and tells you when the limit resets.

**Privacy.** Signing in asks for no permissions, so GitHub only allows reading public information. The access token goes to the visitor's browser and is not stored on the server. Signing out removes the token, picks and feed from the browser. Picks don't follow you to another browser or device. "Save my data as a file", at the bottom of the circle list, saves a copy without the token.

**Shortcuts.** `j` and `k` move between repos and Enter opens one. `/` searches and `r` updates.

## Code

| File | What it does |
| --- | --- |
| `src/app.ts` | The page |
| `src/circle.ts` | Who belongs in your circle |
| `src/variety.ts` | Which people are one crowd, and how to mix them |
| `src/github.ts` | Queries to GitHub |
| `src/sync.ts` | Decides who to check, and when |
| `src/store.ts`, `src/db.ts` | What the app knows, saved in the browser |
| `src/feed.ts` | Ranking and filters |
| `src/session.ts` | Signing in, browser side |
| `worker/index.ts` | Signing in, server side |

The font is [Mona Sans](https://github.com/github/mona-sans).

Run the tests with `npm test` and `npm run check`. They use a pretend GitHub built from GitHub's published schema. `test/real.test.ts` checks the ranking on a real circle of 522 people and 6,000 repos, with all names replaced by numbers.
