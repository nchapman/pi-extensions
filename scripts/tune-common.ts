// @ts-check
/** Pure parts of the sampling tuner (scripts/tune-sampling.ts): the candidate
 *  sweep, the scratch catalog, and the loop statistics a trace reduces to.
 *  Split out so tests import these without registering the tuner's `it` —
 *  which spawns real children — in the unit suite. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseReviewConfig } from "../extensions/review/config";
import { parseFindings } from "../extensions/review/findings";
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

/** The finder's final answer: its last non-empty assistant text. Empty when
 *  the child died before writing one — a refused request, a kill — which is
 *  a failed run, not a finder that stopped on its own. */
export function finalTextInTrace(records: ReturnType<typeof parseTrace>): string {
  let last = "";
  let buf = "";
  const onLine = (line: string) => {
    try {
      const e = JSON.parse(line) as {
        type?: string;
        message?: { role?: string; content?: Array<{ type?: string; text?: string }> };
      };
      if (e.type !== "message_end" || e.message?.role !== "assistant") return;
      const text = (e.message.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("");
      if (text.trim()) last = text;
    } catch {
      // fragment
    }
  };
  for (const r of records) {
    if (r.chunk === undefined) continue;
    buf += r.chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      onLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  return last;
}

/** Parse the finder's final JSON array out of its last assistant text. */
export function findingsInTrace(records: ReturnType<typeof parseTrace>): number {
  // Let the production parser do what it does in the pipeline: the count a
  // run reports and the count a finder wrote are then the same number.
  return parseFindings(finalTextInTrace(records), "trace").length;
}

export function loopStats(
  records: ReturnType<typeof parseTrace>,
  label: string,
  wrappedUpAt: number | undefined,
): ChildLoopStats {
  const d = digestTrace(records);
  return {
    label,
    calls: d.toolCalls,
    turns: d.turns,
    maxRepeat: Math.max(0, ...d.repeated.map((r) => r.count)),
    wasted: d.repeated.reduce((a, r) => a + r.count - 1, 0),
    // No steer and an answer: it stopped on its own. No answer is a dead run
    // whatever the steer did — the gateway refusing a sampling value shows
    // up here as 0 calls in 0s and must not read as the best outcome.
    answered: finalTextInTrace(records).trim().length > 0,
    selfTerminated: wrappedUpAt === undefined && finalTextInTrace(records).trim().length > 0,
    findings: findingsInTrace(records),
    durationMs: d.durationMs,
  };
}

/** The user's catalog with the candidate applied to the model's `off` level. */
export function scratchCatalog(candidate: SamplingCandidate, source: string): unknown {
  const catalog = JSON.parse(readFileSync(source, "utf8")) as {
    providers: Record<string, { models: Array<Record<string, unknown> & { id: string }> }>;
  };
  const models = Object.values(catalog.providers).flatMap((p) => p.models);
  const model = models.find((m) => m.id === MODEL_ID);
  if (!model) throw new Error(`${MODEL_ID} not found in ${source}`);
  model.samplingParams = candidate.base;
  model.samplingParamsByThinkingLevel = { off: candidate.off };
  return catalog;
}

export function summarize(children: ChildLoopStats[]): Record<string, number> {
  const n = children.length;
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
export function findTrace(dir: string, label: string): string | undefined {
  const lens = label.split("/")[0];
  const file = readdirSync(dir)
    .filter((f) => f.includes(`-${lens}-a1-`))
    .sort()
    .pop();
  return file ? join(dir, file) : undefined;
}
