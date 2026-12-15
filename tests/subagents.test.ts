import { EventEmitter, getEventListeners } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  adoptSubagentTask,
  agentFromText,
  backgroundedNotice,
  buildCommandPrompt,
  BUILTIN_TOOLS,
  buildChildArgs,
  childModelPlan,
  createTraceSink,
  DEFAULT_AGENT_MD,
  effectiveAgent,
  extractAssistantText,
  formatUsageLine,
  isValidCommandName,
  loadAgents,
  parseConcurrency,
  parseExtensionsEnv,
  parseExtensions,
  parseIdleTimeoutMs,
  parseTimeoutMs,
  resolveChildCommand,
  resolveChildExtensions,
  resolveExtensionArgs,
  resolveIdleTimeoutMs,
  isStuckToolError,
  parseToolTimeoutMs,
  resolveToolTimeoutMs,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_TOOL_TIMEOUT_MS,
  defaultSpawn,
  killChildTree,
  refLabel,
  registerCommandsForAgents,
  registerSubagentCommands,
  registerSubagentsExtension,
  registerSubagentTools,
  renderSubagentCall,
  renderSubagentsCall,
  resolveAgentDef,
  resolveChildModel,
  resolveTraceDir,
  isValidThinkingLevel,
  THINKING_LEVELS,
  runChild,
  runWithLimit,
  splitFrontmatter,
  sumUsages,
  summarizeTask,
  renderSubagentResult,
  isStalledError,
  isToolCapError,
  formatSubagentProgress,
  newProgress,
  attachPartial,
  resolveCallTimeoutMs,
  MIN_CALL_TIMEOUT_MIN,
  MAX_CALL_TIMEOUT_MIN,
  type AgentDef,
  type ChildLike,
  type ChildRun,
  type ChildStats,
  type ChildStdin,
  type ChildUsage,
  DEFAULT_WRAP_UP_MESSAGE,
  type SpawnFn,
  type SpawnOptions,
} from "../extensions/subagents";
import { registerSuperbashExtension } from "../extensions/superbash";
import {
  createTaskRegistry,
  getSharedTaskRegistry,
  publishSharedTaskRegistry,
  type AdoptedHandle,
} from "../lib/superbash";
import { parseTrace } from "../scripts/trace-digest";

/** Identity theme: strips styling so assertions see plain text. */
const THEME = { fg: (_k: string, s: string) => s, bold: (s: string) => s } as never;

const USAGE = (over: Partial<ChildUsage> = {}): ChildUsage => ({
  input: 100,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 105,
  cost: { input: 0.1, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.12 },
  ...over,
});

const usageLine = (usage: ChildUsage): string => JSON.stringify({ type: "message_update", usage });
const assistantLine = (text: string): string =>
  JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
/** Child-side tool lifecycle events — the signal the idle watchdog suspends on. */
const toolStartLine = (id: string) =>
  JSON.stringify({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "ls" } });
const toolEndLine = (id: string) =>
  JSON.stringify({
    type: "tool_execution_end",
    toolCallId: id,
    toolName: "bash",
    result: { content: [] },
    isError: false,
  });
const assistantStartLine = () => JSON.stringify({ type: "message_start", message: { role: "assistant", content: [] } });
/** A complete assistant message_end line, the shape runChild parses for final text. */
const jsonLine = assistantLine;

/** Render a tool-call component to plain text for assertions. */
function renderPlain(component: { render: (width: number) => string[] }): string {
  return component.render(200).join("\n");
}

const AGENT: AgentDef = {
  name: "reviewer",
  description: "reviews code",
  instructions: "You are a reviewer.",
  tools: ["read", "bash"],
};

interface FakeChild extends EventEmitter {
  stdout: EventEmitter;
  stderr: EventEmitter;
  killed: boolean;
  /** Signals sent to kill(), in order. */
  killSignals: string[];
  /** The rpc command channel: every JSON command the runner wrote, parsed. */
  stdin: ChildStdin & { commands: Array<{ type?: string; message?: string }>; ended: boolean };
  stdoutEmit: (chunk: string) => void;
  stderrEmit: (chunk: string) => void;
  close: (code: number | null) => void;
  fail: (error: Error) => void;
  kill: (signal?: string) => void;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  child.killed = false;
  child.killSignals = [];
  child.stdout = stdout;
  child.stderr = stderr;
  let buffer = "";
  child.stdin = {
    commands: [],
    ended: false,
    write(chunk: string) {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        child.stdin.commands.push(JSON.parse(buffer.slice(0, nl)));
        buffer = buffer.slice(nl + 1);
      }
      return true;
    },
    end() {
      child.stdin.ended = true;
    },
    on() {},
  };
  child.stdoutEmit = (chunk: string) => stdout.emit("data", Buffer.from(chunk));
  child.stderrEmit = (chunk: string) => stderr.emit("data", Buffer.from(chunk));
  child.close = (code: number | null) => child.emit("close", code);
  child.fail = (error: Error) => child.emit("error", error);
  child.kill = (signal?: string) => {
    child.killed = true;
    child.killSignals.push(signal ?? "");
    setImmediate(() => child.close(null));
  };
  return child;
}

const settledLine = () => `${JSON.stringify({ type: "agent_settled", aborted: false })}\n`;
const refusalLine = (error: string) =>
  `${JSON.stringify({ type: "response", id: "prompt", command: "prompt", success: false, error })}\n`;

describe("splitFrontmatter", () => {
  it("parses scalars and body", () => {
    const { fm, body } = splitFrontmatter("---\nname: x\ndescription: hello\n---\nBody here");
    expect(fm).toEqual({ name: "x", description: "hello" });
    expect(body).toBe("Body here");
  });

  it("parses nested maps with real YAML booleans", () => {
    const { fm } = splitFrontmatter("---\ntools:\n  write: false\n  edit: false\n---\nBody");
    expect(fm.tools).toEqual({ write: false, edit: false });
  });

  it("handles CRLF line endings", () => {
    const { fm, body } = splitFrontmatter("---\r\nname: x\r\ndescription: d\r\n---\r\nBody");
    expect(fm).toEqual({ name: "x", description: "d" });
    expect(body).toBe("Body");
  });

  it("treats a file without frontmatter as body", () => {
    const { fm, body } = splitFrontmatter("# Just a prompt\n\n---\n\nhr line\nMore");
    expect(fm).toEqual({});
    expect(body).toBe("# Just a prompt\n\n---\n\nhr line\nMore");
  });

  it("keeps --- inside frontmatter values out of the body", () => {
    const { fm, body } = splitFrontmatter("---\ndescription: a --- b\n---\nBody");
    expect(fm.description).toBe("a --- b");
    expect(body).toBe("Body");
  });

  it("keeps markdown hr in body intact", () => {
    const { body } = splitFrontmatter("---\nname: x\n---\nIntro\n\n---\n\nMore");
    expect(body).toBe("Intro\n\n---\n\nMore");
  });

  it("treats unterminated frontmatter as body", () => {
    const text = "---\nname: x\nno closing";
    const { fm, body } = splitFrontmatter(text);
    expect(fm).toEqual({});
    expect(body).toBe(text);
  });

  it("preserves colons in quoted values", () => {
    const { fm } = splitFrontmatter('---\ndescription: "a: b"\n---\nBody');
    expect(fm.description).toBe("a: b");
  });

  it("folds block scalars and ignores comments", () => {
    const { fm } = splitFrontmatter("---\n# a comment\ndescription: >-\n  multi-line\n  description\n---\nBody");
    expect(fm.description).toBe("multi-line description");
  });

  it("tolerates a UTF-8 BOM and whitespace-padded delimiters", () => {
    const bom = "\uFEFF---\nname: x\n--- \nBody";
    expect(splitFrontmatter(bom)).toEqual({ fm: { name: "x" }, body: "Body" });
  });

  it("keeps indented --- inside block scalars out of the delimiter scan", () => {
    const { fm, body } = splitFrontmatter("---\ndescription: |\n  text with --- inside\n---\nBody");
    expect(fm.description).toBe("text with --- inside\n");
    expect(body).toBe("Body");
  });

  it("returns empty fm for an empty or comment-only block", () => {
    expect(splitFrontmatter("---\n---\nBody").fm).toEqual({});
    expect(splitFrontmatter("---\n# only a comment\n---\nBody").fm).toEqual({});
    expect(splitFrontmatter("---\n~\n---\nBody").fm).toEqual({});
  });

  it("throws on invalid YAML in frontmatter", () => {
    expect(() => splitFrontmatter("---\nname: [unclosed\n---\nBody")).toThrow();
  });

  it("throws when frontmatter is not a mapping", () => {
    expect(() => splitFrontmatter("---\njust a scalar\n---\nBody")).toThrow(/mapping/);
    expect(() => splitFrontmatter("---\n- a\n- b\n---\nBody")).toThrow(/mapping/);
  });
});

describe("agentFromText", () => {
  it("falls back to filename-derived name and defaults tools", () => {
    const agent = agentFromText("Just instructions", "code-reviewer");
    expect(agent.name).toBe("code-reviewer");
    expect(agent.instructions).toBe("Just instructions");
    expect(agent.tools).toEqual(BUILTIN_TOOLS);
    expect(agent.description).toBe("");
  });

  it("honors tools denylist", () => {
    const agent = agentFromText("---\ntools:\n  write: false\n  edit: false\n---\nBody", "x");
    expect(agent.tools).toEqual(["read", "bash", "grep", "find", "ls"]);
  });

  it("treats False/0 as disabled case-insensitively", () => {
    const agent = agentFromText("---\ntools:\n  write: False\n  edit: 0\n---\nBody", "x");
    expect(agent.tools).not.toContain("write");
    expect(agent.tools).not.toContain("edit");
  });

  it("treats scalar tools as an allowlist", () => {
    const agent = agentFromText("---\ntools: read, grep\n---\nBody", "x");
    expect(agent.tools).toEqual(["read", "grep"]);
  });

  it("accepts tools as a YAML array", () => {
    const block = agentFromText("---\ntools:\n  - read\n  - bash\n---\nBody", "x");
    const flow = agentFromText("---\ntools: [read, bash]\n---\nBody", "x");
    expect(block.tools).toEqual(["read", "bash"]);
    expect(flow.tools).toEqual(["read", "bash"]);
  });

  it("treats quoted no/off as disabled in tools maps", () => {
    const agent = agentFromText('---\ntools:\n  write: "no"\n  edit: off\n---\nBody', "x");
    expect(agent.tools).toEqual(["read", "bash", "grep", "find", "ls"]);
  });

  it("fails closed for map entries with no value", () => {
    const agent = agentFromText("---\ntools:\n  write:\n---\nBody", "x");
    expect(agent.tools).not.toContain("write");
  });

  it("yields no tools for an explicit empty allowlist, all tools for whitespace-only string", () => {
    const none = agentFromText("---\ntools: []\n---\nBody", "x");
    expect(none.tools).toEqual([]);
    const blank = agentFromText('---\ntools: "   "\n---\nBody', "x");
    expect(blank.tools).toEqual(BUILTIN_TOOLS);
  });

  it("warns about unknown tool names and keys", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    agentFromText("---\ntools: [reads, bash]\n---\nBody", "x");
    agentFromText("---\ntools:\n  wriet: false\n---\nBody", "x");
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it("uses empty-quoted name as fallback", () => {
    const agent = agentFromText('---\nname: ""\n---\nBody', "fallback");
    expect(agent.name).toBe("fallback");
  });

  it("extracts model and thinking", () => {
    const agent = agentFromText("---\nmodel: zai/glm-5.3\nthinking: high\n---\nBody", "x");
    expect(agent.model).toBe("zai/glm-5.3");
    expect(agent.thinking).toBe("high");
    expect(agent.instructions).toBe("Body");
  });

  it("ignores non-string scalar values for name/description", () => {
    const agent = agentFromText("---\nname: 42\ndescription: [a, b]\n---\nBody", "fallback");
    expect(agent.name).toBe("fallback");
    expect(agent.description).toBe("");
  });

  it("rejects files whose frontmatter does not parse", () => {
    expect(() => agentFromText("---\nname: [unclosed\n---\nBody", "x")).toThrow();
  });
});

describe("loadAgents", () => {
  it("skips unreadable files with a warning and keeps the rest", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agents-"));
    writeFileSync(join(dir, "good.md"), "---\ndescription: ok\n---\nBody");
    writeFileSync(join(dir, "bad.md"), "---\nname: [unclosed\n---\nBody");
    writeFileSync(join(dir, "not-markdown.txt"), "ignore me");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const agents = loadAgents(dir);
    expect(agents).toHaveLength(1);
    expect(agents[0].name).toBe("good");
    warn.mockRestore();
  });

  it("honors extensions: in agent files — the only trusted source", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agents-"));
    writeFileSync(join(dir, "wired.md"), "---\nextensions: [sshbash]\ntools: [read, ssh_bash]\n---\nBody");
    const agents = loadAgents(dir);
    expect(agents[0].extensions).toEqual(["sshbash"]);
    expect(agents[0].tools).toEqual(["read", "ssh_bash"]);
    expect(agents[0].trusted).toBe(true);
  });

  it("returns empty for a missing dir", () => {
    expect(loadAgents("/nonexistent/pi-agents")).toEqual([]);
  });
});

describe("env parsing", () => {
  it("uses defaults for missing or invalid values", () => {
    expect(parseTimeoutMs({})).toBe(3_600_000);
    expect(parseTimeoutMs({ PI_SUBAGENT_TIMEOUT_MS: "abc" })).toBe(3_600_000);
    expect(parseTimeoutMs({ PI_SUBAGENT_TIMEOUT_MS: "0" })).toBe(3_600_000);
    expect(parseTimeoutMs({ PI_SUBAGENT_TIMEOUT_MS: "-5" })).toBe(3_600_000);
    expect(parseConcurrency({})).toBe(4);
    expect(parseConcurrency({ PI_SUBAGENT_CONCURRENCY: "x" })).toBe(4);
  });

  it("accepts valid values", () => {
    expect(parseTimeoutMs({ PI_SUBAGENT_TIMEOUT_MS: "1500" })).toBe(1500);
    expect(parseConcurrency({ PI_SUBAGENT_CONCURRENCY: "2" })).toBe(2);
    expect(parseConcurrency({ PI_SUBAGENT_CONCURRENCY: "2.9" })).toBe(2);
  });

  it("idle watchdog: 5m default, explicit 0 disables, garbage keeps the default", () => {
    expect(parseIdleTimeoutMs({})).toBe(DEFAULT_IDLE_TIMEOUT_MS);
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(5 * 60_000);
    expect(parseIdleTimeoutMs({ PI_SUBAGENT_IDLE_TIMEOUT_MS: "0" })).toBe(0);
    expect(parseIdleTimeoutMs({ PI_SUBAGENT_IDLE_TIMEOUT_MS: " 0 " })).toBe(0);
    // Any numerically-zero spelling disables — string equality alone would
    // leave "0.0"/"00" with the watchdog silently on.
    expect(parseIdleTimeoutMs({ PI_SUBAGENT_IDLE_TIMEOUT_MS: "0.0" })).toBe(0);
    expect(parseIdleTimeoutMs({ PI_SUBAGENT_IDLE_TIMEOUT_MS: "00" })).toBe(0);
    expect(parseIdleTimeoutMs({ PI_SUBAGENT_IDLE_TIMEOUT_MS: "+0" })).toBe(0);
    expect(parseIdleTimeoutMs({ PI_SUBAGENT_IDLE_TIMEOUT_MS: "" })).toBe(DEFAULT_IDLE_TIMEOUT_MS);
    expect(parseIdleTimeoutMs({ PI_SUBAGENT_IDLE_TIMEOUT_MS: "abc" })).toBe(DEFAULT_IDLE_TIMEOUT_MS);
    expect(parseIdleTimeoutMs({ PI_SUBAGENT_IDLE_TIMEOUT_MS: "-5" })).toBe(DEFAULT_IDLE_TIMEOUT_MS);
    expect(parseIdleTimeoutMs({ PI_SUBAGENT_IDLE_TIMEOUT_MS: "1500" })).toBe(1500);
    expect(parseIdleTimeoutMs({ PI_SUBAGENT_IDLE_TIMEOUT_MS: "2.9" })).toBe(2.9);
  });

  it("resolveIdleTimeoutMs: omitted keeps the default on, explicit 0 disables, explicit value wins", () => {
    expect(resolveIdleTimeoutMs({})).toBe(DEFAULT_IDLE_TIMEOUT_MS);
    expect(resolveIdleTimeoutMs({ idleTimeoutMs: 0 })).toBe(0);
    expect(resolveIdleTimeoutMs({ idleTimeoutMs: 1500 })).toBe(1500);
  });
});

describe("extractAssistantText", () => {
  it("joins text blocks and ignores others", () => {
    expect(
      extractAssistantText([
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "a" },
        { type: "toolCall", name: "x" },
        { type: "text", text: "b" },
      ]),
    ).toBe("a\nb");
  });

  it("returns empty for non-arrays and empty arrays", () => {
    expect(extractAssistantText("nope")).toBe("");
    expect(extractAssistantText(undefined)).toBe("");
    expect(extractAssistantText([])).toBe("");
  });
});

describe("buildChildArgs", () => {
  it("isolates the child and restricts tools", () => {
    const args = buildChildArgs(AGENT, "do it", undefined);
    expect(args).toContain("--no-extensions");
    expect(args).toContain("--no-session");
    expect(args[args.indexOf("--system-prompt") + 1]).toBe("You are a reviewer.");
    expect(args[args.indexOf("--tools") + 1]).toBe("read,bash");
    expect(args[args.indexOf("--") + 1]).toBe("do it");
  });

  it("prefers caller model over agent model and adds thinking", () => {
    const args = buildChildArgs({ ...AGENT, model: "agent-model", thinking: "high" }, "t", "caller-model");
    expect(args[args.indexOf("--model") + 1]).toBe("caller-model");
    // thinking: call param wins, agent level is the fallback, no pin = no flag
    expect(args[args.indexOf("--thinking") + 1]).toBe("high");
    const pinned = buildChildArgs({ ...AGENT, thinking: "high" }, "t", undefined, "off");
    expect(pinned[pinned.indexOf("--thinking") + 1]).toBe("off");
    expect(buildChildArgs(AGENT, "t")).not.toContain("--thinking");
  });

  it("never connects MCP servers and keeps isolation flags", () => {
    const args = buildChildArgs(AGENT, "do it", undefined);
    expect(args).toContain("--no-extensions");
    expect(args).toContain("--no-mcp");
    expect(args).toContain("--no-skills");
  });
});

describe("extensions opt-in", () => {
  it("parseExtensions accepts strings and arrays, rejects path shapes and dedupes", () => {
    expect(parseExtensions({ extensions: "sshbash, openai-gateways" })).toEqual(["sshbash", "openai-gateways"]);
    expect(parseExtensions({ extensions: ["sshbash", "sshbash"] })).toEqual(["sshbash"]);
    expect(parseExtensions({ extensions: "../lib x/y .hidden" })).toEqual([]);
    expect(parseExtensions({ extensions: 42 })).toEqual([]);
    expect(parseExtensions({})).toEqual([]);
  });

  it("parseExtensionsEnv parses the knob, keeps path entries, drops junk", () => {
    expect(parseExtensionsEnv({ PI_SUBAGENT_EXTENSIONS: "sshbash, openai-gateways" })).toEqual([
      "sshbash",
      "openai-gateways",
    ]);
    // absolute and ~ paths are third-party extension entries — kept verbatim
    expect(
      parseExtensionsEnv({
        PI_SUBAGENT_EXTENSIONS: "~/.pi/agent/npm/node_modules/pi-antigravity/src/index.ts",
      }),
    ).toEqual(["~/.pi/agent/npm/node_modules/pi-antigravity/src/index.ts"]);
    expect(parseExtensionsEnv({ PI_SUBAGENT_EXTENSIONS: "/opt/exts/review" })).toEqual(["/opt/exts/review"]);
    // npm: shorthand — same spelling pi list shows — is kept verbatim
    expect(parseExtensionsEnv({ PI_SUBAGENT_EXTENSIONS: "superedit, npm:pi-antigravity" })).toEqual([
      "superedit",
      "npm:pi-antigravity",
    ]);
    expect(parseExtensionsEnv({ PI_SUBAGENT_EXTENSIONS: "npm:@scope/pkg" })).toEqual(["npm:@scope/pkg"]);
    // traversal or absolute shapes in the package slot are dropped
    expect(parseExtensionsEnv({ PI_SUBAGENT_EXTENSIONS: "npm:../evil npm:/abs" })).toEqual([]);
    // cwd-relative paths are not entries (cwd varies per session) nor names
    expect(parseExtensionsEnv({ PI_SUBAGENT_EXTENSIONS: "../evil ./ok" })).toEqual([]);
    expect(parseExtensionsEnv({})).toEqual([]);
    expect(parseExtensionsEnv({ PI_SUBAGENT_EXTENSIONS: "   " })).toEqual([]);
  });

  it("resolveChildExtensions lets the agent file win over the env knob", () => {
    const env = { PI_SUBAGENT_EXTENSIONS: "recall" };
    expect(resolveChildExtensions({ extensions: ["sshbash"] }, env)).toEqual(["sshbash"]);
    expect(resolveChildExtensions({ extensions: [] }, env)).toEqual(["recall"]);
    expect(resolveChildExtensions({}, env)).toEqual(["recall"]);
    expect(resolveChildExtensions({ extensions: ["sshbash"] }, {})).toEqual(["sshbash"]);
    expect(resolveChildExtensions({}, {})).toEqual([]);
  });

  it("resolveExtensionArgs emits -e pairs for existing siblings and skips the rest", () => {
    const args = resolveExtensionArgs(["sshbash", "nope", "../evil"], {
      root: "/pkg/extensions",
      exists: (p) => p === "/pkg/extensions/sshbash/index.ts",
    });
    expect(args).toEqual(["-e", "/pkg/extensions/sshbash/index.ts"]);
  });

  it("resolveExtensionArgs resolves path entries: file as-is, dir by convention", () => {
    const exists = (p: string) =>
      p === "/npm/pi-antigravity/src/index.ts" ||
      p === "/opt/exts/review/index.js" ||
      p === join(homedir(), ".pi/x/index.ts");
    // an entry file is used verbatim
    expect(resolveExtensionArgs(["/npm/pi-antigravity/src/index.ts"], { exists })).toEqual([
      "-e",
      "/npm/pi-antigravity/src/index.ts",
    ]);
    // a directory picks its conventional entry (src/ layout for npm packages)
    expect(resolveExtensionArgs(["/npm/pi-antigravity"], { exists })).toEqual([
      "-e",
      "/npm/pi-antigravity/src/index.ts",
    ]);
    expect(resolveExtensionArgs(["/opt/exts/review"], { exists })).toEqual(["-e", "/opt/exts/review/index.js"]);
    // ~ expands to the home directory
    expect(resolveExtensionArgs(["~/.pi/x"], { exists })).toEqual(["-e", join(homedir(), ".pi/x/index.ts")]);
    // nothing found → skipped (warned), never fatal
    expect(resolveExtensionArgs(["/opt/exts/missing"], { exists })).toEqual([]);
  });

  it("buildChildArgs loads declared extensions while keeping discovery off", () => {
    const agent: AgentDef = { ...AGENT, extensions: ["sshbash"], tools: ["read", "ssh_bash"] };
    const args = buildChildArgs(agent, "t", undefined, undefined, ["-e", "/pkg/extensions/sshbash/index.ts"]);
    expect(args).toContain("--no-extensions"); // discovery stays off; -e is the exception
    const e = args.indexOf("-e");
    expect(args[e + 1]).toBe("/pkg/extensions/sshbash/index.ts");
    // --tools is always an explicit allowlist — never inherited from settings
    expect(args[args.indexOf("--tools") + 1]).toBe("read,ssh_bash");
    expect(buildChildArgs(AGENT, "t")).toContain("--tools");
  });

  it("resolveExtensionArgs resolves npm: entries via package main or convention", () => {
    const files = new Map<string, string>([
      ["/npm/pi-antigravity/package.json", '{"main":"./src/index.ts"}'],
      ["/npm/pi-plain/package.json", "not json"],
    ]);
    const exists = (p: string) =>
      p === "/npm/pi-antigravity/src/index.ts" || p === "/npm/pi-plain/index.js" || files.has(p);
    const readFile = (p: string) => files.get(p);
    const opts = { npmRoot: "/npm", exists, readFile };
    // package.json main wins
    expect(resolveExtensionArgs(["npm:pi-antigravity"], opts)).toEqual(["-e", "/npm/pi-antigravity/src/index.ts"]);
    // unparseable package.json falls through to the conventional entries
    expect(resolveExtensionArgs(["npm:pi-plain"], opts)).toEqual(["-e", "/npm/pi-plain/index.js"]);
    // scoped packages resolve under the same root; missing packages skip
    expect(resolveExtensionArgs(["npm:@scope/pkg", "npm:nope"], opts)).toEqual([]);
  });

  it("frontmatter accepts sibling names and npm: shorthands, never raw paths", () => {
    expect(parseExtensions({ extensions: "sshbash, npm:pi-antigravity" })).toEqual(["sshbash", "npm:pi-antigravity"]);
    expect(parseExtensions({ extensions: "~/.pi/elsewhere /abs/path" })).toEqual([]);
  });

  it("agentFromText carries extensions and toolsSpec only for trusted sources", () => {
    const trusted = agentFromText("---\nextensions: [sshbash]\ntools: [read, ssh_bash]\n---\nBody", "x", {
      trusted: true,
    });
    expect(trusted.extensions).toEqual(["sshbash"]);
    expect(trusted.tools).toEqual(["read", "ssh_bash"]); // passthrough with extensions declared
    expect(trusted.toolsSpec).toEqual(["read", "ssh_bash"]);

    // inline agent_md (default: untrusted) cannot grant itself extensions
    const inline = agentFromText("---\nextensions: [sshbash]\ntools: [read, ssh_bash]\n---\nBody", "x");
    expect(inline.extensions).toEqual([]);
    expect(inline.tools).toEqual(["read"]); // ssh_bash dropped — no extension declared

    // without extensions, unknown tool names are still dropped (typo guard)
    const typo = agentFromText("---\ntools: [read, ssh_bash]\n---\nBody", "x", { trusted: true });
    expect(typo.tools).toEqual(["read"]);
    expect(typo.extensions).toEqual([]);
  });

  it("resolveTools drops modifier entries that would break or bypass --tools", () => {
    // pi's --tools treats +name/-name/* as modifiers on the default set: mixed
    // entries make the child exit(1), all-modifier entries silently swap the
    // explicit allowlist for the settings default. Never forward them.
    const agent = agentFromText("---\nextensions: [sshbash]\ntools: [read, +codemode]\n---\nBody", "x", {
      trusted: true,
    });
    expect(agent.tools).toEqual(["read"]);
    const star = agentFromText("---\nextensions: [sshbash]\ntools: [-bash]\n---\nBody", "x", {
      trusted: true,
    });
    expect(star.tools).toEqual([]); // nothing grantable — never a modifier passthrough
  });

  it("parseExtensions warns on wrong-shaped values instead of silently isolating", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(parseExtensions({ extensions: { sshbash: true } })).toEqual([]);
      expect(parseExtensions({ extensions: 7 })).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("effectiveAgent folds env extensions in and re-resolves tools from the raw spec", () => {
    const env = { PI_SUBAGENT_EXTENSIONS: "sshbash" };
    // allowlist form: the knob-granted extension tool survives re-resolution
    const allowlisted = agentFromText("---\ntools: [read, ssh_bash]\n---\nBody", "f", { trusted: true });
    const folded = effectiveAgent(allowlisted, env);
    expect(folded.extensions).toEqual(["sshbash"]);
    expect(folded.tools).toEqual(["read", "ssh_bash"]);
    // no tools key: still every builtin, never a settings-dependent default
    expect(effectiveAgent(agentFromText("---\n---\nBody", "f", { trusted: true }), env).tools).toEqual(BUILTIN_TOOLS);
    // map form restricts builtins and cannot grant extension tools
    const mapped = agentFromText("---\ntools:\n  write: false\n---\nBody", "f", { trusted: true });
    expect(effectiveAgent(mapped, env).tools).toEqual(BUILTIN_TOOLS.filter((t) => t !== "write"));
    // agents that declared their own extensions are untouched by the knob
    const own = agentFromText("---\nextensions: [recall]\n---\nBody", "f", { trusted: true });
    expect(effectiveAgent(own, env)).toBe(own);
    // and without the knob nothing changes
    expect(effectiveAgent(allowlisted, {})).toBe(allowlisted);
  });

  it("effectiveAgent never re-grants extension tools to untrusted inline definitions", () => {
    const env = { PI_SUBAGENT_EXTENSIONS: "sshbash" };
    // inline agent_md: extensions stripped at parse, ssh_bash dropped from tools
    const inline = agentFromText("---\nextensions: [sshbash]\ntools: [read, ssh_bash]\n---\nBody", "x");
    expect(inline.trusted).toBeUndefined();
    const folded = effectiveAgent(inline, env);
    // the human-set knob still loads the extension into the child…
    expect(folded.extensions).toEqual(["sshbash"]);
    // …but the model-authored definition cannot grant itself the tool
    expect(folded.tools).toEqual(["read"]);
  });

  it("children with env-folded extensions spawn with -e and an explicit tool allowlist", async () => {
    const saved = process.env.PI_SUBAGENT_EXTENSIONS;
    process.env.PI_SUBAGENT_EXTENSIONS = "sshbash";
    try {
      const seen: string[][] = [];
      const child = fakeChild();
      const agent = effectiveAgent(agentFromText("---\ntools: [read, ssh_bash]\n---\nBody", "f", { trusted: true }));
      const p = runChild(agent, "task", undefined, { timeoutMs: 5000 }, (_c, args) => {
        seen.push(args);
        return child;
      });
      child.close(0);
      await p;
      const e = seen[0].indexOf("-e");
      // buildChildArgs validates against the real extensions root; sshbash
      // is a real sibling in this package, so the -e pair must be present.
      expect(e).toBeGreaterThanOrEqual(0);
      expect(seen[0][e + 1]).toMatch(/extensions[\/]sshbash[\/]index\.ts$/);
      expect(seen[0][seen[0].indexOf("--tools") + 1]).toBe("read,ssh_bash");
    } finally {
      if (saved === undefined) delete process.env.PI_SUBAGENT_EXTENSIONS;
      else process.env.PI_SUBAGENT_EXTENSIONS = saved;
    }
  });

  it("hints at the extension opt-in only when the child ran extensionless", async () => {
    const bare = fakeChild();
    const p1 = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => bare);
    bare.stderrEmit('Error: Model "antigravity/gemini-3-pro" not found. Use --list-models to see available models.');
    bare.close(1);
    await expect(p1).rejects.toThrow(/PI_SUBAGENT_EXTENSIONS/);

    // with extensions loaded the same miss has another cause — no misleading hint
    const ext = fakeChild();
    const agent: AgentDef = { ...AGENT, extensions: ["sshbash"] };
    const p2 = runChild(agent, "task", undefined, { timeoutMs: 5000 }, () => ext);
    ext.stderrEmit('Error: Model "antigravity/gemini-3-pro" not found. Use --list-models to see available models.');
    ext.close(1);
    const err = await p2.then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/exited with code 1/);
    expect(err?.message).not.toMatch(/PI_SUBAGENT_EXTENSIONS/);
  });

  it("degrades to isolation when a declared extension is missing, with its own hint", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const seen: string[][] = [];
      const child = fakeChild();
      const agent: AgentDef = { ...AGENT, extensions: ["does-not-exist"] };
      const p = runChild(agent, "task", undefined, { timeoutMs: 5000 }, (_c, args) => {
        seen.push(args);
        return child;
      });
      child.stderrEmit('Error: Model "antigravity/gemini-3-pro" not found.');
      child.close(1);
      const err = await p.then(
        () => undefined,
        (e: Error) => e,
      );
      // one typo degrades the run to isolation, never kills it: no -e, tools intact
      expect(seen[0].indexOf("-e")).toBe(-1);
      expect(seen[0][seen[0].indexOf("--tools") + 1]).toBe("read,bash");
      // and the hint names the real cause — not "declare extensions"
      expect(err?.message).toMatch(/declared extension\(s\) failed to load/);
      expect(err?.message).not.toMatch(/PI_SUBAGENT_EXTENSIONS/);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("resolveChildModel", () => {
  it("inherits the parent chat's model when nothing pins one", () => {
    expect(resolveChildModel(undefined, { provider: "zai", id: "glm-5.3" })).toBe("zai/glm-5.3");
  });

  it("the tool call's model param outranks the agent definition, which outranks the session", () => {
    const session = { provider: "zai", id: "glm-5.3" };
    expect(resolveChildModel("agent-model", session)).toBe("agent-model");
  });

  it("falls back to pi's default when no model is resolvable", () => {
    expect(resolveChildModel(undefined, undefined)).toBeUndefined();
    // A partial session model cannot form provider/id — never emit a bogus flag.
    expect(resolveChildModel(undefined, { id: "glm-5.3" })).toBeUndefined();
    expect(resolveChildModel(undefined, { provider: "zai" })).toBeUndefined();
  });

  describe("agentFromText thinking", () => {
    it("accepts a valid level and rejects a typo loudly", () => {
      const ok = agentFromText("---\nthinking: high\n---\nbody", "fallback");
      expect(ok.thinking).toBe("high");
      expect(() => agentFromText("---\nthinking: ultra\n---\nbody", "fallback")).toThrow(
        'agent fallback: invalid thinking "ultra"',
      );
    });
  });

  describe("isValidThinkingLevel", () => {
    it("validates against pi's closed set of levels", () => {
      for (const level of THINKING_LEVELS) expect(isValidThinkingLevel(level)).toBe(true);
      expect(isValidThinkingLevel("ultra")).toBe(false);
      expect(isValidThinkingLevel("HIGH")).toBe(false);
    });
  });
});

describe("runChild", () => {
  it("returns the last assistant text", async () => {
    const child = fakeChild();
    const spawnFn: SpawnFn = () => child;
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, spawnFn);
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "first" }] },
      }) + "\n",
    );
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "final" }] },
      }) + "\n",
    );
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("final");
    expect(r.usage).toBeUndefined();
  });

  it("passes cwd through to the spawned child, omitting it when unset", async () => {
    const seen: Array<{ cwd?: string }> = [];
    const withCwd = fakeChild();
    const p1 = runChild(AGENT, "task", undefined, { timeoutMs: 5000, cwd: "/other/repo" }, (_c, _a, options) => {
      seen.push(options);
      return withCwd;
    });
    withCwd.close(0);
    await p1;
    expect(seen[0].cwd).toBe("/other/repo");
    const withoutCwd = fakeChild();
    const p2 = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, (_c, _a, options) => {
      seen.push(options);
      return withoutCwd;
    });
    withoutCwd.close(0);
    await p2;
    expect("cwd" in seen[1]).toBe(false); // unset stays unset, not cwd: undefined
  });

  it("keeps earlier text when the final message has only tool calls", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "useful" }] },
      }) + "\n",
    );
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] },
      }) + "\n",
    );
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("useful");
  });

  it("parses a final line without trailing newline", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "last-line" }] },
      }),
    );
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("last-line");
  });

  it("falls back to (no output) for empty text", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("(no output)");
    expect(r.error).toBeUndefined();
  });

  it("reports the provider error behind a text-less run", async () => {
    // pi exits 0 after a failed request; the error only rides on the message.
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "400: developer is not one of [...]",
          content: [],
        },
      }) + "\n",
    );
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("(no output)");
    expect(r.error).toBe("400: developer is not one of [...]");
  });

  it("does not report earlier tool commentary as the result of a failed final request", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, {}, () => child);
    child.stdoutEmit(`${jsonLine("checking...")}\n${toolStartLine("a")}\n${toolEndLine("a")}\n`);
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "502 bad gateway", content: [] },
      }) + "\n",
    );
    child.close(0);
    await expect(promise).resolves.toMatchObject({
      text: "(no output)",
      noText: true,
      error: "502 bad gateway",
      stats: { turns: 2, toolCalls: 1 },
    });
  });

  it("drops the provider error once a later message produces text", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "502 bad gateway", content: [] },
      }) + "\n",
    );
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "recovered" }] },
      }) + "\n",
    );
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("recovered");
    expect(r.error).toBeUndefined();
  });

  it("sums per-message usage across the child run", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    // First request: tool-call round trip. message_update's usage is per-request
    // cumulative — it must not be counted; only the message_end total is.
    child.stdoutEmit(`${usageLine(USAGE({ input: 999 }))}\n`);
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", name: "bash" }],
          usage: USAGE({ input: 1000, output: 40, totalTokens: 1040 }),
        },
      }) + "\n",
    );
    // Second request: final text answer with its own usage.
    child.stdoutEmit(`${usageLine(USAGE({ input: 5 }))}\n`);
    child.stdoutEmit(
      `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: USAGE({ input: 2000, output: 10, totalTokens: 2010 }) } })}\n`,
    );
    child.close(0);
    const r = await promise;
    expect(r.usage).toEqual(
      USAGE({
        input: 3000,
        output: 50,
        totalTokens: 3050,
        cost: { input: 0.2, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.24 },
      }),
    );
    // Stats ride the result: the model asked for (none → pi default), the
    // loop's shape (one turn per assistant message), no retry.
    expect(r.stats).toMatchObject({ model: "pi default", attempts: 1, turns: 2, toolCalls: 0, thinkingChars: 0 });
  });

  it("counts thinking chars from turn_end — the stream's thinking signal, absent from usage", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    // pi puts thinking blocks on turn_end (the turn's assistant message),
    // not on message_end; two blocks on one turn, one on the next.
    const turnEnd = (blocks: Array<{ type: string; thinking?: string; text?: string }>) =>
      `${JSON.stringify({ type: "turn_end", message: { role: "assistant", content: blocks } })}\n`;
    child.stdoutEmit(
      turnEnd([
        { type: "thinking", thinking: "x".repeat(120) },
        { type: "thinking", thinking: "y".repeat(30) },
      ]),
    );
    child.stdoutEmit(
      turnEnd([
        { type: "thinking", thinking: "z".repeat(50) },
        { type: "text", text: "done" },
      ]),
    );
    child.close(0);
    const r = await promise;
    expect(r.stats.thinkingChars).toBe(200);
    expect(r.stats.turns).toBe(0); // turn_end alone is not a counted turn
  });

  it("stats record the thinking level pinned on the agent file when none is passed", async () => {
    const child = fakeChild();
    const promise = runChild({ ...AGENT, thinking: "low" }, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.stdoutEmit(`${jsonLine("done")}\n`);
    child.close(0);
    expect((await promise).stats.thinking).toBe("low");
  });

  it("a spawn that throws synchronously rejects like an async spawn failure, with stats", async () => {
    const err = (await runChild(AGENT, "task", "zai/glm-5.3", { timeoutMs: 5000 }, () => {
      throw new Error("boom");
    }).catch((e: unknown) => e)) as Error & { stats: ChildStats };
    expect(err.message).toBe('Failed to spawn pi for subagent "reviewer": boom');
    expect(err.stats).toMatchObject({ model: "zai/glm-5.3", attempts: 1, toolCalls: 0, thinkingChars: 0 });
  });

  it("ignores malformed usage payloads", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.stdoutEmit(
      `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: { input: "lots" } } })}\n`,
    );
    child.stdoutEmit(
      `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "more" }], usage: "banana" } })}\n`,
    );
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("more");
    expect(r.usage).toBeUndefined();
  });

  it("rejects a payload whose optional fields are non-numeric", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.stdoutEmit(
      `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: { ...USAGE(), reasoning: "lots" } } })}\n`,
    );
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("done");
    expect(r.usage).toBeUndefined();
  });

  it("keeps the accumulated sum when a later message_end has no usage", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.stdoutEmit(
      `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }], usage: USAGE({ input: 100, output: 40, totalTokens: 140 }) } })}\n`,
    );
    child.stdoutEmit(`${assistantLine("done")}\n`);
    child.close(0);
    const r = await promise;
    expect(r.usage).toEqual(USAGE({ input: 100, output: 40, totalTokens: 140 }));
  });

  it("attaches the spent usage to the failure when the child exits non-zero", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.stdoutEmit(
      `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }], usage: USAGE({ input: 700, output: 30, totalTokens: 730 }) } })}\n`,
    );
    child.stderrEmit("boom\n");
    child.close(2);
    const err = (await promise.catch((e: unknown) => e)) as Error & { usage?: ChildUsage };
    expect(err).toBeInstanceOf(Error);
    expect(err.usage).toEqual(USAGE({ input: 700, output: 30, totalTokens: 730 }));
  });

  it("ignores message_update usage payloads", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    // message_update usage is per-request cumulative and resets between requests;
    // counting it would double-count what message_end already reports.
    child.stdoutEmit(`${usageLine(USAGE({ input: 999 }))}\n`);
    child.stdoutEmit(`${assistantLine("done")}\n`);
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("done");
    expect(r.usage).toBeUndefined();
  });

  it("rejects with stderr tail on non-zero exit", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.stderrEmit("boom failure");
    child.close(2);
    await expect(promise).rejects.toThrow(/exited with code 2: boom failure/);
  });

  it("kills and rejects on timeout", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 30 }, () => child);
    await expect(promise).rejects.toThrow(/timed out after 0s/);
    expect(child.killed).toBe(true);
  });

  it("kills a child past its tool-call budget with a cap error that is not a stall", async () => {
    const child = fakeChild();
    const promise = runChild(
      AGENT,
      "task",
      "yeti/qwen4-35b-a3b",
      { timeoutMs: 5000, maxToolCalls: 2, thinking: "low" },
      () => child,
    );
    for (const id of ["a", "b"]) {
      child.stdoutEmit(`${toolStartLine(id)}\n`);
      child.stdoutEmit(`${toolEndLine(id)}\n`);
    }
    child.stdoutEmit(`${toolStartLine("c")}\n`); // the third call: one over the cap
    const err = (await promise.catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/exceeded its tool-call budget \(cap 2, made 3, model yeti\/qwen4-35b-a3b\)/);
    expect(isToolCapError(err)).toBe(true);
    expect(isStalledError(err)).toBe(false);
    expect(child.killed).toBe(true);
    // The rejection is as accountable as a result: the row can say what ran
    // (model, thinking) and how far it got (3 calls, one over the cap).
    expect((err as Error & { stats: ChildStats }).stats).toMatchObject({
      model: "yeti/qwen4-35b-a3b",
      thinking: "low",
      attempts: 1,
      toolCalls: 3,
      turns: 0,
    });
  });

  it("lets a child finish when its tool calls stay within the budget", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, maxToolCalls: 2 }, () => child);
    for (const id of ["a", "b"]) {
      child.stdoutEmit(`${toolStartLine(id)}\n`);
      child.stdoutEmit(`${toolEndLine(id)}\n`);
    }
    child.stdoutEmit(`${jsonLine("done")}\n`);
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("done");
    expect(child.killed).toBe(false);
    expect(r.stats.toolCalls).toBe(2);
  });

  it("runs rpc unless a caller names print: a child that never reads stdin cannot notice a dead parent", async () => {
    // Measured with a real pi: a hard-killed parent's rpc child (and the tool
    // it was running) were gone within 2s of stdin closing; a print child ran
    // on with nobody consuming it.
    const child = fakeChild();
    const spawns: string[][] = [];
    const promise = runChild(AGENT, "a task", undefined, { timeoutMs: 5000 }, (_c, args) => {
      spawns.push(args);
      return child;
    });
    expect(spawns[0].slice(0, 2)).toEqual(["--mode", "rpc"]);
    expect(spawns[0]).not.toContain("-p");
    expect(child.stdin.commands).toEqual([{ id: "prompt", type: "prompt", message: "a task" }]);
    child.stdoutEmit(`${jsonLine("done")}\n`);
    child.close(0);
    expect((await promise).text).toBe("done");
  });

  it("rpc: the task is a prompt command on stdin; agent_settled closes stdin and the exit finishes the run", async () => {
    const child = fakeChild();
    const spawns: Array<{ args: string[]; stdio: string[] }> = [];
    const promise = runChild(
      AGENT,
      "a task too large for argv",
      "yeti/qwen4-35b-a3b",
      { timeoutMs: 5000, transport: "rpc" },
      (_c, args, options) => {
        spawns.push({ args, stdio: [...options.stdio] });
        return child;
      },
    );
    // No -p and no trailing `-- task`: the argv limit no longer bounds the task.
    expect(spawns[0].stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(spawns[0].args.slice(0, 2)).toEqual(["--mode", "rpc"]);
    expect(spawns[0].args).not.toContain("-p");
    expect(spawns[0].args).not.toContain("a task too large for argv");
    expect(spawns[0].args[spawns[0].args.indexOf("--model") + 1]).toBe("yeti/qwen4-35b-a3b");
    // The task is the first command; everything else about the child is the same.
    expect(child.stdin.commands).toEqual([{ id: "prompt", type: "prompt", message: "a task too large for argv" }]);
    child.stdoutEmit(`${jsonLine("done")}\n`);
    child.stdoutEmit(settledLine());
    await new Promise((r) => setImmediate(r));
    expect(child.stdin.ended).toBe(true);
    expect(child.killed).toBe(false);
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("done");
  });

  it("rpc: a child that does not exit after agent_settled is signaled, then forced", async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      child.kill = (signal?: string) => {
        child.killSignals.push(signal ?? "");
      };
      const promise = runChild(AGENT, "task", undefined, { timeoutMs: 60_000, transport: "rpc" }, () => child);
      child.stdoutEmit(settledLine());
      expect(child.stdin.ended).toBe(true);
      vi.advanceTimersByTime(4999);
      expect(child.killSignals).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(child.killSignals).toEqual(["SIGTERM"]);
      vi.advanceTimersByTime(5000);
      expect(child.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
      child.close(0);
      expect((await promise).text).toBe("(no output)");
      // The exit disarmed the grace timers: nothing is signaled afterwards.
      vi.advanceTimersByTime(60_000);
      expect(child.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rpc: a grace kill after agent_settled keeps the completed run, it does not fail it", async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      // A teardown that ignores SIGTERM and has to be forced.
      child.kill = (signal?: string) => {
        child.killSignals.push(signal ?? "");
        if (signal === "SIGKILL") child.close(null);
      };
      const promise = runChild(AGENT, "task", undefined, { timeoutMs: 60_000, transport: "rpc" }, () => child);
      child.stdoutEmit(`${jsonLine("all done")}\n`);
      child.stdoutEmit(settledLine());
      vi.advanceTimersByTime(10_000);
      expect(child.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
      // The text arrived and the agent settled; the signal exit is teardown only.
      expect((await promise).text).toBe("all done");

      // A signal exit without a settled agent is still a failure.
      const hung = fakeChild();
      hung.kill = (signal?: string) => {
        if (signal === "SIGKILL") hung.close(null);
      };
      const p2 = runChild(AGENT, "task", undefined, { timeoutMs: 60_000, transport: "rpc" }, () => hung);
      hung.stdoutEmit(`${jsonLine("mid-run")}\n`);
      hung.kill("SIGKILL");
      await expect(p2).rejects.toThrow(/exited with code null/);

      // Nor may the hard timeout or the idle watchdog land inside the grace
      // window: a settled run is complete, and the grace owns the teardown.
      const slowExit = fakeChild();
      slowExit.kill = (signal?: string) => {
        slowExit.killSignals.push(signal ?? "");
        // Asynchronous, like a real kill: the handler's own rejection would
        // land first if it did not stand down.
        if (signal === "SIGKILL") queueMicrotask(() => slowExit.close(null));
      };
      const p3 = runChild(
        AGENT,
        "task",
        undefined,
        { timeoutMs: 5000, idleTimeoutMs: 100, transport: "rpc" },
        () => slowExit,
      );
      slowExit.stdoutEmit(`${jsonLine("done too")}\n`);
      slowExit.stdoutEmit(settledLine());
      vi.advanceTimersByTime(5000);
      vi.advanceTimersByTime(5000);
      expect(slowExit.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect((await p3).text).toBe("done too");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rpc: a handled prompt shuts down without waiting for agent_settled", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, {}, () => child);
    child.stdoutEmit(
      JSON.stringify({
        type: "response",
        command: "prompt",
        id: "prompt",
        success: true,
        data: { disposition: "handled" },
      }) + "\n",
    );
    expect(child.stdin.ended).toBe(true);
    child.close(0);
    await expect(promise).resolves.toMatchObject({ text: "(no output)", noText: true });
    expect(child.killSignals).toEqual([]);
  });

  it("rpc: a child spawned without a piped stdin fails fast instead of stalling", async () => {
    const bare = fakeChild();
    delete (bare as { stdin?: unknown }).stdin; // a spawn that did not pipe stdin
    const { signal } = new AbortController();
    const promise = runChild(AGENT, "task", undefined, { signal, timeoutMs: 60_000, transport: "rpc" }, () => bare);
    await expect(promise).rejects.toThrow('Subagent "reviewer" could not start: rpc transport requires a piped stdin');
    expect(bare.killed).toBe(true);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it("steers the child to wrap up once it reaches wrapUpAt, and the run completes normally", async () => {
    const child = fakeChild();
    const spawns: string[][] = [];
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, maxToolCalls: 5, wrapUpAt: 2, wrapUpMessage: "stop and report" },
      (_c, args) => {
        spawns.push(args);
        return child;
      },
    );
    // wrapUpAt selects the rpc transport on its own.
    expect(spawns[0].slice(0, 2)).toEqual(["--mode", "rpc"]);
    expect(child.stdin.commands).toEqual([{ id: "prompt", type: "prompt", message: "task" }]);
    child.stdoutEmit(`${toolStartLine("a")}\n`);
    child.stdoutEmit(`${toolEndLine("a")}\n`);
    expect(child.stdin.commands).toHaveLength(1); // under the threshold: no steer
    child.stdoutEmit(`${toolStartLine("b")}\n`); // the threshold
    expect(child.stdin.commands[1]).toEqual({ type: "steer", message: "stop and report" });
    child.stdoutEmit(`${toolEndLine("b")}\n`);
    child.stdoutEmit(`${toolStartLine("c")}\n`); // past the threshold, under the hard cap: no second steer
    child.stdoutEmit(`${toolEndLine("c")}\n`);
    expect(child.stdin.commands).toHaveLength(2);
    expect(child.killed).toBe(false);
    child.stdoutEmit(`${jsonLine("done")}\n`);
    child.stdoutEmit(settledLine());
    child.close(0);
    const r = await promise;
    expect(r.text).toBe("done");
    // The row can say the child was steered, and when.
    expect(r.stats).toMatchObject({ toolCalls: 3, wrappedUpAt: 2 });
  });

  it("steers a child still calling tools in its wrapUpTurns turn, and kills one still calling tools past maxTurns", async () => {
    const child = fakeChild();
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, wrapUpTurns: 2, maxTurns: 4, wrapUpMessage: "stop" },
      () => child,
    );
    const toolTurn = (id: string) => {
      child.stdoutEmit(`${jsonLine("")}\n${toolStartLine(id)}\n${toolEndLine(id)}\n{"type":"turn_end"}\n`);
    };
    toolTurn("a");
    expect(child.stdin.commands).toHaveLength(1);
    toolTurn("b");
    expect(child.stdin.commands[1]).toEqual({ type: "steer", message: "stop" });
    toolTurn("c");
    toolTurn("d");
    expect(child.killed).toBe(false);
    toolTurn("e");
    const err = (await promise.catch((e: unknown) => e)) as Error & { stats: ChildStats };
    expect(err.message).toMatch(/exceeded its turn budget \(cap 4, made 5 turns, model pi default\)/);
    expect(isToolCapError(err)).toBe(true);
    expect(isStalledError(err)).toBe(false);
    expect(child.killed).toBe(true);
    expect(err.stats).toMatchObject({ turns: 5, toolCalls: 5, wrappedUpTurns: 2 });
    expect(err.stats.wrappedUpAt).toBeUndefined();
  });

  it("the answer turn — no tools — is never counted against the turn budget", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, wrapUpTurns: 1, maxTurns: 1 }, () => child);
    child.stdoutEmit(`${jsonLine("")}\n${toolStartLine("a")}\n`); // turn 1: at the budget → steered
    expect(child.stdin.commands[1]?.type).toBe("steer");
    child.stdoutEmit(`${toolEndLine("a")}\n`);
    child.stdoutEmit(`${jsonLine("done")}\n`); // turn 2: the answer, no tools — over the cap, but finishing
    child.close(0);
    expect((await promise).text).toBe("done");
    expect(child.killed).toBe(false);
  });

  it("wrap-up steers with the general stop-and-report text by default, and 0 disables steering", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, wrapUpAt: 1 }, () => child);
    child.stdoutEmit(`${toolStartLine("a")}\n`);
    expect(child.stdin.commands[1]).toEqual({ type: "steer", message: DEFAULT_WRAP_UP_MESSAGE });
    child.stdoutEmit(`${toolEndLine("a")}\n`);
    child.stdoutEmit(`${jsonLine("done")}\n`);
    child.close(0);
    expect((await promise).stats.wrappedUpAt).toBe(1);

    const plain = fakeChild();
    const spawns: string[][] = [];
    const p2 = runChild(AGENT, "task", undefined, { timeoutMs: 5000, wrapUpAt: 0, transport: "print" }, (_c, args) => {
      spawns.push(args);
      return plain;
    });
    // print transport: the task rides in argv and nothing is written to stdin.
    expect(spawns[0][0]).toBe("-p");
    expect(plain.stdin.commands).toEqual([]);
    plain.stdoutEmit(`${toolStartLine("a")}\n`);
    plain.stdoutEmit(`${toolEndLine("a")}\n`);
    plain.stdoutEmit(`${jsonLine("done")}\n`);
    plain.close(0);
    const r2 = await p2;
    expect(r2.stats.wrappedUpAt).toBeUndefined();
    expect("wrappedUpAt" in r2.stats).toBe(false);
  });

  it("rpc: a refused prompt kills the child and fails the run with pi's error, falling back when the model is not found", async () => {
    vi.useFakeTimers();
    try {
      const { signal } = new AbortController();
      const kids: FakeChild[] = [];
      const spawns: string[][] = [];
      const spawn = ((_c: string, args: string[], _o: unknown) => {
        spawns.push(args);
        kids.push(fakeChild());
        return kids[kids.length - 1];
      }) as unknown as SpawnFn;
      const promise = runChild(
        AGENT,
        "task",
        "yeti/nope",
        { signal, timeoutMs: 5000, transport: "rpc", fallbackModel: "yeti/backup" },
        spawn,
      );
      // pi answers the prompt with a structured failure and stays alive, idle.
      kids[0].stdoutEmit(refusalLine("Model not found: yeti/nope"));
      expect(kids[0].killSignals).toEqual(["SIGTERM"]);
      // The respawn is immediate; the abandoned child's close is ignored.
      expect(kids).toHaveLength(2);
      expect(getEventListeners(signal, "abort")).toHaveLength(1);
      expect(spawns[1][spawns[1].indexOf("--model") + 1]).toBe("yeti/backup");
      expect(kids[1].stdin.commands[0]).toMatchObject({ type: "prompt", message: "task" });
      kids[0].close(null);
      kids[1].stdoutEmit(`${jsonLine("done on backup")}\n`);
      kids[1].stdoutEmit(settledLine());
      kids[1].close(0);
      const r = await promise;
      expect(r.text.startsWith('[model fallback: "yeti/nope" is unavailable')).toBe(true);
      expect(r.text.endsWith("done on backup")).toBe(true);
      expect(r.stats).toMatchObject({ model: "yeti/backup", attempts: 2 });
      // The abandoned attempt's hard timeout was disarmed with it.
      vi.advanceTimersByTime(60_000);
      expect(kids[0].killSignals).toEqual(["SIGTERM"]);
      expect(kids[1].killSignals).toEqual([]);

      // Without a fallback the refusal itself is the error — no retry onto pi's
      // default model.
      const p2 = runChild(AGENT, "task", "yeti/nope", { signal, timeoutMs: 5000, transport: "rpc" }, spawn);
      kids[2].stdoutEmit(refusalLine("Model not found: yeti/nope"));
      await expect(p2).rejects.toThrow('Subagent "reviewer" could not start: Model not found: yeti/nope');
      expect(kids).toHaveLength(3);
      const refusal = (await p2.catch((e: unknown) => e)) as Error & { stats: ChildStats };
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
      expect(refusal.stats.model).toBe("yeti/nope");

      // A refusal that is not about the model is never retried, fallback or not.
      const p3 = runChild(
        AGENT,
        "task",
        "yeti/real",
        { timeoutMs: 5000, transport: "rpc", fallbackModel: "yeti/backup" },
        spawn,
      );
      kids[3].stdoutEmit(refusalLine('Extension "x" not found'));
      await expect(p3).rejects.toThrow('Subagent "reviewer" could not start: Extension "x" not found');
      expect(kids).toHaveLength(4);

      // And the other pi wording for a missing model does retry.
      const p4 = runChild(
        AGENT,
        "task",
        "yeti/gone",
        { timeoutMs: 5000, transport: "rpc", fallbackModel: "yeti/backup" },
        spawn,
      );
      kids[4].stdoutEmit(refusalLine('Model "yeti/gone" not found. Use --list-models'));
      expect(kids).toHaveLength(6);
      expect(spawns[spawns.length - 1][spawns[spawns.length - 1].indexOf("--model") + 1]).toBe("yeti/backup");
      kids[4].close(null);
      kids[5].stdoutEmit(`${jsonLine("done")}\n`);
      kids[5].close(0);
      expect((await p4).text.endsWith("done")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tool-call budget: 0 disables the cap", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, maxToolCalls: 0 }, () => child);
    for (const id of ["a", "b", "c", "d", "e"]) {
      child.stdoutEmit(`${toolStartLine(id)}\n`);
      child.stdoutEmit(`${toolEndLine(id)}\n`);
    }
    child.stdoutEmit(`${jsonLine("done")}\n`);
    child.close(0);
    expect((await promise).text).toBe("done");
    expect(child.killed).toBe(false);
  });

  it("kills a child that falls silent and rejects with a stall error", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, idleTimeoutMs: 20 }, () => child);
    const err = (await promise.catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/stalled: no output for \d+s \(request likely dead\)/);
    expect(isStalledError(err)).toBe(true);
    expect(child.killed).toBe(true);
  });

  it("kills a child whose single tool call runs past the tool timeout", async () => {
    // A search crawling `/` never returns: the idle watchdog exempts tool runs,
    // so this cap is the only thing standing between it and the hard timeout.
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, toolTimeoutMs: 20 }, () => child);
    child.stdoutEmit(
      `${JSON.stringify({ type: "tool_execution_start", toolCallId: "a", toolName: "find", args: {} })}\n`,
    );
    const err = (await promise.catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/stuck: tool "find" ran for \d+s without finishing \(runaway search or command\)/);
    expect(isStuckToolError(err)).toBe(true);
    expect(isStalledError(err)).toBe(false);
    expect(child.killed).toBe(true);
  });

  it("gives pi time to clean up detached tools but forces a stuck child even after rejection", async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      child.kill = (signal) => {
        child.killSignals.push(signal ?? "");
      };
      const promise = runChild(AGENT, "task", undefined, { timeoutMs: 1000, toolTimeoutMs: 100 }, () => child);
      child.stdoutEmit(`${toolStartLine("a")}\n`);
      vi.advanceTimersByTime(100);
      await expect(promise).rejects.toMatchObject({ stuckTool: true });
      expect(child.killSignals).toEqual(["SIGTERM"]);
      vi.advanceTimersByTime(5000);
      expect(child.killSignals).toEqual(["SIGTERM", "SIGKILL"]);
      child.close(null);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a tool call that finishes inside the tool timeout pass", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, toolTimeoutMs: 400 }, () => child);
    child.stdoutEmit(`${toolStartLine("a")}\n`);
    await new Promise((r) => setTimeout(r, 60));
    child.stdoutEmit(`${toolEndLine("a")}\n`);
    child.stdoutEmit(`${jsonLine("done")}\n`);
    child.close(0);
    expect((await promise).text).toBe("done");
    expect(child.killed).toBe(false);
  });

  it("tool timeout: 0 disables the cap", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, toolTimeoutMs: 0 }, () => child);
    child.stdoutEmit(`${toolStartLine("a")}\n`);
    await new Promise((r) => setTimeout(r, 150));
    child.stdoutEmit(`${toolEndLine("a")}\n`);
    child.stdoutEmit(`${jsonLine("done")}\n`);
    child.close(0);
    expect((await promise).text).toBe("done");
    expect(child.killed).toBe(false);
  });

  it("reads the tool timeout from PI_SUBAGENT_TOOL_TIMEOUT_MS unless the option says otherwise", () => {
    expect(parseToolTimeoutMs({})).toBe(DEFAULT_TOOL_TIMEOUT_MS);
    expect(parseToolTimeoutMs({ PI_SUBAGENT_TOOL_TIMEOUT_MS: "1500" })).toBe(1500);
    expect(parseToolTimeoutMs({ PI_SUBAGENT_TOOL_TIMEOUT_MS: "0" })).toBe(0);
    expect(parseToolTimeoutMs({ PI_SUBAGENT_TOOL_TIMEOUT_MS: "soon" })).toBe(DEFAULT_TOOL_TIMEOUT_MS);
    expect(resolveToolTimeoutMs({}, { PI_SUBAGENT_TOOL_TIMEOUT_MS: "1500" })).toBe(1500);
    expect(resolveToolTimeoutMs({ toolTimeoutMs: 0 }, { PI_SUBAGENT_TOOL_TIMEOUT_MS: "1500" })).toBe(0);
  });

  it("spawns children as process-group leaders (POSIX) so a kill reaches their tools", async () => {
    let seen: SpawnOptions | undefined;
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, (_c, _a, options) => {
      seen = options;
      return child;
    });
    child.stdoutEmit(`${jsonLine("done")}\n`);
    child.close(0);
    await promise;
    expect(seen?.detached).toBe(process.platform === "win32" ? undefined : true);
  });

  it.skipIf(process.platform === "win32")(
    "killChildTree takes down the subprocesses a child spawned, not just the child",
    async () => {
      // A real, tiny tree — node → sh → sleep. Killing the leader alone would
      // orphan the sleep; this is the runaway `fd` case in miniature.
      const leader = defaultSpawn(
        process.execPath,
        [
          "-e",
          'require("node:child_process").spawn("sh", ["-c", "sleep 30"], { stdio: "inherit" }); setInterval(() => {}, 1000)',
        ],
        { stdio: ["ignore", "pipe", "pipe"], detached: true },
      );
      const group = -leader.pid!;
      const alive = () => {
        try {
          process.kill(group, 0);
          return true;
        } catch {
          return false;
        }
      };
      await new Promise((r) => setTimeout(r, 400));
      expect(alive()).toBe(true);
      killChildTree(leader, "SIGKILL");
      await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 3000, interval: 50 });
    },
  );

  it("counts every stdout chunk as a heartbeat, so a chatty child never stalls", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, idleTimeoutMs: 400 }, () => child);
    // Chatter every 20ms well past several watchdog ticks (100ms each); only
    // then finish for real. The 400ms window gives the scheduler 20 chatter
    // periods of slack, so a GC pause can't read as a stall.
    const chatter = setInterval(() => child.stdoutEmit(`${usageLine(USAGE())}\n`), 20);
    await new Promise((r) => setTimeout(r, 600));
    clearInterval(chatter);
    child.stdoutEmit(`${assistantLine("done")}\n`);
    child.close(0);
    await expect(promise).resolves.toMatchObject({ text: "done" });
    expect(child.killed).toBe(false);
  });

  it("attaches usage burned before the stall", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, idleTimeoutMs: 20 }, () => child);
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "partial" }], usage: USAGE() },
      }) + "\n",
    );
    const err = (await promise.catch((e: unknown) => e)) as Error & { usage?: ChildUsage };
    expect(isStalledError(err)).toBe(true);
    expect(err.usage).toEqual(USAGE());
  });

  it("rejects an adopted child's completion promise on stall", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, idleTimeoutMs: 20, adoptAfterMs: 5, onAdopted: (h) => ((handle = h), "t-1") },
      () => child,
    );
    await expect(promise).resolves.toEqual({ adopted: true, id: "t-1" });
    const err = (await handle!.completion.catch((e: unknown) => e)) as Error;
    expect(isStalledError(err)).toBe(true);
    expect(child.killed).toBe(true);
  });

  it("rejects an adopted child's completion promise on the tool-call cap", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, maxToolCalls: 1, adoptAfterMs: 5, onAdopted: (h) => ((handle = h), "t-1") },
      () => child,
    );
    await expect(promise).resolves.toEqual({ adopted: true, id: "t-1" });
    child.stdoutEmit(`${toolStartLine("a")}\n`);
    child.stdoutEmit(`${toolEndLine("a")}\n`);
    child.stdoutEmit(`${toolStartLine("b")}\n`);
    const err = (await handle!.completion.catch((e: unknown) => e)) as Error;
    expect(isToolCapError(err)).toBe(true);
    expect(child.killed).toBe(true);
  });

  it("stands down while a tool executes: a quiet long tool run is not a stall", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, idleTimeoutMs: 60 }, () => child);
    child.stdoutEmit(`${toolStartLine("call_1")}\n`);
    // Quiet well past the 60ms window while the "tool" runs — a long build
    // emits nothing between start and end, and the watchdog must read that
    // as healthy work, not a dead request. Post-fix this cannot kill at any
    // timing; the sleep only makes the pre-fix stall deterministic.
    await new Promise((r) => setTimeout(r, 300));
    child.stdoutEmit(`${toolEndLine("call_1")}\n`);
    child.stdoutEmit(`${assistantLine("done")}\n`);
    child.close(0);
    await expect(promise).resolves.toMatchObject({ text: "done" });
    expect(child.killed).toBe(false);
  });

  it("re-arms once the last tool ends: silence waiting on the LLM still stalls", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, idleTimeoutMs: 60 }, () => child);
    child.stdoutEmit(`${toolStartLine("call_1")}\n`);
    child.stdoutEmit(`${toolEndLine("call_1")}\n`);
    const err = (await promise.catch((e: unknown) => e)) as Error;
    expect(isStalledError(err)).toBe(true);
    expect(err.message).toMatch(/stalled: no output for \d+s \(request likely dead\)/);
    expect(child.killed).toBe(true);
  });

  it("counts parallel tool executions: stood down until the last one ends", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, idleTimeoutMs: 60 }, () => child);
    child.stdoutEmit(`${toolStartLine("call_1")}\n`);
    child.stdoutEmit(`${toolStartLine("call_2")}\n`);
    await new Promise((r) => setTimeout(r, 150));
    child.stdoutEmit(`${toolEndLine("call_1")}\n`);
    await new Promise((r) => setTimeout(r, 150)); // one execution still outstanding
    child.stdoutEmit(`${toolEndLine("call_2")}\n`);
    child.stdoutEmit(`${assistantLine("done")}\n`);
    child.close(0);
    await expect(promise).resolves.toMatchObject({ text: "done" });
    expect(child.killed).toBe(false);
  });

  it("ignores an unmatched end: a stray end before a real run does not re-arm the watchdog mid-tool", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, idleTimeoutMs: 60 }, () => child);
    // A chunk discarded by the stdout cap can drop lines, and streams can
    // repeat or reorder an end. An unmatched end must be a no-op (it deletes
    // an absent id), not corrupt the phase — otherwise the next real tool run
    // would be judged as an LLM wait and killed mid-tool.
    child.stdoutEmit(`${toolEndLine("ghost")}\n`);
    child.stdoutEmit(`${toolStartLine("call_1")}\n`);
    await new Promise((r) => setTimeout(r, 300));
    child.stdoutEmit(`${toolEndLine("call_1")}\n`);
    child.stdoutEmit(`${assistantLine("done")}\n`);
    child.close(0);
    await expect(promise).resolves.toMatchObject({ text: "done" });
    expect(child.killed).toBe(false);
  });

  it("heals a lost tool end at the next assistant message_start: the LLM wait is judged again", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, idleTimeoutMs: 60 }, () => child);
    // The end line never arrives (e.g. a >1MiB tool result made its own end
    // line exceed the stdout cap). The next assistant message_start proves
    // the turn's tools all finished — the open run must be healed, not latched,
    // or a dead request after it would burn the whole hard timeout.
    child.stdoutEmit(`${toolStartLine("call_1")}\n`);
    child.stdoutEmit(`${assistantStartLine()}\n`);
    const err = (await promise.catch((e: unknown) => e)) as Error;
    expect(isStalledError(err)).toBe(true);
    expect(child.killed).toBe(true);
  });

  it("re-arms when the stdout cap discards data: the lost lines cannot latch the stand-down", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, idleTimeoutMs: 60 }, () => child);
    child.stdoutEmit(`${toolStartLine("call_1")}\n`);
    // A single >1MiB no-newline chunk trips the cap and is discarded whole —
    // exactly how a huge tool result loses its own end event. The discard
    // must re-arm the watchdog (fail toward detection), so the silence after
    // it stalls instead of latching the stand-down for the rest of the run.
    child.stdoutEmit("x".repeat(1024 * 1024 + 1));
    const err = (await promise.catch((e: unknown) => e)) as Error;
    expect(isStalledError(err)).toBe(true);
    expect(child.killed).toBe(true);
  });

  it("a tool that never ends falls to the hard timeout, not the stall error", async () => {
    const child = fakeChild();
    // Hard timeout well inside the idle window: a wedged tool (the end event
    // never comes) is the hard timeout's case — the watchdog must stand down
    // for the whole run.
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 60, idleTimeoutMs: 5000 }, () => child);
    child.stdoutEmit(`${toolStartLine("call_1")}\n`);
    const err = (await promise.catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/timed out/);
    expect(isStalledError(err)).toBe(false);
    expect(child.killed).toBe(true);
  });

  it("isStalledError is false for ordinary errors", () => {
    expect(isStalledError(new Error("timed out after 5s"))).toBe(false);
    expect(isStalledError("string")).toBe(false);
    expect(isStalledError(undefined)).toBe(false);
  });

  it("rejects with the abort reason when the signal fires", async () => {
    const child = fakeChild();
    const controller = new AbortController();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, signal: controller.signal }, () => child);
    controller.abort(new Error("user cancelled"));
    await expect(promise).rejects.toThrow("user cancelled");
    expect(child.killed).toBe(true);
  });

  it.each(["cancelled", Object.freeze(new Error("cancelled"))])(
    "accounts for aborts without mutating the reason: %s",
    async (reason) => {
      const child = fakeChild();
      const controller = new AbortController();
      const promise = runChild(AGENT, "task", undefined, { signal: controller.signal }, () => child);
      controller.abort(reason);
      await expect(promise).rejects.toMatchObject({ message: "cancelled", stats: { turns: 0 } });
      expect(child.killSignals).toEqual(["SIGTERM"]);
    },
  );

  it("streams updates via onUpdate", async () => {
    const child = fakeChild();
    const updates: string[] = [];
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      {
        timeoutMs: 5000,
        onUpdate: (p: { content: Array<{ type: string; text?: string }> }) =>
          updates.push((p.content[0] as { text: string }).text),
      },
      () => child,
    );
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "wip" }] },
      }) + "\n",
    );
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      }) + "\n",
    );
    child.close(0);
    await promise;
    expect(updates).toEqual(["wip", "done"]);
  });

  it("rejects when spawn fails", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
    child.fail(new Error("ENOENT pi"));
    await expect(promise).rejects.toThrow(/Failed to spawn pi.*ENOENT/);
  });

  it("childModelPlan: pin falls back to session, inherited falls back to default", () => {
    const session = { provider: "zai", id: "glm-5.3" };
    expect(childModelPlan("antigravity/gemini-3", session)).toEqual({
      model: "antigravity/gemini-3",
      fallbackModel: "zai/glm-5.3",
    });
    expect(childModelPlan(undefined, session)).toEqual({ model: "zai/glm-5.3", fallbackModel: undefined });
    expect(childModelPlan("antigravity/gemini-3", undefined)).toEqual({
      model: "antigravity/gemini-3",
      fallbackModel: undefined,
    });
    expect(childModelPlan(undefined, undefined)).toEqual({ model: undefined, fallbackModel: undefined });
    expect(childModelPlan(undefined, { id: "glm-5.3" })).toEqual({ model: undefined, fallbackModel: undefined });
  });

  it("retries once on the fallback model when resolution fails, noting it", async () => {
    const spawns: string[][] = [];
    const failed = fakeChild();
    const ok = fakeChild();
    const kids = [failed, ok];
    const promise = runChild(
      { ...AGENT, model: "antigravity/gemini-3" },
      "task",
      "antigravity/gemini-3",
      { timeoutMs: 5000, fallbackModel: "zai/glm-5.3" },
      (_c, args) => {
        spawns.push(args);
        return kids[spawns.length - 1];
      },
    );
    failed.stderrEmit('Error: Model "antigravity/gemini-3" not found. Use --list-models to see available models.');
    failed.close(1);
    ok.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      }) + "\n",
    );
    ok.close(0);
    const r = await promise;
    expect(spawns).toHaveLength(2);
    expect(spawns[0][spawns[0].indexOf("--model") + 1]).toBe("antigravity/gemini-3");
    expect(spawns[1][spawns[1].indexOf("--model") + 1]).toBe("zai/glm-5.3");
    expect(r.text.startsWith('[model fallback: "antigravity/gemini-3" is unavailable')).toBe(true);
    expect(r.text.endsWith("done")).toBe(true);
    // the row names the model that actually ran and counts the respawn
    expect(r.stats).toMatchObject({ model: "zai/glm-5.3", attempts: 2 });
  });

  it("falls back to pi's default (no --model) when no fallbackModel is given", async () => {
    const spawns: string[][] = [];
    const failed = fakeChild();
    const ok = fakeChild();
    const kids = [failed, ok];
    const promise = runChild(AGENT, "task", "ghost/model-x", { timeoutMs: 5000 }, (_c, args) => {
      spawns.push(args);
      return kids[spawns.length - 1];
    });
    failed.stderrEmit('Error: Model "ghost/model-x" not found.');
    failed.close(1);
    ok.close(0);
    const r = await promise;
    expect(spawns).toHaveLength(2);
    expect(spawns[1]).not.toContain("--model");
    expect(r.text).toContain("pi's default model");
  });

  it("never retries a child that already did work, whatever the stderr says", async () => {
    // A child that produced assistant output may have had side effects —
    // re-running would duplicate them.
    let count = 0;
    const child = fakeChild();
    const promise = runChild(AGENT, "task", "ghost/model-x", { timeoutMs: 5000, fallbackModel: "y/z" }, () => {
      count++;
      return child;
    });
    child.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "partial work" }] },
      }) + "\n",
    );
    child.stdoutEmit(
      `${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", content: [] } })}\n`,
    );
    child.stderrEmit('Error: Model "ghost/model-x" not found.');
    child.close(1);
    expect(count).toBe(1);
    await expect(promise).rejects.toThrow(/exited with code 1/);
  });

  it("does not retry when stderr names a different model than the one requested", async () => {
    let count = 0;
    const child = fakeChild();
    const promise = runChild(AGENT, "task", "a/b", { timeoutMs: 5000, fallbackModel: "c/d" }, () => {
      count++;
      return child;
    });
    // e.g. a nested pi invocation quoting its own missing model
    child.stderrEmit('Error: Model "other/thing" not found.');
    child.close(1);
    await expect(promise).rejects.toThrow(/exited with code 1/);
    expect(count).toBe(1);
  });

  it("does not retry when the fallback equals the failed model, and surfaces the second failure", async () => {
    // fallback == effective: respawning the same model would fail identically
    let count = 0;
    const same = fakeChild();
    const p1 = runChild(AGENT, "task", "zai/glm-5.3", { timeoutMs: 5000, fallbackModel: "zai/glm-5.3" }, () => {
      count++;
      return same;
    });
    same.stderrEmit('Error: Model "zai/glm-5.3" not found.');
    same.close(1);
    await expect(p1).rejects.toThrow(/exited with code 1/);
    expect(count).toBe(1);

    // both attempts unresolvable: the second failure is the reported one
    const spawns = [fakeChild(), fakeChild()];
    let i = 0;
    const p2 = runChild(AGENT, "task", "a/b", { timeoutMs: 5000, fallbackModel: "c/d" }, () => spawns[i++]);
    spawns[0].stderrEmit('Error: Model "a/b" not found.');
    spawns[0].close(1);
    spawns[1].stderrEmit('Error: Model "c/d" not found.');
    spawns[1].close(1);
    const err = await p2.then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/Model "c\/d" not found/);
  });

  it("non-resolution failures never retry", async () => {
    let count = 0;
    const child = fakeChild();
    const promise = runChild(AGENT, "task", "zai/glm-5.3", { timeoutMs: 5000, fallbackModel: "x/y" }, () => {
      count++;
      return child;
    });
    child.stderrEmit("boom");
    child.close(2);
    await expect(promise).rejects.toThrow(/exited with code 2: boom/);
    expect(count).toBe(1);
  });

  it("a backgrounded child retries too and its completion carries the fallback note", async () => {
    const spawns: string[][] = [];
    const failed = fakeChild();
    const ok = fakeChild();
    const kids = [failed, ok];
    let completion: Promise<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      "ghost/model-x",
      {
        timeoutMs: 5000,
        fallbackModel: "zai/glm-5.3",
        adoptAfterMs: 0,
        onAdopted: (handle) => {
          completion = handle.completion;
          return "t-fallback-bg";
        },
      },
      (_c, args) => {
        spawns.push(args);
        return kids[spawns.length - 1];
      },
    );
    const adopted = await promise;
    expect("adopted" in adopted && adopted.id).toBe("t-fallback-bg");
    failed.stderrEmit('Error: Model "ghost/model-x" not found.');
    failed.close(1);
    ok.stdoutEmit(
      JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "bg done" }] },
      }) + "\n",
    );
    ok.close(0);
    const run = await completion;
    expect(spawns).toHaveLength(2);
    expect(run?.text.startsWith('[model fallback: "ghost/model-x" is unavailable')).toBe(true);
    expect(run?.text.endsWith("bg done")).toBe(true);
  });
});

describe("child trace (PI_SUBAGENT_TRACE_DIR)", () => {
  const scratch = () => mkdtempSync(join(tmpdir(), "pi-trace-"));

  it("reads the knob: unset or blank disables, anything else is the directory", () => {
    expect(resolveTraceDir({})).toBeUndefined();
    expect(resolveTraceDir({ PI_SUBAGENT_TRACE_DIR: "  " })).toBeUndefined();
    expect(resolveTraceDir({ PI_SUBAGENT_TRACE_DIR: " out/traces " })).toBe("out/traces");
  });

  it("transcribes an rpc run, and the file is complete the moment the run resolves", async () => {
    const dir = join(scratch(), "runs");
    vi.stubEnv("PI_SUBAGENT_TRACE_DIR", dir);
    try {
      const child = fakeChild();
      const promise = runChild(
        AGENT,
        "trace me",
        "yeti/qwen4-35b-a3b",
        { timeoutMs: 5000, transport: "rpc" },
        () => child,
      );
      child.stdoutEmit(`${jsonLine("done")}\n`);
      child.stdoutEmit(settledLine());
      await new Promise((r) => setImmediate(r));
      child.close(0);
      await promise;
      // Read immediately: the digest tool and the sampling tuner do exactly
      // this, and a buffered writer was still flushing when they did.
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^[0-9TZ-]+-reviewer-a1-(?:\d+|nopid)\.jsonl$/); // stamp-agent-attempt-pid
      const records = parseTrace(readFileSync(join(dir, files[0]), "utf8"));
      const kinds = records.map((r) => ("start" in r ? "start" : "stdin" in r ? "stdin" : "chunk"));
      expect(kinds[0]).toBe("start");
      expect(kinds[1]).toBe("stdin");
      expect(kinds.slice(-2)).toEqual(["chunk", "chunk"]);
      expect(records[0].start).toMatchObject({
        agent: "reviewer",
        model: "yeti/qwen4-35b-a3b",
        attempt: 1,
        task: "trace me",
      });
      expect(records[1].stdin).toEqual({ id: "prompt", type: "prompt", message: "trace me" });
      const stdout = records.flatMap((r) => (r.chunk === undefined ? [] : [r.chunk])).join("");
      expect(stdout).toBe(`${jsonLine("done")}\n${settledLine()}`);
      // A transcript holds the whole task and every tool result: owner-only.
      expect(statSync(join(dir, files[0])).mode & 0o777).toBe(0o600);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("closes the refused attempt's trace before switching to the fallback", async () => {
    const dir = scratch();
    vi.stubEnv("PI_SUBAGENT_TRACE_DIR", dir);
    try {
      const first = fakeChild();
      const backup = fakeChild();
      const kids = [first, backup];
      const promise = runChild(AGENT, "task", "yeti/missing", { timeoutMs: 5000, fallbackModel: "yeti/backup" }, () =>
        kids.shift()!,
      );
      first.stdoutEmit(refusalLine("Model not found: yeti/missing"));
      // Buffered stdout can still arrive after SIGTERM but before close.
      first.stdoutEmit("late output\n");
      first.close(null);
      backup.stdoutEmit(`${jsonLine("done on backup")}\n`);
      backup.close(0);
      await promise;
      const trace = (attempt: number) =>
        readFileSync(
          join(
            dir,
            readdirSync(dir).find((f) => f.includes(`-a${attempt}-`))!,
          ),
          "utf8",
        );
      expect(trace(1)).toContain("Model not found");
      expect(trace(1)).not.toContain("late output");
      expect(trace(2)).toContain("done on backup");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a directory it cannot create disables the trace with one warning; the run is unaffected", async () => {
    const file = join(scratch(), "file");
    writeFileSync(file, "not a directory");
    vi.stubEnv("PI_SUBAGENT_TRACE_DIR", join(file, "runs"));
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const child = fakeChild();
      const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000 }, () => child);
      child.stdoutEmit(`${jsonLine("done")}\n`);
      child.close(0);
      expect((await promise).text).toBe("done");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(/^subagent trace: disabled for "reviewer" \(/);
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("an IO error mid-run closes the trace and warns once instead of throwing into the stdout handler", () => {
    // The sink feeds off a stdout data handler: a disk that fills up mid-run
    // must cost the transcript, not the host process.
    const close = vi.fn();
    const warn = vi.fn();
    let writes = 0;
    const sink = createTraceSink(
      {
        write: () => {
          if (++writes > 1) throw new Error("ENOSPC: no space left on device");
        },
        close,
        warn,
      },
      { start: { agent: "reviewer", model: null, attempt: 1 } },
    );
    expect(() => sink.write("more output")).not.toThrow();
    sink.write("dropped");
    sink.command({ type: "steer", message: "wrap up" });
    expect(() => sink.end()).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/^subagent trace: disabled \(ENOSPC/);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("a close that fails at end() is reported, not thrown", () => {
    const warn = vi.fn();
    const sink = createTraceSink(
      {
        write: () => {},
        close: () => {
          throw new Error("EBADF: bad file descriptor");
        },
        warn,
      },
      { start: { agent: "a", model: null, attempt: 1 } },
    );
    expect(() => sink.end()).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("adoption (runChild)", () => {
  const adoptOpts = { timeoutMs: 5000, adoptAfterMs: 5 };

  it("hands the still-running child to onAdopted and resolves immediately", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      {
        ...adoptOpts,
        onAdopted: (h) => {
          handle = h;
          return "bg-1";
        },
      },
      () => child,
    );
    const run = await promise;
    expect(run).toEqual({ adopted: true, id: "bg-1" });
    expect(handle).toBeDefined();
    expect(child.killed).toBe(false); // the child keeps running
  });

  it("delivers text streamed after adoption through the completion promise", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      {
        ...adoptOpts,
        onAdopted: (h) => {
          handle = h;
          return "bg-1";
        },
      },
      () => child,
    );
    await promise;
    // The final reply arrives only after the tool result already returned.
    child.stdoutEmit(
      `${JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "late answer" }], usage: USAGE() },
      })}\n`,
    );
    child.close(0);
    const completion = await handle!.completion;
    expect(completion.text).toBe("late answer");
    expect(completion.usage).toEqual(USAGE());
  });

  it("stops streaming partials once adopted", async () => {
    const child = fakeChild();
    const updates: unknown[] = [];
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      {
        ...adoptOpts,
        onUpdate: (p: unknown) => updates.push(p),
        onAdopted: () => "bg-1",
      },
      () => child,
    );
    await promise;
    child.stdoutEmit(
      `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "after" }] } })}\n`,
    );
    child.close(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(updates).toHaveLength(0);
  });

  it("detaches the abort signal at adoption: a turn abort no longer kills the child", async () => {
    const child = fakeChild();
    const controller = new AbortController();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      {
        ...adoptOpts,
        signal: controller.signal,
        onAdopted: (h) => {
          handle = h;
          return "bg-1";
        },
      },
      () => child,
    );
    await promise;
    controller.abort(new Error("user cancelled"));
    await new Promise((r) => setTimeout(r, 10));
    expect(child.killed).toBe(false);
    child.stdoutEmit(jsonLine("kept going"));
    child.close(0);
    await expect(handle!.completion).resolves.toMatchObject({ text: "kept going" });
  });

  it("still enforces the hard timeout after adoption", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      {
        timeoutMs: 20,
        adoptAfterMs: 5,
        onAdopted: (h) => {
          handle = h;
          return "bg-1";
        },
      },
      () => child,
    );
    await promise;
    await expect(handle!.completion).rejects.toThrow(/timed out after 0s/);
    expect(child.killed).toBe(true);
  });

  it("carries usage on an adopted child's failure", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      {
        ...adoptOpts,
        onAdopted: (h) => {
          handle = h;
          return "bg-1";
        },
      },
      () => child,
    );
    await promise;
    child.stdoutEmit(
      `${JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "partial" }], usage: USAGE({ input: 700 }) },
      })}\n`,
    );
    child.stderrEmit("boom");
    child.close(2);
    const err = (await handle!.completion.catch((e: unknown) => e)) as Error & { usage?: ChildUsage };
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/exited with code 2/);
    expect(err.usage).toEqual(USAGE({ input: 700 }));
  });

  it("never adopts without onAdopted, even past the threshold", async () => {
    const child = fakeChild();
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 30, adoptAfterMs: 5 }, () => child);
    await expect(promise).rejects.toThrow(/timed out/); // hard timeout, no adoption
  });

  it("blocks to completion by default: no adoptAfterMs means never adopt, even with onAdopted", async () => {
    const child = fakeChild();
    const onAdopted = vi.fn(() => "bg-1");
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 30, onAdopted }, () => child);
    await expect(promise).rejects.toThrow(/timed out/); // the hard timeout, not adoption, ends it
    expect(onAdopted).not.toHaveBeenCalled();
  });

  it("kills the child when the signal was already aborted at registration", async () => {
    const child = fakeChild();
    const controller = new AbortController();
    controller.abort(new Error("cancelled before start"));
    const promise = runChild(AGENT, "task", undefined, { timeoutMs: 5000, signal: controller.signal }, () => child);
    await expect(promise).rejects.toThrow("cancelled before start");
    expect(child.killed).toBe(true);
  });

  it("rejects via the abort path when abort wins the race with the adopt timer", async () => {
    const child = fakeChild();
    const controller = new AbortController();
    const onAdopted = vi.fn(() => "bg-1");
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, adoptAfterMs: 5000, signal: controller.signal, onAdopted },
      () => child,
    );
    controller.abort(new Error("user cancelled"));
    await expect(promise).rejects.toThrow("user cancelled");
    expect(onAdopted).not.toHaveBeenCalled();
    expect(child.killed).toBe(true);
  });

  it("fails the call instead of hanging when onAdopted throws", async () => {
    const child = fakeChild();
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      {
        ...adoptOpts,
        onAdopted: () => {
          throw new Error("registry exploded");
        },
      },
      () => child,
    );
    await expect(promise).rejects.toThrow("registry exploded");
    expect(child.killed).toBe(true);
  });

  it("rejects the completion promise when the child errors after adoption", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      {
        ...adoptOpts,
        onAdopted: (h) => {
          handle = h;
          return "bg-1";
        },
      },
      () => child,
    );
    await promise;
    child.fail(new Error("spawn pipe broke"));
    await expect(handle!.completion).rejects.toThrow(/Failed to spawn/);
  });
});

describe("adoptSubagentTask", () => {
  it("wires completion and failure wakes through the registry", async () => {
    const sendUserMessage = vi.fn();
    const registry = createTaskRegistry({ sendUserMessage });
    const okChild = fakeChild();
    const failChild = fakeChild();

    const okPromise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, adoptAfterMs: 5, onAdopted: (h) => adoptSubagentTask(registry, "reviewer", h, undefined) },
      () => okChild,
    );
    await okPromise;
    okChild.stdoutEmit(jsonLine("all clear"));
    okChild.close(0);

    const failPromise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, adoptAfterMs: 5, onAdopted: (h) => adoptSubagentTask(registry, "reviewer", h, undefined) },
      () => failChild,
    );
    await failPromise;
    failChild.stderrEmit("boom");
    failChild.close(2);

    await new Promise((r) => setTimeout(r, 10));
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
    const okWake = sendUserMessage.mock.calls[0][0] as string;
    expect(okWake).toContain('[background] subagent "reviewer" (t-');
    expect(okWake).toContain("completed");
    expect(okWake).toContain("all clear");
    const failWake = sendUserMessage.mock.calls[1][0] as string;
    expect(failWake).toContain("failed");
    expect(failWake).toContain("exited with code 2");
  });

  it("sends no wake when the child completes after killAll", async () => {
    const sendUserMessage = vi.fn();
    const registry = createTaskRegistry({ sendUserMessage });
    const child = fakeChild();
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, adoptAfterMs: 5, onAdopted: (h) => adoptSubagentTask(registry, "reviewer", h, undefined) },
      () => child,
    );
    await promise;
    registry.killAll();
    child.stdoutEmit(jsonLine("never delivered"));
    child.close(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("includes the usage line and stashes over-cap replies", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "bg-adopt-"));
    const sendUserMessage = vi.fn();
    const registry = createTaskRegistry({ sendUserMessage });
    const child = fakeChild();
    const long = `${"r".repeat(4500)}`;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, adoptAfterMs: 5, onAdopted: (h) => adoptSubagentTask(registry, "reviewer", h, sessionDir) },
      () => child,
    );
    await promise;
    child.stdoutEmit(
      `${JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: long }], usage: USAGE() },
      })}\n`,
    );
    child.close(0);
    await new Promise((r) => setTimeout(r, 10));
    const wake = sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("105 tokens (100 in / 5 out), $0.120");
    expect(wake).toContain("full reply:");
    expect(wake).not.toContain("r".repeat(4500));
  });
});

describe("formatUsageLine / backgroundedNotice", () => {
  it("formats compact token and cost figures", () => {
    expect(formatUsageLine(USAGE())).toBe("105 tokens (100 in / 5 out), $0.120");
    expect(formatUsageLine(USAGE({ input: 12_000, output: 3_400, totalTokens: 15_400 }))).toBe(
      "15.4k tokens (12.0k in / 3.4k out), $0.120",
    );
  });

  it("tells the model what happened and how the result is received", () => {
    const notice = backgroundedNotice("reviewer", "bg-3");
    expect(notice).toContain('"reviewer"');
    expect(notice).toContain("bg-3");
    // The delivery contract: wakes steer in as the parent's next message,
    // even mid-run — so the notice says the result arrives on its own and
    // forbids sleep-polling (which can only waste time, never help).
    expect(notice).toContain("delivered to you automatically");
    expect(notice).toContain("even mid-run");
    expect(notice).toMatch(/[Nn]ever sleep or poll/);
    expect(notice).toContain("end your turn");
    // No check-in suggestions in the notice — task_remind is scoped to its own tool.
    expect(notice).not.toContain("task_remind");
  });
});

describe("registerSubagentTools with a registry", () => {
  function makePi() {
    const tools = new Map<
      string,
      {
        description?: string;
        promptGuidelines?: string[];
        execute: (
          id: string,
          params: unknown,
          signal?: AbortSignal,
          onUpdate?: unknown,
          ctx?: unknown,
        ) => Promise<unknown>;
        renderCall?: (args: never, theme: never, context?: never) => unknown;
        renderResult?: (result: never, options: never, theme: never, context?: never) => unknown;
      }
    >();
    const pi = {
      registerTool: (t: {
        name: string;
        description?: string;
        promptGuidelines?: string[];
        execute: (
          id: string,
          params: unknown,
          signal?: AbortSignal,
          onUpdate?: unknown,
          ctx?: unknown,
        ) => Promise<unknown>;
        renderCall?: (args: never, theme: never, context?: never) => unknown;
        renderResult?: (result: never, options: never, theme: never, context?: never) => unknown;
      }) => tools.set(t.name, t),
    };
    return { pi: pi as never, tools };
  }

  /** A child that stays silent until the test drives it. */
  function silentSpawn(children: FakeChild[]): SpawnFn {
    return (): ChildLike => {
      const child = fakeChild();
      children.push(child);
      return child;
    };
  }

  function ctxWithSessionDir(dir?: string) {
    return { sessionManager: { getSessionDir: () => dir } };
  }

  it("teaches the wake contract on every delivery surface", () => {
    const { pi, tools } = makePi();
    registerSubagentTools(pi, mkdtempSync(join(tmpdir(), "agents-")), silentSpawn([]), undefined, undefined);
    // Descriptions are always in context — each surface that mentions
    // backgrounding must teach that wakes arrive automatically (even
    // mid-run) and forbid sleep-polling, with a guideline reinforcing it.
    for (const name of ["subagent", "subagents"]) {
      const tool = tools.get(name)!;
      expect(tool.description).toContain("even mid-run");
      expect(tool.description).toContain("sleep or poll");
      expect((tool.promptGuidelines ?? []).join("\n")).toContain("sleep or poll");
    }
  });

  it("kills a dead request through the idle watchdog, wiring env → tool → child", async () => {
    const children: FakeChild[] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(pi, mkdtempSync(join(tmpdir(), "agents-")), silentSpawn(children), undefined, undefined);
    process.env.PI_SUBAGENT_IDLE_TIMEOUT_MS = "25";
    process.env.PI_SUBAGENT_TIMEOUT_MS = "5000";
    try {
      await expect(tools.get("subagent")!.execute("1", { task: "t" }, undefined, undefined, undefined)).rejects.toThrow(
        /stalled: no output for \d+s \(request likely dead\)/,
      );
      expect(children[0].killed).toBe(true);
    } finally {
      delete process.env.PI_SUBAGENT_IDLE_TIMEOUT_MS;
      delete process.env.PI_SUBAGENT_TIMEOUT_MS;
    }
  });

  it("surfaces a stall as a per-task ERROR section in the batch tool", async () => {
    const children: FakeChild[] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(pi, mkdtempSync(join(tmpdir(), "agents-")), silentSpawn(children), undefined, undefined);
    process.env.PI_SUBAGENT_IDLE_TIMEOUT_MS = "25";
    process.env.PI_SUBAGENT_TIMEOUT_MS = "5000";
    try {
      const result = (await tools
        .get("subagents")!
        .execute("1", { tasks: [{ task: "t" }] }, undefined, undefined, undefined)) as {
        content: Array<{ type: string; text: string }>;
      };
      const body = result.content[0].text;
      expect(body).toContain("### generic");
      expect(body).toMatch(/ERROR: .*stalled: no output for \d+s/);
      expect(children[0].killed).toBe(true);
    } finally {
      delete process.env.PI_SUBAGENT_IDLE_TIMEOUT_MS;
      delete process.env.PI_SUBAGENT_TIMEOUT_MS;
    }
  });

  it("backgrounds a background:true task immediately and wakes on completion", async () => {
    const children: FakeChild[] = [];
    const sendUserMessage = vi.fn();
    const registry = createTaskRegistry({ sendUserMessage });
    const { pi, tools } = makePi();
    registerSubagentTools(pi, mkdtempSync(join(tmpdir(), "agents-")), silentSpawn(children), undefined, registry);

    const result = (await tools
      .get("subagent")!
      .execute("1", { task: "t", background: true }, undefined, undefined, ctxWithSessionDir())) as {
      content: Array<{ type: string; text: string }>;
      details: { agent: string; backgrounded: boolean; id: string };
    };
    expect(result.details.backgrounded).toBe(true);
    expect(result.details.id).toMatch(/^t-/);
    expect(result.content[0].text).toContain(result.details.id);
    expect(result.content[0].text).toContain("even mid-run");
    expect(result.content[0].text).toMatch(/[Nn]ever sleep or poll/);
    expect(result.content[0].text).toContain("end your turn");
    expect(registry.running()).toHaveLength(1);

    children[0].stdoutEmit(jsonLine("late but worth it"));
    children[0].close(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage.mock.calls[0][0]).toContain("late but worth it");
    expect(registry.running()).toHaveLength(0);
  });

  it("returns partial results when only some batch tasks background", async () => {
    const children: FakeChild[] = [];
    const sendUserMessage = vi.fn();
    const registry = createTaskRegistry({ sendUserMessage });
    const dir = mkdtempSync(join(tmpdir(), "agents-"));
    writeFileSync(join(dir, "reviewer.md"), "---\nname: reviewer\ndescription: d\n---\nBody.");
    let call = 0;
    const spawnFn = (): ChildLike => {
      const child = fakeChild();
      children.push(child);
      const i = call++;
      if (i === 0) {
        // Fast child finishes before any adoption.
        setImmediate(() => {
          child.stdoutEmit(
            `${JSON.stringify({
              type: "message_end",
              message: { role: "assistant", content: [{ type: "text", text: "fast ok" }], usage: USAGE() },
            })}\n`,
          );
          child.close(0);
        });
      }
      return child;
    };
    const { pi, tools } = makePi();
    registerSubagentTools(pi, dir, spawnFn as unknown as SpawnFn, undefined, registry);

    const result = (await tools.get("subagents")!.execute(
      "1",
      {
        tasks: [
          { agent: "reviewer", task: "t1" },
          { agent: "reviewer", task: "t2", background: true },
        ],
      },
      undefined,
      undefined,
      ctxWithSessionDir(),
    )) as {
      content: Array<{ type: string; text: string }>;
      details: { count: number; backgrounded?: number };
      usage?: ChildUsage;
    };

    expect(result.content[0].text).toContain("### reviewer\nfast ok");
    expect(result.content[0].text).toMatch(/backgrounded as t-[0-9a-z]+/);
    // The wake contract rides in one shared footer, not per-task paragraphs.
    expect(result.content[0].text).toContain("Still running — backgrounded as");
    expect(result.content[0].text).toContain("still running — if you have nothing else to do, end your turn");
    expect(result.content[0].text).toMatch(/[Nn]ever sleep or poll/);
    expect(result.content[0].text).toContain("don't arm check-ins just to wait");
    expect(result.details).toMatchObject({ count: 2, backgrounded: 1 });
    // Only the fast child's usage rides inline; the slow one's comes in its wake.
    expect(result.usage).toEqual(USAGE());
    expect(registry.running()).toHaveLength(1);
  });

  it("renders backgrounded result rows", () => {
    const single = renderSubagentResult(
      backgroundedNotice("reviewer", "bg-1"),
      { agent: "reviewer", backgrounded: true },
      { isPartial: false, expanded: false, isError: false },
      THEME,
    );
    expect(single).toContain("backgrounded (reviewer)");

    const batch = renderSubagentResult(
      "### reviewer\nok",
      { count: 2, backgrounded: 1 },
      { isPartial: false, expanded: false, isError: false },
      THEME,
    );
    expect(batch).toContain("done (2 subagents, 1 backgrounded)");
  });
});

describe("registerSubagentsExtension (full wiring)", () => {
  interface WiredTool {
    name: string;
    execute: (id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<unknown>;
  }

  function makeFakePi() {
    const handlers = new Map<string, Array<(event?: unknown, ctx?: unknown) => void>>();
    const sendUserMessage = vi.fn();
    const notify = vi.fn();
    const setStatus = vi.fn();
    const tools = new Map<string, WiredTool>();
    const commands = new Set<string>();
    const pi = {
      registerTool: (t: WiredTool) => tools.set(t.name, t),
      registerCommand: (name: string) => commands.add(name),
      sendUserMessage,
      on: (event: string, handler: (event?: unknown, ctx?: unknown) => void) => {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    };
    const emit = (event: string, payload?: unknown, ctx?: unknown) => {
      for (const h of handlers.get(event) ?? []) h(payload, ctx);
    };
    return { pi, emit, sendUserMessage, notify, setStatus, tools, commands };
  }

  function wireBoth(order: "subagents-first" | "superbash-first" = "subagents-first") {
    const host = makeFakePi();
    const children: FakeChild[] = [];
    const spawnFn = (() => {
      const child = fakeChild();
      children.push(child);
      return child;
    }) as unknown as SpawnFn;
    const agentsDir = mkdtempSync(join(tmpdir(), "agents-"));
    if (order === "subagents-first") {
      // Mirrors pi's alphabetical extension load order (`subagents` before `superbash`).
      registerSubagentsExtension(host.pi as never, { agentsDir, spawnFn });
      registerSuperbashExtension(host.pi as never);
    } else {
      registerSuperbashExtension(host.pi as never);
      registerSubagentsExtension(host.pi as never, { agentsDir, spawnFn });
    }
    host.emit("session_start", undefined, {
      ui: { notify: host.notify, setStatus: host.setStatus },
      sessionManager: { getSessionId: () => "subagents-wire-test", getSessionDir: () => undefined },
    });
    return { ...host, children };
  }

  async function runBackgroundedTask(tools: Map<string, WiredTool>, children: FakeChild[]) {
    const result = (await tools.get("subagent")!.execute("1", { task: "t", background: true }, undefined, undefined, {
      sessionManager: { getSessionDir: () => undefined },
    })) as { details: { id: string } };
    expect(children[0].killed).toBe(false);
    return result;
  }

  it("registers only subagent tools and agent commands (superbash owns bash and task tools)", () => {
    const host = makeFakePi();
    const agentsDir = mkdtempSync(join(tmpdir(), "agents-"));
    writeFileSync(join(agentsDir, "reviewer.md"), "---\nname: reviewer\ndescription: d\n---\nReview.");
    registerSubagentsExtension(host.pi as never, { agentsDir });
    expect([...host.tools.keys()].sort()).toEqual(["subagent", "subagents"]);
    expect([...host.commands]).toEqual(["reviewer"]);
  });

  it("resolves superbash's shared registry lazily even when subagents registers first", async () => {
    publishSharedTaskRegistry(undefined as never);
    const wired = wireBoth("subagents-first");
    const started = await runBackgroundedTask(wired.tools, wired.children);
    expect(started.details.id).toMatch(/^t-/);
    expect(getSharedTaskRegistry()!.isRunning(started.details.id)).toBe(true);

    // Child settles: wake rides superbash's steered channel.
    wired.children[0].stdoutEmit(jsonLine("done"));
    wired.children[0].close(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(wired.sendUserMessage).toHaveBeenCalledTimes(1);
    const [text, options] = wired.sendUserMessage.mock.calls[0] as [string, { deliverAs?: string }];
    expect(text).toContain("[background]");
    expect(options?.deliverAs).toBe("steer");
  });

  it("picks up a freshly published registry after superbash re-registers (reload)", async () => {
    const wired = wireBoth("subagents-first");
    const firstReg = getSharedTaskRegistry();
    const secondHost = makeFakePi();
    const secondReg = registerSuperbashExtension(secondHost.pi as never);
    secondHost.emit("session_start", undefined, {
      ui: { notify: secondHost.notify, setStatus: secondHost.setStatus },
      sessionManager: { getSessionId: () => "subagents-wire-test-2", getSessionDir: () => undefined },
    });
    expect(secondReg).not.toBe(firstReg);

    const started = await runBackgroundedTask(wired.tools, wired.children);
    expect(secondReg.isRunning(started.details.id)).toBe(true);
    expect(firstReg!.isRunning(started.details.id)).toBe(false);
    secondHost.emit("session_shutdown", { reason: "quit" });
  });

  it("kills backgrounded children on superbash session replacement and explains the lost wake", async () => {
    const wired = wireBoth();
    await runBackgroundedTask(wired.tools, wired.children);

    wired.emit("session_shutdown", { reason: "fork" });
    expect(wired.children[0].killed).toBe(true);
    expect(wired.notify).toHaveBeenCalledWith(expect.stringContaining("killed 1"), "warning");
    expect(wired.notify).toHaveBeenCalledWith(expect.stringContaining("results will not arrive"), "warning");

    // The killed child's close event lands after the kill: no wake for it.
    wired.children[0].stdoutEmit(jsonLine("too late"));
    wired.children[0].close(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(wired.sendUserMessage).not.toHaveBeenCalled();
  });

  it("stays silent on quit and reload shutdowns when killing backgrounded children", async () => {
    const wired = wireBoth();
    await runBackgroundedTask(wired.tools, wired.children);

    wired.emit("session_shutdown", { reason: "quit" });
    expect(wired.children[0].killed).toBe(true);
    expect(wired.notify).not.toHaveBeenCalled();
  });

  it("fails explicitly on background: true when no task registry is loaded, without spawning", async () => {
    publishSharedTaskRegistry(undefined as never);
    const host = makeFakePi();
    const spawnFn = vi.fn();
    registerSubagentsExtension(host.pi as never, {
      agentsDir: mkdtempSync(join(tmpdir(), "agents-")),
      spawnFn: spawnFn as unknown as SpawnFn,
    });

    const single = (await host.tools.get("subagent")!.execute("1", { task: "t", background: true })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(single.isError).toBe(true);
    expect(single.content[0].text).toContain("no task registry");
    expect(single.content[0].text).toContain("superbash");

    const batch = (await host.tools
      .get("subagents")!
      .execute("2", { tasks: [{ task: "a" }, { task: "b", background: true }] })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(batch.isError).toBe(true);
    expect(batch.content[0].text).toContain("no task registry");
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("degrades blocking calls (and PI_SUBAGENT_BG_AFTER_MS) to inline when no task registry is loaded", async () => {
    publishSharedTaskRegistry(undefined as never);
    vi.stubEnv("PI_SUBAGENT_BG_AFTER_MS", "5");
    try {
      const host = makeFakePi();
      const child = fakeChild();
      registerSubagentsExtension(host.pi as never, {
        agentsDir: mkdtempSync(join(tmpdir(), "agents-")),
        spawnFn: (() => {
          setTimeout(() => {
            child.stdoutEmit(jsonLine("inline answer"));
            child.close(0);
          }, 20);
          return child;
        }) as unknown as SpawnFn,
      });

      const res = (await host.tools.get("subagent")!.execute("1", { task: "t" })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      expect(res.isError).toBeUndefined();
      expect(res.content[0].text).toBe("inline answer");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("sumUsages", () => {
  it("sums per-child run totals across a batch", () => {
    expect(sumUsages([USAGE({ input: 100, output: 40 }), USAGE({ input: 50, output: 10 })])).toEqual(
      USAGE({
        input: 150,
        output: 50,
        totalTokens: 210,
        cost: { input: 0.2, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.24 },
      }),
    );
  });

  it("skips children that reported none and returns undefined when no child did", () => {
    expect(sumUsages([USAGE(), undefined, USAGE({ input: 1 })])).toEqual(
      USAGE({
        input: 101,
        output: 10,
        totalTokens: 210,
        cost: { input: 0.2, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.24 },
      }),
    );
    expect(sumUsages([undefined, undefined])).toBeUndefined();
    expect(sumUsages([])).toBeUndefined();
  });

  it("carries optional reasoning and cacheWrite1h fields through the sum", () => {
    expect(
      sumUsages([USAGE({ reasoning: 3, cacheWrite1h: 5 }), USAGE({ reasoning: 4, cacheWrite1h: 7 })]),
    ).toMatchObject({
      reasoning: 7,
      cacheWrite1h: 12,
    });
    expect(sumUsages([USAGE({ reasoning: 3 }), USAGE()])).toMatchObject({ reasoning: 3 });
  });
});

describe("runWithLimit", () => {
  it("preserves order and bounds concurrency", async () => {
    let active = 0;
    let peak = 0;
    const jobs = [1, 2, 3, 4, 5].map((n) => async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      if (n === 3) throw new Error(`fail-${n}`);
      return n * 10;
    });
    const results = await runWithLimit(jobs, 2);
    expect(peak).toBeLessThanOrEqual(2);
    expect(
      results.map((r: PromiseSettledResult<number>) =>
        r.status === "fulfilled" ? r.value : `ERR:${(r.reason as Error).message}`,
      ),
    ).toEqual([10, 20, "ERR:fail-3", 40, 50]);
  });
});

describe("DEFAULT_AGENT_MD", () => {
  it("parses as a read-only generic agent", () => {
    const agent = agentFromText(DEFAULT_AGENT_MD, "fallback");
    expect(agent.name).toBe("generic");
    expect(agent.tools).not.toContain("write");
    expect(agent.tools).not.toContain("edit");
    expect(agent.instructions.trim().length).toBeGreaterThan(50);
  });
});

describe("resolveAgentDef", () => {
  const list: AgentDef[] = [{ name: "reviewer", description: "", instructions: "review", tools: ["read"] }];

  it("resolves a named agent", () => {
    expect(resolveAgentDef(list, { agent: "reviewer" }).name).toBe("reviewer");
  });

  it("resolves an inline definition", () => {
    const agent = resolveAgentDef(list, {
      agent_md: "---\nname: sql-auditor\nmodel: gw-a/foo\ntools: read,bash\n---\nAudit SQL.",
    });
    expect(agent.name).toBe("sql-auditor");
    expect(agent.model).toBe("gw-a/foo");
    expect(agent.tools).toEqual(["read", "bash"]);
    expect(agent.instructions).toBe("Audit SQL.");
  });

  it("falls back to the generic default when neither is given", () => {
    const agent = resolveAgentDef(list, {});
    expect(agent.name).toBe("generic");
    expect(agent.tools).not.toContain("write");
  });

  it("rejects agent and agent_md together", () => {
    expect(() => resolveAgentDef(list, { agent: "reviewer", agent_md: "---\nx" })).toThrow(/not both/);
  });

  it("throws for an unknown agent name", () => {
    expect(() => resolveAgentDef(list, { agent: "nope" })).toThrow(/not found/);
  });
});

describe("refLabel", () => {
  it("labels named, inline, and default refs", () => {
    expect(refLabel({ agent: "reviewer" })).toBe("reviewer");
    expect(refLabel({ agent_md: "---\nname: sql-auditor\n---\nbody" })).toBe("sql-auditor");
    expect(refLabel({ agent_md: "no frontmatter" })).toBe("generic");
    expect(refLabel({})).toBe("generic");
  });

  it("falls back to generic for unparseable agent_md", () => {
    expect(refLabel({ agent_md: "---\nname: [unclosed\n---\nbody" })).toBe("generic");
  });
});

describe("registerSubagentTools", () => {
  function makePi() {
    const tools = new Map<
      string,
      {
        execute: (
          id: string,
          params: unknown,
          signal?: AbortSignal,
          onUpdate?: unknown,
          ctx?: unknown,
        ) => Promise<unknown>;
        renderCall?: (args: never, theme: never, context?: never) => unknown;
        renderResult?: (result: never, options: never, theme: never, context?: never) => unknown;
      }
    >();
    const pi = {
      registerTool: (t: {
        name: string;
        execute: (
          id: string,
          params: unknown,
          signal?: AbortSignal,
          onUpdate?: unknown,
          ctx?: unknown,
        ) => Promise<unknown>;
        renderCall?: (args: never, theme: never, context?: never) => unknown;
        renderResult?: (result: never, options: never, theme: never, context?: never) => unknown;
      }) => tools.set(t.name, t),
    };
    return { pi: pi as never, tools };
  }

  function spawnReturning(lines: string[], calls: string[][]) {
    return (command: string, args: string[], _options: { stdio: string[] }): ChildLike => {
      calls.push([command, ...args]);
      const child = fakeChild();
      setImmediate(() => {
        for (const line of lines) child.stdoutEmit(line + "\n");
        child.close(0);
      });
      return child;
    };
  }

  function jsonLine(text: string): string {
    return JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
  }

  it("forwards child usage on the single subagent tool result", async () => {
    const { pi, tools } = makePi();
    registerSubagentTools(
      pi as never,
      mkdtempSync(join(tmpdir(), "agents-")),
      spawnReturning(
        [
          JSON.stringify({
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "done" }],
              usage: USAGE({ output: 40, totalTokens: 140 }),
            },
          }),
        ],
        [],
      ),
    );
    const result = (await tools.get("subagent")!.execute("1", { task: "t" })) as { usage?: ChildUsage };
    expect(result.usage).toEqual(USAGE({ output: 40, totalTokens: 140 }));
  });

  it("children inherit the parent chat's model unless the agent file pins one", async () => {
    const calls: string[][] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(
      pi as never,
      mkdtempSync(join(tmpdir(), "agents-")),
      spawnReturning([jsonLine("done")], calls),
    );
    const ctx = { model: { provider: "zai", id: "glm-5.3" } };
    await tools.get("subagent")!.execute("1", { task: "t" }, undefined, undefined, ctx);
    expect(calls[0][calls[0].indexOf("--model") + 1]).toBe("zai/glm-5.3");

    // No session model (ctx absent) and no pins: no --model flag, pi's default applies.
    calls.length = 0;
    await tools.get("subagent")!.execute("1", { task: "t" });
    expect(calls[0].includes("--model")).toBe(false);
  });

  it("omits --thinking for a model-only agent in single and batch calls", async () => {
    const calls: string[][] = [];
    const { pi, tools } = makePi();
    const dir = mkdtempSync(join(tmpdir(), "agents-"));
    const model = "yeti/qwen4-35b-a3b";
    writeFileSync(join(dir, "explore.md"), `---\nmodel: ${model}\n---\nExplore.`);
    registerSubagentTools(pi as never, dir, spawnReturning([jsonLine("done")], calls));
    const task = { agent: "explore", task: "find it" };
    await tools.get("subagent")!.execute("1", task);
    await tools.get("subagents")!.execute("2", { tasks: [task] });
    expect(calls).toHaveLength(2);
    for (const args of calls) {
      expect(args[args.indexOf("--model") + 1]).toBe(model);
      expect(args).not.toContain("--thinking");
    }
  });

  it("inherits the session model without copying its thinking level and honors per-call overrides", async () => {
    const calls: string[][] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(
      pi as never,
      mkdtempSync(join(tmpdir(), "agents-")),
      spawnReturning([jsonLine("done")], calls),
    );
    const ctx = { model: { provider: "zai", id: "glm-5.3" }, thinkingLevel: "high" };
    await tools.get("subagent")!.execute("1", { task: "t" }, undefined, undefined, ctx);
    expect(calls[0]).not.toContain("--thinking");

    calls.length = 0;
    await tools.get("subagent")!.execute("1", { task: "t", thinking: "off" }, undefined, undefined, ctx);
    expect(calls[0][calls[0].indexOf("--thinking") + 1]).toBe("off");

    calls.length = 0;
    await tools
      .get("subagents")!
      .execute("1", { tasks: [{ task: "a", thinking: "high" }, { task: "b" }] }, undefined, undefined, ctx);
    expect(calls[0][calls[0].indexOf("--thinking") + 1]).toBe("high");
    expect(calls[1]).not.toContain("--thinking");
  });

  it("rejects an unknown thinking level with a clear error", async () => {
    const calls: string[][] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(
      pi as never,
      mkdtempSync(join(tmpdir(), "agents-")),
      spawnReturning([jsonLine("done")], calls),
    );
    const result = (await tools.get("subagent")!.execute("1", { task: "t", thinking: "ultra" })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Invalid thinking "ultra"');
    expect(calls).toHaveLength(0); // never spawns on a bad level
  });

  it("batch children inherit the parent chat's model per task", async () => {
    const calls: string[][] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(
      pi as never,
      mkdtempSync(join(tmpdir(), "agents-")),
      spawnReturning([jsonLine("done")], calls),
    );
    const ctx = { model: { provider: "yeti", id: "ornith-1.5" } };
    await tools.get("subagents")!.execute("1", { tasks: [{ task: "a" }, { task: "b" }] }, undefined, undefined, ctx);
    expect(calls).toHaveLength(2);
    expect(calls[0][calls[0].indexOf("--model") + 1]).toBe("yeti/ornith-1.5");
    expect(calls[1][calls[1].indexOf("--model") + 1]).toBe("yeti/ornith-1.5");
  });

  it("omits usage when no child reported any", async () => {
    const { pi, tools } = makePi();
    registerSubagentTools(pi as never, mkdtempSync(join(tmpdir(), "agents-")), spawnReturning([jsonLine("done")], []));
    const result = (await tools.get("subagent")!.execute("1", { task: "t" })) as { usage?: ChildUsage };
    expect(result.usage).toBeUndefined();
  });

  it("aggregates usage across the batch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agents-"));
    writeFileSync(join(dir, "reviewer.md"), "---\nname: reviewer\ndescription: d\n---\nReview things.");
    const perCall: string[][] = [];
    const spawnFn = (_c: string, _a: string[], _o: unknown): ChildLike => {
      perCall.push([]);
      const child = fakeChild();
      setImmediate(() => {
        child.stdoutEmit(
          JSON.stringify({
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
              usage: USAGE({ input: 100, output: 40, totalTokens: 140 }),
            },
          }) + "\n",
        );
        child.close(0);
      });
      return child;
    };
    const { pi, tools } = makePi();
    registerSubagentTools(pi as never, dir, spawnFn as unknown as SpawnFn);
    const result = (await tools.get("subagents")!.execute("1", {
      tasks: [{ agent: "reviewer", task: "t1" }, { task: "t2" }],
    })) as { usage?: ChildUsage };
    expect(perCall.length).toBe(2);
    expect(result.usage).toEqual(
      USAGE({
        input: 200,
        output: 80,
        totalTokens: 280,
        cost: { input: 0.2, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.24 },
      }),
    );
  });

  it("credits usage from failed children in the batch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agents-"));
    writeFileSync(join(dir, "reviewer.md"), "---\nname: reviewer\ndescription: d\n---\nReview things.");
    let call = 0;
    const spawnFn = (_c: string, _a: string[], _o: unknown): ChildLike => {
      const child = fakeChild();
      setImmediate(() => {
        if (call++ === 0) {
          // First child succeeds.
          child.stdoutEmit(
            `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: USAGE({ input: 100, output: 40, totalTokens: 140 }) } })}\n`,
          );
          child.close(0);
        } else {
          // Second child burns tokens, then dies — its spend still counts.
          child.stdoutEmit(
            `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }], usage: USAGE({ input: 700, output: 30, totalTokens: 730 }) } })}\n`,
          );
          child.stderrEmit("boom\n");
          child.close(2);
        }
      });
      return child;
    };
    const { pi, tools } = makePi();
    registerSubagentTools(pi as never, dir, spawnFn as unknown as SpawnFn);
    const result = (await tools.get("subagents")!.execute("1", {
      tasks: [
        { agent: "reviewer", task: "t1" },
        { agent: "reviewer", task: "t2" },
      ],
    })) as { content: Array<{ type: string; text: string }>; usage?: ChildUsage };
    expect(result.content[0].text).toContain("ERROR:");
    expect(result.usage).toEqual(
      USAGE({
        input: 800,
        output: 70,
        totalTokens: 870,
        cost: { input: 0.2, output: 0.04, cacheRead: 0, cacheWrite: 0, total: 0.24 },
      }),
    );
  });

  it("runs a mixed batch: named, inline, and default agents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agents-"));
    writeFileSync(join(dir, "reviewer.md"), "---\nname: reviewer\ndescription: d\n---\nReview things.");
    const calls: string[][] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(pi as never, dir, spawnReturning([jsonLine("ok")], calls));

    const result = (await tools.get("subagents")!.execute("1", {
      tasks: [
        { agent: "reviewer", task: "t1" },
        { agent_md: "---\nname: inline-x\n---\nDo x.", task: "t2" },
        { task: "t3" },
      ],
    })) as { content: Array<{ type: string; text: string }> };

    expect(result.content[0].text).toContain("### reviewer\nok");
    expect(result.content[0].text).toContain("### inline-x\nok");
    expect(result.content[0].text).toContain("### generic\nok");
    expect(calls.length).toBe(3);
    // default agent must not get write/edit tools
    const defaultArgs = calls[2].join(" ");
    expect(defaultArgs).not.toContain("write");
  });

  it("single subagent tool uses the generic default and reports its name", async () => {
    const calls: string[][] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(
      pi as never,
      mkdtempSync(join(tmpdir(), "agents-")),
      spawnReturning([jsonLine("done")], calls),
    );

    const result = (await tools.get("subagent")!.execute("1", { task: "just look" })) as {
      content: Array<{ type: string; text: string }>;
      details: { agent: string };
    };
    expect(result.content[0].text).toBe("done");
    expect(result.details.agent).toBe("generic");
  });

  it("tool call rows render the agent name from the call arguments", () => {
    const dir = mkdtempSync(join(tmpdir(), "agents-"));
    writeFileSync(join(dir, "reviewer.md"), "---\nname: reviewer\ndescription: d\n---\nBody.");
    const { pi, tools } = makePi();
    registerSubagentTools(pi as never, dir);

    const single = tools.get("subagent")!.renderCall!({ agent: "reviewer", task: "t" } as never, THEME);
    expect(renderPlain(single as never)).toContain("reviewer");

    const batch = tools.get("subagents")!.renderCall!({ tasks: [{ agent: "reviewer", task: "t" }] } as never, THEME);
    expect(renderPlain(batch as never)).toContain("reviewer");
  });

  it("tool call rows tolerate partially streamed arguments", () => {
    const { pi, tools } = makePi();
    registerSubagentTools(pi as never, mkdtempSync(join(tmpdir(), "agents-")));

    const context = { lastComponent: undefined } as never;
    const single = tools.get("subagent")!.renderCall!({} as never, THEME, context);
    expect(renderPlain(single as never)).toContain("subagent ");

    const batch = tools.get("subagents")!.renderCall!({} as never, THEME, context);
    expect(renderPlain(batch as never)).toContain("subagents");
    expect(renderPlain(batch as never)).not.toContain("(0)");
  });

  it("result rows render status and summary from the tool result", async () => {
    const calls: string[][] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(
      pi as never,
      mkdtempSync(join(tmpdir(), "agents-")),
      spawnReturning([jsonLine("all clear")], calls),
    );

    const result = await tools.get("subagent")!.execute("1", { task: "t" });
    const rendered = tools.get("subagent")!.renderResult!(
      result as never,
      { isPartial: false, expanded: false } as never,
      THEME,
      { args: { task: "t" }, isError: false } as never,
    );
    expect(renderPlain(rendered as never)).toContain("done (generic)");
    expect(renderPlain(rendered as never)).toContain("all clear");
  });

  it("result rows render a running partial with the streamed tail", async () => {
    const calls: string[][] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(
      pi as never,
      mkdtempSync(join(tmpdir(), "agents-")),
      spawnReturning([jsonLine("first"), jsonLine("second")], calls),
    );

    const partials: unknown[] = [];
    const execute = tools.get("subagent")!.execute as (
      id: string,
      params: unknown,
      signal: undefined,
      onUpdate: (r: unknown) => void,
    ) => Promise<unknown>;
    await execute("1", { task: "t" }, undefined, (r) => partials.push(r));

    expect(partials.length).toBeGreaterThan(0);
    const rendered = tools.get("subagent")!.renderResult!(
      partials[partials.length - 1] as never,
      { isPartial: true, expanded: false } as never,
      THEME,
      { args: { task: "t" }, isError: false } as never,
    );
    expect(renderPlain(rendered as never)).toContain("running (generic)");
    expect(renderPlain(rendered as never)).toContain("second");
  });

  it("result rows recover the agent name from call arguments on the error path", () => {
    const { pi, tools } = makePi();
    registerSubagentTools(pi as never, mkdtempSync(join(tmpdir(), "agents-")));

    // pi clears details on thrown errors; only the call arguments remain.
    const rendered = tools.get("subagent")!.renderResult!(
      { content: [{ type: "text", text: 'Agent "ghost" not found' }], details: {} } as never,
      { isPartial: false, expanded: false } as never,
      THEME,
      { args: { agent: "ghost", task: "t" }, isError: true } as never,
    );
    expect(renderPlain(rendered as never)).toContain("failed (ghost)");
    expect(renderPlain(rendered as never)).toContain('Agent "ghost" not found');
  });

  it("batch result rows render the task count", async () => {
    const calls: string[][] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(pi as never, mkdtempSync(join(tmpdir(), "agents-")), spawnReturning([jsonLine("ok")], calls));

    const result = await tools.get("subagents")!.execute("1", { tasks: [{ task: "t1" }, { task: "t2" }] });
    const rendered = tools.get("subagents")!.renderResult!(
      result as never,
      { isPartial: false, expanded: false } as never,
      THEME,
      { args: { tasks: [{ task: "t1" }, { task: "t2" }] }, isError: false } as never,
    );
    expect(renderPlain(rendered as never)).toContain("done (2 subagents)");
  });

  it("surfaces an error section for an unknown agent without failing the batch", async () => {
    const calls: string[][] = [];
    const { pi, tools } = makePi();
    registerSubagentTools(pi as never, mkdtempSync(join(tmpdir(), "agents-")), spawnReturning([jsonLine("ok")], calls));

    const result = (await tools.get("subagents")!.execute("1", {
      tasks: [{ agent: "ghost", task: "t" }, { task: "t2" }],
    })) as { content: Array<{ type: string; text: string }> };

    expect(result.content[0].text).toContain('### ghost\nERROR: Agent "ghost" not found');
    expect(result.content[0].text).toContain("### generic\nok");
    expect(calls.length).toBe(1);
  });
});

describe("isValidCommandName", () => {
  it("accepts single-word names", () => {
    expect(isValidCommandName("code-reviewer")).toBe(true);
    expect(isValidCommandName("sme2")).toBe(true);
    expect(isValidCommandName("_private")).toBe(true);
  });

  it("rejects names with spaces or empty names", () => {
    expect(isValidCommandName("two words")).toBe(false);
    expect(isValidCommandName("")).toBe(false);
    expect(isValidCommandName("-leading")).toBe(false);
    expect(isValidCommandName("a/b")).toBe(false);
  });
});

describe("buildCommandPrompt", () => {
  it("names the agent and embeds the task", () => {
    const prompt = buildCommandPrompt("reviewer", "check the auth flow");
    expect(prompt).toContain('"reviewer"');
    expect(prompt).toContain("check the auth flow");
    expect(prompt).toContain("only sees what you send");
  });
});

describe("registerSubagentCommands", () => {
  interface Registered {
    description?: string;
    handler: (args: string, ctx: { ui: { notify: (msg: string, type?: string) => void } }) => Promise<void>;
  }

  function makePi() {
    const commands = new Map<string, Registered>();
    const sendUserMessage = vi.fn();
    const notify = vi.fn();
    const ctx = { ui: { notify } };
    const pi = {
      registerCommand: (name: string, opts: Registered) => commands.set(name, opts),
      sendUserMessage,
    };
    return { pi: pi as never, commands, sendUserMessage, notify, ctx: ctx as never };
  }

  function agentsDirWith(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "agents-"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  }

  it("registers one command per agent file, keyed by name with frontmatter description", () => {
    const dir = agentsDirWith({
      "code-reviewer.md": "---\nname: code-reviewer\ndescription: Reviews code.\n---\nBody.",
      "sme.md": "---\nname: subject-matter-expert\ndescription: Deep expertise.\n---\nBody.",
    });
    const { pi, commands } = makePi();
    registerSubagentCommands(pi, dir);

    expect([...commands.keys()].sort()).toEqual(["code-reviewer", "subject-matter-expert"]);
    expect(commands.get("code-reviewer")!.description).toBe("Reviews code.");
  });

  it("falls back to a generic description when frontmatter omits one", () => {
    const dir = agentsDirWith({ "worker.md": "---\nname: worker\n---\nBody." });
    const { pi, commands } = makePi();
    registerSubagentCommands(pi, dir);

    expect(commands.get("worker")!.description).toBe("Delegate a task to the worker subagent");
  });

  it("filename is the fallback command name", () => {
    const dir = agentsDirWith({ "lint.md": "---\ndescription: Lints.\n---\nBody." });
    const { pi, commands } = makePi();
    registerSubagentCommands(pi, dir);

    expect(commands.has("lint")).toBe(true);
  });

  it("sends a delegation user message when invoked with a task", async () => {
    const dir = agentsDirWith({
      "code-reviewer.md": "---\nname: code-reviewer\ndescription: Reviews code.\n---\nBody.",
    });
    const { pi, commands, sendUserMessage, ctx } = makePi();
    registerSubagentCommands(pi, dir);

    await commands.get("code-reviewer")!.handler("  review src/auth.ts  ", ctx);

    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    const [message, options] = sendUserMessage.mock.calls[0] as [string, { deliverAs?: string }];
    expect(message).toContain('"code-reviewer"');
    expect(message).toContain("review src/auth.ts");
    expect(options?.deliverAs).toBe("followUp");
  });

  it("notifies usage instead of sending when invoked without a task", async () => {
    const dir = agentsDirWith({
      "code-reviewer.md": "---\nname: code-reviewer\ndescription: Reviews code.\n---\nBody.",
    });
    const { pi, commands, sendUserMessage, notify, ctx } = makePi();
    registerSubagentCommands(pi, dir);

    await commands.get("code-reviewer")!.handler("   ", ctx);

    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("Usage: /code-reviewer <task>");
    expect(notify.mock.calls[0][0]).toContain("Reviews code.");
  });

  it("skips agents whose names are not valid command names", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const dir = agentsDirWith({
        "weird.md": "---\nname: two words\ndescription: d\n---\nBody.",
        "fine.md": "---\nname: fine\ndescription: d\n---\nBody.",
      });
      const { pi, commands } = makePi();
      registerSubagentCommands(pi, dir);

      expect([...commands.keys()]).toEqual(["fine"]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"two words"'));
    } finally {
      warn.mockRestore();
    }
  });

  it("skips agent names reserved by pi built-in commands", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const dir = agentsDirWith({
        "copy.md": "---\nname: copy\ndescription: A copywriter.\n---\nBody.",
        "fine.md": "---\nname: fine\ndescription: d\n---\nBody.",
      });
      const { pi, commands } = makePi();
      registerSubagentCommands(pi, dir);

      expect([...commands.keys()]).toEqual(["fine"]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("reserved"));
    } finally {
      warn.mockRestore();
    }
  });

  it("registers the first command for a duplicated agent name and skips the rest", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const first: AgentDef = { name: "reviewer", description: "first", instructions: "A", tools: [...BUILTIN_TOOLS] };
      const second: AgentDef = {
        name: "reviewer",
        description: "second",
        instructions: "B",
        tools: [...BUILTIN_TOOLS],
      };
      const { pi, commands } = makePi();
      registerCommandsForAgents(pi, [first, second]);

      expect([...commands.keys()]).toEqual(["reviewer"]);
      expect(commands.get("reviewer")!.description).toBe("first");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("duplicate"));
    } finally {
      warn.mockRestore();
    }
  });

  it("registers nothing when the agents directory is empty or missing", () => {
    const { pi, commands } = makePi();
    registerSubagentCommands(pi, mkdtempSync(join(tmpdir(), "agents-")));
    expect(commands.size).toBe(0);

    registerSubagentCommands(pi, join(tmpdir(), "does-not-exist-xyz"));
    expect(commands.size).toBe(0);
  });
});

describe("summarizeTask", () => {
  it("passes short tasks through", () => {
    expect(summarizeTask("review src/auth.ts")).toBe("review src/auth.ts");
  });

  it("collapses whitespace to one line", () => {
    expect(summarizeTask("line one\n   line two\t\ttab")).toBe("line one line two tab");
  });

  it("truncates long tasks with an ellipsis", () => {
    const out = summarizeTask("x".repeat(100));
    expect(out.length).toBe(72);
    expect(out.endsWith("...")).toBe(true);
  });
});

describe("tool call rendering", () => {
  it("subagent call shows the named agent and task summary", () => {
    const text = renderSubagentCall("code-reviewer", "review the staged changes", THEME as never);
    expect(text).toContain("subagent ");
    expect(text).toContain("code-reviewer");
    expect(text).toContain("review the staged changes");
  });

  it("subagent call truncates long tasks", () => {
    const text = renderSubagentCall("reviewer", `${"y".repeat(100)}\nmore`, THEME as never);
    expect(text.length).toBeLessThanOrEqual("subagent ".length + "reviewer".length + 3 + 72);
    expect(text).toContain("...");
  });

  it("subagents call shows the count and every agent name", () => {
    const text = renderSubagentsCall(["reviewer", "generic", "inline-x"], THEME as never);
    expect(text).toContain("subagents (3)");
    expect(text).toContain("reviewer, generic, inline-x");
  });

  it("subagents call caps the name list", () => {
    const text = renderSubagentsCall(["a", "b", "c", "d", "e"], THEME as never);
    expect(text).toContain("subagents (5)");
    expect(text).toContain("a, b, c, d, ...");
    expect(text).not.toContain(" e");
  });

  it("subagents call without names renders a bare title", () => {
    expect(renderSubagentsCall([], THEME as never)).toBe("subagents");
  });
});

describe("renderSubagentResult", () => {
  const DONE = { isPartial: false, expanded: false, isError: false };

  it("shows a running status with the streamed tail while partial", () => {
    const text = renderSubagentResult(
      "thinking...\nstill working",
      { agent: "reviewer" },
      { isPartial: true, expanded: false, isError: false },
      THEME as never,
    );
    expect(text).toContain("running (reviewer)...");
    expect(text).toContain("still working");
    expect(text).not.toContain("thinking");
  });

  it("shows a bare running status before any output arrives", () => {
    const text = renderSubagentResult(
      "",
      { agent: "reviewer" },
      { isPartial: true, expanded: false, isError: false },
      THEME as never,
    );
    expect(text).toBe("running (reviewer)...");
  });

  it("summarizes a finished single-agent result with its first line", () => {
    const text = renderSubagentResult("## Summary\nAll good", { agent: "reviewer" }, DONE, THEME as never);
    expect(text).toContain("done (reviewer)");
    expect(text).toContain("## Summary");
    expect(text).not.toContain("All good");
  });

  it("reports failures with the error's first line, without details (pi clears them)", () => {
    const text = renderSubagentResult('Agent "ghost" not found', {}, { ...DONE, isError: true }, THEME as never);
    expect(text).toContain("failed");
    expect(text).toContain('Agent "ghost" not found');
  });

  it("summarizes a batch result by count, not content", () => {
    const text = renderSubagentResult("### reviewer\nok", { count: 3 }, DONE, THEME as never);
    expect(text).toContain("done (3 subagents)");
    expect(text).not.toContain("### reviewer");
  });

  it("previews the full reply when expanded and hints at truncation", () => {
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const text = renderSubagentResult(body, { agent: "reviewer" }, { ...DONE, expanded: true }, THEME as never);
    expect(text).toContain("line 0");
    expect(text).toContain("line 14");
    expect(text).not.toContain("line 15");
    expect(text).toContain("... (5 more lines)");
  });

  it("truncates long summary lines", () => {
    const text = renderSubagentResult("x".repeat(200), { agent: "r" }, DONE, THEME as never);
    expect(text).toContain("...");
    expect(text.length).toBeLessThanOrEqual("done (r) — ".length + 100);
  });
});

describe("resolveChildCommand", () => {
  const root = mkdtempSync(join(tmpdir(), "subagent-bin-"));
  const shim = join(root, "repo", "node_modules", ".bin");
  const install = join(root, "install", "bin");
  const exe = (p: string) => {
    mkdirSync(p, { recursive: true });
    const file = join(p, "pi");
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, 0o755);
    return file;
  };
  mkdirSync(shim, { recursive: true });
  mkdirSync(install, { recursive: true });

  it("defaults to the bare 'pi' for spawn's own lookup when PATH holds no pi", () => {
    expect(resolveChildCommand({} as NodeJS.ProcessEnv)).toBe("pi");
    expect(resolveChildCommand({ PATH: join(root, "nothing-here") } as NodeJS.ProcessEnv)).toBe("pi");
  });

  it("resolves the installed pi ahead of npm's node_modules/.bin shim", () => {
    exe(shim);
    const installed = exe(install);
    // `npm run` prepends the shim dir; the devDependency copy must not win.
    expect(resolveChildCommand({ PATH: `${shim}${delimiter}${install}` } as NodeJS.ProcessEnv)).toBe(installed);
  });

  it("uses the shim when it is the only pi on PATH, and ignores relative PATH entries", () => {
    const shimmed = exe(shim);
    expect(resolveChildCommand({ PATH: `${shim}${delimiter}.` } as NodeJS.ProcessEnv)).toBe(shimmed);
  });

  it("uses PI_SUBAGENT_BIN when set", () => {
    expect(resolveChildCommand({ PATH: `${shim}${delimiter}${install}`, PI_SUBAGENT_BIN: "/custom/pi" })).toBe(
      "/custom/pi",
    );
  });

  it("treats a whitespace PI_SUBAGENT_BIN as unset", () => {
    expect(resolveChildCommand({ PI_SUBAGENT_BIN: "  " } as NodeJS.ProcessEnv)).toBe("pi");
  });
});

describe("resolveCallTimeoutMs", () => {
  const envDefault = 60 * 60_000;
  it("keeps the env default for missing, non-number, or non-positive values", () => {
    expect(resolveCallTimeoutMs(undefined, envDefault)).toBe(envDefault);
    expect(resolveCallTimeoutMs("30" as unknown, envDefault)).toBe(envDefault);
    expect(resolveCallTimeoutMs(NaN, envDefault)).toBe(envDefault);
    expect(resolveCallTimeoutMs(0, envDefault)).toBe(envDefault);
    expect(resolveCallTimeoutMs(-5, envDefault)).toBe(envDefault);
  });
  it("converts positive minutes to milliseconds", () => {
    expect(resolveCallTimeoutMs(30, envDefault)).toBe(30 * 60_000);
  });
  it("clamps to the [MIN, MAX] minute bounds", () => {
    expect(resolveCallTimeoutMs(0.1, envDefault)).toBe(MIN_CALL_TIMEOUT_MIN * 60_000);
    expect(resolveCallTimeoutMs(10_000, envDefault)).toBe(MAX_CALL_TIMEOUT_MIN * 60_000);
  });
});

describe("formatSubagentProgress", () => {
  it("reports no activity before the first response", () => {
    expect(formatSubagentProgress(newProgress(0), undefined, 0)).toBe(
      "no activity yet — waiting on the first model response",
    );
  });
  it("renders turns, tool calls, tokens, the current tool, and a snippet", () => {
    const p = newProgress(0);
    p.turns = 3;
    p.toolCalls = 14;
    p.activeTools = ["bash"];
    p.lastText = "reviewing the diff";
    const line = formatSubagentProgress(p, USAGE(), 0);
    expect(line).toContain("3 turns");
    expect(line).toContain("14 tool calls");
    expect(line).toContain("running bash");
    expect(line).toContain('last: "reviewing the diff"');
    expect(line).toContain("tok");
  });
  it("bounds the snippet and marks truncation", () => {
    const p = newProgress(0);
    p.turns = 1;
    p.lastText = "x".repeat(500);
    const line = formatSubagentProgress(p, undefined, 0);
    expect(line).toContain("…");
    expect(line.length).toBeLessThan(200);
  });
  it("reports quiet seconds once activity has paused", () => {
    const p = newProgress(0);
    p.turns = 1;
    expect(formatSubagentProgress(p, undefined, 12_000)).toContain("quiet 12s");
  });
  it("singularizes one turn and one tool call", () => {
    const p = newProgress(0);
    p.turns = 1;
    p.toolCalls = 1;
    const line = formatSubagentProgress(p, undefined, 0);
    expect(line).toContain("1 turn ·");
    expect(line).toContain("1 tool call");
    expect(line).not.toContain("1 tool calls");
  });
  it("caps the number and length of concurrent tool names", () => {
    const p = newProgress(0);
    p.turns = 1;
    p.activeTools = ["bash", "read", "edit", "grep", "find"];
    expect(formatSubagentProgress(p, undefined, 0)).toContain("running bash, read, edit +2 more");
    const long = newProgress(0);
    long.turns = 1;
    long.activeTools = ["x".repeat(100)];
    const line = formatSubagentProgress(long, undefined, 0);
    expect(line).toContain(`running ${"x".repeat(24)}`);
    expect(line).not.toContain("x".repeat(25));
  });
  it("does not mark truncation when whitespace collapses the text under the cap", () => {
    const p = newProgress(0);
    p.turns = 1;
    p.lastText = `a${" ".repeat(200)}b`;
    const line = formatSubagentProgress(p, undefined, 0);
    expect(line).toContain('last: "a b"');
    expect(line).not.toContain("…");
  });
  it("does not report quiet while a tool is running (silence there is healthy)", () => {
    const busy = newProgress(0);
    busy.turns = 1;
    busy.activeTools = ["bash"];
    expect(formatSubagentProgress(busy, undefined, 60_000)).not.toContain("quiet");
    const idle = newProgress(0);
    idle.turns = 1;
    expect(formatSubagentProgress(idle, undefined, 60_000)).toContain("quiet 60s");
  });
  it("strips double quotes from the snippet so it cannot forge the wrapper", () => {
    const p = newProgress(0);
    p.turns = 1;
    p.lastText = 'say "hi" now';
    expect(formatSubagentProgress(p, undefined, 0)).toContain("last: \"say 'hi' now\"");
  });
});

describe("attachPartial", () => {
  it("appends trimmed partial output to the error message", () => {
    const e = new Error("timed out");
    attachPartial(e, "  partial work  ");
    expect(e.message).toContain("Partial output before kill:\npartial work");
  });
  it("caps long partial output", () => {
    const e = new Error("timed out");
    attachPartial(e, "y".repeat(5000));
    expect(e.message.length).toBeLessThan(2200);
    expect(e.message).toContain("…");
  });
  it("leaves the message unchanged when there is no partial text", () => {
    const e = new Error("timed out");
    attachPartial(e, "   ");
    expect(e.message).toBe("timed out");
  });
  it("labels the text age when provided so stale narration can be discounted", () => {
    const e = new Error("timed out");
    attachPartial(e, "work", 125_000);
    expect(e.message).toContain("Partial output before kill (last assistant text, 125s before kill):\nwork");
  });
  it("uses exit wording for a nonzero-exit salvage", () => {
    const e = new Error("exited with code 1");
    attachPartial(e, "work", 5_000, "exit");
    expect(e.message).toContain("Partial output before exit (last assistant text, 5s before exit):\nwork");
  });
});

describe("subagent progress via adoption", () => {
  it("exposes a progress accessor that reflects streamed events", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, adoptAfterMs: 5, onAdopted: (h) => ((handle = h), "bg-1") },
      () => child,
    );
    await promise;
    expect(handle?.progress).toBeTypeOf("function");
    expect(handle!.progress!()).toContain("no activity yet");
    child.stdoutEmit(toolStartLine("c1") + "\n");
    child.stdoutEmit(assistantLine("working on it") + "\n");
    const line = handle!.progress!();
    expect(line).toContain("1 turn");
    expect(line).toContain("1 tool call");
    expect(line).toContain("running bash");
    expect(line).toContain('last: "working on it"');
    child.stdoutEmit(toolEndLine("c1") + "\n");
    expect(handle!.progress!()).not.toContain("running bash");
    child.close(0);
    await handle!.completion;
  });

  it("salvages partial output when the hard timeout kills an adopted child", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 40, adoptAfterMs: 5, onAdopted: (h) => ((handle = h), "bg-1") },
      () => child,
    );
    await promise;
    child.stdoutEmit(assistantLine("half-finished analysis") + "\n");
    await expect(handle!.completion).rejects.toThrow(/Partial output before kill[^\n]*\nhalf-finished analysis/);
    expect(child.killed).toBe(true);
  });

  it("salvages in-flight text from message_update when killed mid-stream", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 40, adoptAfterMs: 5, onAdopted: (h) => ((handle = h), "bg-1") },
      () => child,
    );
    await promise;
    child.stdoutEmit(
      JSON.stringify({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "streaming " },
      }) + "\n",
    );
    child.stdoutEmit(
      JSON.stringify({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial answer" },
      }) + "\n",
    );
    expect(handle!.progress!()).toContain('last: "streaming partial answer"');
    await expect(handle!.completion).rejects.toThrow(/Partial output before kill[^\n]*\nstreaming partial answer/);
  });

  it("clears stale tool names when the stdout cap discards a tool end line", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, adoptAfterMs: 5, onAdopted: (h) => ((handle = h), "bg-1") },
      () => child,
    );
    await promise;
    child.stdoutEmit(toolStartLine("c1") + "\n");
    expect(handle!.progress!()).toContain("running bash");
    child.stdoutEmit(`${"z".repeat(1024 * 1024 + 10)}\n`);
    expect(handle!.progress!()).not.toContain("running bash");
    child.close(0);
    await handle!.completion;
  });

  it("does not contaminate a new message's text after a stdout-cap discard", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, adoptAfterMs: 5, onAdopted: (h) => ((handle = h), "bg-1") },
      () => child,
    );
    await promise;
    const delta = (t: string) =>
      JSON.stringify({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: t },
      }) + "\n";
    child.stdoutEmit(delta("first message"));
    expect(handle!.progress!()).toContain('last: "first message"');
    child.stdoutEmit(`${"z".repeat(1024 * 1024 + 10)}\n`);
    child.stdoutEmit(delta("second message"));
    expect(handle!.progress!()).toContain('last: "second message"');
    expect(handle!.progress!()).not.toContain("first message");
    child.close(0);
    await handle!.completion;
  });

  it("joins separate text blocks with a newline boundary", async () => {
    const child = fakeChild();
    let handle: AdoptedHandle<ChildRun> | undefined;
    const promise = runChild(
      AGENT,
      "task",
      undefined,
      { timeoutMs: 5000, adoptAfterMs: 5, onAdopted: (h) => ((handle = h), "bg-1") },
      () => child,
    );
    await promise;
    child.stdoutEmit(
      JSON.stringify({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "alpha" },
      }) + "\n",
    );
    child.stdoutEmit(
      JSON.stringify({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "beta" },
      }) + "\n",
    );
    expect(handle!.progress!()).toContain('last: "alpha beta"');
    child.close(0);
    await handle!.completion;
  });
});
