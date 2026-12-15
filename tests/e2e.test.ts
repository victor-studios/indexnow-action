import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getInput, runAction } from "../src/action.js";
import { HELP, runCli } from "../src/cli.js";
import { run } from "../src/run.js";
import { KEY, type LocalSite, sitemapIndex, startSite, urlset } from "./helpers.js";

let site: LocalSite | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await site?.close();
  site = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "indexnow-e2e-"));
  dirs.push(dir);
  return dir;
}

/** A site with a sitemap index, two shards, one off-host URL and a key file. */
function standardSite(indexNowStatus?: (post: number) => number): Promise<LocalSite> {
  return startSite(
    (origin) => ({
      "/sitemap.xml": sitemapIndex([`${origin}/sitemaps/0.xml`, `${origin}/sitemaps/1.xml`]),
      "/sitemaps/0.xml": urlset([
        { loc: `${origin}/`, lastmod: "2026-06-15T08:00:00Z" },
        { loc: `${origin}/about`, lastmod: "2026-01-01" },
        `${origin}/about`,
      ]),
      "/sitemaps/1.xml": urlset([{ loc: `${origin}/blog/a`, lastmod: "2026-06-15T09:00:00Z" }, "https://other.example/x"]),
      [`/${KEY}.txt`]: KEY,
      "/blog/a": `<html><head><link rel="canonical" href="http://localhost:3000/blog/a"></head></html>`,
    }),
    indexNowStatus,
  );
}

function capture() {
  const lines: string[] = [];
  return { lines, out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
}

describe("run, against a local server", () => {
  it("reads the sitemap index, checks the key file and submits in batches", async () => {
    site = await standardSite();
    const log = capture();
    const result = await run({
      host: site.host,
      key: KEY,
      keyLocation: `${site.origin}/${KEY}.txt`,
      sitemapUrl: `${site.origin}/sitemap.xml`,
      endpoint: `${site.origin}/indexnow`,
      batchSize: 2,
      log: log.out,
    });
    expect(result.ok).toBe(true);
    expect(result.submitted).toBe(3);
    expect(result.sitemaps).toHaveLength(3);
    expect(result.skipped).toEqual([{ url: "https://other.example/x", reason: `host other.example is not ${site.host}` }]);
    expect(site.posts.map((post) => post.urlList)).toEqual([[`${site.origin}/`, `${site.origin}/about`], [`${site.origin}/blog/a`]]);
    expect(site.posts[0]).toMatchObject({ host: site.host, key: KEY, keyLocation: `${site.origin}/${KEY}.txt` });
    expect(log.lines.join("\n")).toMatch(/Submitted 3 of 3 URLs/);
  });

  it("a dry run fetches the sitemap but never posts and never fetches the key file", async () => {
    site = await standardSite();
    const result = await run({
      host: site.host,
      key: KEY,
      sitemapUrl: `${site.origin}/sitemap.xml`,
      endpoint: `${site.origin}/indexnow`,
      dryRun: true,
    });
    expect(result).toMatchObject({ ok: true, dryRun: true, submitted: 3 });
    expect(site.posts).toEqual([]);
    expect(site.hits.filter((hit) => hit.includes(KEY))).toEqual([]);
  });

  it("stops before submitting when the key file is missing", async () => {
    site = await standardSite();
    const result = await run({
      host: site.host,
      key: KEY,
      keyLocation: `${site.origin}/missing.txt`,
      sitemapUrl: `${site.origin}/sitemap.xml`,
      endpoint: `${site.origin}/indexnow`,
    });
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toMatch(/key file answered 404/);
    expect(site.posts).toEqual([]);
  });

  it("reports a refused submission", async () => {
    site = await standardSite(() => 422);
    const result = await run({
      host: site.host,
      key: KEY,
      keyLocation: `${site.origin}/${KEY}.txt`,
      sitemapUrl: `${site.origin}/sitemap.xml`,
      endpoint: `${site.origin}/indexnow`,
    });
    expect(result.ok).toBe(false);
    expect(result.submitted).toBe(0);
    expect(result.errors[0]).toMatch(/Batch 1: Unprocessable/);
  });

  it("with since, submits only recently modified entries; nothing to submit is not a failure", async () => {
    site = await standardSite();
    const base = {
      host: site.host,
      key: KEY,
      keyLocation: `${site.origin}/${KEY}.txt`,
      sitemapUrl: `${site.origin}/sitemap.xml`,
      endpoint: `${site.origin}/indexnow`,
    };
    const recent = await run({ ...base, since: "24h", now: new Date("2026-06-15T12:00:00Z") });
    expect(recent.urls).toEqual([`${site.origin}/`, `${site.origin}/blog/a`]);
    const none = await run({ ...base, since: "1h", now: new Date("2026-09-01T00:00:00Z") });
    expect(none).toMatchObject({ ok: true, submitted: 0, urls: [] });
    expect(site.posts).toHaveLength(1);
  });

  it("with limit, submits only the first n URLs, counted after duplicates and off-host URLs are dropped", async () => {
    site = await standardSite();
    const base = {
      host: site.host,
      key: KEY,
      keyLocation: `${site.origin}/${KEY}.txt`,
      sitemapUrl: `${site.origin}/sitemap.xml`,
      endpoint: `${site.origin}/indexnow`,
    };
    const log = capture();
    const capped = await run({ ...base, limit: 2, log: log.out });
    expect(capped).toMatchObject({ ok: true, submitted: 2 });
    expect(capped.urls).toEqual([`${site.origin}/`, `${site.origin}/about`]);
    expect(capped.skipped).toHaveLength(1);
    expect(log.lines).toContain("Limit 2: left out 1 URL");
    expect(site.posts.map((post) => post.urlList)).toEqual([[`${site.origin}/`, `${site.origin}/about`]]);

    const roomy = capture();
    const all = await run({ ...base, limit: 50, log: roomy.out });
    expect(all).toMatchObject({ ok: true, submitted: 3 });
    expect(roomy.lines.some((line) => line.startsWith("Limit"))).toBe(false);
  });

  it("rejects a limit below 1", async () => {
    await expect(run({ host: "example.com", key: KEY, urls: ["/a"], dryRun: true, limit: 0 })).rejects.toThrow(/limit must be/);
  });

  it("reads an RSS feed as the URL source", async () => {
    site = await startSite((origin) => ({
      "/feed.xml": `<rss version="2.0"><channel><link>${origin}/</link>
        <item><title><![CDATA[New]]></title><link>${origin}/posts/new</link><pubDate>Mon, 15 Jun 2026 08:00:00 GMT</pubDate></item>
        <item><title>Old</title><link>${origin}/posts/old</link><pubDate>Thu, 01 Jan 2026 08:00:00 GMT</pubDate></item>
      </channel></rss>`,
    }));
    const base = { host: site.host, key: KEY, sitemapUrl: `${site.origin}/feed.xml`, dryRun: true };
    expect((await run(base)).urls).toEqual([`${site.origin}/posts/new`, `${site.origin}/posts/old`]);
    const recent = await run({ ...base, since: "24h", now: new Date("2026-06-15T12:00:00Z") });
    expect(recent.urls).toEqual([`${site.origin}/posts/new`]);
  });

  it("submits explicit URLs without reading the sitemap", async () => {
    site = await standardSite();
    const result = await run({
      host: site.host,
      key: KEY,
      keyLocation: `${site.origin}/${KEY}.txt`,
      endpoint: `${site.origin}/indexnow`,
      urls: [`${site.origin}/pricing`, `${site.origin}/pricing`],
    });
    expect(result.urls).toEqual([`${site.origin}/pricing`]);
    expect(site.hits.some((hit) => hit.includes("sitemap"))).toBe(false);
  });

  it("does not submit when the build folder leaks a local URL", async () => {
    site = await standardSite();
    const dir = tempDir();
    writeFileSync(join(dir, "index.html"), `<link rel="canonical" href="http://localhost:3000/">`);
    const result = await run({
      host: site.host,
      key: KEY,
      keyLocation: `${site.origin}/${KEY}.txt`,
      sitemapUrl: `${site.origin}/sitemap.xml`,
      endpoint: `${site.origin}/indexnow`,
      checkDir: dir,
    });
    expect(result.ok).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(site.hits).toEqual([]);
  });

  it("does not submit when a fetched live page leaks a local URL", async () => {
    site = await standardSite();
    const result = await run({
      host: site.host,
      key: KEY,
      keyLocation: `${site.origin}/${KEY}.txt`,
      endpoint: `${site.origin}/indexnow`,
      urls: [`${site.origin}/blog/a`],
      checkPages: 5,
    });
    expect(result.ok).toBe(false);
    expect(result.findings).toEqual([
      { source: `${site.origin}/blog/a`, surface: "canonical", host: "localhost:3000", reason: "local or private host" },
    ]);
    expect(site.posts).toEqual([]);
  });

  it("fails when the sitemap has no URL on the host", async () => {
    site = await startSite(() => ({ "/sitemap.xml": urlset(["https://other.example/a"]) }));
    const result = await run({ host: site.host, key: KEY, sitemapUrl: `${site.origin}/sitemap.xml`, dryRun: true });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([`No URLs on ${site.host} to submit`]);
  });

  it("reads the key from a key file folder", async () => {
    site = await standardSite();
    const dir = tempDir();
    writeFileSync(join(dir, `${KEY}.txt`), KEY);
    const result = await run({
      host: site.host,
      keyFileDir: dir,
      keyLocation: `${site.origin}/${KEY}.txt`,
      urls: ["/about"],
      endpoint: `${site.origin}/indexnow`,
      verifyKey: false,
    });
    expect(result.ok).toBe(true);
    expect(site.posts[0]?.key).toBe(KEY);
  });

  it("throws without a key", async () => {
    await expect(run({ host: "example.com", urls: ["/a"], dryRun: true })).rejects.toThrow(/key is required/);
  });
});

describe("CLI", () => {
  it("prints help and the version", async () => {
    const io = capture();
    expect(await runCli(["--help"], { ...io, env: {} })).toBe(0);
    expect(io.lines[0]).toBe(HELP);
    expect(HELP).toMatch(/Google does not use IndexNow/);
    const version = capture();
    expect(await runCli(["-v"], { ...version, env: {} })).toBe(0);
    expect(version.lines[0]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("exits 2 on bad usage", async () => {
    for (const argv of [
      [],
      ["--host", "example.com"],
      ["--nope"],
      ["--host", "example.com", "--key", KEY, "--batch-size", "zero"],
      ["--host", "example.com", "--key", KEY, "--limit", "0"],
      ["--host", "example.com", "--key", KEY, "--limit", "-3"],
      ["check"],
    ]) {
      const io = capture();
      expect(await runCli(argv, { ...io, env: {} }), argv.join(" ")).toBe(2);
      expect(io.lines.join("\n")).toMatch(/--help/);
    }
  });

  it("submits a sitemap and exits 0", async () => {
    site = await standardSite();
    const io = capture();
    const code = await runCli(
      ["--sitemap", `${site.origin}/sitemap.xml`, "--endpoint", `${site.origin}/indexnow`, "--key-location", `${site.origin}/${KEY}.txt`],
      { ...io, env: { INDEXNOW_HOST: site.host, INDEXNOW_KEY: KEY } },
    );
    expect(code).toBe(0);
    expect(site.posts).toHaveLength(1);
    expect(io.lines.join("\n")).toMatch(/Batch 1\/1: 3 URLs, 200 OK/);
  });

  it("--limit caps the URLs submitted", async () => {
    site = await standardSite();
    const io = capture();
    const code = await runCli(
      [
        "--sitemap",
        `${site.origin}/sitemap.xml`,
        "--endpoint",
        `${site.origin}/indexnow`,
        "--key-location",
        `${site.origin}/${KEY}.txt`,
        "--limit",
        "1",
      ],
      { ...io, env: { INDEXNOW_HOST: site.host, INDEXNOW_KEY: KEY } },
    );
    expect(code).toBe(0);
    expect(site.posts.map((post) => post.urlList)).toEqual([[`${site.origin}/`]]);
    expect(io.lines).toContain("Limit 1: left out 2 URLs");
    expect(HELP).toMatch(/--limit <n>/);
  });

  it("reads URLs from arguments and standard input, and prints JSON", async () => {
    site = await standardSite();
    const io = capture();
    const code = await runCli(
      ["--host", site.host, "--key", KEY, "--endpoint", `${site.origin}/indexnow`, "--no-verify-key", "--stdin", "--json", "/a"],
      { ...io, env: {}, stdin: async () => "/b\n/c\n\n" },
    );
    expect(code).toBe(0);
    const result = JSON.parse(io.lines.join("\n"));
    expect(result.urls).toEqual([`https://${site.host}/a`, `https://${site.host}/b`, `https://${site.host}/c`]);
    expect(result.submitted).toBe(3);
  });

  it("exits 1 when the endpoint refuses", async () => {
    site = await standardSite(() => 403);
    const io = capture();
    const code = await runCli(["--host", site.host, "--key", KEY, "--endpoint", `${site.origin}/indexnow`, "--no-verify-key", "/a"], {
      ...io,
      env: {},
    });
    expect(code).toBe(1);
    expect(io.lines.join("\n")).toMatch(/403 Forbidden/);
  });

  it("check exits 1 on a leak, 0 on a clean folder, and needs no host or key", async () => {
    const dirty = tempDir();
    writeFileSync(join(dirty, "index.html"), `<meta property="og:url" content="https://preview-1.vercel.app/">`);
    const io = capture();
    expect(await runCli(["check", dirty, "--forbid", "*.vercel.app,staging.example.com"], { ...io, env: {} })).toBe(1);
    expect(io.lines.join("\n")).toMatch(/index\.html: og:url points at preview-1\.vercel\.app \(forbidden host\)/);
    const clean = tempDir();
    mkdirSync(join(clean, "blog"));
    writeFileSync(join(clean, "blog", "a.html"), `<link rel="canonical" href="https://example.com/blog/a">`);
    expect(await runCli(["check", clean, "--require", "canonical"], { ...capture(), env: {} })).toBe(0);
    expect(await runCli(["check", clean, "--host", "example.org", "--expect-host"], { ...capture(), env: {} })).toBe(1);
    expect(await runCli(["check", clean, "--require", "favicon"], { ...capture(), env: {} })).toBe(2);
  });

  it("exits 1 with a message when the sitemap cannot be fetched", async () => {
    site = await startSite(() => ({}));
    const io = capture();
    const code = await runCli(["--host", site.host, "--key", KEY, "--sitemap", `${site.origin}/sitemap.xml`, "--dry-run"], {
      ...io,
      env: {},
    });
    expect(code).toBe(1);
    expect(io.lines.join("\n")).toMatch(/sitemap\.xml answered 404/);
  });
});

describe("Action", () => {
  function actionEnv(inputs: Record<string, string>) {
    const dir = tempDir();
    const env: Record<string, string> = { GITHUB_OUTPUT: join(dir, "output"), GITHUB_STEP_SUMMARY: join(dir, "summary") };
    writeFileSync(env.GITHUB_OUTPUT as string, "");
    writeFileSync(env.GITHUB_STEP_SUMMARY as string, "");
    for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
    return env;
  }
  const outputs = (env: Record<string, string>) =>
    Object.fromEntries(
      readFileSync(env.GITHUB_OUTPUT as string, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => line.split("=")),
    );

  it("reads inputs the way the runner passes them", () => {
    expect(getInput({ "INPUT_SITEMAP-URL": " https://example.com/sitemap.xml " }, "sitemap-url")).toBe("https://example.com/sitemap.xml");
    expect(getInput({}, "host")).toBe("");
  });

  it("submits and writes outputs and a summary", async () => {
    site = await standardSite();
    const env = actionEnv({
      host: site.host,
      key: KEY,
      "key-location": `${site.origin}/${KEY}.txt`,
      "sitemap-url": `${site.origin}/sitemap.xml`,
      endpoint: `${site.origin}/indexnow`,
      "batch-size": "2",
    });
    const io = capture();
    expect(await runAction({ env, out: io.out })).toBe(0);
    expect(outputs(env)).toEqual({ submitted: "3", skipped: "1", batches: "2", leaks: "0", ok: "true" });
    expect(readFileSync(env.GITHUB_STEP_SUMMARY as string, "utf8")).toMatch(/Submitted 3 of 3 URLs/);
    expect(site.posts).toHaveLength(2);
  });

  it("limit caps the URLs submitted; a limit of 0 is a bad input", async () => {
    site = await standardSite();
    const env = actionEnv({ host: site.host, key: KEY, "sitemap-url": `${site.origin}/sitemap.xml`, "dry-run": "true", limit: "2" });
    expect(await runAction({ env, out: () => {} })).toBe(0);
    expect(outputs(env).submitted).toBe("2");
    const io = capture();
    expect(await runAction({ env: actionEnv({ host: site.host, key: KEY, urls: "/a", limit: "0" }), out: io.out })).toBe(1);
    expect(io.lines[0]).toMatch(/^::error::limit must be a whole number of at least 1/);
  });

  it("dry-run posts nothing", async () => {
    site = await standardSite();
    const env = actionEnv({ host: site.host, key: KEY, "sitemap-url": `${site.origin}/sitemap.xml`, "dry-run": "true" });
    expect(await runAction({ env, out: () => {} })).toBe(0);
    expect(outputs(env).submitted).toBe("3");
    expect(site.posts).toEqual([]);
  });

  it("fails the job on a refused submission, or warns when fail-on-error is false", async () => {
    site = await standardSite(() => 403);
    const inputs = { host: site.host, key: KEY, urls: "/a\n/b", endpoint: `${site.origin}/indexnow`, "verify-key": "false" };
    const strict = capture();
    expect(await runAction({ env: actionEnv(inputs), out: strict.out })).toBe(1);
    expect(strict.lines.some((line) => line.startsWith("::error::Batch 1: Forbidden"))).toBe(true);
    const lenient = capture();
    expect(await runAction({ env: actionEnv({ ...inputs, "fail-on-error": "false" }), out: lenient.out })).toBe(0);
    expect(lenient.lines.some((line) => line.startsWith("::warning::Batch 1: Forbidden"))).toBe(true);
  });

  it("a leak fails the job even when fail-on-error is false, and nothing is submitted", async () => {
    site = await standardSite();
    const dir = tempDir();
    writeFileSync(join(dir, "index.html"), `<link rel="canonical" href="http://localhost:3000/">`);
    const env = actionEnv({ host: site.host, key: KEY, "check-dir": dir, "fail-on-error": "false", endpoint: `${site.origin}/indexnow` });
    const io = capture();
    expect(await runAction({ env, out: io.out })).toBe(1);
    expect(io.lines).toContain("::error title=Leaked URL::index.html: canonical points at localhost:3000 (local or private host)");
    expect(outputs(env)).toMatchObject({ leaks: "1", ok: "false", submitted: "0" });
    expect(site.posts).toEqual([]);
  });

  it("check-only needs no key", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "index.html"), `<link rel="canonical" href="https://example.com/">`);
    const env = actionEnv({ host: "example.com", "check-dir": dir, "check-only": "true", "expect-host": "true" });
    expect(await runAction({ env, out: () => {} })).toBe(0);
  });

  it("reports a bad input as an error", async () => {
    const io = capture();
    expect(await runAction({ env: actionEnv({ host: "example.com", key: KEY, "dry-run": "maybe" }), out: io.out })).toBe(1);
    expect(io.lines[0]).toMatch(/^::error::dry-run must be true or false/);
  });
});
