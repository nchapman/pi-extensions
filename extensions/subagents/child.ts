/** The child runner: spawning pi as a subprocess, streaming its JSON event
 * output (text partials + usage accounting), the hard-timeout and idle
 * watchdogs, background adoption into the shared task registry, and the
 * bounded-concurrency driver for batch calls. The same event stream feeds a
 * bounded live-progress line exposed to `task` peek/check-in after adoption,
 * and a kill (timeout or stall) salvages the child's last partial text.
 * Two transports: rpc (default — the task on stdin, same events out, and a
 * `steer` channel so a child nearing its tool-call budget is told to wrap up
 * and report rather than killed and lost) and print (the task as the `-p`
 * argument, unreachable once started, and blind to a dead parent: it never
 * reads stdin, so nothing tells it the parent is gone). */

import { spawn as nodeSpawn } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import {
  type AdoptedHandle,
  type TaskRegistry,
  capResultText,
  formatSubagentWake,
  NEVER_ADOPT_MS,
} from "../../lib/superbash";
import { extractAssistantText } from "./agents";

/** The standard built-in tool set recognized and filterable by subagents. */
export const BUILTIN_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"];
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
/** Per-call hard-timeout bounds (minutes): a caller may grant a known-long job
 *  more time, but never unbounded — the idle watchdog remains the dead-request
 *  safety, and this ceiling stops a typo from letting a child run for days. */
export const MIN_CALL_TIMEOUT_MIN = 1;
export const MAX_CALL_TIMEOUT_MIN = 240;
/** Default idle watchdog: a child waiting on its LLM this long without a
 * single stdout event is a dead request, not a slow one — exported so tests
 * and docs pin the contract. Tool executions are exempt (see runChild). */
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

/** Directories npm prepends to PATH under `npm run`/`npx`. A repo that
 *  pins pi as a devDependency (for its extension types, as this one does) has
 *  that copy shadow the installed pi there, so children would silently run an
 *  older pi than the session. */
const NPM_BIN_DIR_RE = /[/\\]node_modules[/\\]\.bin[/\\]?$/;

/** The binary child agents run as: `PI_SUBAGENT_BIN` if set, otherwise the
 *  first executable `pi` on PATH outside npm's `node_modules/.bin` shims (see
 *  NPM_BIN_DIR_RE — measured: eval children ran the devDependency's 1.5.2 while
 *  the session ran 1.10.0, and 1.5.2's provider sent the `developer` role to a
 *  host that rejects it, so every judge call came back empty), then inside
 *  them, else the bare name for spawn's own lookup. Only absolute PATH entries
 *  are resolved here: a relative one would resolve differently under a child's
 *  own cwd. */
export function resolveChildCommand(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_SUBAGENT_BIN?.trim();
  if (override) return override;
  const dirs = (env.PATH ?? "").split(delimiter).filter((d) => d && isAbsolute(d));
  const ordered = [...dirs.filter((d) => !NPM_BIN_DIR_RE.test(d)), ...dirs.filter((d) => NPM_BIN_DIR_RE.test(d))];
  const names = process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi"] : ["pi"];
  for (const dir of ordered) {
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // not here — keep looking
      }
    }
  }
  return "pi";
}
const DEFAULT_CONCURRENCY = 4;
const STDERR_TAIL_MAX = 8 * 1024;
const STDOUT_BUF_MAX = 1024 * 1024;

/** In-memory definition of an agent parsed from markdown frontmatter or inline config. */
export interface AgentDef {
  name: string;
  description: string;
  instructions: string;
  tools: string[];
  /** The raw frontmatter `tools:` value, kept so tools can be re-resolved
   * when env-default extensions (PI_SUBAGENT_EXTENSIONS) fill in for a file
   * that declared none — extension tools in the allowlist would otherwise
   * have been dropped at parse time as non-builtin names. */
  toolsSpec?: unknown;
  model?: string;
  thinking?: string;
  /** Omit --thinking instead of falling back to low when no level is specified. */
  useModelDefaultThinking?: boolean;
  /** Sibling-extension names loaded into the child via `-e` despite
   * `--no-extensions` (pi honors explicit -e paths even with discovery off).
   * Empty/undefined = fully isolated child, the default: loading the
   * parent's extensions by default would bloat every child's tool surface,
   * risk recursion (subagents spawning subagents), and make runs depend on
   * whatever happens to be installed. Only agent files under the agents dir
   * set this — inline agent_md is model-authored and gets none. */
  extensions?: string[];
  /** True only for definitions parsed from agent files under the agents dir
   * — human-authored config, the only source allowed to grant extensions
   * (inline agent_md is model-authored; its grants are stripped). Gates
   * effectiveAgent's tools re-resolution, never the spawn itself. */
  trusted?: boolean;
}

/** Parse PI_SUBAGENT_TIMEOUT_MS: maximum milliseconds allowed for a child run before killing it. */
export function parseTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.PI_SUBAGENT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

/** Resolve a run's hard timeout from an optional per-call minutes value: a
 *  positive finite number wins (clamped to [MIN, MAX] minutes), anything else
 *  keeps the env/default. Pure so tests pin the clamp without timers. */
export function resolveCallTimeoutMs(minutes: unknown, envDefaultMs: number): number {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return envDefaultMs;
  const clamped = Math.min(MAX_CALL_TIMEOUT_MIN, Math.max(MIN_CALL_TIMEOUT_MIN, minutes));
  return Math.round(clamped * 60_000);
}

/** Idle watchdog for child runs: kill a child that has waited on its LLM
 * this long without a stdout event. Any numerically-zero spelling ("0",
 * "0.0", "00") disables (the sibling-knob convention); anything missing or
 * unparseable keeps the 5-minute default — a silent wait is the dead-request
 * signal, so bad input fails toward detection, not away from it. Milliseconds
 * and unclamped, deliberately matching PI_SUBAGENT_TIMEOUT_MS (the sibling
 * hard-timeout knob); the watchdog ticks at most every 100ms, so a window
 * at or below that kills on the first tick. */
export function parseIdleTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.PI_SUBAGENT_IDLE_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_IDLE_TIMEOUT_MS;
  const n = Number(raw);
  if (n === 0) return 0;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_IDLE_TIMEOUT_MS;
}

/** Resolve a run's idle window from its options: an explicit value wins
 * (0 = off), an omitted one keeps the on-by-default watchdog. Pure so tests
 * can pin both branches without racing real timers. */
export function resolveIdleTimeoutMs(options: Pick<RunChildOptions, "idleTimeoutMs">): number {
  return options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
}

/** Default cap on a single tool execution. pi's own bash tool moves a command
 *  to the background at about this mark, so a tool still in the foreground past
 *  it is a runaway, not a slow build — measured: a verifier's `find` crawling
 *  `/` for 11+ minutes pinned the whole review while the idle watchdog, which
 *  exempts tool runs, looked on. Exported so tests and docs pin the contract. */
export const DEFAULT_TOOL_TIMEOUT_MS = 10 * 60 * 1000;

/** `PI_SUBAGENT_TOOL_TIMEOUT_MS`: how long one tool execution may run before
 *  the child is written off. "0" disables (the sibling-knob convention);
 *  missing or unparseable keeps the default — a tool that never returns is
 *  the signal, so bad input fails toward detection, not away from it.
 *
 *  The default is a heuristic, not a threshold with a mechanism behind it:
 *  children run extensionless, so nothing backgrounds a long command for them
 *  (the parent's superbash does that at 5m — children never see it). A review
 *  tool is read/grep/find and finishes in seconds; a test suite can legitimately
 *  run for minutes, and killing one costs its lens after a wasted retry. 10m
 *  leaves real suites room while still bounding a runaway search; the kill is
 *  retried once, so the worst case for a true runaway is two windows. */
export function parseToolTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.PI_SUBAGENT_TOOL_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_TOOL_TIMEOUT_MS;
  const n = Number(raw);
  if (n === 0) return 0;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TOOL_TIMEOUT_MS;
}

/** Resolve a run's tool cap: an explicit option wins (0 = off), an omitted one
 *  reads the env knob, so every caller — the review pipeline, the subagent
 *  tool — gets the default without threading it through call sites. */
export function resolveToolTimeoutMs(
  options: Pick<RunChildOptions, "toolTimeoutMs">,
  env: NodeJS.ProcessEnv = process.env,
): number {
  return options.toolTimeoutMs ?? parseToolTimeoutMs(env);
}

/** Parse PI_SUBAGENT_CONCURRENCY: maximum parallel child processes executed during batch runs. */
export function parseConcurrency(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.PI_SUBAGENT_CONCURRENCY);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_CONCURRENCY;
}

/** Narrow child process interface consumed by runChild, injected in tests. */
export interface ChildLike {
  stdout: { on(event: "data", cb: (chunk: Buffer) => void): void };
  stderr: { on(event: "data", cb: (chunk: Buffer) => void): void };
  on(event: "close", cb: (code: number | null) => void): void;
  on(event: "error", cb: (error: Error) => void): void;
  kill(signal?: string): void;
  /** OS process id — what makes a whole-group kill possible; fakes omit it. */
  pid?: number;
  /** Present on the rpc transport, where stdin is the command channel. */
  stdin?: ChildStdin;
}

export interface ChildStdin {
  write(chunk: string): boolean;
  end(): unknown;
  on(event: "error", cb: (error: Error) => void): unknown;
}

/** Options accepted by a spawn: the piped stdio config — stdin ignored on
 * the print transport (tasks ride in argv), a pipe on rpc (the command
 * channel) — and an optional working directory, so a child can run somewhere
 * other than the parent's cwd (e.g. a review of another repository whose
 * finders must explore the reviewed tree). */
export interface SpawnOptions {
  stdio: ["ignore" | "pipe", "pipe", "pipe"];
  cwd?: string;
  /** Start the child as a process-group leader (POSIX), so one signal to the
   *  group reaches the tool subprocesses it spawns — see killChildTree. */
  detached?: boolean;
}

/** Function type for spawning subagent child processes. */
export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildLike;

/** Default process spawner using Node's child_process.spawn. */
export const defaultSpawn: SpawnFn = (command, args, options) =>
  nodeSpawn(command, args, options) as unknown as ChildLike;

/** Kill a child together with every process it spawned. Children run as
 *  process-group leaders (see startAttempt), so one signal to the group also
 *  reaches tool subprocesses — a killed pi would otherwise orphan a runaway
 *  `fd` or a server it started to keep running long after the run was written
 *  off, and the group still exists once the leader is gone. Falls back to the
 *  child alone where no group is left or the platform has none (and for fakes
 *  without a pid). */
export function killChildTree(child: ChildLike, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // no such group: the child and anything it spawned are already gone
    }
  }
  try {
    child.kill(signal);
  } catch {
    // already exited
  }
}

/** `PI_SUBAGENT_TRACE_DIR`: when set, every child's run is transcribed there —
 *  the raw stdout chunks runChild parses, plus each command written to stdin,
 *  each record stamped with the parent's clock. Counts say a finder made 25
 *  calls; the trace says which files it read, what it re-read, and where the
 *  wrap-up steer landed. Opt-in because it is diagnostics: a stream write per
 *  chunk is cheap, but nobody wants transcripts of every review by default. */
export function resolveTraceDir(env: NodeJS.ProcessEnv): string | undefined {
  return env.PI_SUBAGENT_TRACE_DIR?.trim() || undefined;
}

/** Per-attempt transcript sink; `end` flushes and closes. */
export interface TraceSink {
  write(chunk: string): void;
  command(command: Record<string, unknown>): void;
  end(): void;
}

/** The IO behind a trace sink: one JSON line per record, a close, and where
 *  to report that the trace gave up. Injected so the fail-open contract is
 *  testable without a disk that fails on cue. */
export interface TraceIo {
  write(line: string): void;
  close(): void;
  warn(message: string): void;
}

/** A trace sink over `io`, opened with a `start` header. Fail-open: the sink
 *  feeds off a stdout data handler, so an IO error must cost the transcript,
 *  never the host — the first failure closes the trace and warns once, and
 *  every later record (including `end`) is dropped. */
export function createTraceSink(io: TraceIo, start: Record<string, unknown>): TraceSink {
  let open = true;
  const record = (body: Record<string, unknown>) => {
    if (!open) return;
    try {
      io.write(`${JSON.stringify({ t: Date.now(), ...body })}\n`);
    } catch (error) {
      open = false;
      try {
        io.close();
      } catch {
        // already gone — nothing left to release
      }
      io.warn(`subagent trace: disabled (${error instanceof Error ? error.message : String(error)})`);
    }
  };
  record({ start });
  return {
    write: (chunk) => record({ chunk }),
    command: (command) => record({ stdin: command }),
    end: () => {
      if (!open) return;
      open = false;
      try {
        io.close();
      } catch (error) {
        io.warn(`subagent trace: close failed (${error instanceof Error ? error.message : String(error)})`);
      }
    },
  };
}

/** Open `<dir>/<time>-<agent>-a<attempt>-<pid>.jsonl` and write its header.
 *  Synchronous on purpose: a tool that reads the trace the moment the run
 *  resolves (the sampling tuner) must see every record — a buffered stream was
 *  still flushing when that read happened. Owner-only: the transcript holds
 *  the whole task and every tool result. Unusable directory or file: undefined
 *  with one warning, so diagnostics never fail a run. */
function openTrace(
  dir: string | undefined,
  agent: string,
  model: string | undefined,
  attempt: number,
  task: string,
  pid: number | undefined,
): TraceSink | undefined {
  if (!dir) return undefined;
  try {
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = join(dir, `${stamp}-${agent.replace(/[^A-Za-z0-9._-]+/g, "_")}-a${attempt}-${pid ?? "nopid"}.jsonl`);
    const fd = openSync(file, "a", 0o600);
    return createTraceSink(
      { write: (line) => writeSync(fd, line), close: () => closeSync(fd), warn: (message) => console.error(message) },
      { agent, model: model ?? null, attempt, pid: pid ?? null, task },
    );
  } catch (error) {
    console.error(
      `subagent trace: disabled for "${agent}" (${error instanceof Error ? error.message : String(error)})`,
    );
    return undefined;
  }
}

/** pi's model-resolution failure on stderr — the child exits before any
 * inference, which is what makes runChild's fallback retry free. */
const MODEL_NOT_FOUND_RE = /Model ".*" not found/;

/** Escape regex metacharacters in a model id (ids contain `/` and dots) so
 * the retry test can anchor to the exact requested model. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Options passed to runChild configuring deadlines, watchers, adoption, and event streaming. */
export interface RunChildOptions {
  timeoutMs?: number;
  /** Kill the child when it has waited on its LLM this long without a stdout
   * event — on by default (DEFAULT_IDLE_TIMEOUT_MS, 5 minutes); 0 disables.
   * Stdout events (stream deltas, tool calls, tool results, retries) are the
   * child's heartbeat, but only while it is *between* tool executions: a
   * tool run in progress suspends the watchdog, because a long build or test
   * emits nothing while it works — toolTimeoutMs bounds that wait instead.
   * What the window judges is the LLM wait itself: a dead request (dropped
   * connection, wedged provider stream) hangs silently until killed. */
  idleTimeoutMs?: number;
  /** Kill the child once a single tool execution has run this long — the
   *  backstop for a runaway search or a command that never exits, which the
   *  idle watchdog deliberately exempts. The error is retryable like a stall
   *  (see isStuckToolError): a second attempt usually picks another route.
   *  Omitted reads PI_SUBAGENT_TOOL_TIMEOUT_MS (default 10 minutes); 0 = off. */
  toolTimeoutMs?: number;
  /** Kill the child once it has started more than this many tool calls — the
   * budget backstop for an agent that explores without converging (measured:
   * a review finder spent 20 minutes walking the host package's dist tree and
   * never reported; its output only ever arrives at the end, so there was
   * nothing to salvage). The error carries `toolCallCap` (see isToolCapError)
   * and is not a stall: a retry would repeat the walk. 0/undefined disables. */
  maxToolCalls?: number;
  /** Transport for the task. "rpc" (default): the task is a JSON `prompt`
   *  command on stdin and events/responses return on stdout; no argv limit,
   *  and the parent can steer the running child (`wrapUpAt`). It is the
   *  default for a reason that outranks both: the child reads stdin, so when
   *  the parent dies — killed, crashed, OOM — the pipe closes and pi aborts,
   *  taking its running tools with it (measured: a hard-killed parent's child
   *  and its `sleep` were gone within 2s). "print": the task is the `-p`
   *  prompt argument — one argv string under Linux's 128KB per-argument
   *  limit, no way to reach the child once it has started, and no way for the
   *  child to notice a dead parent; it runs on to completion with nobody
   *  consuming the result. Same exit path either way: `agent_settled` closes
   *  stdin, pi exits, the close handler finishes. */
  transport?: "print" | "rpc";
  /** Tool-call count at which to steer the child to stop exploring and report
   *  what it has, instead of losing everything to the `maxToolCalls` kill.
   *  Sent once, as a user message at the next turn boundary (pi's `steer`);
   *  `maxToolCalls` stays as the fail-safe behind it. Implies the rpc
   *  transport. 0/undefined disables. */
  wrapUpAt?: number;
  /** The steering text. Default: a general stop-and-report instruction; a
   *  caller with an output contract (a JSON array of findings or verdicts)
   *  restates it so the child emits the contract rather than an apology. */
  wrapUpMessage?: string;
  /** Turn budget — the latency counterpart of `wrapUpAt`. A child still
   *  calling tools in its Nth turn is steered (the same single message), so its
   *  answer lands by turn N+1. Turns are the wall-clock unit — each is a full
   *  generation — so this is what bounds a child's latency; a turn that calls
   *  no tools already ends the run on its own. Implies the rpc transport.
   *  0/undefined disables. */
  wrapUpTurns?: number;
  /** Kill the child once it is still calling tools in a turn past this many
   *  turns — the fail-safe behind `wrapUpTurns`, and not a stall (a retry
   *  would repeat the walk). 0/undefined disables. */
  maxTurns?: number;
  onUpdate?: (partial: AgentToolResult) => void;
  signal?: AbortSignal;
  /** Thinking level for the child (off…max). Resolved by the caller from
   * call param > agent definition > parent session; kept here rather than a
   * positional so runChild's signature stays stable. */
  thinking?: string;
  /** Soft threshold in ms: hand the still-running child to onAdopted instead of waiting.
   * Undefined (default) blocks to completion — the anti-churn default; only
   * background: true or PI_SUBAGENT_BG_AFTER_MS opts into adoption. */
  adoptAfterMs?: number;
  onAdopted?: OnAdopted;
  /** Working directory for the child process (default: this process's cwd).
   * Reviews of another directory run their finders in the reviewed repo so
   * relative paths in the diff resolve there. */
  cwd?: string;
  /** Model to retry on when the child cannot resolve the effective model —
   * the failure is instant and token-free (pi exits before any inference).
   * Undefined retries on pi's default model (no --model flag). At most one
   * retry, and only when the fallback differs from the failed model; the
   * result text is prefixed with a note naming the model that actually ran.
   * Failures past resolution (provider down mid-run, auth, quota) are not
   * retried — they surface as errors. See childModelPlan. */
  fallbackModel?: string;
}

/** What runChild hands to onAdopted when the soft threshold fires: the child's eventual outcome, plus a kill switch. Returns the task id embedded in the adoption marker. */
export type OnAdopted = (handle: AdoptedHandle<ChildRun>) => string;

/** runChild's result: the child's outcome, or a marker carrying the background task id. */
export type ChildOutcome = ChildRun | { adopted: true; id: string };

/** True when the error is an idle-watchdog kill — the transient "request died
 * silently" failure that callers may worth retrying, unlike other errors. */
export function isStalledError(reason: unknown): boolean {
  return reason instanceof Error && (reason as Error & { stalled?: boolean }).stalled === true;
}

/** True when the error is a stuck-tool kill — one tool execution ran past
 *  toolTimeoutMs. Retryable like a stall: the first attempt rarely repeats the
 *  same runaway route, so a second one is cheaper than a lens lost. */
export function isStuckToolError(reason: unknown): boolean {
  return reason instanceof Error && (reason as Error & { stuckTool?: boolean }).stuckTool === true;
}

/** True when the error is a tool-call-budget kill — the child kept calling
 * tools past its cap without finishing. Not transient: callers must not retry
 * it the way they retry a stall. */
export function isToolCapError(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false;
  const e = reason as Error & { toolCallCap?: boolean; turnCap?: boolean };
  return e.toolCallCap === true || e.turnCap === true;
}

/**
 * Children run on the agent definition's model when it pins one, else inherit
 * the parent chat's. Without inheritance a child falls back to pi's global
 * default — a different (and possibly metered) model than the conversation
 * that asked for the work. Deliberately not a per-call param: the caller has
 * no model catalogue in context and would be guessing at provider ids; model
 * choice belongs to the human-authored agent file (or the session), while
 * thinking — a closed, enumerable set — is the dial agents can reason about.
 */
export function resolveChildModel(
  agentModel: string | undefined,
  sessionModel: { provider?: string; id?: string } | null | undefined,
): string | undefined {
  if (agentModel) return agentModel;
  const provider = sessionModel?.provider;
  const id = sessionModel?.id;
  return typeof provider === "string" && typeof id === "string" ? `${provider}/${id}` : undefined;
}

/** The model plan for a child run: the effective model (agent pin, else the
 * session's) and what to fall back to if it fails to resolve in the child.
 * A pinned model falls back to the session's — the parent is running on it,
 * so it resolves; a session-inherited model falls back to pi's default
 * (fallbackModel undefined → runChild omits --model), because retrying the
 * same string would fail identically. */
export function childModelPlan(
  agentModel: string | undefined,
  sessionModel: { provider?: string; id?: string } | null | undefined,
): { model: string | undefined; fallbackModel: string | undefined } {
  const model = resolveChildModel(agentModel, sessionModel);
  const session = resolveChildModel(undefined, sessionModel);
  return { model, fallbackModel: model !== session ? session : undefined };
}

/** pi's closed set of thinking levels (pi --help). Exported so tests and
 * agent-file authors can pin the contract. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Check whether a given thinking string matches one of the recognized pi thinking levels. */
export function isValidThinkingLevel(level: string): boolean {
  return (THINKING_LEVELS as readonly string[]).includes(level);
}

/** Default thinking for delegated runs: focused subagent tasks rarely need
 * more than low, and a floor beats both copying a parent that happens to be
 * on high (every child slow) and leaving pi's per-model default (often off).
 * Raise it per call or in the agent file when the work is hard. */
export const DEFAULT_SUBAGENT_THINKING = "low";

/** Explicit levels win. An agent can opt out of the low fallback so pi
 * receives no --thinking flag, just as it does for unpinned review runs. */
export function resolveChildThinking(
  param: string | undefined,
  agentThinking: string | undefined,
  useModelDefaultThinking = false,
): string | undefined {
  return param ?? agentThinking ?? (useModelDefaultThinking ? undefined : DEFAULT_SUBAGENT_THINKING);
}

/** Extension names are directory names of sibling extensions — one word of
 * letters/digits/hyphens/underscores. Anything else (dots, slashes, absolute
 * paths) is rejected so a frontmatter typo can never walk the filesystem. */
export const EXTENSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Parse PI_SUBAGENT_EXTENSIONS: comma/space-separated extension entries
 * applied to agents that declare none of their own — one knob to give every
 * subagent a capability (e.g. gateway providers) without editing each agent
 * file. Entries are sibling-extension names (resolved against this
 * package's extensions/ root, same as frontmatter), `npm:<package>`
 * shorthands (pi's npm extension root, same spelling `pi list` shows), or
 * absolute/`~`-relative paths to a third-party extension entry — paths are
 * env-only (human-authored config, arbitrary code is the author's call);
 * names and npm shorthands are validated shapes and allowed in frontmatter
 * too. Invalid-shaped entries are dropped, never thrown (knob convention). */
export function parseExtensionsEnv(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PI_SUBAGENT_EXTENSIONS;
  if (typeof raw !== "string" || !raw.trim()) return [];
  return [
    ...new Set(
      raw
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter((s) => EXTENSION_NAME_RE.test(s) || isNpmEntry(s) || isPathEntry(s)),
    ),
  ];
}

/** An entry is path-shaped when it is absolute or `~`-relative — resolved
 * from the filesystem instead of the sibling root. Cwd-relative forms
 * (./x, ../x) are deliberately not path entries: the parent's cwd varies
 * per session, so they would resolve differently on every spawn. */
function isPathEntry(entry: string): boolean {
  return entry.startsWith("/") || entry.startsWith("~");
}

/** An `npm:<package>` entry uses the same shorthand `pi list` shows for
 * npm-installed extensions: the package directory under
 * ~/.pi/agent/npm/node_modules. The name part is regex-validated (optional
 * @scope, no `..`/absolute shapes), so unlike path entries an npm entry can
 * only ever reach the fixed npm root — safe for frontmatter too. */
const NPM_ENTRY_RE = /^npm:@?[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/;

export function isNpmEntry(entry: string): boolean {
  return NPM_ENTRY_RE.test(entry);
}

/** Resolve a directory to its extension entry file: package.json `main`
 * first (the package's own declaration), then the conventional layouts
 * (index.ts / index.js, then src/… — pi npm packages like pi-antigravity
 * ship TypeScript sources with `main: ./src/index.ts`). */
function resolveDirEntry(
  dir: string,
  exists: (p: string) => boolean,
  readFile: (p: string) => string | undefined,
): string | undefined {
  const candidates: string[] = [];
  const pkg = readFile(join(dir, "package.json"));
  if (pkg) {
    try {
      const main = (JSON.parse(pkg) as { main?: unknown }).main;
      if (typeof main === "string" && main) candidates.push(join(dir, main));
    } catch {
      // unparseable package.json — fall through to the conventions
    }
  }
  candidates.push(
    join(dir, "index.ts"),
    join(dir, "index.js"),
    join(dir, "src", "index.ts"),
    join(dir, "src", "index.js"),
  );
  return candidates.find(exists);
}

/** Resolve a path entry to an extension entry file: a file is used as-is;
 * a directory resolves via package.json main or convention (see
 * resolveDirEntry). ~ expands to the home dir. Undefined when nothing
 * exists. */
function resolvePathEntry(
  entry: string,
  exists: (p: string) => boolean,
  readFile: (p: string) => string | undefined,
): string | undefined {
  const base = entry.startsWith("~") ? join(homedir(), entry.slice(1)) : entry;
  return /\.(ts|js|mjs|cjs)$/.test(base) ? (exists(base) ? base : undefined) : resolveDirEntry(base, exists, readFile);
}

/** The extensions an agent's children load: the agent file's list wins, else
 * the env default; empty means fully isolated (the default). */
export function resolveChildExtensions(agent: Pick<AgentDef, "extensions">, env: NodeJS.ProcessEnv): string[] {
  return agent.extensions?.length ? agent.extensions : parseExtensionsEnv(env);
}

/** pi's npm extension root — where `pi install npm:<package>` materializes
 * packages (the same paths `pi list` shows). Lazily derived from the home
 * dir; overridable in resolveExtensionArgs for tests. */
function defaultNpmRoot(): string {
  return join(homedir(), ".pi/agent/npm/node_modules");
}

/** The package's `extensions/` directory (this module's parent), where
 * sibling extension directories live. import.meta.url can be unavailable
 * under some loaders — fall back to a best-effort cwd-relative path and let
 * the per-name existence check skip cleanly (same cut as recall's worker
 * path). Evaluated lazily so mocking fs in tests never touches this. */
function defaultExtensionsRoot(): string {
  try {
    return fileURLToPath(new URL("../", import.meta.url));
  } catch {
    return join(process.cwd(), "extensions");
  }
}

/** Build the `-e <path>` argv pairs for an agent's extensions. Plain names
 * resolve against the package's extensions/ root and must exist as
 * `<name>/index.ts`; `npm:<package>` entries resolve under
 * ~/.pi/agent/npm/node_modules (package.json main or conventional entry);
 * path entries (absolute or `~`-relative) resolve to a file or directory
 * entry. Invalid or missing entries warn and skip so one typo can't kill
 * the child — the run degrades to isolation, not to a crash. */
export function resolveExtensionArgs(
  names: readonly string[],
  opts: {
    root?: string;
    npmRoot?: string;
    exists?: (path: string) => boolean;
    readFile?: (path: string) => string | undefined;
  } = {},
): string[] {
  const root = opts.root ?? defaultExtensionsRoot();
  const npmRoot = opts.npmRoot ?? defaultNpmRoot();
  const exists = opts.exists ?? ((p: string) => existsSync(p));
  const readFile =
    opts.readFile ??
    ((p: string) => {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return undefined;
      }
    });
  const args: string[] = [];
  for (const name of [...new Set(names)]) {
    if (isNpmEntry(name)) {
      const dir = join(npmRoot, name.slice("npm:".length));
      const entry = resolveDirEntry(dir, exists, readFile);
      if (!entry) {
        console.warn(`subagents: skipping extension "${name}": no entry file under ${dir}`);
        continue;
      }
      args.push("-e", entry);
      continue;
    }
    if (isPathEntry(name)) {
      const entry = resolvePathEntry(name, exists, readFile);
      if (!entry) {
        console.warn(`subagents: skipping extension "${name}": no entry file found`);
        continue;
      }
      args.push("-e", entry);
      continue;
    }
    if (!EXTENSION_NAME_RE.test(name)) {
      console.warn(`subagents: skipping extension "${name}": not a plain extension directory name`);
      continue;
    }
    const entry = join(root, name, "index.ts");
    if (!exists(entry)) {
      console.warn(`subagents: skipping extension "${name}": no ${entry}`);
      continue;
    }
    args.push("-e", entry);
  }
  return args;
}

/** Construct CLI argv array for launching a pi subprocess in print/json mode
 * with isolated configuration. `extensionArgs` are pre-resolved `-e <path>`
 * pairs (see resolveExtensionArgs); they load named extensions despite
 * `--no-extensions` — pi honors explicit paths even with discovery off —
 * while every other isolation flag stays. `--tools` is always emitted with
 * the agent's explicit allowlist: omitting it would hand the child pi's
 * settings-dependent default tool selection (neither the builtin set nor
 * necessarily smaller), and the allowlist doubles as the MCP filter.
 * `--no-mcp` keeps children off MCP servers in every mode. Pure over its
 * inputs — no filesystem. */
/** Flags shared by both transports — everything except how the task arrives. */
function childArgs(
  agent: AgentDef,
  model: string | undefined,
  thinking: string | undefined,
  extensionArgs: readonly string[],
): string[] {
  const args = [
    "--no-session",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    ...extensionArgs,
    "--no-prompt-templates",
    "--no-context-files",
    "--system-prompt",
    agent.instructions,
    "--tools",
    agent.tools.join(","),
  ];
  // The model is the caller's fully-resolved choice, passed through
  // verbatim: undefined means pi's default (no flag) — the fallback retry
  // depends on that meaning "omit", never "re-pin the agent's model".
  if (model) args.push("--model", model);
  const effectiveThinking = thinking ?? agent.thinking;
  if (effectiveThinking) args.push("--thinking", effectiveThinking);
  return args;
}

export function buildChildArgs(
  agent: AgentDef,
  task: string,
  model?: string,
  thinking?: string,
  extensionArgs: readonly string[] = [],
): string[] {
  return ["-p", "--mode", "json", ...childArgs(agent, model, thinking, extensionArgs), "--", task];
}

/** rpc transport: no `-p` and no task argument — the prompt command travels
 *  on stdin, which is what lifts the argv size limit. */
export function buildRpcChildArgs(
  agent: AgentDef,
  model?: string,
  thinking?: string,
  extensionArgs: readonly string[] = [],
): string[] {
  return ["--mode", "rpc", ...childArgs(agent, model, thinking, extensionArgs)];
}

/** Steering text when the caller gives none. */
export const DEFAULT_WRAP_UP_MESSAGE =
  "Tool-call budget reached. Stop exploring now and do not call any more tools. Write your final answer immediately with what you have established so far.";

/** rpc prompt refusals that mean the model id did not resolve — the
 *  counterpart of MODEL_NOT_FOUND_RE for the structured error path. */
const MODEL_NOT_FOUND_RPC_RE = /^Model ("[^"]*" )?not found/i;

/** How long pi gets to exit after `agent_settled` closed its stdin before it
 *  is signaled. Shutdown is normally instant (measured 0.1s); the grace is for
 *  a provider stream that has not unwound. */
const RPC_SHUTDOWN_GRACE_MS = 5_000;

/** What a child actually did, as opposed to what it reported: the model that
 *  ran (carrying any `:thinking` suffix it was given), the shape of its agent
 *  loop, how long it took, whether it retried. Attached to every ChildRun and
 *  to every rejection — a capped or stalled child is as accountable as a
 *  finished one — so callers can print per-child lines and persist them. The
 *  thinking signal is `thinkingChars`, counted from the stream: the yeti
 *  gateway reports no reasoning split in usage (`usage.reasoning` reads 0
 *  whether or not the model thought), while thinking blocks ride on every
 *  turn_end of a thinking run and on none of a thinking-off run. */
export interface ChildStats {
  /** Model id the last attempt ran on; "pi default" when none was passed. */
  model: string;
  /** Explicit `--thinking` level given to the child, when one was. */
  thinking?: string;
  /** Characters of thinking blocks the child emitted, summed over turn_end
   *  events. Zero from a model that can think means thinking was off — the
   *  configuration behind the Dec 13 review slowdown. */
  thinkingChars: number;
  /** Tool-call count at which the child was steered to wrap up, when it was. */
  wrappedUpAt?: number;
  /** Turn at which the child was steered to wrap up, when it was. */
  wrappedUpTurns?: number;
  /** Attempts within this run: 1, plus one for a model-resolution fallback
   *  retry (runChild) and one for a stall retry (withStallRetry). */
  attempts: number;
  durationMs: number;
  turns: number;
  toolCalls: number;
}

/** What runChild resolves with: the child's final text plus its cumulative usage, when reported. */
export interface ChildRun {
  text: string;
  /** The provider error from the child's last assistant message, present only
   *  when the child produced no text: pi exits 0 after a failed request, so
   *  without this a text-less child is indistinguishable from a silent one. */
  error?: string;
  /** The child produced no assistant text at all — `text` is a placeholder.
   *  A caller that would read that text as an answer (a finder's "no findings")
   *  must treat the run as failed; `error` names the cause when the provider
   *  gave one. */
  noText?: true;
  usage?: ChildUsage;
  stats: ChildStats;
}

/** Required fields of pi-ai's Usage, as it appears on JSON-mode assistant messages. */
export interface ChildUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  /** Subset of output, reported by providers that expose a reasoning breakdown. */
  reasoning?: number;
  /** Subset of cacheWrite with 1h retention (Anthropic). */
  cacheWrite1h?: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

function looksLikeUsage(u: unknown): u is ChildUsage {
  if (typeof u !== "object" || u === null) return false;
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  const optNum = (v: unknown) => v === undefined || num(v);
  const { cost } = u as { cost?: unknown };
  if (typeof cost !== "object" || cost === null) return false;
  const c = cost as ChildUsage["cost"];
  return (
    num((u as ChildUsage).input) &&
    num((u as ChildUsage).output) &&
    num((u as ChildUsage).cacheRead) &&
    num((u as ChildUsage).cacheWrite) &&
    num((u as ChildUsage).totalTokens) &&
    optNum((u as ChildUsage).reasoning) &&
    optNum((u as ChildUsage).cacheWrite1h) &&
    num(c.input) &&
    num(c.output) &&
    num(c.cacheRead) &&
    num(c.cacheWrite) &&
    num(c.total)
  );
}

/** Sum two usage records; optional fields carry through when either side reports them. */
function addUsage(a: ChildUsage, b: ChildUsage): ChildUsage {
  const opt = (x: number | undefined, y: number | undefined) => (x === undefined ? y : y === undefined ? x : x + y);
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    reasoning: opt(a.reasoning, b.reasoning),
    cacheWrite1h: opt(a.cacheWrite1h, b.cacheWrite1h),
    cost: {
      input: a.cost.input + b.cost.input,
      output: a.cost.output + b.cost.output,
      cacheRead: a.cost.cacheRead + b.cost.cacheRead,
      cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
      total: a.cost.total + b.cost.total,
    },
  };
}

/** Sum per-child run totals so batch results keep session cost accounting accurate; undefined when no child reported any. */
export function sumUsages(list: Array<ChildUsage | undefined>): ChildUsage | undefined {
  const valid = list.filter((u): u is ChildUsage => u !== undefined);
  return valid.length ? valid.reduce(addUsage) : undefined;
}

/** One-line usage for wake headers: "105 tokens (100 in / 5 out), $0.120". */
export function formatUsageLine(u: ChildUsage): string {
  const k = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`);
  return `${k(u.totalTokens)} tokens (${k(u.input)} in / ${k(u.output)} out), $${u.cost.total.toFixed(3)}`;
}

/** Rolling activity snapshot a running subagent reports on `task` peek and
 *  check-in wakes. Built from the child's JSON event stream (the same events
 *  that drive the idle watchdog), so progress costs no extra channel. Bounded
 *  by construction: counts plus one short text snippet, never the full reply. */
export interface SubagentProgress {
  turns: number;
  toolCalls: number;
  /** Thinking-block characters seen on turn_end events — the stream's own
   *  evidence that the model is thinking, where usage carries none. */
  thinkingChars: number;
  activeTools: string[];
  lastText: string;
  lastActivityAt: number;
  /** When lastText last changed, so salvage can label how stale it is. */
  lastTextAt: number;
}

export function newProgress(now: number): SubagentProgress {
  return {
    turns: 0,
    toolCalls: 0,
    thinkingChars: 0,
    activeTools: [],
    lastText: "",
    lastActivityAt: now,
    lastTextAt: now,
  };
}

const PROGRESS_SNIPPET_MAX = 120;
/** Per-block accumulation cap: consumers read only a 120-char snippet and a
 *  2000-char salvage head, so keeping the head bounds memory and the per-delta
 *  re-join cost (a long streamed message would otherwise be O(n²)). */
const PROGRESS_BLOCK_CAP = 8192;

/** One bounded progress line for peek/check-in wakes. Pure so tests pin the
 *  rendering. `now` is injectable for deterministic idle reporting. */
export function formatSubagentProgress(p: SubagentProgress, usage?: ChildUsage, now: number = Date.now()): string {
  if (p.turns === 0 && p.toolCalls === 0 && !p.lastText) {
    return "no activity yet — waiting on the first model response";
  }
  const parts = [
    `${p.turns} turn${p.turns === 1 ? "" : "s"}`,
    `${p.toolCalls} tool call${p.toolCalls === 1 ? "" : "s"}`,
  ];
  if (usage) {
    const t = usage.totalTokens;
    parts.push(`${t < 1000 ? t : `${(t / 1000).toFixed(1)}k`} tok`);
  }
  if (p.activeTools.length) {
    // Bounded like the snippet: a child can open many parallel tools (or emit
    // a huge name), and this line rides in wakes/peeks — cap count and length.
    const names = p.activeTools.map((n) => n.slice(0, 24));
    const shown = names.slice(0, 3).join(", ");
    parts.push(`running ${shown}${names.length > 3 ? ` +${names.length - 3} more` : ""}`);
  }
  const quietSec = Math.max(0, Math.round((now - p.lastActivityAt) / 1000));
  // Silence while a tool runs is healthy work, not dead air — reporting "quiet"
  // there is the escalation signal that has killed healthy runs before.
  if (quietSec >= 5 && p.activeTools.length === 0) parts.push(`quiet ${quietSec}s`);
  const flat = p.lastText.replace(/\s+/g, " ").trim();
  const snippet = flat.slice(0, PROGRESS_SNIPPET_MAX).replace(/"/g, "'");
  if (snippet) parts.push(`last: "${snippet}${flat.length > PROGRESS_SNIPPET_MAX ? "…" : ""}"`);
  return parts.join(" · ");
}

const PARTIAL_SALVAGE_MAX = 2000;

/** Append the child's last partial text to a kill error so a timed-out or
 *  stalled run hands back the work it had instead of nothing. `ageMs` (how long
 *  before the kill the text was produced) labels staleness so the parent can
 *  discount old narration. Mutates the error message (the wake and the blocking
 *  error both surface it). */
export function attachPartial(
  error: Error,
  lastText: string,
  ageMs?: number,
  eventWord: "kill" | "exit" = "kill",
): void {
  const partial = lastText.trim();
  if (!partial) return;
  const capped = partial.length > PARTIAL_SALVAGE_MAX ? `${partial.slice(0, PARTIAL_SALVAGE_MAX)}…` : partial;
  const age =
    ageMs !== undefined ? ` (last assistant text, ${Math.max(0, Math.round(ageMs / 1000))}s before ${eventWord})` : "";
  error.message += `\n\nPartial output before ${eventWord}${age}:\n${capped}`;
}

/** The tool result when a child moves to the background: what happened, and
 * how the result is received. Wakes steer in — delivered as the parent's next
 * message at a turn boundary, even mid-run — so the notice says the result
 * arrives on its own and that sleep-polling is pure waste (the wake would
 * land when the sleep returns; the sleep just burns its whole duration). */
export function backgroundedNotice(agentName: string, id: string): string {
  return `Subagent "${agentName}" is still running — moved to the background (${id}). When it completes, its result is delivered to you automatically as your next message — even mid-run. If you have nothing else to do, end your turn: the wake re-engages you. Never sleep or poll to wait, and don't arm a check-in just to wait — the result arrives on its own. Peek with task ${id}; stop it with task_kill ${id} if the result is no longer wanted. The hard timeout still applies.`;
}

/** Adopt a still-running child into the registry and wire its wake. Returns the task id. */
export function adoptSubagentTask(
  registry: TaskRegistry,
  agentName: string,
  handle: AdoptedHandle<ChildRun>,
  sessionDir: string | undefined,
): string {
  const id = registry.adopt({ name: agentName, kind: "subagent", kill: handle.kill, progress: handle.progress });
  // Duration counts from the child's spawn, not its adoption.
  const startedAt = handle.startedAt;
  handle.completion.then(
    (run) => {
      const capped = capResultText(run.text, sessionDir, id);
      registry.complete(id, {
        ok: true,
        status: "completed",
        text: formatSubagentWake(agentName, id, {
          ok: true,
          durationMs: Date.now() - startedAt,
          text: capped.text,
          usageLine: run.usage ? formatUsageLine(run.usage) : undefined,
        }),
      });
    },
    (error: Error & { usage?: ChildUsage }) => {
      registry.complete(id, {
        ok: false,
        status: "failed",
        text: formatSubagentWake(agentName, id, {
          ok: false,
          durationMs: Date.now() - startedAt,
          text: error.message,
          usageLine: error.usage ? formatUsageLine(error.usage) : undefined,
        }),
      });
    },
  );
  return id;
}

/**
 * Execute a subagent task in an isolated pi child process.
 * Streams JSON events, monitors hard and idle deadlines, and optionally adopts into the task registry.
 */
// Two overloads: a literal without onAdopted stays typed as ChildRun; anything
// else — including a prebuilt options variable — gets ChildOutcome and narrows.
export function runChild(
  agent: AgentDef,
  task: string,
  model: string | undefined,
  options: RunChildOptions & { onAdopted?: undefined },
  spawnFn?: SpawnFn,
): Promise<ChildRun>;
export function runChild(
  agent: AgentDef,
  task: string,
  model: string | undefined,
  options: RunChildOptions,
  spawnFn?: SpawnFn,
): Promise<ChildOutcome>;
export function runChild(
  agent: AgentDef,
  task: string,
  model: string | undefined,
  options: RunChildOptions,
  spawnFn?: SpawnFn,
): Promise<ChildOutcome>;
export function runChild(
  agent: AgentDef,
  task: string,
  model: string | undefined,
  options: RunChildOptions = {},
  spawnFn: SpawnFn = defaultSpawn,
): Promise<ChildOutcome> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { onUpdate, signal } = options;
  const firstModel = model ?? agent.model;
  // rpc unless a caller names print: steering needs it, and so does dying
  // with the parent. Either steering option selects it regardless.
  const wrapUpAt = options.wrapUpAt ?? 0;
  const wrapUpTurns = options.wrapUpTurns ?? 0;
  const maxTurns = options.maxTurns ?? 0;
  const rpc = options.transport !== "print" || wrapUpAt > 0 || wrapUpTurns > 0;
  // -e pairs are resolved once so every attempt (and the exit-error hint)
  // sees the same set; env folding happened earlier, in effectiveAgent —
  // a definition concern, not a runner concern.
  const extensionArgs = agent.extensions?.length ? resolveExtensionArgs(agent.extensions) : [];
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    // Usage accumulates across attempts — a resolution failure reports none,
    // but a retried run keeps its spend credited.
    let lastUsage: ChildUsage | undefined;
    const progress = newProgress(Date.now());
    let settled = false;
    // Adoption state: once the soft threshold fires, the outer promise has
    // resolved and every later event settles the completion promise instead.
    let adopted = false;
    let completionSettled = false;
    let completionResolve!: (run: ChildRun) => void;
    let completionReject!: (error: Error & { usage?: ChildUsage; stats?: ChildStats }) => void;
    // The live child, so the abort listener and the adoption kill switch
    // always address the current attempt's process.
    let currentChild: ChildLike | undefined;
    // Prefix set when the first attempt fails model resolution, so the
    // eventual result says which model actually ran.
    let fallbackNote = "";
    // The model the most recent attempt was spawned with, so the stats name the
    // model that actually ran after a resolution-failure fallback.
    let ranModel: string | undefined;
    let wrappedUpAt: number | undefined;
    let wrappedUpTurns: number | undefined;
    // Bumped by the model-resolution fallback retry, which respawns inside
    // this one run; withStallRetry adds its own retry on top.
    let attempts = 1;
    const childStats = (): ChildStats => ({
      model: ranModel ?? "pi default",
      // The level the child ran with, whether passed per-call or pinned on the agent.
      ...((options.thinking ?? agent.thinking) ? { thinking: options.thinking ?? agent.thinking } : {}),
      attempts,
      durationMs: Date.now() - startedAt,
      turns: progress.turns,
      toolCalls: progress.toolCalls,
      thinkingChars: progress.thinkingChars,
      ...(wrappedUpAt !== undefined ? { wrappedUpAt } : {}),
      ...(wrappedUpTurns !== undefined ? { wrappedUpTurns } : {}),
    });
    // Failure paths still burned tokens and tool calls: attach both so callers
    // (the batch sum, per-child reports) credit them — the rejection alone
    // would silently drop them.
    const withAccounting = (err: Error & { usage?: ChildUsage; stats?: ChildStats }) => {
      if (lastUsage) err.usage = lastUsage;
      err.stats = childStats();
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const rejectWith = (err: Error) => {
      withAccounting(err);
      reject(err);
    };

    const onAbort = () => {
      if (currentChild) killChildTree(currentChild, "SIGKILL");
      settle(() => rejectWith(signal?.reason ?? new Error(`Subagent "${agent.name}" aborted`)));
    };

    const startAttempt = (attemptModel: string | undefined, allowRetry: boolean): void => {
      // The heartbeat clock: every stdout chunk counts, whether or not it parses
      // into an event. Initialized at spawn so a child that never emits anything
      // is caught too.
      let lastActivityAt = Date.now();
      // Tool executions in flight, keyed by call id. Silence while a tool runs
      // is the tool working (a long build or test emits nothing between start
      // and end), not a dead LLM request — the watchdog stands down while any
      // execution is open. Ids rather than a count so a lost or duplicated end
      // line cannot corrupt the phase: an unmatched end is a no-op, and a
      // missing one is healed at the next assistant message_start (the child
      // only requests again after every tool of the turn has finished) or when
      // the stdout cap discards data — both fail toward detection, never away.
      /** Open tool executions by call id → start time: the idle watchdog's
       *  exemption list, and what the tool cap measures against. */
      const openToolRuns = new Map<string, number>();
      const toolNames = new Map<string, string>();
      const textBlocks = new Map<number, string>();
      progress.activeTools = [];
      // Recorded before the spawn so even a spawn that throws synchronously
      // reports the model that was asked for.
      ranModel = attemptModel;
      // -e pairs are resolved once so every attempt (and the exit-error hint)
      // sees the same set; env folding happened earlier, in effectiveAgent —
      // a definition concern, not a runner concern.
      let child: ChildLike;
      try {
        child = spawnFn(
          resolveChildCommand(process.env),
          rpc
            ? buildRpcChildArgs(agent, attemptModel, options.thinking, extensionArgs)
            : buildChildArgs(agent, task, attemptModel, options.thinking, extensionArgs),
          {
            stdio: rpc ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
            // Group leader on POSIX: a kill then reaches tool subprocesses too.
            ...(process.platform === "win32" ? {} : { detached: true }),
            ...(options.cwd ? { cwd: options.cwd } : {}),
          },
        );
      } catch (error) {
        // Same shape as the async spawn failure, so the caller sees one kind.
        const wrapped = new Error(
          `Failed to spawn pi for subagent "${agent.name}": ${error instanceof Error ? error.message : String(error)}`,
        );
        if (adopted) {
          if (completionSettled) return;
          completionSettled = true;
          withAccounting(wrapped);
          completionReject(wrapped);
          return;
        }
        settle(() => rejectWith(wrapped));
        return;
      }
      currentChild = child;
      // rpc: the task is the first command. An EPIPE here only means the
      // child died on startup; the close/error path reports that.
      let wrapUpSent = false;
      let abandoned = false;
      let shutdownStarted = false;
      let shutdownTimer: ReturnType<typeof setTimeout> | undefined;
      const stdin = child.stdin;
      if (rpc && !stdin) {
        // Fail fast and explicitly: without the command channel the prompt never
        // arrives, and the run would otherwise die on the idle watchdog as a
        // "stall" — the wrong diagnosis for a spawn wiring fault.
        abandoned = true;
        killChildTree(child, "SIGKILL");
        const error = new Error(`Subagent "${agent.name}" could not start: rpc transport requires a piped stdin`);
        withAccounting(error);
        if (adopted) {
          if (completionSettled) return;
          completionSettled = true;
          completionReject(error);
          return;
        }
        settle(() => rejectWith(error));
        return;
      }
      const trace = openTrace(resolveTraceDir(process.env), agent.name, attemptModel, attempts, task, child.pid);
      if (rpc && stdin) {
        stdin.on("error", () => {});
        const prompt = { id: "prompt", type: "prompt", message: task };
        trace?.command(prompt);
        stdin.write(`${JSON.stringify(prompt)}\n`);
      }
      let stdoutBuf = "";
      let stderrBuf = "";
      let lastText = "";
      let lastError = "";

      // Tool-call budget: kill a child that keeps calling tools past its cap.
      // A reviewer that has not reported after this many calls is exploring
      // without converging, and its output only arrives at the end, so there
      // is nothing to salvage — the caller discloses the lens as uncovered.
      // Unlike a stall this is not transient (a retry repeats the walk), so
      // the error carries its own marker. Survives adoption like the other
      // kills; 0/undefined disables.
      const toolTimeoutMs = resolveToolTimeoutMs(options);
      const maxToolCalls = options.maxToolCalls ?? 0;
      const capToolCalls = () => {
        if (settled && !adopted) return;
        killChildTree(child, "SIGKILL");
        const error = new Error(
          `Subagent "${agent.name}" exceeded its tool-call budget (cap ${maxToolCalls}, made ${progress.toolCalls}, model ${attemptModel ?? "pi default"}) without finishing — likely exploring without converging`,
        ) as Error & { toolCallCap: true };
        error.toolCallCap = true;
        attachPartial(error, progress.lastText, Date.now() - progress.lastTextAt);
        if (adopted) {
          if (completionSettled) return;
          completionSettled = true;
          withAccounting(error);
          completionReject(error);
        } else settle(() => rejectWith(error));
      };

      const capTurns = () => {
        if (settled && !adopted) return;
        killChildTree(child, "SIGKILL");
        const error = new Error(
          `Subagent "${agent.name}" exceeded its turn budget (cap ${maxTurns}, made ${progress.turns + 1} turns, model ${attemptModel ?? "pi default"}) without finishing — likely exploring without converging`,
        ) as Error & { turnCap: true };
        error.turnCap = true;
        attachPartial(error, progress.lastText, Date.now() - progress.lastTextAt);
        if (adopted) {
          if (completionSettled) return;
          completionSettled = true;
          withAccounting(error);
          completionReject(error);
        } else settle(() => rejectWith(error));
      };

      const handleLine = (line: string) => {
        // An abandoned attempt (refused prompt, no stdin) may still have lines
        // in flight; they must not touch the shared progress or settle the run.
        if (abandoned) return;
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const event = JSON.parse(trimmed) as {
            type?: string;
            toolCallId?: string;
            toolName?: string;
            command?: string;
            success?: boolean;
            error?: string;
            assistantMessageEvent?: { type?: string; contentIndex?: number; delta?: string; content?: unknown };
            message?: { role?: string; usage?: unknown; content?: unknown; stopReason?: string; errorMessage?: string };
          };
          // rpc: pi refused the prompt outright (an id a provider checks) —
          // the structured counterpart of the exit path's model-resolution
          // failure, with the cause in hand. The child is alive and idle, so
          // it is killed and its close ignored before the fallback respawn.
          if (rpc && event.type === "response" && event.command === "prompt" && event.success === false) {
            abandoned = true;
            killChildTree(child, "SIGKILL");
            cleanup(); // the abandoned attempt's timers must not outlive it
            const cause = event.error ?? "prompt refused";
            const retry =
              allowRetry &&
              !signal?.aborted &&
              options.fallbackModel !== undefined &&
              options.fallbackModel !== firstModel &&
              // Both pi wordings: `Model "id" not found` (stderr-style) and
              // `Model not found: id` (rpc error). Anything else "not found" —
              // a tool, an extension — is not a model problem to respawn past.
              MODEL_NOT_FOUND_RPC_RE.test(cause);
            if (retry) {
              fallbackNote = `[model fallback: "${firstModel ?? "the requested model"}" is unavailable in the child — ran on ${options.fallbackModel ?? "pi's default model"}]\n`;
              attempts++;
              startAttempt(options.fallbackModel, false);
              return;
            }
            const error = new Error(`Subagent "${agent.name}" could not start: ${cause}`);
            withAccounting(error);
            if (adopted) {
              if (completionSettled) return;
              completionSettled = true;
              completionReject(error);
              return;
            }
            settle(() => rejectWith(error));
            return;
          }
          // rpc: pi outlives its run. `agent_settled` says it will not continue
          // on its own; close stdin for an orderly shutdown and give it a
          // short grace before forcing it — the close handler then finishes
          // the run exactly as in print mode.
          if (rpc && event.type === "agent_settled" && !shutdownStarted) {
            shutdownStarted = true;
            child.stdin?.end();
            shutdownTimer = setTimeout(() => {
              killChildTree(child, "SIGTERM");
              shutdownTimer = setTimeout(() => killChildTree(child, "SIGKILL"), RPC_SHUTDOWN_GRACE_MS);
              shutdownTimer.unref?.();
            }, RPC_SHUTDOWN_GRACE_MS);
            shutdownTimer.unref?.();
          }
          if (event.type === "tool_execution_start") {
            const callId = event.toolCallId ?? "";
            openToolRuns.set(callId, Date.now());
            toolNames.set(callId, event.toolName ?? "tool");
            progress.toolCalls++;
            progress.activeTools = [...toolNames.values()];
            // Turns counts finished assistant messages, so a tool starting now
            // belongs to the next one.
            const turn = progress.turns + 1;
            // Wrap-up before the kill: once a budget is spent, tell the child to
            // report what it has. pi delivers the steer at the next turn
            // boundary as a user message — a far stronger stop than a
            // system-prompt rule — and the hard caps behind it catch a child
            // that keeps calling tools anyway.
            const callsSpent = wrapUpAt > 0 && progress.toolCalls >= wrapUpAt;
            const turnsSpent = wrapUpTurns > 0 && turn >= wrapUpTurns;
            if (rpc && !wrapUpSent && (callsSpent || turnsSpent)) {
              wrapUpSent = true;
              if (callsSpent) wrappedUpAt = wrapUpAt;
              if (turnsSpent) wrappedUpTurns = wrapUpTurns;
              const steer = { type: "steer", message: options.wrapUpMessage ?? DEFAULT_WRAP_UP_MESSAGE };
              trace?.command(steer);
              child.stdin?.write(`${JSON.stringify(steer)}\n`);
            }
            // Past a hard cap the child is exploring, not working: kill on the
            // first call over it so the lens fails in seconds, not minutes.
            if (maxToolCalls > 0 && progress.toolCalls > maxToolCalls) capToolCalls();
            if (maxTurns > 0 && turn > maxTurns) capTurns();
          } else if (event.type === "tool_execution_end") {
            const callId = event.toolCallId ?? "";
            openToolRuns.delete(callId);
            toolNames.delete(callId);
            progress.activeTools = [...toolNames.values()];
          } else if (event.type === "message_start" && event.message?.role === "assistant") {
            // A new assistant message means the previous turn's tools all
            // finished — heal any end line the stdout cap ate below.
            openToolRuns.clear();
            toolNames.clear();
            progress.activeTools = [];
            textBlocks.clear();
          } else if (event.type === "message_update") {
            // Wire message_update is delta-only ({usage, assistantMessageEvent});
            // accumulate text deltas by contentIndex so the progress snippet goes
            // live mid-response and a mid-stream kill salvages in-flight text.
            const ame = event.assistantMessageEvent;
            const idx = ame?.contentIndex ?? 0;
            if (ame?.type === "text_delta" && typeof ame.delta === "string") {
              const cur = textBlocks.get(idx) ?? "";
              if (cur.length < PROGRESS_BLOCK_CAP) {
                textBlocks.set(idx, (cur + ame.delta).slice(0, PROGRESS_BLOCK_CAP));
                progress.lastText = [...textBlocks.values()].join("\n");
                progress.lastTextAt = Date.now();
              }
            } else if (ame?.type === "text_end") {
              const content = typeof ame.content === "string" ? ame.content : extractAssistantText(ame.content);
              textBlocks.set(idx, content.slice(0, PROGRESS_BLOCK_CAP));
              progress.lastText = [...textBlocks.values()].join("\n");
              progress.lastTextAt = Date.now();
            }
          }
          if (event.type === "message_end" && event.message?.role === "assistant") {
            progress.turns++;
            textBlocks.clear();
            // Each assistant message carries its request's final usage; summing them
            // mirrors pi's own session accounting (message_update resets per request).
            if (looksLikeUsage(event.message.usage)) {
              lastUsage = lastUsage ? addUsage(lastUsage, event.message.usage) : event.message.usage;
            }
            if (event.message.stopReason === "error" && typeof event.message.errorMessage === "string") {
              lastError = event.message.errorMessage;
            }
            const text = extractAssistantText(event.message.content);
            if (text) {
              lastText = text;
              progress.lastText = text.slice(0, PROGRESS_BLOCK_CAP);
              progress.lastTextAt = Date.now();
              // Partials have nowhere to go once the tool result returned (adoption).
              if (!adopted) {
                onUpdate?.({
                  content: [{ type: "text", text: lastText }],
                  details: { agent: agent.name, status: "running" },
                });
              }
            }
          }
          // Thinking blocks ride on turn_end (the turn's assistant message), not
          // on message_end in pi's stream — counted here, once per turn.
          if (event.type === "turn_end" && Array.isArray(event.message?.content)) {
            for (const block of event.message.content) {
              const b = block as { type?: string; thinking?: unknown } | null;
              if (b?.type === "thinking" && typeof b.thinking === "string") progress.thinkingChars += b.thinking.length;
            }
          }
        } catch {
          // ignore non-JSON lines
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        trace?.write(chunk.toString());
        lastActivityAt = Date.now();
        progress.lastActivityAt = lastActivityAt;
        stdoutBuf += chunk.toString();
        if (stdoutBuf.length > STDOUT_BUF_MAX) {
          // The discard can lose whole event lines — a >1MiB tool result makes
          // its own tool_execution_end the culprit — so the tool-phase
          // bookkeeping becomes unreliable: re-arm the watchdog.
          openToolRuns.clear();
          toolNames.clear();
          progress.activeTools = [];
          textBlocks.clear();
          const nl = stdoutBuf.lastIndexOf("\n");
          stdoutBuf = nl >= 0 ? stdoutBuf.slice(nl + 1) : "";
        }
        let nl: number;
        while ((nl = stdoutBuf.indexOf("\n")) >= 0) {
          const line = stdoutBuf.slice(0, nl);
          stdoutBuf = stdoutBuf.slice(nl + 1);
          handleLine(line);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString();
        if (stderrBuf.length > STDERR_TAIL_MAX) stderrBuf = stderrBuf.slice(-STDERR_TAIL_MAX);
      });

      const timeout = setTimeout(() => {
        // A settled agent (rpc) is a complete run; the shutdown grace owns its
        // teardown from here — a timeout landing inside that window is not one.
        if (shutdownStarted) return;
        killChildTree(child, "SIGKILL");
        const error = new Error(`Subagent "${agent.name}" timed out after ${Math.round(timeoutMs / 1000)}s`);
        attachPartial(error, progress.lastText, Date.now() - progress.lastTextAt);
        // The hard timeout survives adoption: a backgrounded child still can't run forever.
        if (adopted) {
          if (completionSettled) return;
          completionSettled = true;
          withAccounting(error);
          completionReject(error);
        } else settle(() => rejectWith(error));
      }, timeoutMs);
      timeout.unref?.();

      // Idle watchdog: kill a child that has waited on its LLM past the
      // threshold without a single event, instead of burning the rest of the
      // hard timeout on a request that will never return. The clock only judges
      // LLM waits — a tool execution in progress stands it down (silence there
      // is healthy work; `timeoutMs` is the backstop). Survives adoption like
      // the hard timeout does; 0 opts out (the option is on by default).
      const idleMs = resolveIdleTimeoutMs(options);
      const stall = () => {
        if (shutdownStarted) return; // silence while shutting down is expected
        killChildTree(child, "SIGKILL");
        const silentFor = Math.max(1, Math.round((Date.now() - lastActivityAt) / 1000));
        const error = new Error(
          `Subagent "${agent.name}" stalled: no output for ${silentFor}s (request likely dead)`,
        ) as Error & { stalled: true };
        error.stalled = true;
        attachPartial(error, progress.lastText, Date.now() - progress.lastTextAt);
        if (adopted) {
          if (completionSettled) return;
          completionSettled = true;
          withAccounting(error);
          completionReject(error);
        } else settle(() => rejectWith(error));
      };
      // A tool run past its cap is a runaway (a search over `/`, a server that
      // never exits): kill the child — and its tree, the runaway included —
      // and fail retryably, so the review's second attempt can take another
      // route instead of waiting out the hard timeout.
      const stuckTool = (callId: string) => {
        if (shutdownStarted) return;
        killChildTree(child, "SIGKILL");
        const startedAt = openToolRuns.get(callId) ?? Date.now();
        const ranFor = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        const error = new Error(
          `Subagent "${agent.name}" stuck: tool "${toolNames.get(callId) ?? "tool"}" ran for ${ranFor}s without finishing (runaway search or command)`,
        ) as Error & { stuckTool: true };
        error.stuckTool = true;
        attachPartial(error, progress.lastText, Date.now() - progress.lastTextAt);
        if (adopted) {
          if (completionSettled) return;
          completionSettled = true;
          withAccounting(error);
          completionReject(error);
        } else settle(() => rejectWith(error));
      };
      // Check often enough to notice promptly, never more than 5s between ticks;
      // unref'd so a forgotten watchdog can't hold the process open.
      const watchdogWindow = Math.min(idleMs > 0 ? idleMs : Infinity, toolTimeoutMs > 0 ? toolTimeoutMs : Infinity);
      const watchdog = Number.isFinite(watchdogWindow)
        ? setInterval(
            () => {
              if (settled && !adopted) return;
              for (const [callId, startedAt] of openToolRuns) {
                if (toolTimeoutMs > 0 && Date.now() - startedAt >= toolTimeoutMs) {
                  stuckTool(callId);
                  return;
                }
              }
              if (openToolRuns.size > 0) return; // a tool is executing — silence is expected
              if (idleMs > 0 && Date.now() - lastActivityAt >= idleMs) stall();
            },
            Math.max(100, Math.min(5_000, Math.floor(watchdogWindow / 4))),
          )
        : undefined;
      watchdog?.unref?.();

      // Soft threshold: hand the still-running child to onAdopted and resolve
      // immediately. The abort listener detaches — a backgrounded child survives
      // turn aborts — while stdout parsing and the hard timeout continue. A
      // throwing onAdopted falls back to the foreground failure contract.
      // Re-armed per attempt (guarded by `adopted`) so a retried background
      // child is still adoptable; onAdopted fires at most once.
      const adoptAfterMs = options.adoptAfterMs ?? NEVER_ADOPT_MS;
      // Infinity (the default) must never reach setTimeout — Node clamps it to
      // 1ms, which would adopt instantly instead of blocking to completion.
      const adoptTimer =
        !adopted && options.onAdopted && Number.isFinite(adoptAfterMs)
          ? setTimeout(() => {
              if (settled || adopted) return;
              signal?.removeEventListener("abort", onAbort);
              const completion = new Promise<ChildRun>((resolveCompletion, rejectCompletion) => {
                completionResolve = resolveCompletion;
                completionReject = rejectCompletion;
              });
              let id: string;
              try {
                id = options.onAdopted!({
                  completion,
                  kill: () => {
                    if (currentChild) killChildTree(currentChild, "SIGKILL");
                  },
                  startedAt,
                  progress: () => formatSubagentProgress(progress, lastUsage),
                });
              } catch (error) {
                // Fence later events out of the completion path, kill the child,
                // and fail the call — adoption never happened.
                completionSettled = true;
                if (currentChild) killChildTree(currentChild, "SIGKILL");
                settle(() => reject(error instanceof Error ? error : new Error(String(error))));
                return;
              }
              adopted = true;
              settle(() => resolve({ adopted: true, id }));
            }, adoptAfterMs)
          : undefined;
      adoptTimer?.unref?.();

      // Attempt-scoped cleanup: the abort listener deliberately outlives a
      // retry (attempt 2 stays abortable) and detaches only on the final
      // settle or on adoption (backgrounded children survive aborts).
      const cleanup = () => {
        // The trace belongs to this attempt, including refusals and model
        // fallbacks that never reach finishClose.
        trace?.end();
        clearTimeout(timeout);
        clearInterval(watchdog);
        clearTimeout(adoptTimer);
        clearTimeout(shutdownTimer);
      };

      // Shared exit handling for the outer promise and an adopted child's
      // completion promise: success carries the final text and usage; failure
      // attaches the spend so callers can credit it.
      const finishClose = (
        code: number | null,
        fulfill: (run: ChildRun) => void,
        fail: (error: Error & { usage?: ChildUsage; stats?: ChildStats }) => void,
      ) => {
        // The child is gone; anything left in its group is a tool process it
        // outlived (a backgrounded command, a runaway search) and must not
        // outlive the run. Real processes only — fakes have no pid, and a
        // normal exit must not read as a kill on them.
        if (child.pid !== undefined && process.platform !== "win32") {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // nothing left in the group — the healthy case
          }
        }
        if (code === 0)
          fulfill({
            text: fallbackNote + (lastText || "(no output)"),
            noText: lastText ? undefined : true,
            error: lastText ? undefined : lastError || undefined,
            usage: lastUsage,
            stats: childStats(),
          });
        else {
          // A model the child cannot resolve is the extension-isolation trap —
          // but only claim it when the child truly ran extensionless; with -e
          // args present the miss has another cause (gateway down, typo'd id).
          // Declared-but-skipped extensions (resolveExtensionArgs warned which
          // at spawn) get their own wording: telling that user to "declare
          // extensions:" points at a fix they already applied.
          let hint = "";
          if (extensionArgs.length === 0 && MODEL_NOT_FOUND_RE.test(stderrBuf)) {
            hint = agent.extensions?.length
              ? " — the declared extension(s) failed to load (see the warning at spawn), so the child ran extensionless; check the names exist under extensions/"
              : " — the child runs without extensions, so providers registered by an extension are invisible to it; declare `extensions:` in the agent file (e.g. openai-gateways for gateway models) or set PI_SUBAGENT_EXTENSIONS";
          }
          const error = new Error(
            `Subagent "${agent.name}" exited with code ${code}: ${stderrBuf.slice(-500) || "no stderr"}${hint}`,
          );
          attachPartial(error, progress.lastText, Date.now() - progress.lastTextAt, "exit");
          withAccounting(error);
          fail(error);
        }
      };

      child.on("close", (rawCode) => {
        if (abandoned) return;
        // rpc: the agent settled and only the process teardown hung. The grace
        // kill's signal exit must not turn a completed run into a failure —
        // the run was over by pi's own account (agent_settled) before the kill.
        const code = shutdownStarted && rawCode === null ? 0 : rawCode;
        cleanup();
        if (stdoutBuf.trim()) handleLine(stdoutBuf);
        // Model-resolution failure: the child died before any inference —
        // instant, zero tokens. Verified pre-inference three ways before the
        // retry is allowed: stderr names EXACTLY the requested model
        // (escaped, so a coincidental phrase — a nested pi quoting a
        // different id — cannot trigger it), the attempt produced no
        // assistant text and no usage (a child that did work may have had
        // side effects; re-running it would duplicate them), and a model was
        // actually requested (nothing to anchor against otherwise). Retrying
        // on the fallback model is then the availability check done lazily:
        // free in the happy path, one extra spawn only when the requested
        // model is actually broken. One retry max, and only when the
        // fallback differs (respawning the same unresolvable model would
        // fail identically). Survives adoption: a backgrounded child's
        // completion promise settles with the retry's outcome under the same
        // task id.
        const resolutionFailure =
          code !== 0 &&
          firstModel !== undefined &&
          !lastText &&
          !lastUsage &&
          new RegExp(`Model "${escapeRegExp(firstModel)}" not found`).test(stderrBuf);
        if (allowRetry && resolutionFailure && !signal?.aborted && options.fallbackModel !== firstModel) {
          const next = options.fallbackModel;
          fallbackNote = `[model fallback: "${firstModel ?? "the requested model"}" is unavailable in the child — ran on ${next ?? "pi's default model"}]\n`;
          attempts++;
          startAttempt(next, false);
          return;
        }
        signal?.removeEventListener("abort", onAbort);
        if (adopted) {
          if (completionSettled) return;
          completionSettled = true;
          finishClose(code, completionResolve, completionReject);
          return;
        }
        settle(() => {
          if (signal?.aborted) rejectWith(signal.reason ?? new Error(`Subagent "${agent.name}" aborted`));
          else finishClose(code, resolve, reject);
        });
      });
      child.on("error", (error) => {
        if (abandoned) return;
        cleanup();
        // The run leaves the retryable state here too — detach like the
        // close path so a spawn failure can't leak the closure onto the
        // caller's AbortSignal.
        signal?.removeEventListener("abort", onAbort);
        const wrapped = new Error(`Failed to spawn pi for subagent "${agent.name}": ${error.message}`);
        withAccounting(wrapped);
        if (adopted) {
          if (completionSettled) return;
          completionSettled = true;
          completionReject(wrapped);
          return;
        }
        settle(() => reject(wrapped));
      });
    };

    startAttempt(firstModel, true);
    signal?.addEventListener("abort", onAbort, { once: true });
    // A signal aborted before registration never fires the listener — check
    // manually so an already-cancelled turn doesn't leave the child running.
    if (signal?.aborted) onAbort();
  });
}

/** Run jobs with bounded concurrency; results preserve input order. */
export async function runWithLimit<T>(
  jobs: Array<() => Promise<T>>,
  limit: number,
): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(jobs.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, jobs.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= jobs.length) return;
      try {
        results[i] = { status: "fulfilled", value: await jobs[i]() };
      } catch (reason) {
        results[i] = { status: "rejected", reason };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/** Collapse a task to a single display line, capped for tool-call rows. */
export function summarizeTask(task: string, max = 72): string {
  const oneLine = task.trim().replace(/\s+/g, " ");
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 3)}...`;
}
