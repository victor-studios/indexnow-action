import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The shared endpoint. Every participating engine forwards submissions to the others. */
export const DEFAULT_ENDPOINT = "https://api.indexnow.org/indexnow";

/** IndexNow accepts at most 10,000 URLs in one POST. */
export const MAX_BATCH_SIZE = 10_000;

const KEY_PATTERN = /^[A-Za-z0-9-]{8,128}$/;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** An IndexNow key is 8 to 128 characters: a-z, A-Z, 0-9 and dashes. */
export function isValidKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

export function assertValidKey(key: string): void {
  if (!isValidKey(key)) {
    throw new Error("IndexNow key must be 8 to 128 characters: letters, numbers and dashes only");
  }
}

/**
 * Accepts `example.com`, `example.com:8443` or a full origin such as
 * `https://example.com/` and returns the lower-case host (with the port, if any).
 */
export function normalizeHost(input: string): string {
  const text = input.trim();
  if (!text) throw new Error("host is empty");
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Error(`host is not a valid hostname: ${text}`);
  }
  if (!url.host || url.username || url.password) throw new Error(`host is not a valid hostname: ${text}`);
  return url.host.toLowerCase();
}

export function defaultKeyLocation(host: string, key: string): string {
  return `https://${host}/${key}.txt`;
}

/**
 * Finds the key file in a folder of static files (for example `public/`).
 * The file is `<key>.txt` and its contents are the key. Exactly one such file must exist.
 */
export function findKeyFile(dir: string): { key: string; file: string } {
  const matches: { key: string; file: string }[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".txt")) continue;
    const key = name.slice(0, -4);
    if (!isValidKey(key)) continue;
    const file = join(dir, name);
    let body: string;
    try {
      body = readFileSync(file, "utf8").trim();
    } catch {
      continue;
    }
    if (body === key) matches.push({ key, file });
  }
  if (matches.length !== 1) {
    throw new Error(`Expected one IndexNow key file (<key>.txt whose contents are the key) in ${dir}, found ${matches.length}`);
  }
  return matches[0] as { key: string; file: string };
}

export interface SkippedUrl {
  url: string;
  reason: string;
}

export interface PreparedUrls {
  /** Absolute URLs on the host, without duplicates or fragments, in first-seen order. */
  urls: string[];
  /** Inputs left out, each with the reason. */
  skipped: SkippedUrl[];
}

/**
 * Turns a mixed list of absolute URLs and paths into the list IndexNow will accept:
 * paths are resolved against `https://<host>`, duplicates and fragments are dropped,
 * and anything that is not http(s) on exactly `host` is skipped with a reason.
 */
export function prepareUrls(host: string, inputs: readonly string[]): PreparedUrls {
  const wanted = normalizeHost(host);
  const urls: string[] = [];
  const seen = new Set<string>();
  const skipped: SkippedUrl[] = [];
  for (const raw of inputs) {
    const input = String(raw).trim();
    if (!input) continue;
    let url: URL;
    try {
      if (/^[a-z][a-z0-9+.-]*:/i.test(input)) url = new URL(input);
      else url = new URL(`/${input}`.replace(/\/{2,}/g, "/"), `https://${wanted}`);
    } catch {
      skipped.push({ url: input, reason: "not a valid URL" });
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      skipped.push({ url: input, reason: `unsupported scheme ${url.protocol}` });
      continue;
    }
    if (url.host.toLowerCase() !== wanted) {
      skipped.push({ url: input, reason: `host ${url.host} is not ${wanted}` });
      continue;
    }
    url.hash = "";
    const text = url.toString();
    if (seen.has(text)) continue;
    seen.add(text);
    urls.push(text);
  }
  return { urls, skipped };
}

export interface IndexNowPayload {
  host: string;
  key: string;
  keyLocation: string;
  urlList: string[];
}

/** Builds one request body. Throws when the key is malformed, the list is empty or too long. */
export function buildPayload(host: string, key: string, urls: readonly string[], keyLocation?: string): IndexNowPayload {
  assertValidKey(key);
  const cleanHost = normalizeHost(host);
  if (urls.length === 0) throw new Error("IndexNow needs at least one URL");
  if (urls.length > MAX_BATCH_SIZE) throw new Error(`IndexNow takes at most ${MAX_BATCH_SIZE} URLs per request`);
  return { host: cleanHost, key, keyLocation: keyLocation || defaultKeyLocation(cleanHost, key), urlList: [...urls] };
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new Error("batch size must be a positive whole number");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** What each documented IndexNow status code means, in plain words. */
export function explainStatus(status: number): string {
  switch (status) {
    case 200:
      return "OK: URLs received";
    case 202:
      return "Accepted: URLs received, key validation pending";
    case 400:
      return "Bad request: the request body is not in the expected format";
    case 403:
      return "Forbidden: the key is not valid (key file missing, or its contents do not match the key)";
    case 422:
      return "Unprocessable: a URL does not belong to the host, or the key does not match the protocol's schema";
    case 429:
      return "Too many requests: the engine suspects spam, slow down";
    default:
      return status >= 500 ? "Server error at the IndexNow endpoint" : `Unexpected status ${status}`;
  }
}

export interface BatchResult {
  /** 1-based batch number. */
  batch: number;
  urls: number;
  /** HTTP status, or 0 when the request never got an answer or was not sent. */
  status: number;
  ok: boolean;
  message: string;
}

export interface SubmitOptions {
  host: string;
  key: string;
  urls: readonly string[];
  keyLocation?: string;
  endpoint?: string;
  /** URLs per request, 1 to 10,000. Default 10,000. */
  batchSize?: number;
  /** Build and count the batches but send nothing. */
  dryRun?: boolean;
  /** Extra attempts after a 429, a 5xx or a network error. Default 2. */
  retries?: number;
  /** Base wait between attempts in milliseconds. Default 2000. */
  retryDelayMs?: number;
  timeoutMs?: number;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export interface SubmitResult {
  ok: boolean;
  dryRun: boolean;
  /** URLs in batches the endpoint accepted (or, in a dry run, would have been sent). */
  submitted: number;
  batches: BatchResult[];
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (!header) return;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 60) * 1000;
}

/**
 * Posts the URLs to IndexNow in batches. Stops at the first batch the endpoint
 * refuses: a bad key or host fails every batch the same way.
 */
export async function submitUrls(options: SubmitOptions): Promise<SubmitResult> {
  const {
    host,
    key,
    urls,
    keyLocation,
    endpoint = DEFAULT_ENDPOINT,
    batchSize = MAX_BATCH_SIZE,
    dryRun = false,
    retries = 2,
    retryDelayMs = 2000,
    timeoutMs = 30_000,
    fetch: fetchImpl = fetch,
    sleep = defaultSleep,
  } = options;
  if (batchSize > MAX_BATCH_SIZE) throw new Error(`batch size cannot be more than ${MAX_BATCH_SIZE}`);
  const groups = chunk(urls, batchSize);
  if (groups.length === 0) throw new Error("IndexNow needs at least one URL");
  const batches: BatchResult[] = [];
  let submitted = 0;
  let failed = false;
  for (const [index, group] of groups.entries()) {
    const batch = index + 1;
    const payload = buildPayload(host, key, group, keyLocation);
    if (dryRun) {
      batches.push({ batch, urls: group.length, status: 0, ok: true, message: "dry run: not sent" });
      submitted += group.length;
      continue;
    }
    if (failed) {
      batches.push({ batch, urls: group.length, status: 0, ok: false, message: "not sent: an earlier batch failed" });
      continue;
    }
    let result: BatchResult = { batch, urls: group.length, status: 0, ok: false, message: "not sent" };
    for (let attempt = 0; attempt <= retries; attempt++) {
      let wait = retryDelayMs * (attempt + 1);
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const ok = response.status === 200 || response.status === 202;
        result = { batch, urls: group.length, status: response.status, ok, message: explainStatus(response.status) };
        if (ok || (response.status !== 429 && response.status < 500)) break;
        wait = retryAfterMs(response) ?? wait;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        result = { batch, urls: group.length, status: 0, ok: false, message: `request failed: ${reason}` };
      }
      if (attempt < retries) await sleep(wait);
    }
    batches.push(result);
    if (result.ok) submitted += group.length;
    else failed = true;
  }
  return { ok: !failed, dryRun, submitted, batches };
}

export interface KeyCheck {
  ok: boolean;
  message: string;
}

/** Fetches the key file and checks that its contents are the key, as the engines will. */
export async function verifyKeyFile(
  keyLocation: string,
  key: string,
  options: { fetch?: FetchLike; timeoutMs?: number } = {},
): Promise<KeyCheck> {
  const fetchImpl = options.fetch ?? fetch;
  try {
    const response = await fetchImpl(keyLocation, { signal: AbortSignal.timeout(options.timeoutMs ?? 30_000) });
    if (!response.ok) return { ok: false, message: `key file answered ${response.status} at ${keyLocation}` };
    const body = (await response.text()).replace(/^﻿/, "").trim();
    if (body !== key) return { ok: false, message: `key file at ${keyLocation} does not contain the key` };
    return { ok: true, message: `key file found at ${keyLocation}` };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `could not fetch key file at ${keyLocation}: ${reason}` };
  }
}
