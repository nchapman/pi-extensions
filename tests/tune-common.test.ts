import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CURRENT_OFF,
  findTrace,
  loopStats,
  scratchCatalog,
  summarize,
  SWEEP,
  tuneReviewConfig,
  tuneReportPath,
} from "../scripts/tune-common";

const assistant = (text: string) =>
  JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
const tool = (id: string, args: unknown) =>
  JSON.stringify({ type: "tool_execution_start", toolCallId: id, toolName: "grep", args });
const toolEnd = (id: string) => JSON.stringify({ type: "tool_execution_end", toolCallId: id, result: { content: [] } });
const recs = (chunks: string[]) => chunks.map((chunk) => ({ t: 0, chunk }));

describe("tuner verification", () => {
  it("runs full mode when verification is requested even in a fast-mode shell", () => {
    expect(tuneReviewConfig({ PI_REVIEW_MODE: "fast", TUNE_VERIFY: "1" })).toMatchObject({
      mode: "full",
      verify: true,
    });
    expect(tuneReviewConfig({ PI_REVIEW_MODE: "fast" })).toMatchObject({ mode: "fast", verify: false });
  });

  it("keeps reports separate when candidate names sanitize to the same filename", () => {
    expect(tuneReportPath("log", "temp=0.3-r1", 0)).not.toEqual(tuneReportPath("log", "temp:0.3-r1", 1));
  });
});

describe("findTrace", () => {
  it("uses the last attempt and rejects missing or ambiguous chunk traces", () => {
    const dir = mkdtempSync(join(tmpdir(), "tune-"));
    const backup = join(dir, "2-review-security-a2-123.jsonl");
    writeFileSync(backup, "");
    writeFileSync(join(dir, "1-review-security-a1-122.jsonl"), "");
    expect(findTrace(dir, "security/0")).toBe(backup);
    expect(() => findTrace(dir, "security/1")).toThrow(/single chunk/);
    expect(() => findTrace(dir, "tests/0")).toThrow(/Missing trace/);
  });
});

describe("loopStats", () => {
  it("measures identical-call repeats and whether the finder stopped on its own", () => {
    const trace = recs([
      `${tool("a", { pattern: "x", path: "src" })}\n${toolEnd("a")}\n`,
      `${tool("b", { pattern: "x", path: "src" })}\n${toolEnd("b")}\n`,
      `${tool("c", { pattern: "x", path: "src" })}\n${toolEnd("c")}\n`,
      `${tool("d", { pattern: "y", path: "src" })}\n${toolEnd("d")}\n`,
      `${assistant("[]")}\n`,
    ]);
    const run = { label: "security/0", status: "ok" as const, toolCalls: 4, turns: 1, durationMs: 50, findingCount: 2 };
    expect(loopStats(trace, run)).toMatchObject({
      calls: 4,
      maxRepeat: 3,
      wasted: 2,
      selfTerminated: true,
      findings: 2,
    });
    expect(loopStats(trace, { ...run, wrappedUpAt: 4 }).selfTerminated).toBe(false);
    expect(loopStats(trace, { ...run, wrappedUpTurns: 1 }).selfTerminated).toBe(false);
    expect(() => loopStats([], run)).toThrow(/expected 4/);
  });

  it("counts a failed batch only through the call that crossed the cap", () => {
    const trace = recs([[1, 2, 3, 4].map((i) => tool(String(i), { pattern: "x" })).join("\n")]);
    const run = { label: "security/0", status: "error" as const, toolCalls: 2, turns: 1, durationMs: 50 };
    expect(loopStats(trace, run)).toMatchObject({ calls: 2, maxRepeat: 2, wasted: 1, answered: false });
  });

  it("does not count earlier commentary on a failed run as a self-stop", () => {
    const trace = recs([`${assistant("I'll check this.")}\n`]);
    const s = loopStats(trace, { label: "correctness/0", status: "error", toolCalls: 0, turns: 1, durationMs: 3 });
    expect(s.selfTerminated).toBe(false);
    expect(s.answered).toBe(false);
  });

  it("calls a run that died without a final text failed, not self-terminated", () => {
    // A gateway refusing a sampling value: the child reports an error and
    // exits — no calls, no steer, no answer. That is the worst row, not the best.
    const trace = recs([
      `${JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "400: invalid sampling parameters",
          content: [],
        },
      })}\n`,
    ]);
    const s = loopStats(trace, { label: "correctness/0", status: "error", toolCalls: 0, turns: 1, durationMs: 5 });
    expect(s).toMatchObject({ calls: 0, answered: false, selfTerminated: false });
  });
});

describe("summarize", () => {
  it("refuses to report a sample with no finders", () => {
    expect(() => summarize([])).toThrow(/no finders/i);
  });
  it("averages per finder and totals wasted calls against all calls", () => {
    const s = summarize([
      {
        label: "a",
        calls: 10,
        turns: 5,
        maxRepeat: 3,
        wasted: 2,
        answered: true,
        selfTerminated: false,
        findings: 2,
        durationMs: 10_000,
      },
      {
        label: "b",
        calls: 30,
        turns: 9,
        maxRepeat: 1,
        wasted: 0,
        answered: true,
        selfTerminated: true,
        findings: 1,
        durationMs: 30_000,
      },
    ]);
    expect(s).toEqual({ finders: 2, selfTerminated: 1, calls: 20, maxRepeat: 3, wastedPct: 5, findings: 3, secs: 20 });
  });
});

describe("scratchCatalog", () => {
  it("applies the candidate to the model alone and leaves every other entry alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "tune-"));
    const source = join(dir, "models.json");
    writeFileSync(
      source,
      JSON.stringify({
        providers: {
          other: { models: [{ id: "qwen4-35b-a3b" }] },
          yeti: {
            baseUrl: "http://x/v1",
            models: [
              { id: "qwen4-35b-a3b", reasoning: true },
              { id: "other", samplingParams: { temperature: 0.1 } },
            ],
          },
        },
      }),
    );
    const catalog = scratchCatalog(SWEEP[1], source) as {
      providers: { yeti: { models: Array<Record<string, unknown>> } };
    };
    const [tuned, other] = catalog.providers.yeti.models;
    expect(tuned.samplingParamsByThinkingLevel).toEqual({ off: { ...CURRENT_OFF, frequency_penalty: 0.5 } });
    expect(tuned.samplingParams).toEqual(SWEEP[1].base);
    expect(other.samplingParams).toEqual({ temperature: 0.1 });
  });

  it("refuses a catalog that lacks the model, rather than tuning nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "tune-"));
    const source = join(dir, "models.json");
    writeFileSync(source, JSON.stringify({ providers: { yeti: { models: [{ id: "other" }] } } }));
    expect(() => scratchCatalog(SWEEP[0], source)).toThrow(/qwen4-35b-a3b not found/);
  });
});
