import { gunzipSync } from "node:zlib";
import type { FetchLike } from "./indexnow.js";

export interface SitemapEntry {
  loc: string;
  /** The `<lastmod>` text as written in the sitemap, when present. */
  lastmod?: string;
}

export interface ParsedSitemap {
  /** `index` lists other sitemaps; `urlset` lists pages; `feed` is an RSS 2.0 or Atom feed of pages. */
  kind: "index" | "urlset" | "feed";
  entries: SitemapEntry[];
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXmlText(text: string): string {
  const cdata = text.trim().match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdata) return (cdata[1] as string).trim();
  return text
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
      if (name[0] === "#") {
        const point = name[1]?.toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
        return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
      }
      return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
    })
    .trim();
}

function firstTag(block: string, tag: string): string | undefined {
  // Unprefixed tags only: <image:loc> inside a <url> is not the page URL.
  const match = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
  if (!match) return;
  const value = decodeXmlText(match[1] as string);
  return value || undefined;
}

function xmlAttributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of tag.matchAll(/([^\s=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[(match[1] as string).toLowerCase()] = decodeXmlText(match[2] ?? match[3] ?? "");
  }
  return out;
}

/** The local name of the document's first element: `urlset`, `sitemapindex`, `rss`, `feed`, ... */
function rootElement(text: string): string | undefined {
  const match = text.match(/<(?![?!])(?:[\w.-]+:)?([\w.-]+)/);
  return match?.[1]?.toLowerCase();
}

function blocks(text: string, tag: string): string[] {
  return [...text.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "gi"))].map((match) => match[1] as string);
}

function entry(loc: string | undefined, lastmod: string | undefined): SitemapEntry | undefined {
  if (!loc) return;
  return lastmod ? { loc, lastmod } : { loc };
}

/** Atom: the `rel="alternate"` link, or a link with no `rel`, which means the same. */
function atomLink(block: string): string | undefined {
  for (const match of block.matchAll(/<link\b([^>]*?)\/?>/gi)) {
    const attrs = xmlAttributes(match[1] as string);
    const rel = (attrs.rel ?? "alternate").trim().toLowerCase();
    if (rel === "alternate" && attrs.href) return attrs.href;
  }
  return;
}

/**
 * Reads a sitemap, a sitemap index, an RSS 2.0 feed or an Atom feed.
 * Does not validate against the schema.
 */
export function parseSitemap(xml: string): ParsedSitemap {
  const text = xml.replace(/<!--[\s\S]*?-->/g, "");
  const root = rootElement(text);
  const entries: SitemapEntry[] = [];
  if (root === "rss") {
    for (const block of blocks(text, "item")) {
      const found = entry(firstTag(block, "link"), firstTag(block, "pubDate"));
      if (found) entries.push(found);
    }
    return { kind: "feed", entries };
  }
  if (root === "feed") {
    for (const raw of blocks(text, "entry")) {
      // An entry copied from another feed carries that feed's links and dates in <source>.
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

export interface CollectOptions {
  fetch?: FetchLike;
  /** How many sitemap files to read at most. Default 500. */
  maxSitemaps?: number;
  /** How deep index files may nest. Default 5. */
  maxDepth?: number;
  /** Parallel sitemap requests. Default 4. */
  concurrency?: number;
  timeoutMs?: number;
}

export interface CollectedSitemap {
  /** Page entries from every sitemap reached, first occurrence of each `loc` kept. */
  entries: SitemapEntry[];
  /** Every sitemap file that was read, in reading order. */
  sitemaps: string[];
}

async function fetchSitemap(url: string, fetchImpl: FetchLike, timeoutMs: number): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: "application/xml, text/xml, application/rss+xml, application/atom+xml, */*" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Error(`Could not fetch sitemap ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new Error(`Sitemap ${url} answered ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  // A .xml.gz served without Content-Encoding arrives still compressed.
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return gunzipSync(bytes).toString("utf8");
  return bytes.toString("utf8");
}

/**
 * Reads a sitemap (or an RSS or Atom feed) and, when it is an index, every sitemap it lists (and so on).
 * Each file is read once, however many indexes point at it.
 */
export async function collectSitemap(sitemapUrl: string, options: CollectOptions = {}): Promise<CollectedSitemap> {
  const { fetch: fetchImpl = fetch, maxSitemaps = 500, maxDepth = 5, concurrency = 4, timeoutMs = 30_000 } = options;
  const visited = new Set<string>();
  const sitemaps: string[] = [];
  const entries: SitemapEntry[] = [];
  const seenLocs = new Set<string>();
  let level = [sitemapUrl];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > maxDepth) throw new Error(`Sitemap index nests deeper than ${maxDepth} levels`);
    const todo: string[] = [];
    for (const url of level) {
      if (visited.has(url)) continue;
      if (!/^https?:\/\//i.test(url)) throw new Error(`Sitemap location must be http(s): ${url}`);
      visited.add(url);
      todo.push(url);
    }
    if (visited.size > maxSitemaps) throw new Error(`More than ${maxSitemaps} sitemap files; raise the limit to continue`);
    const next: string[] = [];
    for (let i = 0; i < todo.length; i += concurrency) {
      const group = todo.slice(i, i + concurrency);
      const parsed = await Promise.all(group.map(async (url) => parseSitemap(await fetchSitemap(url, fetchImpl, timeoutMs))));
      for (const [index, sitemap] of parsed.entries()) {
        sitemaps.push(group[index] as string);
        if (sitemap.kind === "index") {
          for (const entry of sitemap.entries) next.push(entry.loc);
          continue;
        }
        for (const entry of sitemap.entries) {
          if (seenLocs.has(entry.loc)) continue;
          seenLocs.add(entry.loc);
          entries.push(entry);
        }
      }
    }
    level = next;
  }
  return { entries, sitemaps };
}

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/**
 * `24h`, `7d`, `90m` or `2w` mean "that long before now"; anything else is read as a date
 * (`2026-01-31` or a full ISO timestamp).
 */
export function parseSince(value: string, now: Date = new Date()): Date {
  const text = value.trim();
  const span = text.match(/^(\d+)\s*([mhdw])$/i);
  if (span) return new Date(now.getTime() - Number(span[1]) * (UNIT_MS[(span[2] as string).toLowerCase()] as number));
  const date = new Date(text);
  if (!text || Number.isNaN(date.getTime())) {
    throw new Error(`since must be a span such as 24h or 7d, or a date such as 2026-01-31; got "${value}"`);
  }
  return date;
}

/** Keeps entries whose `lastmod` is at or after the cutoff. Entries with no usable `lastmod` are dropped. */
export function filterSince(entries: readonly SitemapEntry[], cutoff: Date): { kept: SitemapEntry[]; dropped: number } {
  const kept = entries.filter((entry) => {
    if (!entry.lastmod) return false;
    const time = new Date(entry.lastmod).getTime();
    return !Number.isNaN(time) && time >= cutoff.getTime();
  });
  return { kept, dropped: entries.length - kept.length };
}
