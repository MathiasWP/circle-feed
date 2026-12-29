# Circle Feed

A simple feed of GitHub repos, found by people whose taste you trust. You pick a few people, and choose whether to also include the people they follow.

It runs on your own computer. Your token and data stay there.

![The feed page, with made-up people and repos](docs/feed.png)

## Start

You need [Node.js](https://nodejs.org) 22.18 or newer. There is nothing to install.

1. [Create a fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new). Keep repository access on public repositories and add no extra permissions.
2. Copy `.env.example` to `.env` and paste the token after `GITHUB_TOKEN=`.
3. Run `npm start` and open http://localhost:3737.

If GitHub refuses to list who people follow or star with that token, use a [classic token](https://github.com/settings/tokens/new) with no scopes ticked.

## How it works

**What it reads.** For each person: their 30 latest stars, 5 newest repos, and the latest release of the 5 repos they pushed to last. Results are kept in `circle-feed.db`, so the feed's history grows over time.

**When it updates.** When you save your picks, when you press Update, and every 12 hours while the app is running. Anyone checked within the last hour is skipped.

**How far out.** The slider goes from your picks only, to anyone they follow, to people followed by at least 2, 3, 4 or 5 of your picks.

**How it ranks.** A repo scores higher when more people starred it, when those people are closer to you, and when it happened recently. Repos that are already famous are pushed down. All the numbers are in `WEIGHTS` at the top of `src/feed.ts`.

**Limits.** It reads up to 1,000 follows per pick and checks up to 1,500 people, starting with those most of your picks follow. If GitHub's hourly limit is close, it pauses and tells you when the limit resets. Both numbers can be changed in `.env`.

## Code

| File | What it does |
| --- | --- |
| `src/github.ts` | Queries to GitHub |
| `src/sync.ts` | Decides who to check, and when |
| `src/store.ts` | SQLite storage |
| `src/feed.ts` | Ranking and filters |
| `src/server.ts` | Web server |
| `public/` | The page: plain HTML, CSS and JavaScript, no build step |

To run the tests, use `npm install`, then `npm test` and `npm run check`. The tests run against a pretend GitHub built from GitHub's published schema.
