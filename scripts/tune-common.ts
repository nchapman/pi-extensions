// @ts-check
/** Pure parts of the sampling tuner (scripts/tune-sampling.ts): the candidate
 *  sweep, the scratch catalog, and the loop statistics a trace reduces to.
 *  Split out so tests import these without registering the tuner's `it` —
 *  which spawns real children — in the unit suite. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseReviewConfig } from "../extensions/review/config";
import type { ChildRunStat } from "../extensions/review/run";
import { digestTrace, parseTrace } from "./trace-digest";

/** A candidate: the model's base sampling and its `off` override (pi merges
 * the level over the base), named for the report. */
export interface SamplingCandidate {
  name: string;
  base: Record<string, number>;
  off: Record<string, number>;
}

export const MODEL_ID = "qwen4-35b-a3b";

export function tuneReviewConfig(env: NodeJS.ProcessEnv) {
  const verify = env.TUNE_VERIFY === "1";
  return parseReviewConfig({
    ...env,
    // Fast mode skips the verifier regardless of PI_REVIEW_VERIFY.
    PI_REVIEW_MODE: verify ? "full" : env.PI_REVIEW_MODE,
    PI_REVIEW_MODEL: `yeti/${MODEL_ID}:off`,
    PI_REVIEW_STATE: "0",
    PI_REVIEW_VERIFY: verify ? "1" : "0",
    PI_REVIEW_MAX_TOOL_CALLS: env.PI_REVIEW_MAX_TOOL_CALLS ?? "25",
    PI_REVIEW_CHUNK_CHARS: "400000",
  });
}

export function tuneReportPath(logBase: string, name: string, index: number): string {
  return `${logBase}-${index + 1}-${name.replace(/[^a-zA-Z0-9._-]/g, "_")}-report.md`;
}

const BASE: Record<string, number> = {
  temperature: 1.0,
  top_p: 0.95,
  top_k: 20,
  min_p: 0.0,
  presence_penalty: 0.25,
  repetition_penalty: 1.0,
};
export const CURRENT_OFF: Record<string, number> = { temperature: 0.7, top_p: 0.8, presence_penalty: 1.5 };

/** First sweep: one lever at a time away from the config in production. */
export const SWEEP: SamplingCandidate[] = [
  { name: "current", base: BASE, off: CURRENT_OFF },
  { name: "freq0.5", base: BASE, off: { ...CURRENT_OFF, frequency_penalty: 0.5 } },
  { name: "freq1.0", base: BASE, off: { ...CURRENT_OFF, frequency_penalty: 1.0 } },
  { name: "repetition1.1", base: BASE, off: { ...CURRENT_OFF, repetition_penalty: 1.1 } },
  { name: "presence2.0", base: BASE, off: { ...CURRENT_OFF, presence_penalty: 2.0 } },
  { name: "temp0.3", base: BASE, off: { ...CURRENT_OFF, temperature: 0.3 } },
  { name: "temp1.0", base: BASE, off: { ...CURRENT_OFF, temperature: 1.0 } },
  { name: "topP0.6", base: BASE, off: { ...CURRENT_OFF, top_p: 0.6 } },
];

/** Metrics per child, from its trace — the loop signature lives here, not in
 * the run's counts. */
export interface ChildLoopStats {
  label: string;
  calls: number;
  turns: number;
  /** Largest number of times one identical call (same tool, same args) ran. */
  maxRepeat: number;
  /** Calls that were repeats of an earlier identical call. */
  wasted: number;
  /** Finished by itself rather than at the wrap-up steer. */
  selfTerminated: boolean;
  /** Wrote a final answer at all. */
  answered: boolean;
  findings: number;
  durationMs: number;
}

// Only exact repeats require the trace. Trust the pipeline for answers,
// steer outcomes and parsed counts, not text from intermediate tool turns.
export function loopStats(
  records: ReturnType<typeof parseTrace>,
  run: Pick<
    ChildRunStat,
    "label" | "status" | "toolCalls" | "turns" | "durationMs" | "wrappedUpAt" | "wrappedUpTurns" | "findingCount"
  >,
): ChildLoopStats {
  // A cap aborts mid-batch, but the trace already contains the whole stdout
  // chunk. Count repeats only through the call that failed the run.
  const d = digestTrace(records, run.status === "error" ? run.toolCalls : undefined);
  if (d.toolCalls !== run.toolCalls)
    throw new Error(`${run.label}: trace has ${d.toolCalls} calls, expected ${run.toolCalls}`);
  const answered = run.status === "ok";
  return {
    label: run.label,
    calls: run.toolCalls,
    turns: run.turns,
    maxRepeat: d.repeated[0]?.count ?? 0,
    wasted: d.repeated.reduce((a, r) => a + r.count - 1, 0),
    answered,
    selfTerminated: answered && run.wrappedUpAt === undefined && run.wrappedUpTurns === undefined,
    findings: run.findingCount ?? 0,
    durationMs: run.durationMs,
  };
}

/** The user's catalog with the candidate applied to the model's `off` level. */
export function scratchCatalog(candidate: SamplingCandidate, source: string): unknown {
  const catalog = JSON.parse(readFileSync(source, "utf8")) as {
    providers: Record<string, { models: Array<Record<string, unknown> & { id: string }> }>;
  };
  const model = catalog.providers.yeti?.models?.find((m) => m.id === MODEL_ID);
  if (!model) throw new Error(`${MODEL_ID} not found in ${source}`);
  model.samplingParams = candidate.base;
  model.samplingParamsByThinkingLevel = { off: candidate.off };
  return catalog;
}

export function summarize(children: ChildLoopStats[]): Record<string, number> {
  const n = children.length;
  if (!n) throw new Error("No finders ran. Choose a non-empty review target.");
  const sum = (f: (c: ChildLoopStats) => number) => children.reduce((a, c) => a + f(c), 0);
  return {
    finders: n,
    selfTerminated: children.filter((c) => c.selfTerminated).length,
    calls: Math.round(sum((c) => c.calls) / n),
    maxRepeat: Math.max(0, ...children.map((c) => c.maxRepeat)),
    wastedPct: Math.round(
      (100 * sum((c) => c.wasted)) /
        Math.max(
          1,
          sum((c) => c.calls),
        ),
    ),
    findings: sum((c) => c.findings),
    secs: Math.round(sum((c) => c.durationMs) / n / 1000),
  };
}

/** Trace files carry the agent name, not the chunk label; both share the lens. */
export function findTrace(dir: string, label: string): string {
  const [lens, chunk] = label.split("/");
  if (chunk !== "0") throw new Error("Tuning requires a single chunk. Choose a smaller target.");
  const file = readdirSync(dir)
    .filter((f) => f.includes(`-review-${lens}-a`) && f.endsWith(".jsonl"))
    .sort()
    .pop();
  if (!file) throw new Error(`Missing trace for ${label} in ${dir}`);
  return join(dir, file);
}
