import {
  type BatchResult,
  DEFAULT_ENDPOINT,
  type FetchLike,
  MAX_BATCH_SIZE,
  type SkippedUrl,
  assertValidKey,
  defaultKeyLocation,
  findKeyFile,
  normalizeHost,
  prepareUrls,
  submitUrls,
  verifyKeyFile,
} from "./indexnow.js";
import { type CheckDirResult, type Finding, type Surface, checkDir, formatFinding, judgeUrls, scanHtml } from "./leaks.js";
import { collectSitemap, filterSince, parseSince } from "./sitemap.js";

export interface RunOptions {
  /** The site's host, for example `example.com`. A full origin is accepted too. */
  host: string;
  /** The IndexNow key. Leave out when `keyFileDir` is set. */
  key?: string;
  /** Folder holding `<key>.txt` (for example `public`); the key is read from the file name. */
  keyFileDir?: string;
  /** Where the key file is served. Default `https://<host>/<key>.txt`. */
  keyLocation?: string;
  /** Sitemap or sitemap index to read. Default `https://<host>/sitemap.xml` when no `urls` are given. */
  sitemapUrl?: string;
  /** URLs or paths to submit instead of (or as well as) the sitemap. */
  urls?: readonly string[];
  /** Only submit sitemap entries modified since this span (`24h`, `7d`) or date. */
  since?: string;
  dryRun?: boolean;
  endpoint?: string;
  batchSize?: number;
  /** Submit at most this many URLs, counted after duplicates and off-host URLs are dropped. */
  limit?: number;
  /** Fetch the key file first and stop if it is missing or wrong. Default true. */
  verifyKey?: boolean;
  /** Folder of built output to scan for leaked hosts before anything is submitted. */
  checkDir?: string;
  /** Fetch this many of the URLs about to be submitted and scan them too. Default 0. */
  checkPages?: number;
  forbiddenHosts?: readonly string[];
  /** Require canonical and og:url to be on `host`. */
  expectHost?: boolean;
  /** Surfaces that must appear at least once in `checkDir`. */
  require?: readonly Surface[];
  /** Run the checks only; submit nothing. */
  checkOnly?: boolean;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: Date;
  log?: (line: string) => void;
}

export interface RunResult {
  ok: boolean;
  dryRun: boolean;
  host: string;
  /** URLs accepted by the endpoint (or that a dry run would have sent). */
  submitted: number;
  /** The exact list that was sent, or would have been. */
  urls: string[];
  skipped: SkippedUrl[];
  batches: BatchResult[];
  sitemaps: string[];
  findings: Finding[];
  errors: string[];
}

async function checkLivePages(
  urls: readonly string[],
  count: number,
  options: RunOptions,
  host: string,
): Promise<{ findings: Finding[]; errors: string[] }> {
  const fetchImpl = options.fetch ?? fetch;
  const findings: Finding[] = [];
  const errors: string[] = [];
  for (const url of urls.slice(0, count)) {
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: "text/html" },
        signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      });
      if (!response.ok) {
        errors.push(`${url}: page answered ${response.status}`);
        continue;
      }
      const scanned = scanHtml(await response.text());
      for (const error of scanned.errors) errors.push(`${url}: ${error}`);
      findings.push(
        ...judgeUrls(url, scanned.urls, {
          forbiddenHosts: options.forbiddenHosts,
          expectHost: options.expectHost ? host : undefined,
        }),
      );
    } catch (error) {
      errors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { findings, errors };
}

/**
 * The whole job, as the Action and the CLI run it:
 * scan the build for leaked hosts, read the sitemap, check the key file, submit in batches.
 * Nothing is submitted when a check fails.
 */
export async function run(options: RunOptions): Promise<RunResult> {
  const log = options.log ?? (() => {});
  const host = normalizeHost(options.host);
  const result: RunResult = {
    ok: false,
    dryRun: options.dryRun === true,
    host,
    submitted: 0,
    urls: [],
    skipped: [],
    batches: [],
    sitemaps: [],
    findings: [],
    errors: [],
  };

  if (options.checkDir) {
    const checked: CheckDirResult = await checkDir(options.checkDir, {
      forbiddenHosts: options.forbiddenHosts,
      expectHost: options.expectHost ? host : undefined,
      require: options.require,
    });
    result.findings.push(...checked.findings);
    result.errors.push(...checked.errors);
    log(
      `Checked ${checked.files.html} pages, ${checked.files.sitemap} XML files and ${checked.files.text} text files in ${options.checkDir}: ${checked.findings.length} leaked URL${checked.findings.length === 1 ? "" : "s"}`,
    );
    for (const finding of checked.findings) log(`  ${formatFinding(finding)}`);
    for (const error of checked.errors) log(`  ${error}`);
    if (!checked.ok) return result;
  }
  if (options.checkOnly && !options.checkPages) {
    result.ok = true;
    return result;
  }

  const inputs: string[] = [...(options.urls ?? [])];
  const sitemapUrl = options.sitemapUrl || (inputs.length === 0 ? `https://${host}/sitemap.xml` : undefined);
  if (sitemapUrl) {
    const collected = await collectSitemap(sitemapUrl, { fetch: options.fetch, timeoutMs: options.timeoutMs });
    result.sitemaps = collected.sitemaps;
    let entries = collected.entries;
    log(`Read ${collected.sitemaps.length} sitemap file${collected.sitemaps.length === 1 ? "" : "s"}: ${entries.length} URLs`);
    if (options.since) {
      const cutoff = parseSince(options.since, options.now);
      const filtered = filterSince(entries, cutoff);
      entries = filtered.kept;
      log(`Kept ${entries.length} modified since ${cutoff.toISOString()} (${filtered.dropped} older or undated)`);
    }
    for (const entry of entries) inputs.push(entry.loc);
  }

  const prepared = prepareUrls(host, inputs);
  result.skipped = prepared.skipped;
  if (prepared.skipped.length > 0) {
    log(`Skipped ${prepared.skipped.length} URL${prepared.skipped.length === 1 ? "" : "s"} that IndexNow would refuse:`);
    for (const item of prepared.skipped.slice(0, 20)) log(`  ${item.url} (${item.reason})`);
    if (prepared.skipped.length > 20) log(`  ...and ${prepared.skipped.length - 20} more`);
  }
  if (options.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit < 1)
      throw new Error(`limit must be a whole number of at least 1, got ${options.limit}`);
    const leftOut = prepared.urls.length - options.limit;
    if (leftOut > 0) {
      prepared.urls = prepared.urls.slice(0, options.limit);
      log(`Limit ${options.limit}: left out ${leftOut} URL${leftOut === 1 ? "" : "s"}`);
    }
  }
  result.urls = prepared.urls;

  if (options.checkPages && options.checkPages > 0 && prepared.urls.length > 0) {
    const live = await checkLivePages(prepared.urls, options.checkPages, options, host);
    result.findings.push(...live.findings);
    result.errors.push(...live.errors);
    log(
      `Fetched ${Math.min(options.checkPages, prepared.urls.length)} live pages: ${live.findings.length} leaked URL${live.findings.length === 1 ? "" : "s"}`,
    );
    for (const finding of live.findings) log(`  ${formatFinding(finding)}`);
    for (const error of live.errors) log(`  ${error}`);
    if (live.findings.length > 0 || live.errors.length > 0) return result;
  }
  if (options.checkOnly) {
    result.ok = true;
    return result;
  }

  if (prepared.urls.length === 0) {
    // Nothing changed is a normal outcome for a `since` run, not a failure.
    if (options.since && prepared.skipped.length === 0) {
      log("Nothing to submit.");
      result.ok = true;
      return result;
    }
    result.errors.push(`No URLs on ${host} to submit`);
    log(`No URLs on ${host} to submit.`);
    return result;
  }

  const key = options.key?.trim() || (options.keyFileDir ? findKeyFile(options.keyFileDir).key : "");
  if (!key) throw new Error("An IndexNow key is required: pass the key, or the folder that holds <key>.txt");
  assertValidKey(key);
  const keyLocation = options.keyLocation?.trim() || defaultKeyLocation(host, key);
  const dryRun = options.dryRun === true;

  if (!dryRun && options.verifyKey !== false) {
    const check = await verifyKeyFile(keyLocation, key, { fetch: options.fetch, timeoutMs: options.timeoutMs });
    if (!check.ok) {
      result.errors.push(check.message);
      log(`Key check failed: ${check.message}`);
      return result;
    }
    log(`Key check passed: ${check.message}`);
  }

  const submitted = await submitUrls({
    host,
    key,
    urls: prepared.urls,
    keyLocation,
    endpoint: options.endpoint || DEFAULT_ENDPOINT,
    batchSize: options.batchSize ?? MAX_BATCH_SIZE,
    dryRun,
    retries: options.retries,
    retryDelayMs: options.retryDelayMs,
    timeoutMs: options.timeoutMs,
    fetch: options.fetch,
    sleep: options.sleep,
  });
  result.batches = submitted.batches;
  result.submitted = submitted.submitted;
  for (const batch of submitted.batches) {
    log(`Batch ${batch.batch}/${submitted.batches.length}: ${batch.urls} URLs, ${batch.status || "-"} ${batch.message}`);
    if (!batch.ok) result.errors.push(`Batch ${batch.batch}: ${batch.message}`);
  }
  log(
    dryRun
      ? `Dry run: ${submitted.submitted} URLs on ${host} would be submitted in ${submitted.batches.length} request${submitted.batches.length === 1 ? "" : "s"}.`
      : `Submitted ${submitted.submitted} of ${prepared.urls.length} URLs on ${host}.`,
  );
  result.ok = submitted.ok;
  return result;
}
