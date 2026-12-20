# indexnow-action

[![CI](https://github.com/victor-studios/indexnow-action/actions/workflows/ci.yml/badge.svg)](https://github.com/victor-studios/indexnow-action/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/victor-studios/indexnow-action/badge)](https://scorecard.dev/viewer/?uri=github.com/victor-studios/indexnow-action)

A GitHub Action and CLI that submits your sitemap to [IndexNow](https://www.indexnow.org/) after each deploy, and fails the build if a canonical or `og:url` tag points at localhost or a staging host.

- **Follows sitemap index files**, however many shards, and sends the URLs in batches of 10,000 (the protocol limit).
- **Only sends what IndexNow will accept**: duplicates are dropped, and URLs on another host are skipped and listed instead of getting the whole batch refused with a 422.
- **Checks your key file first**, so a missing or wrong `<key>.txt` is reported as that, not as a bare 403.
- **Catches leaked hosts**: scans the built site for canonical, `og:url`, JSON-LD, sitemap, `llms.txt` and `robots.txt` URLs on `localhost`, private addresses or any host you name (`*.vercel.app`, `staging.example.com`). When it finds one, nothing is submitted.
- **No dependencies.** The Action is one bundled file; the CLI needs only Node 20.12 or newer.

> **Google does not use IndexNow.** Submitting here does nothing for Google Search. IndexNow is read by Microsoft Bing, Yandex, Naver, Seznam.cz and Yep ([current list](https://www.indexnow.org/searchengines.json)). For Google, keep an accurate sitemap and use Search Console. Also: IndexNow tells an engine that a URL changed. It does not promise the URL will be crawled or indexed.

## Quick start (GitHub Action)

1. **Make a key.** Any 8 to 128 characters from `a-z`, `A-Z`, `0-9` and `-`. For example:

   ```sh
   openssl rand -hex 16
   ```

2. **Serve the key file.** Create a text file named `<key>.txt` whose only content is the key, at the root of your site. In most frameworks that means `public/<key>.txt`. After the next deploy, `https://example.com/<key>.txt` must return the key.

3. **Store the key** as a repository variable named `INDEXNOW_KEY` (Settings → Secrets and variables → Actions → Variables). The key is public by design (anyone can read the key file), so a variable is enough. A secret works too.

4. **Add the workflow** at `.github/workflows/indexnow.yml`:

   ```yaml
   name: IndexNow
   on:
     push:
       branches: [main]

   jobs:
     submit:
       runs-on: ubuntu-latest
       steps:
         - uses: victor-studios/indexnow-action@v0
           with:
             host: example.com
             key: ${{ vars.INDEXNOW_KEY }}
   ```

   With only `host` and `key`, the Action reads `https://example.com/sitemap.xml`, follows any sitemap index, and submits every URL on `example.com`.

If your host deploys on its own after the push (Vercel, Netlify, Cloudflare Pages), run the workflow on `deployment_status` or on a schedule instead, so the new pages are live before you announce them. See [`examples/`](examples).

Try it first with `dry-run: "true"`: it does everything except the POST.

### Pin a version

`@v0` follows the latest 0.x release, so you get fixes without editing the workflow. To control exactly what runs, pin a release tag, or a full commit SHA with the tag as a comment (Dependabot can update both):

```yaml
- uses: victor-studios/indexnow-action@v0.1.0
  with:
    host: example.com
    key: ${{ vars.INDEXNOW_KEY }}

# or, immutable:
- uses: victor-studios/indexnow-action@66d05da868cd5ac45252ba967b8da65a426e2a75 # v0.1.0
```

Inputs marked as new in [CHANGELOG.md](CHANGELOG.md) under "Unreleased" (`limit`, RSS and Atom feeds) need the next release.

## A real example: check the build, then submit what changed

```yaml
steps:
  - uses: actions/checkout@v4
  - run: npm ci && npm run build

  # Fails the job if any built page would ship a localhost or preview URL.
  - name: Check the build for leaked hosts
    uses: victor-studios/indexnow-action@v0
    with:
      host: example.com
      check-dir: .next/server/app   # or out, dist, _site
      forbidden-hosts: "*.vercel.app, staging.example.com"
      expect-host: "true"
      require: canonical,og:url
      check-only: "true"

  # ... deploy ...

  - name: Submit pages changed in the last day
    uses: victor-studios/indexnow-action@v0
    with:
      host: example.com
      key: ${{ vars.INDEXNOW_KEY }}
      since: 24h
```

What a caught leak looks like in the job log:

```text
Checked 212 pages, 3 XML files and 2 text files in .next/server/app: 2 leaked URLs
  blog/first-post.html: canonical points at localhost:3000 (local or private host)
  blog/first-post.html: og:url points at localhost:3000 (local or private host)
Error: blog/first-post.html: canonical points at localhost:3000 (local or private host)
```

Only the host is printed, never the full URL, so a token in a query string cannot end up in your logs.

## Action inputs

| Input | Default | What it does |
| --- | --- | --- |
| `host` | required | Your site's host, for example `example.com`. Every submitted URL must be on exactly this host (`www.example.com` is a different host). |
| `key` | | Your IndexNow key. Not needed with `key-file-dir` or `check-only`. |
| `key-file-dir` | | Folder in the checkout that holds `<key>.txt`, for example `public`. The key is read from the file name. |
| `key-location` | `https://<host>/<key>.txt` | Where the key file is served, if not at the root. |
| `sitemap-url` | `https://<host>/sitemap.xml` | Sitemap or sitemap index to read. Gzipped sitemaps work. An RSS 2.0 or Atom feed works too: each item's `<link>` (Atom: the `rel="alternate"` link) is submitted, and `since` reads `<pubDate>` (Atom: `<updated>`). |
| `urls` | | URLs or paths to submit, one per line or comma-separated. Used as well as `sitemap-url` when both are set; used alone when `sitemap-url` is not set. |
| `since` | | Only submit sitemap entries whose `<lastmod>` is within a span (`90m`, `24h`, `7d`, `2w`) or after a date (`2026-01-31`). Entries without `<lastmod>` are left out. |
| `dry-run` | `false` | Do everything except the POST to IndexNow. |
| `endpoint` | `https://api.indexnow.org/indexnow` | IndexNow endpoint. Engines share submissions, so one endpoint is enough. |
| `batch-size` | `10000` | URLs per request (1 to 10,000). |
| `limit` | | Submit at most this many URLs, counted after duplicates and off-host URLs are dropped. Handy for a first try on a large site. |
| `verify-key` | `true` | Fetch the key file first and stop if it is missing or wrong. |
| `check-dir` | | Folder of built output to scan for leaked hosts before anything is submitted. |
| `check-pages` | `0` | Fetch this many of the URLs about to be submitted and scan the live pages too. |
| `forbidden-hosts` | | Extra hosts to reject. Exact (`staging.example.com`) or wildcard (`*.vercel.app`). |
| `expect-host` | `false` | Require canonical and `og:url` to be on `host`. |
| `require` | | Surfaces that must appear at least once in `check-dir`: any of `canonical`, `og:url`, `twitter:url`, `og:image`, `twitter:image`, `refresh`, `alternate`, `JSON-LD`, `sitemap`, `llms.txt`, `robots.txt`. Catches a build that silently lost its canonical tags. |
| `check-only` | `false` | Run the checks and submit nothing. |
| `fail-on-error` | `true` | `false` turns a refused submission into a warning. A leaked URL always fails the job. |

Outputs: `submitted`, `skipped`, `batches`, `leaks`, `ok`.

## CLI

The npm package `@victor-studios/indexnow-action` is not published yet. Until it is, build the CLI from a clone (Node 20.12 or newer):

```sh
git clone https://github.com/victor-studios/indexnow-action.git
cd indexnow-action
npm ci && npm run build:lib
node lib/cli.js --host example.com --key "$INDEXNOW_KEY"
```

The command is called `indexnow-submit` (it is what `npm install` puts on your path once the package is on npm). The examples below use that name:

```sh
# The whole sitemap (index files followed)
indexnow-submit --host example.com --key-file-dir public

# Just a few pages; paths are resolved against the host
indexnow-submit --host example.com --key "$INDEXNOW_KEY" /pricing /blog/new-post

# URLs from another command
git diff --name-only HEAD~1 | my-path-mapper | indexnow-submit --host example.com --key "$INDEXNOW_KEY" --stdin

# See what would be sent
indexnow-submit --host example.com --key "$INDEXNOW_KEY" --since 7d --dry-run

# Only the leak check, on a built site. No key or host needed.
indexnow-submit check out --forbid "*.vercel.app,staging.example.com"
```

`indexnow-submit --help` lists every option. `INDEXNOW_HOST` and `INDEXNOW_KEY` are read from the environment when the flags are absent. Exit codes: `0` success, `1` a check or submission failed, `2` bad usage. `--json` prints the full result for scripts.

## Library

The same npm note applies: until the package is published, import from a built clone.

```ts
import { checkDir, collectSitemap, prepareUrls, submitUrls } from "@victor-studios/indexnow-action";

const { entries } = await collectSitemap("https://example.com/sitemap.xml");
const { urls, skipped } = prepareUrls("example.com", entries.map((entry) => entry.loc));
const result = await submitUrls({ host: "example.com", key: process.env.INDEXNOW_KEY!, urls });
console.log(result.submitted, result.batches);

const leaks = await checkDir("out", { forbiddenHosts: ["*.vercel.app"], expectHost: "example.com" });
if (!leaks.ok) process.exit(1);
```

Everything is typed. `run()` is the whole pipeline as the Action runs it. Every network function takes an optional `fetch`, so you can test your own code without touching the network.

## What the leak check looks at

| Surface | Where |
| --- | --- |
| `canonical` | `<link rel="canonical" href>` |
| `og:url` | `<meta property="og:url" content>` |
| `twitter:url` | `<meta name="twitter:url" content>` |
| `og:image` | `<meta property="og:image" content>` (also `og:image:url` and `og:image:secure_url`) |
| `twitter:image` | `<meta name="twitter:image" content>` |
| `refresh` | the URL after `url=` in `<meta http-equiv="refresh" content>` |
| `alternate` | `<link rel="alternate" hreflang href>` |
| `JSON-LD` | every URL inside `<script type="application/ld+json">` |
| `sitemap` | every URL in `*.xml` |
| `llms.txt`, `robots.txt` | every URL in those files |

Rejected by default: `localhost` and `*.localhost`, loopback and private IP ranges (`127.*`, `10.*`, `192.168.*`, `172.16–31.*`, `169.254.*`, `::1`, `fc00::/7`), `*.local`, `*.test`, `*.internal`, `*.lan`, `*.home.arpa`, IPv4 addresses written inside IPv6 (`::ffff:127.0.0.1`), and wildcard-DNS preview names (`*.sslip.io`, `*.nip.io`, `*.xip.io`, `*.lvh.me`, `*.localtest.me`). Add your own with `forbidden-hosts`.

HTML entities and JSON escapes are decoded first, so `http://&#108;ocalhost` and `http:\/\/localhost` are both caught. Next.js prerender files (`sitemap.xml.body`, `llms.txt.body`) are read as what they are. The scanner uses pattern matching, not a full HTML parser: it reads rendered `<link>`, `<meta>` and JSON-LD tags, which is what crawlers read too.

## When a submission is refused

| Status | Meaning | Usual fix |
| --- | --- | --- |
| 200 | Received. | |
| 202 | Received; the engine has not validated the key yet. | Nothing. Check the key file is live. |
| 400 | Bad request. | Open an issue: this tool built a body the endpoint did not like. |
| 403 | The key is not valid. | The key file is missing, or its content is not exactly the key. |
| 422 | A URL is not on `host`, or the key does not match. | Check `host` (apex or `www`?) and `key-location`. |
| 429 | Too many requests. | Submit less often; use `since`. The tool retries twice, honouring `Retry-After`. |

## How it compares

| | indexnow-action | [bojieyang/indexnow-action](https://github.com/bojieyang/indexnow-action) | Official IndexNow plugins (WordPress, Cloudflare) |
| --- | --- | --- | --- |
| Sitemap index files | Yes, nested | Yes | Not needed |
| RSS and Atom feeds as a source | Yes | Yes | Not needed |
| `lastmod` filter | `since` (span or date) | `since` + `since-unit`, on by default | Automatic |
| URLs per run | All of them, or `limit`; 10,000 per request | `limit`, default 100 | Automatic |
| Skips off-host URLs, checks the key file first | Yes | Not documented | Not needed |
| Canonical / `og:url` leak check | **Yes** | No | No |
| CLI and library | Yes | No | No |
| Setup | Workflow file | Workflow file | **Nothing to write**: install and it submits on every change |

Where the others are better: if your site runs on WordPress or behind Cloudflare, the official integrations need no workflow at all and submit the moment content changes. Use them. `bojieyang/indexnow-action` reads RSS and Atom feeds, has been in use for longer, and submits only recently changed URLs by default, which is the polite default this tool makes you opt into with `since`.

Facts about `bojieyang/indexnow-action` are from its README as of December 2026. We have not tested it.

## Limits and honest notes

- IndexNow is a notification, not a guarantee. Engines decide what to crawl.
- Do not resubmit unchanged URLs every deploy on a large site. Use `since` (it needs real `<lastmod>` dates in your sitemap) or pass the changed URLs yourself.
- The key is public by design. Its only job is to prove you control the host. Rotate it by publishing a new key file.
- `host` is strict because the protocol is: `example.com` and `www.example.com` need separate submissions.

## Related

[next-indexing-kit](https://github.com/victor-studios/next-indexing-kit) (one indexing switch for Next.js sites); [ai-crawlers](https://github.com/victor-studios/ai-crawlers) (verified AI crawler data); [honest-lint](https://github.com/victor-studios/honest-lint) (check articles before they are published).

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). The test suite never calls the real IndexNow API; it uses a local server.

## Licence

[MIT](LICENSE) © Victor Studios

---

Built by [Victor Studios](https://github.com/victor-studios). Documentation: [victor-studios.github.io/open-source](https://victor-studios.github.io/open-source/packages/indexnow-action). Extracted from the scripts our own sites run on every build and deploy.
