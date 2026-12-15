import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { normalizeHost } from "./indexnow.js";

/** Where a URL was found. */
export type Surface =
  | "canonical"
  | "og:url"
  | "twitter:url"
  | "og:image"
  | "twitter:image"
  | "refresh"
  | "alternate"
  | "JSON-LD"
  | "sitemap"
  | "llms.txt"
  | "robots.txt";

export interface FoundUrl {
  surface: Surface;
  url: string;
}

export interface Finding {
  /** File path (relative to the scanned folder) or page URL. */
  source: string;
  surface: Surface;
  /** The offending host only. The full URL is never echoed: it may carry query credentials. */
  host: string;
  reason: string;
}

const URL_PATTERN = /(?:https?:)?\/\/[^\s<>"'`\\)\]]+/gi;

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (entity, name: string) => {
    if (name[0] === "#") {
      const point = name[1]?.toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
      return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
    }
    return ({ amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" } as Record<string, string>)[name.toLowerCase()] ?? entity;
  });
}

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of tag.matchAll(/([^\s=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    out[(match[1] as string).toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return out;
}

/** True for hosts that only work on a developer's machine or a private network. */
export function isLocalHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (host === "localhost" || host === "0.0.0.0" || host === "::1" || host === "::") return true;
  // An IPv4 address written inside IPv6 (::ffff:127.0.0.1, which URL parsing turns into ::ffff:7f00:1).
  const mapped =
    host.match(/^(?:0{1,4}:){5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/) ?? host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) {
    const high = Number.parseInt(mapped[1] as string, 16);
    const low = Number.parseInt(mapped[2] as string, 16);
    return isLocalHost(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  const dotted = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return isLocalHost(dotted[1] as string);
  if (/\.(localhost|local|test|internal|lan|home\.arpa)$/.test(host)) return true;
  // Wildcard DNS services that map any name to an IP address, used for previews and tunnels.
  if (/(^|\.)(sslip\.io|nip\.io|xip\.io|localtest\.me|lvh\.me)$/.test(host)) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host);
}

/**
 * `staging.example.com` matches that host only. `*.vercel.app` matches every
 * subdomain of vercel.app but not vercel.app itself.
 */
export function hostMatches(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const wanted = pattern.trim().toLowerCase();
  if (!wanted) return false;
  if (wanted.startsWith("*.")) return host.endsWith(wanted.slice(1)) && host.length > wanted.length - 1;
  return host === wanted;
}

function parseUrl(value: string): URL | undefined {
  const text = value.trim();
  try {
    if (text.startsWith("//")) return new URL(`https:${text}`);
    if (/^https?:\/\//i.test(text)) return new URL(text);
  } catch {
    // Not a URL we can judge.
  }
  return;
}

/** The target of `<meta http-equiv="refresh" content="0; url=...">`, or nothing for a plain `content="30"`. */
export function refreshUrl(content: string): string | undefined {
  const match = content.match(/^\s*[\d.]*\s*[;,]?\s*url\s*=\s*(.*)$/i);
  if (!match) return;
  const url = (match[1] as string)
    .trim()
    .replace(/^(["'])(.*)\1$/, "$2")
    .trim();
  return url || undefined;
}

/**
 * Pulls the canonical, og:url, twitter:url, og:image, twitter:image, meta refresh,
 * hreflang alternates and JSON-LD URLs out of a rendered page.
 */
export function scanHtml(html: string): { urls: FoundUrl[]; errors: string[] } {
  const urls: FoundUrl[] = [];
  const errors: string[] = [];
  for (const match of html.matchAll(/<(link|meta)\b(?:"[^"]*"|'[^']*'|[^'">])*?>/gi)) {
    const attrs = attributes(match[0]);
    const name = (match[1] as string).toLowerCase();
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
    if (attributes(match[1] as string).type?.toLowerCase() !== "application/ld+json") continue;
    let data: string;
    try {
      // Re-serialising decodes JSON escapes (\/ and /) before the URL search.
      data = JSON.stringify(JSON.parse(match[2] as string));
    } catch {
      errors.push("could not parse a JSON-LD block");
      continue;
    }
    for (const url of data.match(URL_PATTERN) ?? []) urls.push({ surface: "JSON-LD", url });
  }
  return { urls, errors };
}

/** Every absolute URL in a text file (sitemap XML, llms.txt, robots.txt). */
export function scanText(text: string, surface: Surface): FoundUrl[] {
  return (decodeEntities(text).match(URL_PATTERN) ?? []).map((url) => ({ surface, url }));
}

export interface LeakRules {
  /** Extra hosts to reject, for example `staging.example.com` or `*.vercel.app`. */
  forbiddenHosts?: readonly string[];
  /** Set to false to allow localhost and private addresses (rarely what you want). Default true. */
  forbidLocal?: boolean;
  /** When set, canonical and og:url must point at exactly this host. */
  expectHost?: string;
}

/** Judges found URLs against the rules. Relative URLs are left alone. */
export function judgeUrls(source: string, found: readonly FoundUrl[], rules: LeakRules = {}): Finding[] {
  const findings: Finding[] = [];
  const expected = rules.expectHost ? normalizeHost(rules.expectHost) : undefined;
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

export interface CheckDirOptions extends LeakRules {
  /** Surfaces that must appear at least once, for example `["canonical", "og:url"]`. */
  require?: readonly Surface[];
}

export interface CheckDirResult {
  ok: boolean;
  findings: Finding[];
  /** Problems that are not a leak: unreadable JSON-LD, or a required surface that never appeared. */
  errors: string[];
  files: { html: number; sitemap: number; text: number };
  surfaces: Surface[];
}

function classify(file: string): "html" | Surface | undefined {
  // Next.js stores prerendered route bodies as `<route>.body`.
  const name = (file.split(sep).pop() as string).toLowerCase().replace(/\.body$/, "");
  if (name.endsWith(".html") || name.endsWith(".htm")) return "html";
  if (name.endsWith(".xml")) return "sitemap";
  if (name === "llms.txt" || name === "llms-full.txt") return "llms.txt";
  if (name === "robots.txt") return "robots.txt";
  return;
}

/**
 * Scans a folder of built output (`out/`, `dist/`, `_site/`, `.next/server/app`, ...)
 * for canonical, og:url, og:image, meta refresh, JSON-LD, sitemap, llms.txt and robots.txt URLs on a host
 * that should never ship.
 */
export async function checkDir(dir: string, options: CheckDirOptions = {}): Promise<CheckDirResult> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
      throw new Error(`check-dir "${dir}" is not a folder. Build the site first, or fix the path.`);
    }
    throw error;
  }
  const findings: Finding[] = [];
  const errors: string[] = [];
  const seen = new Set<Surface>();
  const files = { html: 0, sitemap: 0, text: 0 };
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if (path.split(sep).includes("node_modules")) continue;
    const kind = classify(path);
    if (!kind) continue;
    const source = relative(dir, path);
    const content = await readFile(path, "utf8");
    let found: FoundUrl[];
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

export const SURFACES: readonly Surface[] = [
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
  "robots.txt",
];

export function formatFinding(finding: Finding): string {
  return `${finding.source}: ${finding.surface} points at ${finding.host} (${finding.reason})`;
}
