import { appendFileSync } from "node:fs";
import { EOL } from "node:os";
import { parseBoolean, parseCount, parseSurfaces, splitList } from "./args.js";
import type { FetchLike } from "./indexnow.js";
import { formatFinding } from "./leaks.js";
import { type RunResult, run } from "./run.js";

type Env = Record<string, string | undefined>;

export interface ActionIo {
  env: Env;
  out: (line: string) => void;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

/** GitHub passes `with: sitemap-url:` as the env var `INPUT_SITEMAP-URL`. */
export function getInput(env: Env, name: string): string {
  return (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();
}

/** Workflow commands need %, CR and LF escaped in their message. */
function escapeCommand(text: string): string {
  return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function setOutput(env: Env, name: string, value: string | number | boolean): void {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${String(value)}${EOL}`);
}

function summary(result: RunResult): string {
  const lines = [`### IndexNow: ${result.host}`, ""];
  if (result.findings.length > 0) {
    lines.push(`**${result.findings.length} leaked URL${result.findings.length === 1 ? "" : "s"}; nothing was submitted.**`, "");
    for (const finding of result.findings.slice(0, 50)) lines.push(`- ${formatFinding(finding)}`);
    lines.push("");
  }
  if (result.batches.length > 0) {
    lines.push(
      result.dryRun
        ? `Dry run: ${result.submitted} URLs would be submitted.`
        : `Submitted ${result.submitted} of ${result.urls.length} URLs.`,
      "",
      "| Batch | URLs | Status | Result |",
      "| --- | --- | --- | --- |",
    );
    for (const batch of result.batches) lines.push(`| ${batch.batch} | ${batch.urls} | ${batch.status || "-"} | ${batch.message} |`);
    lines.push("");
  }
  if (result.skipped.length > 0) lines.push(`Skipped ${result.skipped.length} URLs that are not on ${result.host}.`, "");
  for (const error of result.errors) lines.push(`- ${error}`);
  return lines.join("\n");
}

/** Runs the Action and returns the process exit code. */
export async function runAction(io: ActionIo): Promise<number> {
  const { env, out } = io;
  try {
    const failOnError = parseBoolean(getInput(env, "fail-on-error"), "fail-on-error", true);
    const result = await run({
      host: getInput(env, "host"),
      key: getInput(env, "key") || undefined,
      keyFileDir: getInput(env, "key-file-dir") || undefined,
      keyLocation: getInput(env, "key-location") || undefined,
      sitemapUrl: getInput(env, "sitemap-url") || undefined,
      urls: splitList(getInput(env, "urls")),
      since: getInput(env, "since") || undefined,
      dryRun: parseBoolean(getInput(env, "dry-run"), "dry-run"),
      endpoint: getInput(env, "endpoint") || undefined,
      batchSize: parseCount(getInput(env, "batch-size"), "batch-size", 1),
      limit: parseCount(getInput(env, "limit"), "limit", 1),
      verifyKey: parseBoolean(getInput(env, "verify-key"), "verify-key", true),
      checkDir: getInput(env, "check-dir") || undefined,
      checkPages: parseCount(getInput(env, "check-pages"), "check-pages"),
      forbiddenHosts: splitList(getInput(env, "forbidden-hosts")),
      expectHost: parseBoolean(getInput(env, "expect-host"), "expect-host"),
      require: parseSurfaces(getInput(env, "require")),
      checkOnly: parseBoolean(getInput(env, "check-only"), "check-only"),
      fetch: io.fetch,
      sleep: io.sleep,
      log: out,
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
    // A leaked host always fails the job: that is the point of the check.
    return failOnError || result.findings.length > 0 ? 1 : 0;
  } catch (error) {
    out(`::error::${escapeCommand(error instanceof Error ? error.message : String(error))}`);
    return 1;
  }
}
