// src/action.ts
import { appendFileSync } from "node:fs";
import { EOL } from "node:os";

// src/leaks.ts
import { readdir, readFile } from "node:fs/promises";
import { join as join2, relative, sep } from "node:path";

// src/indexnow.ts
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
var DEFAULT_ENDPOINT = "https://api.indexnow.org/indexnow";
var MAX_BATCH_SIZE = 1e4;
var KEY_PATTERN = /^[A-Za-z0-9-]{8,128}$/;
function isValidKey(key) {
  return KEY_PATTERN.test(key);
}
function assertValidKey(key) {
  if (!isValidKey(key)) {
    throw new Error("IndexNow key must be 8 to 128 characters: letters, numbers and dashes only");
  }
}
function normalizeHost(input) {
  const text = input.trim();
  if (!text) throw new Error("host is empty");
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Error(`host is not a valid hostname: ${text}`);
  }
  if (!url.host || url.username || url.password) throw new Error(`host is not a valid hostname: ${text}`);
  return url.host.toLowerCase();
}
function defaultKeyLocation(host, key) {
  return `https://${host}/${key}.txt`;
}
function findKeyFile(dir) {
  const matches = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".txt")) continue;
    const key = name.slice(0, -4);
    if (!isValidKey(key)) continue;
    const file = join(dir, name);
    let body;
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
  return matches[0];
}
function prepareUrls(host, inputs) {
  const wanted = normalizeHost(host);
  const urls = [];
  const seen = /* @__PURE__ */ new Set();
  const skipped = [];
  for (const raw of inputs) {
    const input = String(raw).trim();
    if (!input) continue;
    let url;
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
function buildPayload(host, key, urls, keyLocation) {
  assertValidKey(key);
  const cleanHost = normalizeHost(host);
  if (urls.length === 0) throw new Error("IndexNow needs at least one URL");
  if (urls.length > MAX_BATCH_SIZE) throw new Error(`IndexNow takes at most ${MAX_BATCH_SIZE} URLs per request`);
  return { host: cleanHost, key, keyLocation: keyLocation || defaultKeyLocation(cleanHost, key), urlList: [...urls] };
}
function chunk(items, size) {
  if (!Number.isInteger(size) || size < 1) throw new Error("batch size must be a positive whole number");
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
function explainStatus(status) {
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
var defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function retryAfterMs(response) {
  const header = response.headers.get("retry-after");
  if (!header) return;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 60) * 1e3;
}
async function submitUrls(options) {
  const {
    host,
    key,
    urls,
    keyLocation,
    endpoint = DEFAULT_ENDPOINT,
    batchSize = MAX_BATCH_SIZE,
    dryRun = false,
    retries = 2,
    retryDelayMs = 2e3,
    timeoutMs = 3e4,
    fetch: fetchImpl = fetch,
    sleep = defaultSleep
  } = options;
  if (batchSize > MAX_BATCH_SIZE) throw new Error(`batch size cannot be more than ${MAX_BATCH_SIZE}`);
  const groups = chunk(urls, batchSize);
  if (groups.length === 0) throw new Error("IndexNow needs at least one URL");
  const batches = [];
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
    let result = { batch, urls: group.length, status: 0, ok: false, message: "not sent" };
    for (let attempt = 0; attempt <= retries; attempt++) {
      let wait = retryDelayMs * (attempt + 1);
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs)
        });
        const ok = response.status === 200 || response.status === 202;
        result = { batch, urls: group.length, status: response.status, ok, message: explainStatus(response.status) };
        if (ok || response.status !== 429 && response.status < 500) break;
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
async function verifyKeyFile(keyLocation, key, options = {}) {
  const fetchImpl = options.fetch ?? fetch;
  try {
    const response = await fetchImpl(keyLocation, { signal: AbortSignal.timeout(options.timeoutMs ?? 3e4) });
    if (!response.ok) return { ok: false, message: `key file answered ${response.status} at ${keyLocation}` };
    const body = (await response.text()).replace(/^﻿/, "").trim();
    if (body !== key) return { ok: false, message: `key file at ${keyLocation} does not contain the key` };
    return { ok: true, message: `key file found at ${keyLocation}` };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `could not fetch key file at ${keyLocation}: ${reason}` };
  }
}

// src/leaks.ts
var URL_PATTERN = /(?:https?:)?\/\/[^\s<>"'`\\)\]]+/gi;
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (entity, name) => {
    if (name[0] === "#") {
      const point = name[1]?.toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return point <= 1114111 ? String.fromCodePoint(point) : entity;
    }
    return { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" }[name.toLowerCase()] ?? entity;
  });
}
function attributes(tag) {
  const out = {};
  for (const match of tag.matchAll(/([^\s=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    out[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return out;
}
function isLocalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host === "0.0.0.0" || host === "::1" || host === "::") return true;
  const mapped = host.match(/^(?:0{1,4}:){5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/) ?? host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return isLocalHost(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  const dotted = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return isLocalHost(dotted[1]);
  if (/\.(localhost|local|test|internal|lan|home\.arpa)$/.test(host)) return true;
  if (/(^|\.)(sslip\.io|nip\.io|xip\.io|localtest\.me|lvh\.me)$/.test(host)) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 127 || a === 10 || a === 0 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31 || a === 169 && b === 254;
  }
  return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host);
}
function hostMatches(hostname, pattern) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const wanted = pattern.trim().toLowerCase();
  if (!wanted) return false;
  if (wanted.startsWith("*.")) return host.endsWith(wanted.slice(1)) && host.length > wanted.length - 1;
  return host === wanted;
}
function parseUrl(value) {
  const text = value.trim();
  try {
    if (text.startsWith("//")) return new URL(`https:${text}`);
    if (/^https?:\/\//i.test(text)) return new URL(text);
  } catch {
  }
  return;
}
function refreshUrl(content) {
  const match = content.match(/^\s*[\d.]*\s*[;,]?\s*url\s*=\s*(.*)$/i);
  if (!match) return;
  const url = match[1].trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  return url || void 0;
}
function scanHtml(html) {
  const urls = [];
  const errors = [];
  for (const match of html.matchAll(/<(link|meta)\b(?:"[^"]*"|'[^']*'|[^'">])*?>/gi)) {
    const attrs = attributes(match[0]);
    const name = match[1].toLowerCase();
    if (name === "link" && attrs.href) {
      const rel = (attrs.rel ?? "").toLowerCase().split(/\s+/);
      if (rel.includes("canonical")) urls.push({ surface: "canonical", url: attrs.href });
      else if (rel.includes("alternate") && attrs.hreflang) urls.push({ surface: "alternate", url: attrs.href });
    }
    if (name === "meta" && attrs.content) {
      const key = (attrs.property ?? attrs.name ?? "").toLowerCase();
      if (key === "og:url") urls.push({ surface: "og:url", url: attrs.content });
      if (key === "twitter:url") urls.push({ surface: "twitter:url", url: attrs.content });
      if (key === "og:image" || key === "og:image:url" || key === "og:image:secure_url") {
        urls.push({ surface: "og:image", url: attrs.content });
      }
      if (key === "twitter:image" || key === "twitter:image:src") urls.push({ surface: "twitter:image", url: attrs.content });
      if ((attrs["http-equiv"] ?? "").toLowerCase() === "refresh") {
        const target = refreshUrl(attrs.content);
        if (target) urls.push({ surface: "refresh", url: target });
      }
    }
  }
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (attributes(match[1]).type?.toLowerCase() !== "application/ld+json") continue;
    let data;
    try {
      data = JSON.stringify(JSON.parse(match[2]));
    } catch {
      errors.push("could not parse a JSON-LD block");
      continue;
    }
    for (const url of data.match(URL_PATTERN) ?? []) urls.push({ surface: "JSON-LD", url });
  }
  return { urls, errors };
}
function scanText(text, surface) {
  return (decodeEntities(text).match(URL_PATTERN) ?? []).map((url) => ({ surface, url }));
}
function judgeUrls(source, found, rules = {}) {
  const findings = [];
  const expected = rules.expectHost ? normalizeHost(rules.expectHost) : void 0;
  for (const { surface, url } of found) {
    const parsed = parseUrl(url);
    if (!parsed) continue;
    const hostname = parsed.hostname;
    if (rules.forbidLocal !== false && isLocalHost(hostname)) {
      findings.push({ source, surface, host: parsed.host, reason: "local or private host" });
      continue;
    }
    if (rules.forbiddenHosts?.some((pattern) => hostMatches(hostname, pattern))) {
      findings.push({ source, surface, host: parsed.host, reason: "forbidden host" });
      continue;
    }
    if (expected && (surface === "canonical" || surface === "og:url") && parsed.host.toLowerCase() !== expected) {
      findings.push({ source, surface, host: parsed.host, reason: `expected ${expected}` });
    }
  }
  return findings;
}
function classify(file) {
  const name = file.split(sep).pop().toLowerCase().replace(/\.body$/, "");
  if (name.endsWith(".html") || name.endsWith(".htm")) return "html";
  if (name.endsWith(".xml")) return "sitemap";
  if (name === "llms.txt" || name === "llms-full.txt") return "llms.txt";
  if (name === "robots.txt") return "robots.txt";
  return;
}
async function checkDir(dir, options = {}) {
  let entries;
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      throw new Error(`check-dir "${dir}" is not a folder. Build the site first, or fix the path.`);
    }
    throw error;
  }
  const findings = [];
  const errors = [];
  const seen = /* @__PURE__ */ new Set();
  const files = { html: 0, sitemap: 0, text: 0 };
  for (const entry2 of entries) {
    if (!entry2.isFile()) continue;
    const path = join2(entry2.parentPath, entry2.name);
    if (path.split(sep).includes("node_modules")) continue;
    const kind = classify(path);
    if (!kind) continue;
    const source = relative(dir, path);
    const content = await readFile(path, "utf8");
    let found;
    if (kind === "html") {
      files.html += 1;
      const scanned = scanHtml(content);
      found = scanned.urls;
      for (const error of scanned.errors) errors.push(`${source}: ${error}`);
    } else {
      if (kind === "sitemap") files.sitemap += 1;
      else files.text += 1;
      found = scanText(content, kind);
    }
    for (const item of found) seen.add(item.surface);
    findings.push(...judgeUrls(source, found, options));
  }
  if (files.html + files.sitemap + files.text === 0) {
    errors.push(`No HTML, XML, llms.txt or robots.txt files in ${dir}. Build the site before checking it.`);
  }
  for (const surface of options.require ?? []) {
    if (!seen.has(surface)) errors.push(`No ${surface} URL found anywhere in ${dir}`);
  }
  return { ok: findings.length === 0 && errors.length === 0, findings, errors, files, surfaces: [...seen] };
}
var SURFACES = [
  "canonical",
  "og:url",
  "twitter:url",
  "og:image",
  "twitter:image",
  "refresh",
  "alternate",
  "JSON-LD",
  "sitemap",
  "llms.txt",
  "robots.txt"
];
function formatFinding(finding) {
  return `${finding.source}: ${finding.surface} points at ${finding.host} (${finding.reason})`;
}

// src/args.ts
function splitList(value) {
  return (value ?? "").split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
}
function parseBoolean(value, name, fallback = false) {
  const text = (value ?? "").trim().toLowerCase();
  if (!text) return fallback;
  if (["true", "1", "yes", "on"].includes(text)) return true;
  if (["false", "0", "no", "off"].includes(text)) return false;
  throw new Error(`${name} must be true or false, got "${value}"`);
}
function parseCount(value, name, min = 0) {
  const text = (value ?? "").trim();
  if (!text) return;
  const number = Number(text);
  if (!Number.isInteger(number) || number < min) throw new Error(`${name} must be a whole number of at least ${min}, got "${value}"`);
  return number;
}
function parseSurfaces(value) {
  const lookup = new Map(SURFACES.map((surface) => [surface.toLowerCase(), surface]));
  return splitList(value).map((item) => {
    const surface = lookup.get(item.toLowerCase());
    if (!surface) throw new Error(`Unknown surface "${item}". Use one of: ${SURFACES.join(", ")}`);
    return surface;
  });
}

// src/sitemap.ts
import { gunzipSync } from "node:zlib";
var NAMED_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function decodeXmlText(text) {
  const cdata = text.trim().match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdata) return cdata[1].trim();
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name) => {
    if (name[0] === "#") {
      const point = name[1]?.toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return point <= 1114111 ? String.fromCodePoint(point) : entity;
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
  }).trim();
}
function firstTag(block, tag) {
  const match = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
  if (!match) return;
  const value = decodeXmlText(match[1]);
  return value || void 0;
}
function xmlAttributes(tag) {
  const out = {};
  for (const match of tag.matchAll(/([^\s=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[match[1].toLowerCase()] = decodeXmlText(match[2] ?? match[3] ?? "");
  }
  return out;
}
function rootElement(text) {
  const match = text.match(/<(?![?!])(?:[\w.-]+:)?([\w.-]+)/);
  return match?.[1]?.toLowerCase();
}
function blocks(text, tag) {
  return [...text.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "gi"))].map((match) => match[1]);
}
function entry(loc, lastmod) {
  if (!loc) return;
  return lastmod ? { loc, lastmod } : { loc };
}
function atomLink(block) {
  for (const match of block.matchAll(/<link\b([^>]*?)\/?>/gi)) {
    const attrs = xmlAttributes(match[1]);
    const rel = (attrs.rel ?? "alternate").trim().toLowerCase();
    if (rel === "alternate" && attrs.href) return attrs.href;
  }
  return;
}
function parseSitemap(xml) {
  const text = xml.replace(/<!--[\s\S]*?-->/g, "");
  const root = rootElement(text);
  const entries = [];
  if (root === "rss") {
    for (const block of blocks(text, "item")) {
      const found = entry(firstTag(block, "link"), firstTag(block, "pubDate"));
      if (found) entries.push(found);
    }
    return { kind: "feed", entries };
  }
  if (root === "feed") {
    for (const raw of blocks(text, "entry")) {
      const block = raw.replace(/<source\b[\s\S]*?<\/source>/gi, "");
      const found = entry(atomLink(block), firstTag(block, "updated"));
      if (found) entries.push(found);
    }
    return { kind: "feed", entries };
  }
  const kind = /<sitemapindex[\s>]/i.test(text) ? "index" : "urlset";
  for (const block of blocks(text, kind === "index" ? "sitemap" : "url")) {
    const found = entry(firstTag(block, "loc"), firstTag(block, "lastmod"));
    if (found) entries.push(found);
  }
  return { kind, entries };
}
async function fetchSitemap(url, fetchImpl, timeoutMs) {
  let response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: "application/xml, text/xml, application/rss+xml, application/atom+xml, */*" },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw new Error(`Could not fetch sitemap ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new Error(`Sitemap ${url} answered ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes[0] === 31 && bytes[1] === 139) return gunzipSync(bytes).toString("utf8");
  return bytes.toString("utf8");
}
async function collectSitemap(sitemapUrl, options = {}) {
  const { fetch: fetchImpl = fetch, maxSitemaps = 500, maxDepth = 5, concurrency = 4, timeoutMs = 3e4 } = options;
  const visited = /* @__PURE__ */ new Set();
  const sitemaps = [];
  const entries = [];
  const seenLocs = /* @__PURE__ */ new Set();
  let level = [sitemapUrl];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > maxDepth) throw new Error(`Sitemap index nests deeper than ${maxDepth} levels`);
    const todo = [];
    for (const url of level) {
      if (visited.has(url)) continue;
      if (!/^https?:\/\//i.test(url)) throw new Error(`Sitemap location must be http(s): ${url}`);
      visited.add(url);
      todo.push(url);
    }
    if (visited.size > maxSitemaps) throw new Error(`More than ${maxSitemaps} sitemap files; raise the limit to continue`);
    const next = [];
    for (let i = 0; i < todo.length; i += concurrency) {
      const group = todo.slice(i, i + concurrency);
      const parsed = await Promise.all(group.map(async (url) => parseSitemap(await fetchSitemap(url, fetchImpl, timeoutMs))));
      for (const [index, sitemap] of parsed.entries()) {
        sitemaps.push(group[index]);
        if (sitemap.kind === "index") {
          for (const entry2 of sitemap.entries) next.push(entry2.loc);
          continue;
        }
        for (const entry2 of sitemap.entries) {
          if (seenLocs.has(entry2.loc)) continue;
          seenLocs.add(entry2.loc);
          entries.push(entry2);
        }
      }
    }
    level = next;
  }
  return { entries, sitemaps };
}
var UNIT_MS = { m: 6e4, h: 36e5, d: 864e5, w: 6048e5 };
function parseSince(value, now = /* @__PURE__ */ new Date()) {
  const text = value.trim();
  const span = text.match(/^(\d+)\s*([mhdw])$/i);
  if (span) return new Date(now.getTime() - Number(span[1]) * UNIT_MS[span[2].toLowerCase()]);
  const date = new Date(text);
  if (!text || Number.isNaN(date.getTime())) {
    throw new Error(`since must be a span such as 24h or 7d, or a date such as 2026-01-31; got "${value}"`);
  }
  return date;
}
function filterSince(entries, cutoff) {
  const kept = entries.filter((entry2) => {
    if (!entry2.lastmod) return false;
    const time = new Date(entry2.lastmod).getTime();
    return !Number.isNaN(time) && time >= cutoff.getTime();
  });
  return { kept, dropped: entries.length - kept.length };
}

// src/run.ts
async function checkLivePages(urls, count, options, host) {
  const fetchImpl = options.fetch ?? fetch;
  const findings = [];
  const errors = [];
  for (const url of urls.slice(0, count)) {
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: "text/html" },
        signal: AbortSignal.timeout(options.timeoutMs ?? 3e4)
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
          expectHost: options.expectHost ? host : void 0
        })
      );
    } catch (error) {
      errors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { findings, errors };
}
async function run(options) {
  const log = options.log ?? (() => {
  });
  const host = normalizeHost(options.host);
  const result = {
    ok: false,
    dryRun: options.dryRun === true,
    host,
    submitted: 0,
    urls: [],
    skipped: [],
    batches: [],
    sitemaps: [],
    findings: [],
    errors: []
  };
  if (options.checkDir) {
    const checked = await checkDir(options.checkDir, {
      forbiddenHosts: options.forbiddenHosts,
      expectHost: options.expectHost ? host : void 0,
      require: options.require
    });
    result.findings.push(...checked.findings);
    result.errors.push(...checked.errors);
    log(
      `Checked ${checked.files.html} pages, ${checked.files.sitemap} XML files and ${checked.files.text} text files in ${options.checkDir}: ${checked.findings.length} leaked URL${checked.findings.length === 1 ? "" : "s"}`
    );
    for (const finding of checked.findings) log(`  ${formatFinding(finding)}`);
    for (const error of checked.errors) log(`  ${error}`);
    if (!checked.ok) return result;
  }
  if (options.checkOnly && !options.checkPages) {
    result.ok = true;
    return result;
  }
  const inputs = [...options.urls ?? []];
  const sitemapUrl = options.sitemapUrl || (inputs.length === 0 ? `https://${host}/sitemap.xml` : void 0);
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
    for (const entry2 of entries) inputs.push(entry2.loc);
  }
  const prepared = prepareUrls(host, inputs);
  result.skipped = prepared.skipped;
  if (prepared.skipped.length > 0) {
    log(`Skipped ${prepared.skipped.length} URL${prepared.skipped.length === 1 ? "" : "s"} that IndexNow would refuse:`);
    for (const item of prepared.skipped.slice(0, 20)) log(`  ${item.url} (${item.reason})`);
    if (prepared.skipped.length > 20) log(`  ...and ${prepared.skipped.length - 20} more`);
  }
  if (options.limit !== void 0) {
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
      `Fetched ${Math.min(options.checkPages, prepared.urls.length)} live pages: ${live.findings.length} leaked URL${live.findings.length === 1 ? "" : "s"}`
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
    sleep: options.sleep
  });
  result.batches = submitted.batches;
  result.submitted = submitted.submitted;
  for (const batch of submitted.batches) {
    log(`Batch ${batch.batch}/${submitted.batches.length}: ${batch.urls} URLs, ${batch.status || "-"} ${batch.message}`);
    if (!batch.ok) result.errors.push(`Batch ${batch.batch}: ${batch.message}`);
  }
  log(
    dryRun ? `Dry run: ${submitted.submitted} URLs on ${host} would be submitted in ${submitted.batches.length} request${submitted.batches.length === 1 ? "" : "s"}.` : `Submitted ${submitted.submitted} of ${prepared.urls.length} URLs on ${host}.`
  );
  result.ok = submitted.ok;
  return result;
}

// src/action.ts
function getInput(env, name) {
  return (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();
}
function escapeCommand(text) {
  return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
function setOutput(env, name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${String(value)}${EOL}`);
}
function summary(result) {
  const lines = [`### IndexNow: ${result.host}`, ""];
  if (result.findings.length > 0) {
    lines.push(`**${result.findings.length} leaked URL${result.findings.length === 1 ? "" : "s"}; nothing was submitted.**`, "");
    for (const finding of result.findings.slice(0, 50)) lines.push(`- ${formatFinding(finding)}`);
    lines.push("");
  }
  if (result.batches.length > 0) {
    lines.push(
      result.dryRun ? `Dry run: ${result.submitted} URLs would be submitted.` : `Submitted ${result.submitted} of ${result.urls.length} URLs.`,
      "",
      "| Batch | URLs | Status | Result |",
      "| --- | --- | --- | --- |"
    );
    for (const batch of result.batches) lines.push(`| ${batch.batch} | ${batch.urls} | ${batch.status || "-"} | ${batch.message} |`);
    lines.push("");
  }
  if (result.skipped.length > 0) lines.push(`Skipped ${result.skipped.length} URLs that are not on ${result.host}.`, "");
  for (const error of result.errors) lines.push(`- ${error}`);
  return lines.join("\n");
}
async function runAction(io) {
  const { env, out } = io;
  try {
    const failOnError = parseBoolean(getInput(env, "fail-on-error"), "fail-on-error", true);
    const result = await run({
      host: getInput(env, "host"),
      key: getInput(env, "key") || void 0,
      keyFileDir: getInput(env, "key-file-dir") || void 0,
      keyLocation: getInput(env, "key-location") || void 0,
      sitemapUrl: getInput(env, "sitemap-url") || void 0,
      urls: splitList(getInput(env, "urls")),
      since: getInput(env, "since") || void 0,
      dryRun: parseBoolean(getInput(env, "dry-run"), "dry-run"),
      endpoint: getInput(env, "endpoint") || void 0,
      batchSize: parseCount(getInput(env, "batch-size"), "batch-size", 1),
      limit: parseCount(getInput(env, "limit"), "limit", 1),
      verifyKey: parseBoolean(getInput(env, "verify-key"), "verify-key", true),
      checkDir: getInput(env, "check-dir") || void 0,
      checkPages: parseCount(getInput(env, "check-pages"), "check-pages"),
      forbiddenHosts: splitList(getInput(env, "forbidden-hosts")),
      expectHost: parseBoolean(getInput(env, "expect-host"), "expect-host"),
      require: parseSurfaces(getInput(env, "require")),
      checkOnly: parseBoolean(getInput(env, "check-only"), "check-only"),
      fetch: io.fetch,
      sleep: io.sleep,
      log: out
    });
    setOutput(env, "submitted", result.submitted);
    setOutput(env, "skipped", result.skipped.length);
    setOutput(env, "batches", result.batches.length);
    setOutput(env, "leaks", result.findings.length);
    setOutput(env, "ok", result.ok);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary(result)}${EOL}`);
    if (result.ok) return 0;
    for (const finding of result.findings) out(`::error title=Leaked URL::${escapeCommand(formatFinding(finding))}`);
    for (const error of result.errors) out(`::${failOnError ? "error" : "warning"}::${escapeCommand(error)}`);
    return failOnError || result.findings.length > 0 ? 1 : 0;
  } catch (error) {
    out(`::error::${escapeCommand(error instanceof Error ? error.message : String(error))}`);
    return 1;
  }
}

// src/action-main.ts
runAction({ env: process.env, out: (line) => console.log(line) }).then((code) => {
  process.exitCode = code;
});
