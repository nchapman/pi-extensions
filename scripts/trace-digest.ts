// @ts-check
/** Render a subagent trace (PI_SUBAGENT_TRACE_DIR) as the steps behind a run's
 * counts: each tool call with its args and result size, thinking and text per
 * turn, and where a wrap-up steer landed — plus the re-reads that distinguish
 * a search from a loop.
 *
 *   npx tsx scripts/trace-digest.ts .pi/review/trace            # every trace, one section each
 *   npx tsx scripts/trace-digest.ts <file>.jsonl --width 160    # one trace, wider detail column
 *
 * Pure rendering over the trace files; no model, no network.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** One record as runChild writes it: stdout chunks, stdin commands, a header. */
export interface TraceRecord {
  t: number;
  chunk?: string;
  stdin?: Record<string, unknown>;
  start?: { agent: string; model: string | null; attempt: number; task?: string };
}

export type Step =
  | {
      kind: "tool";
      turn: number;
      t: number;
      name: string;
      args: string;
      resultChars?: number;
      isError?: boolean;
      ms?: number;
    }
  | { kind: "think" | "text"; turn: number; t: number; chars: number; preview: string }
  | { kind: "steer"; t: number; message: string };

export interface TraceDigest {
  agent: string;
  model: string;
  attempt: number;
  durationMs: number;
  turns: number;
  toolCalls: number;
  perTool: Record<string, number>;
  /** Repeated calls with the same tool and arguments, labeled for display. */
  repeated: Array<{ key: string; count: number }>;
  steps: Step[];
}

const PREVIEW = 120;

/** The part of a tool's args that identifies what it touched: a path, a
 * command, a pattern — not the whole payload. */
export function summarizeArgs(args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v : (JSON.stringify(v) ?? ""));
  const parts: string[] = [];
  for (const key of ["path", "command", "pattern", "file_path", "query"]) {
    if (a[key] !== undefined) parts.push(s(a[key]));
  }
  for (const key of ["offset", "limit", "glob", "ignoreCase", "-i", "-A", "-B", "cwd"]) {
    if (a[key] !== undefined && a[key] !== false) parts.push(`${key}=${s(a[key])}`);
  }
  if (parts.length === 0) parts.push(JSON.stringify(a));
  return parts.join(" ").replace(/\s+/g, " ").slice(0, 200);
}

/** Collapse a trace's records into ordered steps. Pure; `records` in file order. */
export function digestTrace(records: TraceRecord[], callLimit = Infinity): TraceDigest {
  const header = records.find((r) => r.start)?.start;
  const steps: Step[] = [];
  const open = new Map<string, Extract<Step, { kind: "tool" }>>();
  let turn = 0;
  let toolCalls = 0;
  const perTool: Record<string, number> = {};
  const seen = new Map<string, { key: string; count: number }>();
  let buf = "";

  const onLine = (line: string, t: number) => {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return; // a line cut by the stdout cap — nothing to render from a fragment
    }
    switch (e.type) {
      case "tool_execution_start": {
        if (toolCalls >= callLimit) break;
        toolCalls++;
        const id = String(e.toolCallId ?? toolCalls);
        const name = String(e.toolName ?? "tool");
        perTool[name] = (perTool[name] ?? 0) + 1;
        const args = summarizeArgs(e.args);
        // The display text drops flags and truncates long values. Compare
        // the actual arguments, independent of JSON object key order.
        const key = JSON.stringify([name, e.args], (_, value) =>
          value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(
                Object.keys(value)
                  .sort()
                  .map((k) => [k, value[k]]),
              )
            : value,
        );
        const previous = seen.get(key);
        if (previous) previous.count++;
        else seen.set(key, { key: `${name} ${args}`, count: 1 });
        const step: Extract<Step, { kind: "tool" }> = { kind: "tool", turn, t, name, args };
        open.set(id, step);
        // Rendered when it ends so the duration can ride along; keep order by
        // pushing a placeholder reference now and filling it in place.
        steps.push(step);
        break;
      }
      case "tool_execution_end": {
        const step = open.get(String(e.toolCallId ?? ""));
        if (!step) break;
        open.delete(String(e.toolCallId ?? ""));
        const content = (e.result as { content?: Array<{ text?: string }> } | undefined)?.content ?? [];
        step.resultChars = content.reduce((n, c) => n + (c.text?.length ?? 0), 0);
        step.isError = e.isError === true;
        step.ms = t - step.t;
        break;
      }
      case "message_end": {
        const message = e.message as { role?: string; content?: Array<Record<string, unknown>> } | undefined;
        if (message?.role !== "assistant") break;
        // The message is turn N+1; the tool calls it makes run under that same
        // number once this handler has counted it.
        for (const block of message.content ?? []) {
          if (block.type === "thinking" && typeof block.thinking === "string")
            steps.push({
              kind: "think",
              turn: turn + 1,
              t,
              chars: block.thinking.length,
              preview: block.thinking.slice(0, PREVIEW),
            });
          if (block.type === "text" && typeof block.text === "string")
            steps.push({
              kind: "text",
              turn: turn + 1,
              t,
              chars: block.text.length,
              preview: block.text.slice(0, PREVIEW),
            });
        }
        turn++;
        break;
      }
      default:
    }
  };

  for (const r of records) {
    // Only mid-run commands are steps; the opening prompt is the header's task.
    if (r.stdin) {
      if (r.stdin.type === "steer" || r.stdin.type === "follow_up")
        steps.push({ kind: "steer", t: r.t, message: String(r.stdin.message ?? JSON.stringify(r.stdin)) });
      continue;
    }
    if (r.chunk === undefined) continue;
    buf += r.chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      onLine(buf.slice(0, nl), r.t);
      buf = buf.slice(nl + 1);
    }
  }
  if (buf.trim()) onLine(buf, records.at(-1)?.t ?? 0);

  const t0 = records[0]?.t ?? 0;
  const t1 = records.at(-1)?.t ?? t0;
  return {
    agent: header?.agent ?? "(unknown)",
    model: header?.model ?? "(unknown)",
    attempt: header?.attempt ?? 1,
    durationMs: t1 - t0,
    turns: turn,
    toolCalls,
    perTool,
    repeated: [...seen.values()].filter((r) => r.count > 1).sort((a, b) => b.count - a.count),
    steps,
  };
}

/** Every well-formed record. A line cut short — the host died mid-write — is
 *  dropped rather than aborting the digest of a whole directory. */
export function parseTrace(text: string): TraceRecord[] {
  const out: TraceRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as TraceRecord);
    } catch {
      // truncated tail
    }
  }
  return out;
}

const secs = (t: number, t0: number) => `${((t - t0) / 1000).toFixed(1)}s`;
const oneLine = (s: string) => s.replace(/\s+/g, " ");

/** Markdown for one digest: a summary line, the tool mix and re-reads, then the steps. */
export function renderDigest(d: TraceDigest, width = 100): string {
  const out: string[] = [];
  out.push(`## ${d.agent} — ${d.model} (attempt ${d.attempt})`);
  out.push("");
  out.push(`${(d.durationMs / 1000).toFixed(1)}s · ${d.turns} turns · ${d.toolCalls} tool calls`);
  const mix = Object.entries(d.perTool).sort((a, b) => b[1] - a[1]);
  if (mix.length) out.push(`tools: ${mix.map(([k, v]) => `${k} ${v}`).join(", ")}`);
  if (d.repeated.length) {
    const rereads = d.repeated.filter((r) => !r.key.startsWith("bash")).slice(0, 6);
    if (rereads.length) out.push(`repeated: ${rereads.map((r) => `${r.key} ×${r.count}`).join("; ")}`);
  }
  out.push("");
  out.push("| t | turn | step | detail |");
  out.push("|---|---|---|---|");
  const t0 = d.steps.find((s) => s.kind !== "steer")?.t ?? d.steps[0]?.t ?? 0;
  for (const s of d.steps) {
    if (s.kind === "steer") {
      out.push(`| ${secs(s.t, t0)} | — | **STEER** | ${oneLine(s.message).slice(0, width)} |`);
    } else if (s.kind === "tool") {
      const result = s.resultChars === undefined ? "…" : `${(s.resultChars / 1000).toFixed(1)}k chars`;
      out.push(
        `| ${secs(s.t, t0)} | ${s.turn} | ${s.name}${s.isError ? " ⚠" : ""} | ${oneLine(s.args).slice(0, width)} → ${result}${s.ms === undefined ? "" : ` in ${(s.ms / 1000).toFixed(1)}s`} |`,
      );
    } else {
      out.push(
        `| ${secs(s.t, t0)} | ${s.turn} | ${s.kind} | ${s.chars.toLocaleString()} chars: ${oneLine(s.preview).slice(0, width)} |`,
      );
    }
  }
  return out.join("\n");
}

/** CLI: a trace file, or a directory of them. */
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const widthArg = process.argv.indexOf("--width");
  const width = widthArg > 0 ? Number(process.argv[widthArg + 1]) || 100 : 100;
  const target = process.argv.slice(2).filter((a, i, all) => a !== "--width" && all[i - 1] !== "--width")[0];
  if (!target) {
    console.error("usage: trace-digest.ts <trace.jsonl | dir> [--width N]");
    process.exit(2);
  }
  try {
    const files = statSync(target).isDirectory()
      ? readdirSync(target)
          .filter((f) => f.endsWith(".jsonl"))
          .sort()
          .map((f) => join(target, f))
      : [target];
    const sections = files.map((f) => {
      const text = readFileSync(f, "utf8");
      const records = parseTrace(text);
      // Dropped lines must not pass for an empty run: say what was skipped.
      const dropped = text.split("\n").filter(Boolean).length - records.length;
      if (dropped > 0) console.error(`trace-digest: skipped ${dropped} malformed line(s) in ${f}`);
      return renderDigest(digestTrace(records), width);
    });
    console.log(sections.join("\n\n"));
  } catch (error) {
    // A missing or unreadable trace is a path error, not a parser crash.
    if (!(error instanceof Error && "code" in error)) throw error;
    console.error(`trace-digest: ${error.message}`);
    process.exitCode = 2;
  }
}
