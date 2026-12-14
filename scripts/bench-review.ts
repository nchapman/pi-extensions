/**
 * Full-pipeline review bench — the instrument for scaling decisions.
 *
 * Runs the real review (real git, real pi children, real model endpoint) on a
 * target with the usual PI_REVIEW_* knobs taken from env, writes the report
 * and stats sidecar under <repo>/.pi/review/bench/, appends a comparison row
 * to bench/log.md, and prints it. Every hypothesis about chunk size,
 * concurrency, attach budget or lens budgets is one run and one row:
 *
 *   npm run bench:review                                   # defaults, origin/main..HEAD
 *   PI_REVIEW_CONCURRENCY=4 npm run bench:review           # same diff, half the slots
 *   BENCH_TARGET=HEAD~3..HEAD BENCH_LABEL=small npm run bench:review
 *
 *   BENCH_TARGET  target as the /review CLI takes it (default "origin/main")
 *   BENCH_LABEL   name for the report, sidecar and row (default: the knobs
 *                 that matter for scaling — chunk, attach, concurrency)
 *   BENCH_CWD     repo to review (default: cwd)
 *
 * Runs with PI_REVIEW_STATE=0 so bench findings never become priors for real
 * reviews. Never under `npm test`: it spawns children and hits the endpoint.
 */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "vitest";
import { buildStatsFile, parseReviewArgs, parseReviewConfig, reviewDeps, runReview } from "../extensions/review";

const ROW_HEADER =
  "| run | target | chunks | children | wall | output tok | cacheRead | max calls | thinking chars | findings | errors |\n" +
  "|---|---|---|---|---|---|---|---|---|---|---|";

describe("review scaling bench", () => {
  it("runs the real pipeline on a target and records a sidecar", { timeout: 60 * 60_000 }, async () => {
    const cwd = process.env.BENCH_CWD ?? process.cwd();
    const target = process.env.BENCH_TARGET ?? "origin/main";
    const config = parseReviewConfig({ ...process.env, PI_REVIEW_STATE: "0" });
    const knobs = `chunk${config.chunkChars / 1000}k-attach${config.attachChars / 1000}k-c${config.concurrency}`;
    const label = process.env.BENCH_LABEL ?? knobs;

    const t0 = Date.now();
    const notify = (message: string, level: "info" | "warning" | "error") =>
      console.error(
        `${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s ${level === "info" ? "" : `[${level}] `}${message}`,
      );
    console.error(`\n== bench:review ${label} — target ${target} in ${cwd}`);
    const result = await runReview({
      cwd,
      config,
      target: parseReviewArgs(target).target,
      deps: reviewDeps(cwd, { notify }),
    });

    const dir = path.join(cwd, ".pi", "review", "bench");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${label}.md`), result.report);
    writeFileSync(
      path.join(dir, `${label}.stats.json`),
      `${JSON.stringify(buildStatsFile(result, config, label), null, 2)}\n`,
    );

    const finders = result.childRuns.filter((c) => c.role === "finder");
    const chunks = new Set(finders.map((c) => c.label.split("/")[1])).size;
    const row = [
      label,
      target,
      String(chunks),
      String(result.childRuns.length),
      `${Math.round(result.durationMs / 1000)}s`,
      `${((result.usage?.output ?? 0) / 1000).toFixed(0)}k`,
      `${((result.usage?.cacheRead ?? 0) / 1_000_000).toFixed(1)}M`,
      String(Math.max(0, ...result.childRuns.map((c) => c.toolCalls))),
      `${(result.childRuns.reduce((a, c) => a + c.thinkingChars, 0) / 1000).toFixed(0)}k`,
      String(result.findingCount),
      String(result.coverage.errors.length),
    ].join(" | ");
    console.log(`\n${ROW_HEADER}\n| ${row} |`);
    const log = path.join(dir, "log.md");
    if (!existsSync(log)) appendFileSync(log, `# Review bench log\n\n${ROW_HEADER}\n`);
    appendFileSync(log, `| ${row} |\n`);
  });
});
