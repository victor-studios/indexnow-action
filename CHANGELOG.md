# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-15

First version.

### Added

- GitHub Action (`action.yml`, Node 24, one bundled file) that reads a sitemap or sitemap index and submits the URLs to IndexNow in batches of up to 10,000.
- `indexnow-submit` CLI with the same behaviour, plus `indexnow-submit check <dir>`.
- Library API: `run`, `collectSitemap`, `parseSitemap`, `prepareUrls`, `submitUrls`, `verifyKeyFile`, `findKeyFile`, `checkDir`, `scanHtml`, `judgeUrls`.
- Leak check for canonical, `og:url`, `twitter:url`, hreflang alternates, JSON-LD, sitemap, `llms.txt` and `robots.txt` URLs that point at localhost, a private address or a listed host.
- `since` filter on sitemap `<lastmod>`, `dry-run`, key-file pre-check, retries on 429 and 5xx with `Retry-After`.
