// @ts-check
/** Sampling tuner for non-thinking review finders — short runs, one knob at a
 * time. For each candidate `off` sampling config it mirrors the user's catalog
 * into a scratch agent dir with the candidate applied, runs ONE chunk of the
 * real find-lens pipeline there at `:off`, and digests the traces into what
 * distinguishes a search from a loop: identical-call repeats, budget burn,
 * whether the finder stopped on its own, findings, time and tokens.
 *
 *   npm run tune:sampling                                   # built-in sweep, 1 rep each
 *   TUNE_CONFIGS=cands.json TUNE_REPS=2 npm run tune:sampling
 *   TUNE_TARGET=HEAD~5..HEAD npm run tune:sampling
 *   TUNE_VERIFY=1 TUNE_CONFIGS=cands.json npm run tune:sampling   # verify stage too; report written beside the log
 *
 * The user's models.json and gateway config are never written: children read
 * the scratch catalog through PI_CODING_AGENT_DIR. The winner gets copied into
 * openai-gateways.json by hand afterwards. Results append to .pi/review/tune/.
 * Candidates and statistics live in tune-common.ts (unit-tested there).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, onTestFinished } from "vitest";
import { parseReviewArgs, reviewDeps, runReview } from "../extensions/review";
import {
  findTrace,
  type ChildLoopStats,
  loopStats,
  MODEL_ID,
  tuneReportPath,
  tuneReviewConfig,
  type SamplingCandidate,
  scratchCatalog,
  summarize,
  SWEEP,
} from "./tune-common";
import { parseTrace } from "./trace-digest";

const ROW =
  "| config | rep | self-stop | calls | maxRepeat | wasted% | findings | finder secs | cacheRead | findings total |\n" +
  "|---|---|---|---|---|---|---|---|---|---|";

const fmt = (c: ChildLoopStats) =>
  `${c.label.padEnd(14)} calls ${String(c.calls).padStart(2)} turns ${String(c.turns).padStart(2)} maxRepeat ${String(c.maxRepeat).padStart(2)} wasted ${String(c.wasted).padStart(2)} ${
    !c.answered ? "FAILED    " : c.selfTerminated ? "self-stop " : "at-budget "
  } findings ${c.findings} ${(c.durationMs / 1000).toFixed(0)}s`;

describe("sampling tuner", () => {
  it("sweeps off-level sampling over one chunk of finders", { timeout: 24 * 60 * 60_000 }, async () => {
    const cwd = process.env.TUNE_CWD ?? process.cwd();
    const target = process.env.TUNE_TARGET ?? "HEAD~10..HEAD";
    const reps = Math.max(1, Number(process.env.TUNE_REPS ?? 1));
    const candidates: SamplingCandidate[] = process.env.TUNE_CONFIGS
      ? (JSON.parse(readFileSync(process.env.TUNE_CONFIGS, "utf8")) as SamplingCandidate[])
      : SWEEP;
    const source = join(homedir(), ".pi", "agent", "models.json");
    const outDir = join(cwd, ".pi", "review", "tune");
    mkdirSync(outDir, { recursive: true });
    // The catalog can contain credentials. Keep it private and remove only
    // this run's directory, even when the review throws.
    const scratch = mkdtempSync(join(tmpdir(), "tune-agent-"));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const logBase = join(outDir, `tune-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    const logPath = `${logBase}.md`;
    const lines: string[] = [`# sampling tune — ${target} — model yeti/${MODEL_ID}:off`, "", ROW];
    writeFileSync(logPath, `${lines.join("\n")}\n`);

    const config = tuneReviewConfig(process.env);
    for (const [index, candidate] of candidates.entries()) {
      for (let rep = 1; rep <= reps; rep++) {
        const name = `${candidate.name}-r${rep}`;
        writeFileSync(join(scratch, "models.json"), `${JSON.stringify(scratchCatalog(candidate, source), null, 2)}\n`);
        const traceDir = join(outDir, "traces", name);
        // The child runner reads these paths from the environment.
        process.env.PI_CODING_AGENT_DIR = scratch;
        process.env.PI_SUBAGENT_TRACE_DIR = traceDir;
        const t0 = Date.now();
        console.error(`\n== ${name}: off=${JSON.stringify(candidate.off)}`);
        const notify = (message: string) => console.error(`  ${Math.round((Date.now() - t0) / 1000)}s ${message}`);
        const result = await runReview({
          cwd,
          config,
          target: parseReviewArgs(target).target,
          deps: reviewDeps(cwd, { notify }),
        });
        const children: ChildLoopStats[] = result.childRuns
          .filter((c) => c.role === "finder")
          .map((c) => {
            const file = existsSync(traceDir) ? findTrace(traceDir, c.label) : undefined;
            return file
              ? loopStats(parseTrace(readFileSync(file, "utf8")), c.label, c.wrappedUpAt)
              : {
                  label: c.label,
                  calls: c.toolCalls,
                  turns: c.turns,
                  maxRepeat: 0,
                  wasted: 0,
                  // No trace to read the answer from: the pipeline's own verdict.
                  answered: c.status === "ok",
                  selfTerminated: c.wrappedUpAt === undefined && c.status === "ok",
                  findings: 0,
                  durationMs: c.durationMs,
                };
          });
        const s = summarize(children);
        const cacheRead = ((result.usage?.cacheRead ?? 0) / 1_000_000).toFixed(1);
        const row = `| ${candidate.name} | ${rep} | ${s.selfTerminated}/${s.finders} | ${s.calls} | ${s.maxRepeat} | ${s.wastedPct}% | ${s.findings} | ${s.secs} | ${cacheRead}M | ${result.findingCount} |`;
        lines.push(row);
        console.log(`\n${ROW}\n${row}`);
        for (const c of children) console.log(`  ${fmt(c)}`);
        writeFileSync(logPath, `${lines.join("\n")}\n\n${children.map((c) => `- ${fmt(c)}`).join("\n")}\n`);
        // The verifier fails open. Keep its full report, including any
        // disclosures about unverified candidates, alongside the counts.
        if (config.verify) {
          const reportPath = tuneReportPath(logBase, name, index);
          writeFileSync(reportPath, result.report);
          console.error(`  review report: ${reportPath}`);
        }
      }
    }
    delete process.env.PI_CODING_AGENT_DIR;
    console.log(`\ntune log: ${logPath}`);
  });
});
