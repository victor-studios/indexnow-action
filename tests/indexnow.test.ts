import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ENDPOINT,
  buildPayload,
  chunk,
  explainStatus,
  findKeyFile,
  isValidKey,
  normalizeHost,
  prepareUrls,
  submitUrls,
  verifyKeyFile,
} from "../src/indexnow.js";
import { KEY, fakeFetch } from "./helpers.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "indexnow-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("keys", () => {
  it("accepts 8 to 128 letters, numbers and dashes", () => {
    expect(isValidKey(KEY)).toBe(true);
    expect(isValidKey("abc-DEF-123")).toBe(true);
    expect(isValidKey("a".repeat(128))).toBe(true);
    expect(isValidKey("short")).toBe(false);
    expect(isValidKey("a".repeat(129))).toBe(false);
    expect(isValidKey("has_underscore_1")).toBe(false);
    expect(isValidKey("has space 12345")).toBe(false);
  });

  it("reads the one key file whose contents match its name", () => {
    const dir = tempDir();
    writeFileSync(join(dir, `${KEY}.txt`), `${KEY}\n`);
    writeFileSync(join(dir, "robots.txt"), "User-agent: *\n");
    writeFileSync(join(dir, "humans-and-machines.txt"), "not a key file: the contents differ from the name");
    expect(findKeyFile(dir)).toEqual({ key: KEY, file: join(dir, `${KEY}.txt`) });
  });

  it("rejects a folder with no key file, a wrong key file or two key files", () => {
    const empty = tempDir();
    expect(() => findKeyFile(empty)).toThrow(/found 0/);
    const wrong = tempDir();
    writeFileSync(join(wrong, `${KEY}.txt`), "nope");
    expect(() => findKeyFile(wrong)).toThrow(/found 0/);
    const two = tempDir();
    writeFileSync(join(two, `${KEY}.txt`), KEY);
    writeFileSync(join(two, "another-key-123.txt"), "another-key-123");
    expect(() => findKeyFile(two)).toThrow(/found 2/);
  });
});

describe("normalizeHost", () => {
  it("accepts a bare host or a full origin", () => {
    expect(normalizeHost("Example.com")).toBe("example.com");
    expect(normalizeHost("https://example.com/")).toBe("example.com");
    expect(normalizeHost("http://example.com:8080/path")).toBe("example.com:8080");
    expect(normalizeHost(" www.example.com ")).toBe("www.example.com");
  });

  it("rejects empty input and credentials", () => {
    expect(() => normalizeHost("  ")).toThrow(/empty/);
    expect(() => normalizeHost("https://user:pass@example.com")).toThrow(/valid hostname/);
  });
});

describe("prepareUrls", () => {
  it("drops duplicates and keeps first-seen order", () => {
    const { urls, skipped } = prepareUrls("example.com", [
      "https://example.com/blog/a",
      "https://example.com/blog/a",
      "https://example.com/blog/b",
    ]);
    expect(urls).toEqual(["https://example.com/blog/a", "https://example.com/blog/b"]);
    expect(skipped).toEqual([]);
  });

  it("resolves paths against the host and collapses a doubled slash", () => {
    expect(prepareUrls("example.com", ["/about", "//about", "pricing", "https://example.com/blog/x"]).urls).toEqual([
      "https://example.com/about",
      "https://example.com/pricing",
      "https://example.com/blog/x",
    ]);
  });

  it("drops fragments, keeps query strings, ignores blanks", () => {
    expect(prepareUrls("example.com", ["https://example.com/a#top", "https://example.com/a?page=2", "  ", ""]).urls).toEqual([
      "https://example.com/a",
      "https://example.com/a?page=2",
    ]);
  });

  it("skips URLs on another host, with the reason", () => {
    const { urls, skipped } = prepareUrls("example.com", [
      "https://www.example.com/a",
      "https://staging.example.com/a",
      "https://example.com/a",
      "ftp://example.com/a",
      "https://exa mple.com/",
    ]);
    expect(urls).toEqual(["https://example.com/a"]);
    expect(skipped.map((item) => item.reason)).toEqual([
      "host www.example.com is not example.com",
      "host staging.example.com is not example.com",
      "unsupported scheme ftp:",
      "not a valid URL",
    ]);
  });

  it("matches the host without regard to case and accepts http", () => {
    expect(prepareUrls("EXAMPLE.com", ["http://Example.COM/a"]).urls).toEqual(["http://example.com/a"]);
  });
});

describe("buildPayload", () => {
  it("builds the request body with the default key location", () => {
    expect(buildPayload("example.com", KEY, ["https://example.com/a"])).toEqual({
      host: "example.com",
      key: KEY,
      keyLocation: `https://example.com/${KEY}.txt`,
      urlList: ["https://example.com/a"],
    });
  });

  it("uses a custom key location", () => {
    const payload = buildPayload("example.com", KEY, ["https://example.com/a"], "https://example.com/keys/indexnow.txt");
    expect(payload.keyLocation).toBe("https://example.com/keys/indexnow.txt");
  });

  it("rejects a bad key, an empty list and an oversized list", () => {
    expect(() => buildPayload("example.com", "bad key", ["https://example.com/a"])).toThrow(/8 to 128/);
    expect(() => buildPayload("example.com", KEY, [])).toThrow(/at least one/);
    const many = Array.from({ length: 10_001 }, (_, i) => `https://example.com/${i}`);
    expect(() => buildPayload("example.com", KEY, many)).toThrow(/at most 10000/);
  });
});

describe("chunk", () => {
  it("splits into groups of the given size", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 3)).toEqual([]);
    expect(() => chunk([1], 0)).toThrow(/positive/);
  });
});

describe("submitUrls", () => {
  const urls = (count: number) => Array.from({ length: count }, (_, i) => `https://example.com/page-${i}`);
  const noSleep = async () => {};

  it("sends 25,000 URLs as three requests of at most 10,000", async () => {
    const fetch = fakeFetch({ [DEFAULT_ENDPOINT]: () => new Response(null, { status: 200 }) });
    const result = await submitUrls({ host: "example.com", key: KEY, urls: urls(25_000), fetch });
    expect(result.ok).toBe(true);
    expect(result.submitted).toBe(25_000);
    expect(result.batches.map((batch) => batch.urls)).toEqual([10_000, 10_000, 5_000]);
    expect(fetch.calls).toHaveLength(3);
    const first = JSON.parse(fetch.calls[0]?.body ?? "{}");
    expect(first.host).toBe("example.com");
    expect(first.key).toBe(KEY);
    expect(first.keyLocation).toBe(`https://example.com/${KEY}.txt`);
    expect(first.urlList).toHaveLength(10_000);
    expect(fetch.calls.every((call) => call.method === "POST")).toBe(true);
  });

  it("treats 202 as accepted", async () => {
    const fetch = fakeFetch({ [DEFAULT_ENDPOINT]: () => new Response(null, { status: 202 }) });
    const result = await submitUrls({ host: "example.com", key: KEY, urls: urls(1), fetch });
    expect(result.ok).toBe(true);
    expect(result.batches[0]?.message).toMatch(/key validation pending/);
  });

  it("sends nothing in a dry run", async () => {
    const fetch = fakeFetch({});
    const result = await submitUrls({ host: "example.com", key: KEY, urls: urls(5), batchSize: 2, dryRun: true, fetch });
    expect(fetch.calls).toHaveLength(0);
    expect(result).toMatchObject({ ok: true, dryRun: true, submitted: 5 });
    expect(result.batches).toHaveLength(3);
  });

  it("stops at the first refused batch and does not retry a 403", async () => {
    const fetch = fakeFetch({ [DEFAULT_ENDPOINT]: () => new Response(null, { status: 403 }) });
    const result = await submitUrls({ host: "example.com", key: KEY, urls: urls(5), batchSize: 2, fetch, sleep: noSleep });
    expect(fetch.calls).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(result.submitted).toBe(0);
    expect(result.batches.map((batch) => batch.message)).toEqual([
      expect.stringMatching(/key is not valid/),
      "not sent: an earlier batch failed",
      "not sent: an earlier batch failed",
    ]);
  });

  it("retries a 429 and honours Retry-After", async () => {
    const waits: number[] = [];
    let attempt = 0;
    const fetch = fakeFetch({
      [DEFAULT_ENDPOINT]: () => {
        attempt += 1;
        return attempt === 1 ? new Response(null, { status: 429, headers: { "retry-after": "3" } }) : new Response(null, { status: 200 });
      },
    });
    const result = await submitUrls({
      host: "example.com",
      key: KEY,
      urls: urls(1),
      fetch,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(result.ok).toBe(true);
    expect(fetch.calls).toHaveLength(2);
    expect(waits).toEqual([3000]);
  });

  it("gives up after the retries on a server error", async () => {
    const fetch = fakeFetch({ [DEFAULT_ENDPOINT]: () => new Response(null, { status: 503 }) });
    const result = await submitUrls({ host: "example.com", key: KEY, urls: urls(1), retries: 2, fetch, sleep: noSleep });
    expect(fetch.calls).toHaveLength(3);
    expect(result.ok).toBe(false);
    expect(result.batches[0]?.status).toBe(503);
  });

  it("reports a network error without throwing", async () => {
    const fetch = async () => {
      throw new Error("socket hang up");
    };
    const result = await submitUrls({ host: "example.com", key: KEY, urls: urls(1), retries: 0, fetch });
    expect(result.ok).toBe(false);
    expect(result.batches[0]).toMatchObject({ status: 0, message: "request failed: socket hang up" });
  });

  it("refuses a batch size above the protocol limit and an empty list", async () => {
    await expect(submitUrls({ host: "example.com", key: KEY, urls: urls(1), batchSize: 10_001 })).rejects.toThrow(/10000/);
    await expect(submitUrls({ host: "example.com", key: KEY, urls: [] })).rejects.toThrow(/at least one/);
  });

  it("posts to a custom endpoint", async () => {
    const endpoint = "https://search.example/indexnow";
    const fetch = fakeFetch({ [endpoint]: () => new Response(null, { status: 200 }) });
    const result = await submitUrls({ host: "example.com", key: KEY, urls: urls(1), endpoint, fetch });
    expect(result.ok).toBe(true);
    expect(fetch.calls[0]?.url).toBe(endpoint);
  });
});

describe("verifyKeyFile", () => {
  const location = `https://example.com/${KEY}.txt`;

  it("passes when the file contains the key (BOM and newline allowed)", async () => {
    const fetch = fakeFetch({ [location]: () => new Response(`﻿${KEY}\r\n`) });
    expect((await verifyKeyFile(location, KEY, { fetch })).ok).toBe(true);
  });

  it("fails on a 404, on other contents and on a network error", async () => {
    expect((await verifyKeyFile(location, KEY, { fetch: fakeFetch({}) })).message).toMatch(/answered 404/);
    const wrong = fakeFetch({ [location]: () => new Response("<html>Not found</html>") });
    expect((await verifyKeyFile(location, KEY, { fetch: wrong })).message).toMatch(/does not contain the key/);
    const down = async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    };
    expect((await verifyKeyFile(location, KEY, { fetch: down })).message).toMatch(/could not fetch/);
  });
});

describe("explainStatus", () => {
  it("names each documented status", () => {
    expect(explainStatus(200)).toMatch(/OK/);
    expect(explainStatus(400)).toMatch(/Bad request/);
    expect(explainStatus(422)).toMatch(/does not belong/);
    expect(explainStatus(429)).toMatch(/Too many/);
    expect(explainStatus(500)).toMatch(/Server error/);
    expect(explainStatus(418)).toMatch(/Unexpected status 418/);
  });
});
