import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { collectSitemap, decodeXmlText, filterSince, parseSince, parseSitemap } from "../src/sitemap.js";
import { fakeFetch, sitemapIndex, urlset } from "./helpers.js";

const xml = (body: string) => () => new Response(body, { headers: { "content-type": "application/xml" } });

describe("parseSitemap", () => {
  it("reads a urlset with lastmod", () => {
    const parsed = parseSitemap(urlset([{ loc: "https://example.com/a", lastmod: "2026-01-02" }, "https://example.com/b"]));
    expect(parsed).toEqual({
      kind: "urlset",
      entries: [{ loc: "https://example.com/a", lastmod: "2026-01-02" }, { loc: "https://example.com/b" }],
    });
  });

  it("reads a sitemap index", () => {
    const parsed = parseSitemap(sitemapIndex(["https://example.com/sitemaps/1.xml", "https://example.com/sitemaps/2.xml"]));
    expect(parsed.kind).toBe("index");
    expect(parsed.entries.map((entry) => entry.loc)).toEqual(["https://example.com/sitemaps/1.xml", "https://example.com/sitemaps/2.xml"]);
  });

  it("decodes entities and CDATA, and trims whitespace", () => {
    const parsed = parseSitemap(`<urlset>
      <url><loc> https://example.com/search?q=a&amp;page=2 </loc></url>
      <url><loc><![CDATA[https://example.com/cdata?x=1&y=2]]></loc></url>
      <url><loc>https://example.com/caf&#233;</loc></url>
    </urlset>`);
    expect(parsed.entries.map((entry) => entry.loc)).toEqual([
      "https://example.com/search?q=a&page=2",
      "https://example.com/cdata?x=1&y=2",
      "https://example.com/café",
    ]);
  });

  it("ignores image and video locations inside a url entry", () => {
    const parsed = parseSitemap(`<urlset xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
      <url>
        <image:image><image:loc>https://cdn.example.com/a.png</image:loc></image:image>
        <loc>https://example.com/a</loc>
      </url>
    </urlset>`);
    expect(parsed.entries).toEqual([{ loc: "https://example.com/a" }]);
  });

  it("ignores commented-out entries and entries without a loc", () => {
    const parsed = parseSitemap(`<urlset>
      <!-- <url><loc>https://example.com/old</loc></url> -->
      <url><lastmod>2026-01-01</lastmod></url>
      <url><loc>https://example.com/new</loc></url>
    </urlset>`);
    expect(parsed.entries).toEqual([{ loc: "https://example.com/new" }]);
  });

  it("returns no entries for an empty or unrelated document", () => {
    expect(parseSitemap("").entries).toEqual([]);
    expect(parseSitemap("<html><body>404</body></html>").entries).toEqual([]);
  });
});

describe("parseSitemap, feeds", () => {
  it("reads an RSS 2.0 feed: link and pubDate of each item", () => {
    const parsed = parseSitemap(`<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
        <channel>
          <title>Blog</title>
          <link>https://example.com/</link>
          <atom:link href="https://example.com/feed.xml" rel="self" type="application/rss+xml" />
          <item>
            <title>First</title>
            <link>https://example.com/posts/first</link>
            <pubDate>Mon, 15 Jun 2026 08:00:00 GMT</pubDate>
          </item>
          <item>
            <title>Second</title>
            <link>https://example.com/posts/second?a=1&amp;b=2</link>
          </item>
          <item><title>No link</title></item>
        </channel>
      </rss>`);
    expect(parsed).toEqual({
      kind: "feed",
      entries: [
        { loc: "https://example.com/posts/first", lastmod: "Mon, 15 Jun 2026 08:00:00 GMT" },
        { loc: "https://example.com/posts/second?a=1&b=2" },
      ],
    });
  });

  it("reads an RSS feed with CDATA titles and links", () => {
    const parsed = parseSitemap(`<rss version="2.0"><channel>
      <item>
        <title><![CDATA[Fish & <chips>]]></title>
        <link><![CDATA[https://example.com/posts/fish?x=1&y=2]]></link>
        <description><![CDATA[<p>See <a href="https://other.example/">this</a></p>]]></description>
        <pubDate>Tue, 16 Jun 2026 10:30:00 +0200</pubDate>
      </item>
    </channel></rss>`);
    expect(parsed.entries).toEqual([{ loc: "https://example.com/posts/fish?x=1&y=2", lastmod: "Tue, 16 Jun 2026 10:30:00 +0200" }]);
  });

  it("reads an Atom feed: the alternate link (or a link with no rel) and updated of each entry", () => {
    const parsed = parseSitemap(`<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Blog</title>
        <link href="https://example.com/" />
        <link rel="self" href="https://example.com/atom.xml" />
        <updated>2026-06-16T00:00:00Z</updated>
        <entry>
          <title type="html"><![CDATA[One]]></title>
          <link rel="edit" href="https://example.com/api/posts/1" />
          <link rel="alternate" type="text/html" href="https://example.com/posts/one" />
          <updated>2026-06-15T08:00:00Z</updated>
        </entry>
        <entry>
          <title>Two</title>
          <link href='https://example.com/posts/two?a=1&amp;b=2'/>
          <updated>2026-06-14T08:00:00Z</updated>
        </entry>
        <entry>
          <title>Copied from elsewhere</title>
          <source><link href="https://other.example/" /><updated>2020-01-01T00:00:00Z</updated></source>
          <link rel="alternate" href="https://example.com/posts/three" />
        </entry>
        <entry>
          <title>Only an enclosure</title>
          <link rel="enclosure" href="https://example.com/a.mp3" />
        </entry>
      </feed>`);
    expect(parsed).toEqual({
      kind: "feed",
      entries: [
        { loc: "https://example.com/posts/one", lastmod: "2026-06-15T08:00:00Z" },
        { loc: "https://example.com/posts/two?a=1&b=2", lastmod: "2026-06-14T08:00:00Z" },
        { loc: "https://example.com/posts/three" },
      ],
    });
  });

  it("returns no entries for a feed with no items", () => {
    expect(parseSitemap(`<rss version="2.0"><channel><title>Empty</title><link>https://example.com/</link></channel></rss>`)).toEqual({
      kind: "feed",
      entries: [],
    });
    expect(parseSitemap(`<feed xmlns="http://www.w3.org/2005/Atom"><link href="https://example.com/" /></feed>`)).toEqual({
      kind: "feed",
      entries: [],
    });
  });

  it("works with since: RSS dates are parsed like sitemap dates", () => {
    const { entries } = parseSitemap(`<rss><channel>
      <item><link>https://example.com/new</link><pubDate>Mon, 15 Jun 2026 08:00:00 GMT</pubDate></item>
      <item><link>https://example.com/old</link><pubDate>Thu, 01 Jan 2026 08:00:00 GMT</pubDate></item>
    </channel></rss>`);
    const { kept } = filterSince(entries, parseSince("24h", new Date("2026-06-15T12:00:00Z")));
    expect(kept.map((entry) => entry.loc)).toEqual(["https://example.com/new"]);
  });

  it("collectSitemap reads a feed URL like a sitemap", async () => {
    const feed = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><link href="https://example.com/a"/></entry></feed>`;
    const fetchImpl = fakeFetch({ "https://example.com/atom.xml": xml(feed) });
    const collected = await collectSitemap("https://example.com/atom.xml", { fetch: fetchImpl });
    expect(collected).toEqual({ entries: [{ loc: "https://example.com/a" }], sitemaps: ["https://example.com/atom.xml"] });
  });
});

describe("decodeXmlText", () => {
  it("leaves unknown entities alone", () => {
    expect(decodeXmlText("a &nbsp; b &lt; c")).toBe("a &nbsp; b < c");
  });
});

describe("collectSitemap", () => {
  it("follows an index into its parts and an index inside an index", async () => {
    const fetch = fakeFetch({
      "https://example.com/sitemap.xml": xml(
        sitemapIndex(["https://example.com/sitemaps/pages.xml", "https://example.com/sitemaps/more.xml"]),
      ),
      "https://example.com/sitemaps/pages.xml": xml(urlset(["https://example.com/", "https://example.com/about"])),
      "https://example.com/sitemaps/more.xml": xml(sitemapIndex(["https://example.com/sitemaps/blog.xml"])),
      "https://example.com/sitemaps/blog.xml": xml(urlset(["https://example.com/blog/a"])),
    });
    const collected = await collectSitemap("https://example.com/sitemap.xml", { fetch });
    expect(collected.entries.map((entry) => entry.loc)).toEqual([
      "https://example.com/",
      "https://example.com/about",
      "https://example.com/blog/a",
    ]);
    expect(collected.sitemaps).toHaveLength(4);
  });

  it("reads a plain sitemap that is not an index", async () => {
    const fetch = fakeFetch({ "https://example.com/sitemap.xml": xml(urlset(["https://example.com/a"])) });
    expect((await collectSitemap("https://example.com/sitemap.xml", { fetch })).entries).toEqual([{ loc: "https://example.com/a" }]);
  });

  it("reads each file once when indexes point at each other, and drops repeated URLs", async () => {
    const fetch = fakeFetch({
      "https://example.com/a.xml": xml(sitemapIndex(["https://example.com/b.xml", "https://example.com/pages.xml"])),
      "https://example.com/b.xml": xml(sitemapIndex(["https://example.com/a.xml", "https://example.com/pages.xml"])),
      "https://example.com/pages.xml": xml(urlset(["https://example.com/x", "https://example.com/x"])),
    });
    const collected = await collectSitemap("https://example.com/a.xml", { fetch });
    expect(collected.entries).toEqual([{ loc: "https://example.com/x" }]);
    expect(fetch.calls).toHaveLength(3);
  });

  it("unpacks a gzipped sitemap", async () => {
    const fetch = fakeFetch({
      "https://example.com/sitemap.xml.gz": () => new Response(gzipSync(urlset(["https://example.com/zipped"]))),
    });
    const collected = await collectSitemap("https://example.com/sitemap.xml.gz", { fetch });
    expect(collected.entries).toEqual([{ loc: "https://example.com/zipped" }]);
  });

  it("fails with the status when a sitemap is missing", async () => {
    const fetch = fakeFetch({
      "https://example.com/sitemap.xml": xml(sitemapIndex(["https://example.com/gone.xml"])),
    });
    await expect(collectSitemap("https://example.com/sitemap.xml", { fetch })).rejects.toThrow(/gone\.xml answered 404/);
  });

  it("fails on a network error, naming the sitemap", async () => {
    const fetch = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    await expect(collectSitemap("https://example.com/sitemap.xml", { fetch })).rejects.toThrow(
      /Could not fetch sitemap https:\/\/example\.com\/sitemap\.xml: connect ECONNREFUSED/,
    );
  });

  it("stops at the depth and file limits", async () => {
    const chain = fakeFetch({
      "https://example.com/0.xml": xml(sitemapIndex(["https://example.com/1.xml"])),
      "https://example.com/1.xml": xml(sitemapIndex(["https://example.com/2.xml"])),
      "https://example.com/2.xml": xml(urlset(["https://example.com/deep"])),
    });
    await expect(collectSitemap("https://example.com/0.xml", { fetch: chain, maxDepth: 1 })).rejects.toThrow(/deeper than 1/);
    const wide = fakeFetch({
      "https://example.com/sitemap.xml": xml(
        sitemapIndex(["https://example.com/1.xml", "https://example.com/2.xml", "https://example.com/3.xml"]),
      ),
    });
    await expect(collectSitemap("https://example.com/sitemap.xml", { fetch: wide, maxSitemaps: 2 })).rejects.toThrow(/More than 2/);
  });

  it("refuses a child sitemap that is not http(s)", async () => {
    const fetch = fakeFetch({ "https://example.com/sitemap.xml": xml(sitemapIndex(["file:///etc/passwd"])) });
    await expect(collectSitemap("https://example.com/sitemap.xml", { fetch })).rejects.toThrow(/must be http/);
  });

  it("reads 45,000 URLs across shards", async () => {
    const shard = (n: number) => urlset(Array.from({ length: 15_000 }, (_, i) => `https://example.com/s${n}/${i}`));
    const fetch = fakeFetch({
      "https://example.com/sitemap.xml": xml(sitemapIndex([0, 1, 2].map((n) => `https://example.com/sitemaps/${n}.xml`))),
      "https://example.com/sitemaps/0.xml": xml(shard(0)),
      "https://example.com/sitemaps/1.xml": xml(shard(1)),
      "https://example.com/sitemaps/2.xml": xml(shard(2)),
    });
    expect((await collectSitemap("https://example.com/sitemap.xml", { fetch })).entries).toHaveLength(45_000);
  });
});

describe("since", () => {
  const now = new Date("2026-06-15T12:00:00Z");

  it("reads spans and dates", () => {
    expect(parseSince("24h", now).toISOString()).toBe("2026-06-14T12:00:00.000Z");
    expect(parseSince("7d", now).toISOString()).toBe("2026-06-08T12:00:00.000Z");
    expect(parseSince("90m", now).toISOString()).toBe("2026-06-15T10:30:00.000Z");
    expect(parseSince("2W", now).toISOString()).toBe("2026-06-01T12:00:00.000Z");
    expect(parseSince("2026-01-31", now).toISOString()).toBe("2026-01-31T00:00:00.000Z");
  });

  it("rejects anything else", () => {
    expect(() => parseSince("yesterday", now)).toThrow(/span such as 24h/);
    expect(() => parseSince("", now)).toThrow(/span such as 24h/);
  });

  it("keeps entries modified at or after the cutoff and drops undated ones", () => {
    const entries = [
      { loc: "https://example.com/new", lastmod: "2026-06-15T09:00:00Z" },
      { loc: "https://example.com/edge", lastmod: "2026-06-14T12:00:00Z" },
      { loc: "https://example.com/old", lastmod: "2026-01-01" },
      { loc: "https://example.com/undated" },
      { loc: "https://example.com/garbled", lastmod: "last tuesday" },
    ];
    const { kept, dropped } = filterSince(entries, parseSince("24h", now));
    expect(kept.map((entry) => entry.loc)).toEqual(["https://example.com/new", "https://example.com/edge"]);
    expect(dropped).toBe(3);
  });
});
