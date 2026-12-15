# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- The leak check now flags IPv4 addresses written inside IPv6 (`http://[::ffff:127.0.0.1]/`), which slipped through before.
- A `check-dir` that does not exist now fails with a plain message instead of a raw `ENOENT`.
- `examples/nightly-full-sitemap.yml` never ran a full submission: `inputs.full && '' || '24h'` always gives `24h`. It now uses two steps.
- README: the npm package is not published yet; the CLI section now shows how to run it from a clone.

## [0.1.0] - 2026-12-15

First version.

### Added

- GitHub Action (`action.yml`, Node 24, one bundled file) that reads a sitemap or sitemap index and submits the URLs to IndexNow in batches of up to 10,000.
- `indexnow-submit` CLI with the same behaviour, plus `indexnow-submit check <dir>`.
- Library API: `run`, `collectSitemap`, `parseSitemap`, `prepareUrls`, `submitUrls`, `verifyKeyFile`, `findKeyFile`, `checkDir`, `scanHtml`, `judgeUrls`.
- Leak check for canonical, `og:url`, `twitter:url`, hreflang alternates, JSON-LD, sitemap, `llms.txt` and `robots.txt` URLs that point at localhost, a private address or a listed host.
- `since` filter on sitemap `<lastmod>`, `dry-run`, key-file pre-check, retries on 429 and 5xx with `Retry-After`.
