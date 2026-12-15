#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseCount, parseSurfaces, splitList } from "./args.js";
import type { FetchLike } from "./indexnow.js";
import { type RunOptions, type RunResult, run } from "./run.js";

export const HELP = `Usage:
  indexnow-submit --host <host> --key <key> [options] [url-or-path ...]
  indexnow-submit check <dir> [options]

Submits URLs to IndexNow in batches. With no URLs it reads https://<host>/sitemap.xml,
following sitemap index files. "check" only scans a built site for leaked hosts.

Submit options:
  --host <host>           Site host, e.g. example.com (or env INDEXNOW_HOST)
  --key <key>             IndexNow key (or env INDEXNOW_KEY)
  --key-file-dir <dir>    Read the key from the one <key>.txt in this folder, e.g. public
  --key-location <url>    Where the key file is served (default https://<host>/<key>.txt)
  --sitemap <url>         Sitemap or sitemap index to read
  --since <span|date>     Only sitemap entries with lastmod since 24h, 7d, 2w or a date
  --stdin                 Also read URLs from standard input, one per line
  --dry-run               Do everything except the POST to IndexNow
  --endpoint <url>        IndexNow endpoint (default https://api.indexnow.org/indexnow)
  --batch-size <n>        URLs per request, up to 10000 (default 10000)
  --limit <n>             Submit at most n URLs (counted after duplicates and
                          off-host URLs are dropped)
  --no-verify-key         Do not fetch the key file before submitting

Check options (also usable when submitting):
  --check-dir <dir>       Scan built output for canonical, og:url, og:image, meta refresh,
                          JSON-LD, sitemap, llms.txt and robots.txt URLs on localhost
                          or private hosts
  --check-pages <n>       Fetch the first n URLs and scan the live pages too
  --forbid <hosts>        Extra hosts to reject, comma-separated; *.vercel.app style allowed
  --expect-host           Require canonical and og:url to be on --host
  --require <surfaces>    Fail unless each appears at least once, e.g. canonical,og:url

Other:
  --timeout <ms>          Per-request timeout (default 30000)
  --json                  Print the result as JSON
  -h, --help              Show this help
  -v, --version           Show the version

Exit codes: 0 success, 1 a check or submission failed, 2 bad usage.
Google does not use IndexNow. Bing, Yandex, Naver, Seznam and Yep do.`;

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  env: Record<string, string | undefined>;
  stdin?: () => Promise<string>;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

class UsageError extends Error {}

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

/** Runs the CLI and returns the exit code. Never calls process.exit. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  let result: RunResult;
  let json = false;
  try {
    let parsed: ReturnType<typeof parse>;
    try {
      parsed = parse(argv);
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
    const { values, positionals } = parsed;
    if (values.help) {
      io.out(HELP);
      return 0;
    }
    if (values.version) {
      io.out(version());
      return 0;
    }
    json = values.json === true;
    const checkOnly = positionals[0] === "check";
    const rest = checkOnly ? positionals.slice(1) : positionals;
    const options: RunOptions = {
      host: values.host ?? io.env.INDEXNOW_HOST ?? "",
      key: values.key ?? io.env.INDEXNOW_KEY,
      keyFileDir: values["key-file-dir"],
      keyLocation: values["key-location"],
      sitemapUrl: values.sitemap,
      since: values.since,
      dryRun: values["dry-run"],
      endpoint: values.endpoint,
      verifyKey: !values["no-verify-key"],
      checkDir: values["check-dir"],
      forbiddenHosts: (values.forbid ?? []).flatMap(splitList),
      expectHost: values["expect-host"],
      fetch: io.fetch,
      sleep: io.sleep,
      log: json ? undefined : io.out,
    };
    try {
      options.batchSize = parseCount(values["batch-size"], "--batch-size", 1);
      options.limit = parseCount(values.limit, "--limit", 1);
      options.checkPages = parseCount(values["check-pages"], "--check-pages");
      options.timeoutMs = parseCount(values.timeout, "--timeout", 1);
      options.require = parseSurfaces((values.require ?? []).join(","));
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : String(error));
    }
    if (checkOnly) {
      if (rest.length !== 1 && !options.checkDir) throw new UsageError("check needs one folder: indexnow-submit check <dir>");
      options.checkOnly = true;
      options.checkDir = options.checkDir ?? rest[0];
      // The folder check needs a host only for --expect-host.
      if (!options.host) {
        if (options.expectHost) throw new UsageError("--expect-host needs --host");
        if (options.checkPages) throw new UsageError("--check-pages needs --host");
        options.host = "example.invalid";
      }
    } else {
      if (!options.host) throw new UsageError("--host is required (or set INDEXNOW_HOST)");
      if (!options.key && !options.keyFileDir) {
        throw new UsageError("--key or --key-file-dir is required (or set INDEXNOW_KEY)");
      }
      const urls = [...rest];
      if (values.stdin) urls.push(...(await (io.stdin ?? readStdin)()).split(/\s+/).filter(Boolean));
      options.urls = urls;
    }
    result = await run(options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof UsageError) {
      io.err(`${message}\nRun indexnow-submit --help for usage.`);
      return 2;
    }
    io.err(message);
    return 1;
  }
  if (json) io.out(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

function parse(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      host: { type: "string" },
      key: { type: "string" },
      "key-file-dir": { type: "string" },
      "key-location": { type: "string" },
      sitemap: { type: "string" },
      since: { type: "string" },
      stdin: { type: "boolean" },
      "dry-run": { type: "boolean" },
      endpoint: { type: "string" },
      "batch-size": { type: "string" },
      limit: { type: "string" },
      "no-verify-key": { type: "boolean" },
      "check-dir": { type: "string" },
      "check-pages": { type: "string" },
      forbid: { type: "string", multiple: true },
      "expect-host": { type: "boolean" },
      require: { type: "string", multiple: true },
      timeout: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  runCli(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    env: process.env,
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
