import { describe, expect, it } from "vitest";
import { digestTrace, parseTrace, renderDigest, summarizeArgs } from "../scripts/trace-digest";

const tool = (id: string, name: string, args: unknown) =>
  JSON.stringify({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
const toolEnd = (id: string, text: string, isError = false) =>
  JSON.stringify({
    type: "tool_execution_end",
    toolCallId: id,
    result: { content: [{ type: "text", text }] },
    isError,
  });
const assistant = (blocks: Array<Record<string, unknown>>) =>
  JSON.stringify({ type: "message_end", message: { role: "assistant", content: blocks } });

describe("summarizeArgs", () => {
  it("names what a tool touched, not its whole payload", () => {
    expect(summarizeArgs({ path: "a/b.ts", offset: 120, limit: 80 })).toBe("a/b.ts offset=120 limit=80");
    expect(summarizeArgs({ command: "ls -la" })).toBe("ls -la");
    expect(summarizeArgs({ pattern: "foo", path: "src" })).toBe("src foo");
  });

  it("falls back to the args as JSON when no known key is present", () => {
    expect(summarizeArgs({ q: 1 })).toBe('{"q":1}');
  });
});

describe("parseTrace", () => {
  it("drops a line the writer did not finish instead of aborting the digest", () => {
    const text = [
      JSON.stringify({ t: 0, start: { agent: "a", model: "m", attempt: 1 } }),
      JSON.stringify({ t: 1, chunk: "{}\n" }),
      '{"t":2,"chunk":"{"trun', // the host died mid-write
    ].join("\n");
    expect(parseTrace(text)).toHaveLength(2);
  });
});

describe("digestTrace", () => {
  const T0 = 1_000_000;
  const records = parseTrace(
    [
      { t: T0, start: { agent: "correctness/0", model: "yeti/qwen4-35b-a3b:off", attempt: 1, task: "review" } },
      { t: T0 + 100, stdin: { type: "prompt", message: "review" } },
      {
        t: T0 + 500,
        chunk: `${assistant([{ type: "thinking", thinking: "x".repeat(50) }])}\n${tool("a", "read", { path: "src/a.ts" })}\n`,
      },
      { t: T0 + 1_500, chunk: `${toolEnd("a", "y".repeat(2_500))}\n${tool("b", "read", { path: "src/a.ts" })}\n` },
      { t: T0 + 2_500, chunk: `${toolEnd("b", "y".repeat(2_500))}\n${tool("c", "bash", { command: "npm test" })}\n` },
      { t: T0 + 6_500, chunk: `${toolEnd("c", "failed", true)}\n` },
      { t: T0 + 6_600, stdin: { type: "steer", message: "wrap up" } },
      { t: T0 + 9_000, chunk: `${assistant([{ type: "text", text: "```json\\n[]\\n```" }])}\n` },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );

  it("reduces the stream to ordered steps with durations and sizes", () => {
    const d = digestTrace(records);
    expect(d.agent).toBe("correctness/0");
    expect(d.model).toBe("yeti/qwen4-35b-a3b:off");
    expect(d.durationMs).toBe(9_000);
    expect(d.turns).toBe(2);
    expect(d.toolCalls).toBe(3);
    expect(d.steps.map((s) => s.kind)).toEqual(["think", "tool", "tool", "tool", "steer", "text"]);
    const [bash] = d.steps.filter((s) => s.kind === "tool" && s.name === "bash");
    expect(bash).toMatchObject({ isError: true, ms: 4_000, resultChars: 6 });
  });

  it("counts a same-target repeat as a re-read and the tool mix per tool", () => {
    const d = digestTrace(records);
    expect(d.perTool).toEqual({ read: 2, bash: 1 });
    expect(d.repeated).toEqual([{ key: "read src/a.ts", count: 2 }]);
  });

  it("compares full arguments, not the shortened display text, and ignores key order", () => {
    const path = "src/" + "x".repeat(205);
    const calls = [
      { path, offset: 1 },
      { path, offset: 2 },
      { offset: 1, path },
      { path, offset: 1, limit: 10 },
    ];
    const d = digestTrace(calls.map((args, i) => ({ t: i, chunk: `${tool(String(i), "read", args)}\n` })));
    expect(d.repeated.map((r) => r.count)).toEqual([2]);
  });

  it("labels a message and the tool calls it makes with the same turn", () => {
    const d = digestTrace(records);
    expect(d.steps.slice(0, 2).every((s) => s.kind !== "steer" && s.turn === 1)).toBe(true);
    expect(d.steps.at(-1)).toMatchObject({ kind: "text", turn: 2 });
  });

  it("skips a fragment the stdout cap cut mid-line", () => {
    const d = digestTrace([...records, { t: T0 + 9_500, chunk: '{"type":"tool_execution_st' }]);
    expect(d.toolCalls).toBe(3);
  });
});

describe("renderDigest", () => {
  it("renders a summary line, the tool mix, re-reads, and a step table", () => {
    const md = renderDigest(
      digestTrace(
        parseTrace(
          [
            { t: 0, start: { agent: "security/0", model: "m", attempt: 1 } },
            {
              t: 10,
              chunk: `${assistant([{ type: "toolCall", id: "a", name: "read", arguments: { path: "x.ts" } }])}\n${tool("a", "read", { path: "x.ts" })}\n${toolEnd("a", "z")}\n`,
            },
            { t: 20, chunk: `${tool("b", "read", { path: "x.ts" })}\n${toolEnd("b", "z")}\n` },
          ]
            .map((r) => JSON.stringify(r))
            .join("\n"),
        ),
      ),
    );
    expect(md).toContain("## security/0 — m (attempt 1)");
    expect(md).toContain("tools: read 2");
    expect(md).toContain("repeated: read x.ts ×2");
    expect(md).toContain("| 1 | read | x.ts → 0.0k chars");
  });
});
