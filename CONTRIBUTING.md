# Contributing

Thanks for helping. Small, focused pull requests are easiest to review.

## Setup

```sh
git clone https://github.com/victor-studios/indexnow-action.git
cd indexnow-action
npm ci
npm test
```

You need Node 20.12 or newer.

## Before you open a pull request

```sh
npm run lint        # Biome: formatting and lint rules (npm run format fixes most of it)
npm run typecheck   # TypeScript, strict
npm test            # Vitest
npm run build       # rebuilds lib/ and dist/action.mjs
```

**Commit `dist/action.mjs`** when you change anything under `src/`. GitHub runs the Action from that file, and CI fails if it is out of date.

## Rules for tests

- **No test may call the real IndexNow API or any outside host.** `tests/setup.ts` blocks every request that is not to `127.0.0.1`. Use `startSite()` (a real local server) or `fakeFetch()` from `tests/helpers.ts`.
- Use `example.com` and made-up keys in fixtures. Never a real site's key.
- A bug fix comes with a test that fails without the fix.

## Code style

- TypeScript, ESM, no runtime dependencies. If you think one is needed, open an issue first.
- Messages a user will read are plain sentences that say what to do next.
- Never print a full URL found in someone's build output; print the host. URLs can carry credentials.

## Adding a host to the default leak list

`isLocalHost()` in `src/leaks.ts` holds the built-in list. Add a host there only if it can never be a real public site (a loopback name, a private range, a wildcard-DNS service). Hosting-provider preview domains such as `*.vercel.app` stay opt-in through `forbidden-hosts`, because some people run production sites on them.

## Releasing (maintainers)

1. Update `CHANGELOG.md` and the version in `package.json`.
2. `npm run build` and commit, including `dist/`.
3. Tag `vX.Y.Z` and move the major tag (`v0`) to the same commit.

## Response times

This project is maintained by a small team. We aim to reply to every issue and pull request within 7 days, often sooner; a full review of a larger change can take longer. Small, focused pull requests with a test are the quickest to review and merge. For a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.
