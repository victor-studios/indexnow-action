import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SURFACES, checkDir, formatFinding, hostMatches, isLocalHost, judgeUrls, refreshUrl, scanHtml, scanText } from "../src/leaks.js";

const dirs: string[] = [];
function site(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "leaks-"));
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const page = (head: string) => `<!doctype html><html><head>${head}</head><body><h1>Page</h1></body></html>`;
const goodPage = page(
  `<link rel="canonical" href="https://example.com/a"><meta property="og:url" content="https://example.com/a">
   <script type="application/ld+json">{"@type":"Article","url":"https://example.com/a"}</script>`,
);

describe("isLocalHost", () => {
  it("flags loopback, private ranges and local-only names", () => {
    for (const host of [
      "localhost",
      "app.localhost",
      "127.0.0.1",
      "127.1.2.3",
      "0.0.0.0",
      "[::1]",
      "10.0.0.5",
      "192.168.1.20",
      "172.16.0.1",
      "172.31.255.255",
      "169.254.1.1",
      "printer.local",
      "site.test",
      "db.internal",
      "203-0-113-7.sslip.io",
      "app.10.0.0.1.nip.io",
      "fd12:3456::1",
    ]) {
      expect(isLocalHost(host), host).toBe(true);
    }
  });

  it("flags IPv4 addresses written inside IPv6", () => {
    for (const url of [
      "http://[::ffff:127.0.0.1]/a",
      "http://[::ffff:10.0.0.1]/a",
      "http://[::ffff:192.168.1.1]/a",
      "http://[0:0:0:0:0:ffff:7f00:1]/a",
    ]) {
      const findings = judgeUrls("index.html", [{ surface: "canonical", url }]);
      expect(findings, url).toHaveLength(1);
    }
    expect(isLocalHost("::ffff:127.0.0.1")).toBe(true);
    expect(isLocalHost("[::ffff:8.8.8.8]")).toBe(false);
  });

  it("leaves public hosts alone", () => {
    for (const host of [
      "example.com",
      "www.example.com",
      "172.32.0.1",
      "8.8.8.8",
      "localhost.example.com",
      "mytest.com",
      "sslip.io.example.com",
    ]) {
      expect(isLocalHost(host), host).toBe(false);
    }
  });
});

describe("hostMatches", () => {
  it("matches an exact host or a wildcard subdomain", () => {
    expect(hostMatches("staging.example.com", "staging.example.com")).toBe(true);
    expect(hostMatches("Staging.Example.com", "staging.example.com")).toBe(true);
    expect(hostMatches("my-app-abc123.vercel.app", "*.vercel.app")).toBe(true);
    expect(hostMatches("vercel.app", "*.vercel.app")).toBe(false);
    expect(hostMatches("notvercel.app", "*.vercel.app")).toBe(false);
    expect(hostMatches("example.com", "staging.example.com")).toBe(false);
    expect(hostMatches("example.com", "")).toBe(false);
  });
});

describe("scanHtml", () => {
  it("finds canonical, og:url, twitter:url, hreflang alternates and JSON-LD URLs", () => {
    const { urls, errors } = scanHtml(
      page(`<link rel="canonical" href="https://example.com/a" />
        <link rel="alternate" hreflang="de" href="https://example.com/de/a">
        <link rel="alternate" type="application/rss+xml" href="https://example.com/feed.xml">
        <meta property="og:url" content="https://example.com/a">
        <meta name="twitter:url" content="https://example.com/a">
        <script type="application/ld+json">{"@type":"Article","url":"https:\\/\\/example.com\\/a","image":{"url":"https://cdn.example.com/a.png"}}</script>
        <script>const notJsonLd = "http://localhost:3000";</script>`),
    );
    expect(errors).toEqual([]);
    expect(urls).toEqual([
      { surface: "canonical", url: "https://example.com/a" },
      { surface: "alternate", url: "https://example.com/de/a" },
      { surface: "og:url", url: "https://example.com/a" },
      { surface: "twitter:url", url: "https://example.com/a" },
      { surface: "JSON-LD", url: "https://example.com/a" },
      { surface: "JSON-LD", url: "https://cdn.example.com/a.png" },
    ]);
  });

  it("reads single-quoted, unquoted and reordered attributes", () => {
    const { urls } = scanHtml(
      page(`<link href='http://localhost:3000/a' rel='canonical'><meta content=http://localhost:3000/a property=og:url>
            <LINK REL="Canonical nofollow" HREF="https://example.com/b">`),
    );
    expect(urls).toEqual([
      { surface: "canonical", url: "http://localhost:3000/a" },
      { surface: "og:url", url: "http://localhost:3000/a" },
      { surface: "canonical", url: "https://example.com/b" },
    ]);
  });

  it("decodes entities so an escaped host cannot hide", () => {
    const { urls } = scanHtml(page(`<link rel="canonical" href="http://&#108;ocalhost:3000/a?x=1&amp;y=2">`));
    expect(urls[0]?.url).toBe("http://localhost:3000/a?x=1&y=2");
  });

  it("reports a JSON-LD block it cannot parse", () => {
    const { urls, errors } = scanHtml(page(`<script type="application/ld+json">{"url": "https://example.com/a",}</script>`));
    expect(urls).toEqual([]);
    expect(errors).toEqual(["could not parse a JSON-LD block"]);
  });
});

describe("og:image, twitter:image and meta refresh", () => {
  it("reads og:image, twitter:image and the URL of a meta refresh", () => {
    const { urls } = scanHtml(
      page(`<meta property="og:image" content="http://localhost:3000/og.png">
        <meta property="og:image:secure_url" content="https://cdn.example.com/og.png">
        <meta name="twitter:image" content="http://127.0.0.1:3000/tw.png">
        <meta http-equiv="refresh" content="0; url=http://localhost:3000/new">`),
    );
    expect(urls).toEqual([
      { surface: "og:image", url: "http://localhost:3000/og.png" },
      { surface: "og:image", url: "https://cdn.example.com/og.png" },
      { surface: "twitter:image", url: "http://127.0.0.1:3000/tw.png" },
      { surface: "refresh", url: "http://localhost:3000/new" },
    ]);
    expect(SURFACES).toEqual(expect.arrayContaining(["og:image", "twitter:image", "refresh"]));
  });

  it("reads the refresh URL in its usual spellings, and nothing from a plain delay", () => {
    expect(refreshUrl("0; url=http://localhost:3000/new")).toBe("http://localhost:3000/new");
    expect(refreshUrl("5;URL='http://localhost:3000/new'")).toBe("http://localhost:3000/new");
    expect(refreshUrl("0, url = https://example.com/x")).toBe("https://example.com/x");
    expect(refreshUrl("url=/relative")).toBe("/relative");
    expect(refreshUrl("30")).toBeUndefined();
    expect(refreshUrl("0; url=")).toBeUndefined();
    const { urls } = scanHtml(page(`<meta http-equiv="Refresh" content="30"><META HTTP-EQUIV="refresh" CONTENT="0;url=/next">`));
    expect(urls).toEqual([{ surface: "refresh", url: "/next" }]);
  });

  it("flags local hosts in images and refreshes, but expectHost does not apply to them", () => {
    const { urls } = scanHtml(
      page(`<link rel="canonical" href="https://example.com/a">
        <meta property="og:image" content="https://cdn.example.net/og.png">
        <meta name="twitter:image" content="https://images.example.org/tw.png">
        <meta http-equiv="refresh" content="0; url=https://example.org/moved">
        <meta property="og:image" content="http://localhost:3000/og.png">
        <meta http-equiv="refresh" content="0; url=http://localhost:3000/new">`),
    );
    expect(judgeUrls("index.html", urls, { expectHost: "example.com" })).toEqual([
      { source: "index.html", surface: "og:image", host: "localhost:3000", reason: "local or private host" },
      { source: "index.html", surface: "refresh", host: "localhost:3000", reason: "local or private host" },
    ]);
  });

  it("checkDir catches a leaked og:image and can require one", async () => {
    const dir = site({
      "index.html": page(
        `<link rel="canonical" href="https://example.com/"><meta property="og:image" content="http://localhost:3000/og.png">`,
      ),
    });
    const result = await checkDir(dir, { require: ["og:image", "refresh"] });
    expect(result.findings).toEqual([
      { source: "index.html", surface: "og:image", host: "localhost:3000", reason: "local or private host" },
    ]);
    expect(result.errors).toEqual([`No refresh URL found anywhere in ${dir}`]);
  });
});

describe("scanText", () => {
  it("finds every absolute URL in a sitemap, including escaped ones", () => {
    const found = scanText(
      "<urlset><url><loc>https://example.com/a?x=1&amp;y=2</loc></url><url><loc>http://localhost:3000/b</loc></url></urlset>",
      "sitemap",
    );
    expect(found.map((item) => item.url)).toEqual(["https://example.com/a?x=1&y=2", "http://localhost:3000/b"]);
  });
});

describe("judgeUrls", () => {
  it("flags local hosts and never echoes the path or query", () => {
    const findings = judgeUrls("index.html", [{ surface: "canonical", url: "http://localhost:3000/a?token=secret-value" }]);
    expect(findings).toEqual([{ source: "index.html", surface: "canonical", host: "localhost:3000", reason: "local or private host" }]);
    expect(formatFinding(findings[0] as (typeof findings)[number])).toBe(
      "index.html: canonical points at localhost:3000 (local or private host)",
    );
    expect(JSON.stringify(findings)).not.toContain("secret-value");
  });

  it("flags forbidden hosts, including protocol-relative URLs", () => {
    const findings = judgeUrls(
      "a.html",
      [
        { surface: "og:url", url: "//my-app-git-main.vercel.app/a" },
        { surface: "canonical", url: "https://staging.example.com/a" },
        { surface: "canonical", url: "https://example.com/a" },
      ],
      { forbiddenHosts: ["*.vercel.app", "staging.example.com"] },
    );
    expect(findings.map((finding) => finding.host)).toEqual(["my-app-git-main.vercel.app", "staging.example.com"]);
  });

  it("with expectHost, requires canonical and og:url on the host but not JSON-LD", () => {
    const findings = judgeUrls(
      "a.html",
      [
        { surface: "canonical", url: "https://www.example.com/a" },
        { surface: "og:url", url: "https://example.com/a" },
        { surface: "JSON-LD", url: "https://schema.org" },
      ],
      { expectHost: "example.com" },
    );
    expect(findings).toEqual([{ source: "a.html", surface: "canonical", host: "www.example.com", reason: "expected example.com" }]);
  });

  it("ignores relative URLs and can allow local hosts", () => {
    expect(judgeUrls("a.html", [{ surface: "canonical", url: "/a" }])).toEqual([]);
    expect(judgeUrls("a.html", [{ surface: "canonical", url: "http://localhost/a" }], { forbidLocal: false })).toEqual([]);
  });
});

describe("checkDir", () => {
  it("passes a clean build", async () => {
    const dir = site({
      "index.html": goodPage,
      "blog/post.html": goodPage,
      "sitemap.xml": "<urlset><url><loc>https://example.com/a</loc></url></urlset>",
      "llms.txt": "# Example\n- [A](https://example.com/a)\n",
      "robots.txt": "User-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml\n",
      "notes.txt": "http://localhost:3000 is fine here: this file is not scanned",
    });
    const result = await checkDir(dir, { require: ["canonical", "og:url", "JSON-LD", "sitemap", "llms.txt", "robots.txt"] });
    expect(result).toMatchObject({ ok: true, findings: [], errors: [], files: { html: 2, sitemap: 1, text: 2 } });
  });

  it("finds a leak on every surface and names the file", async () => {
    const dir = site({
      "index.html": page(`<link rel="canonical" href="http://localhost:3000/">`),
      "about/index.html": page(`<meta property="og:url" content="http://127.0.0.1:3000/about">`),
      "blog/a.html": page(`<script type="application/ld+json">{"url":"http:\\/\\/localhost:3000\\/blog\\/a"}</script>`),
      "sitemap.xml": "<urlset><url><loc>http://localhost:3000/a</loc></url></urlset>",
      "llms.txt": "- [A](http://localhost:3000/a)",
      "robots.txt": "Sitemap: http://localhost:3000/sitemap.xml",
    });
    const result = await checkDir(dir);
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding) => `${finding.source.replaceAll("\\", "/")} ${finding.surface}`).sort()).toEqual([
      "about/index.html og:url",
      "blog/a.html JSON-LD",
      "index.html canonical",
      "llms.txt llms.txt",
      "robots.txt robots.txt",
      "sitemap.xml sitemap",
    ]);
  });

  it("reads Next.js prerendered .body files and skips node_modules", async () => {
    const dir = site({
      "index.html": goodPage,
      "sitemap.xml.body": "<urlset><url><loc>http://localhost:3000/a</loc></url></urlset>",
      "llms.txt.body": "- [A](http://localhost:3000/a)",
      "node_modules/pkg/demo.html": page(`<link rel="canonical" href="http://localhost:3000/">`),
    });
    const result = await checkDir(dir);
    expect(result.findings.map((finding) => finding.surface).sort()).toEqual(["llms.txt", "sitemap"]);
  });

  it("fails when a required surface never appears", async () => {
    const dir = site({ "index.html": page(`<link rel="canonical" href="https://example.com/">`) });
    const result = await checkDir(dir, { require: ["canonical", "og:url"] });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([`No og:url URL found anywhere in ${dir}`]);
  });

  it("fails on an empty folder and on broken JSON-LD", async () => {
    const empty = site({ "readme.md": "nothing built" });
    expect((await checkDir(empty)).errors[0]).toMatch(/Build the site before checking it/);
    const broken = site({ "index.html": page(`<script type="application/ld+json">{oops}</script>`) });
    expect((await checkDir(broken)).errors).toEqual(["index.html: could not parse a JSON-LD block"]);
  });

  it("applies forbidden hosts and expectHost", async () => {
    const dir = site({
      "index.html": page(
        `<link rel="canonical" href="https://preview-abc.vercel.app/"><meta property="og:url" content="https://www.example.com/">`,
      ),
    });
    const result = await checkDir(dir, { forbiddenHosts: ["*.vercel.app"], expectHost: "example.com" });
    expect(result.findings.map((finding) => finding.reason)).toEqual(["forbidden host", "expected example.com"]);
  });
});

describe("checkDir with a folder that is not there", () => {
  it("says what to do instead of a raw ENOENT", async () => {
    await expect(checkDir(join(tmpdir(), "leaks-no-such-folder"))).rejects.toThrow(/not a folder.*Build the site first/);
  });
});
