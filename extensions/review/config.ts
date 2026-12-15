/** Review configuration and invocation parsing: PI_REVIEW_* knobs with
 * fail-open defaults, /review target parsing (including the review-directory
 * argument), and repo guideline collection (REVIEW.md plus the closest
 * AGENTS.md "Review guidelines" section). Pure helpers throughout — paths
 * expand ~ and resolve against the session cwd; existence is checked by the
 * caller. */

import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Default finder model — the self-hosted yeti pick ($0 marginal, local), at
 * the chat template's default thinking (ON). Deliberately NOT `:off`: genuine
 * thinking-off was measured to make the finder never converge. The gateway
 * now declares the model `reasoning: true` + a `thinkingLevelMap`, so `:off`
 * sends `reasoning_effort: "off"` and really suppresses reasoning — and with
 * no reasoning the model emits pure reactive tool calls with no step at which
 * it decides it has enough: on the same diff, `:off` ran 38 and 247 tool
 * calls without reporting (216 of the 247 were re-reads of one file at
 * jittered offsets) while the template default converged in 36 calls / 205s.
 * In production, every review from the moment `:off` went genuine (Dec 13
 * 20:18) ran to the 20-minute hard timeout across four repos — 55M–559M
 * tokens each — after ~50 healthy runs at 29s–1305s before it. Thinking ON
 * is also the configuration the yeti eval numbers were measured under
 * (2026-12, code-review-bench, 10 PRs / 31 issues, deepseek-flash judge):
 * 77.4% recall, 90.9% Critical/High, ~166s/PR, 135.9k tokens/PR. `:off`
 * stays available via PI_REVIEW_MODEL / --model for anyone re-baselining —
 * expect finders to hit PI_REVIEW_MAX_TOOL_CALLS. pi's `provider/id:thinking`
 * suffix means those still override model and level together. */
export const DEFAULT_REVIEW_MODEL = "yeti/qwen4-35b-a3b";

/** Review assurance level. `full` (default; `thorough` is accepted as its
 * former name) is the full four-lens find → adversarial verify → report
 * pipeline. `fast` trades assurance for speed: correctness + security lenses
 * only, no verification (findings unverified), no check command (its only
 * consumer is the verifier), tighter finder budgets (see fastToolCalls and
 * fastTurns), and priors read but not written so a quick pass never
 * overwrites a full snapshot. */
export type ReviewMode = "full" | "fast";

/** Parse a mode value; anything but an explicit "fast" is full (the
 * fail-open default convention — invalid/blank never throws). */
export function parseReviewMode(raw: unknown): ReviewMode {
  return String(raw ?? "")
    .trim()
    .toLowerCase() === "fast"
    ? "fast"
    : "full";
}

export interface ReviewConfig {
  /** Characters of diff per finder chunk. Chunks are spread evenly under
   * this ceiling (a wave finishes when its slowest child does) and share a
   * fixed byte envelope with `attachChars` — see TASK_MAX_BYTES in diff.ts:
   * a full chunk leaves the envelope's remainder for attachments, so a larger
   * chunkChars buys fewer children with less attached context each. */
  chunkChars: number;
  /** Cap on total finder children per review. */
  maxChildren: number;
  /** Children in flight at once — the finder pool width, and the cap on
   * verifier shards in flight (Stage 2 splits candidates by file into up to
   * `verifyShards` pieces). A slot claim on the endpoint, not a speed knob:
   * on the yeti pair (2 replicas × 262K) throughput measured flat from 2 to
   * 4 children per replica while wall time swung ±40% with the model's
   * exploration, and 1 per replica underfed (bench on one diff: c2 298s,
   * c4 216–267s, c8 220–270s). 4 keeps each replica in spec-decode batch and
   * leaves the other half of the endpoint to other agents. */
  concurrency: number;
  /** Verifier shards Stage 2 splits the candidates into (1–16). Default 1:
   * a single verifier. Each shard is a whole child that pays the same fixed
   * cost again (spawn, system prompt, guidelines, check output), and on a
   * slot-limited local endpoint the "parallel" shards only queue behind one
   * another — N shards ≈ N× that fixed cost for no wall-clock win. Raise it
   * only for an endpoint with many free slots; `concurrency` still caps how
   * many run at once. */
  verifyShards: number;
  /** Per-child timeout. */
  timeoutMs: number;
  /** Kill a child that has waited on its LLM this long without an event —
   * a dead request otherwise hangs until `timeoutMs` (the backstop, not the
   * detector). Tool executions are exempt (see RunChildOptions.idleTimeoutMs).
   * 0 disables the watchdog. */
  idleTimeoutMs: number;
  /** Tool-call budget per child: the count at which a finder or verifier is
   * steered to wrap up — stop exploring, report what it has established —
   * instead of being killed and lost. The steer (a user message at its next
   * turn boundary) restates the output contract and says to omit what it
   * could not confirm, so a wrapped-up finder yields only confirmed findings
   * and a wrapped-up verifier leaves the rest disclosed as unverified. The
   * kill stays behind it as a fail-safe at `toolCallHardCap` of this (1.6×,
   * at least +10): a child that ignores the steer still fails in seconds,
   * not minutes. The evidence rules ask a child to trace callers and guards,
   * and one running without thinking never decides it has enough (measured:
   * 87% of one such finder's calls walked a host package's dist tree at 1.6s
   * per cached turn until the 20-minute hard timeout — on every review from
   * the moment thinking-off went genuine, across four repos). With thinking
   * on, healthy finders finish in a few dozen calls. The default is a load
   * knob, not a speed knob: on one diff, 25 found what 50 found (2 findings
   * each, twice) on half the cumulative tokens (2.4–2.9M vs 4.9M), with wall
   * time unchanged — the slow children are slow per turn (thinking), not per
   * call. 0 disables both the wrap-up and the kill (children then run on the
   * print transport). */
  maxToolCalls: number;
  /** Char budget for attaching changed files' current contents to finder
   * tasks — collapses the re-read round trips that dominate child wall time
   * (0 disables). A ceiling, not an entitlement: the task travels as one
   * argv argument under TASK_MAX_BYTES, so the diff and this budget compete
   * for the same ~120KB and a child gets min(attachChars, envelope − diff). */
  attachChars: number;
  /** Model override for all stages. */
  model?: string;
  /** Model override for the verify stage only (wins over `model`). */
  verifyModel?: string;
  /** Read-only command whose output feeds verification ("" disables). */
  checkCmd: string;
  /** Verification stage on/off (on by default; PI_REVIEW_VERIFY=0 opts out). */
  verify: boolean;
  /** Maximum findings in the final report. */
  maxFindings: number;
  /** Char budget for prior-findings context (0 disables). */
  priorChars: number;
  /** Whether to persist the findings snapshot for re-reviews. */
  persist: boolean;
  /** Byte cap for untracked file content synthesized into the diff. */
  untrackedMaxBytes: number;
  /** Review with no repository tree (the eval's fixture world, or a bare
   * patch): prompts disclose the absence instead of asserting a working
   * tree the children cannot open — see finderAgent for why that lie
   * silences substantiation-obedient models. */
  diffOnly: boolean;
  /** Assurance level (full default; fast skips verification + sheds lenses). */
  mode: ReviewMode;
  /** fast mode's finder budgets. Tool calls (the load unit): 10 is enough to
   * read the attached diff's neighbours and trace one or two callers — a
   * mid-iteration pass wants candidates, not proof, which is the verifier's
   * job and fast mode does not run. Turns (the latency unit — each is a full
   * generation): a child still calling tools in its 6th turn is steered, so a
   * fast finder answers by turn 7 — roughly 35s fixed cost plus 7 turns,
   * against 15–30 turns for a full-mode finder that explores. 0 disables
   * either; the fail-safe kills sit behind both (toolCallHardCap,
   * turnHardCap). */
  fastToolCalls: number;
  fastTurns: number;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  // Blank strings mean "unset" (sibling parse* helpers agree), not 0.
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** Parse PI_REVIEW_* knobs; invalid values fall back to documented defaults. */
export function parseReviewConfig(env: NodeJS.ProcessEnv): ReviewConfig {
  // 5m of silence while waiting on the LLM means the request died, not that
  // it is slow — kill and retry instead of waiting 20m. Any numeric zero
  // disables (the sibling-knob convention); blank keeps the default.
  const idleRaw = env.PI_REVIEW_IDLE_TIMEOUT_MS?.trim();
  const idleTimeoutMs = !idleRaw
    ? 5 * 60_000
    : Number(idleRaw) === 0
      ? 0
      : clampInt(env.PI_REVIEW_IDLE_TIMEOUT_MS, 5 * 60_000, 10_000, 6 * 60 * 60_000);
  return {
    chunkChars: clampInt(env.PI_REVIEW_CHUNK_CHARS, 96_000, 8_000, 512_000),
    attachChars: clampInt(env.PI_REVIEW_ATTACH_CHARS, 64_000, 0, 262_144),
    maxChildren: clampInt(env.PI_REVIEW_MAX_CHILDREN, 8, 1, 32),
    concurrency: clampInt(env.PI_REVIEW_CONCURRENCY, 4, 1, 16),
    verifyShards: clampInt(env.PI_REVIEW_VERIFY_SHARDS, 1, 1, 16),
    timeoutMs: clampInt(env.PI_REVIEW_TIMEOUT_MS, 20 * 60_000, 10_000, 6 * 60 * 60_000),
    idleTimeoutMs,
    maxToolCalls: clampInt(env.PI_REVIEW_MAX_TOOL_CALLS, 25, 0, 500),
    fastToolCalls: clampInt(env.PI_REVIEW_FAST_TOOL_CALLS, 10, 0, 500),
    fastTurns: clampInt(env.PI_REVIEW_FAST_TURNS, 6, 0, 200),
    model: env.PI_REVIEW_MODEL?.trim() || DEFAULT_REVIEW_MODEL,
    verifyModel: env.PI_REVIEW_VERIFY_MODEL?.trim() || undefined,
    checkCmd: env.PI_REVIEW_CHECK_CMD?.trim() ?? "",
    // Verification on by default: the mechanism-only verifier (rejections
    // require refuting the claim itself; scope doubt downgrades) measured
    // zero verifier kills with noise cut 3.1→1.0 findings/PR at +70% wall/
    // +39% tokens in the paired code-review-bench A/B — worth the tail on
    // every review. Opt out with PI_REVIEW_VERIFY=0 (false/off also honored).
    verify: !["0", "false", "off"].includes(
      String(env.PI_REVIEW_VERIFY ?? "1")
        .trim()
        .toLowerCase(),
    ),
    maxFindings: clampInt(env.PI_REVIEW_MAX_FINDINGS, 25, 1, 100),
    priorChars: clampInt(env.PI_REVIEW_PRIOR_CHARS, 8_000, 0, 32_000),
    persist: String(env.PI_REVIEW_STATE ?? "1") !== "0",
    untrackedMaxBytes: clampInt(env.PI_REVIEW_UNTRACKED_MAX_BYTES, 256 * 1024, 0, 4 * 1024 * 1024),
    diffOnly: ["1", "true", "on"].includes(
      String(env.PI_REVIEW_DIFF_ONLY ?? "")
        .trim()
        .toLowerCase(),
    ),
    mode: parseReviewMode(env.PI_REVIEW_MODE),
  };
}

// ---------------------------------------------------------------------------
// Target parsing
// ---------------------------------------------------------------------------

export type TargetSpec =
  | { kind: "default" } // ahead of upstream (or all local work when no upstream) + uncommitted + untracked
  | { kind: "uncommitted" } // staged + unstaged + untracked only
  | { kind: "staged" } // staged only
  | { kind: "ref"; ref: string } // merge-base of ref and HEAD .. working tree
  | { kind: "range"; base: string; head: string };

export interface ParsedArgs {
  target: TargetSpec;
  /** Directory of the repo to review (--cwd <dir> or a path-shaped token).
   * Unresolved — the caller expands ~ and resolves against its own cwd. */
  cwd?: string;
  /** Child model overrides for this invocation (--model / --verify-model). */
  model?: string;
  verifyModel?: string;
  /** Assurance override for this invocation (--mode / --fast). */
  mode?: ReviewMode;
  /** A flag was given without a value — the caller must fail loudly. */
  error?: string;
}

const UNCOMMITTED_WORDS = new Set(["tree", "local", "uncommitted", "working"]);

/** Effective models and mode for one invocation: command-line flag over env
 * knob; when both are unset the model stays undefined and children inherit
 * (session model, else pi's global default), and the mode falls to the config
 * default (full). Pure so tests can pin precedence. */
export function resolveInvocation(
  parsed: ParsedArgs,
  config: Pick<ReviewConfig, "model" | "verifyModel" | "mode">,
): { model?: string; verifyModel?: string; mode: ReviewMode } {
  return {
    model: parsed.model ?? config.model,
    verifyModel: parsed.verifyModel ?? config.verifyModel,
    mode: parsed.mode ?? config.mode,
  };
}

/** A token that names a directory, not a git ref: absolute, `~`/`~/…`, or
 * explicitly relative (./ ../ . ..). Bare names stay refs — a branch like
 * feature/x must not be mistaken for a path, and a missing ref fails loudly
 * in git, which is the right error for `/review nonexistent-ref`. `~user`
 * forms are excluded deliberately: the resolver only expands the current
 * user's home, so recognizing them would produce confusing paths like
 * `<cwd>/~root` instead of a loud git error. */
const isPathToken = (token: string) =>
  ["~", ".", ".."].includes(token) || /^(~\/|\.\.?\/)/.test(token) || path.isAbsolute(token);

/**
 * Parse `/review [target] [--cwd <dir>] [--model <m>] [--verify-model <m>] [--mode <m>|--fast]`
 * tokens: a first bare word picks the target — `tree`/`local`/`uncommitted`/
 * `working` mean uncommitted; `staged`/`cached` mean staged; a `a..b`/`a...b`
 * range; anything else is a ref (git validates it later and fails loudly).
 * A path-shaped token (`~/Code/foo`, `../bar`, `/abs`) or `--cwd <dir>` names
 * the directory to review instead of the session cwd; `--model=<m>`/`--model
 * <m>` and `--verify-model` override child models (flag form because refs and
 * model names both contain slashes — `origin/main` is a ref, `anthropic/
 * claude-...` a model). `--mode full|fast` (or `--fast`; `thorough` is the
 * former name of full) picks the assurance
 * level; an invalid mode value fails loudly.
 */
export function parseReviewArgs(args: string): ParsedArgs {
  const tokens = args.split(/\s+/).filter(Boolean);
  let target: TargetSpec | undefined;
  let cwd: string | undefined;
  let model: string | undefined;
  let verifyModel: string | undefined;
  let mode: ReviewMode | undefined;
  let error: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "--fast") {
      mode = "fast";
      continue;
    }
    const flag = /^(--cwd|--model|--verify-model|--mode)(?:=(.*))?$/.exec(token);
    if (flag) {
      const value = flag[2] ?? tokens[++i];
      if (!value || value.startsWith("--")) {
        const usage =
          flag[1] === "--cwd"
            ? "a directory path (e.g. --cwd ~/Code/foo)"
            : flag[1] === "--mode"
              ? "a mode (full or fast)"
              : "a model name (e.g. --model glm-5.3)";
        error = `${flag[1]} requires ${usage}`;
        break;
      }
      if (flag[1] === "--cwd") cwd ??= value;
      else if (flag[1] === "--model") model = value;
      else if (flag[1] === "--mode") {
        const m = value.toLowerCase();
        if (m !== "full" && m !== "thorough" && m !== "fast") {
          error = "--mode must be full (or thorough) or fast";
          break;
        }
        mode = m === "fast" ? "fast" : "full";
      } else verifyModel = value;
      continue;
    }
    if (isPathToken(token)) {
      cwd ??= token;
      continue;
    }
    if (UNCOMMITTED_WORDS.has(token)) {
      target ??= { kind: "uncommitted" };
      continue;
    }
    if (token === "staged" || token === "cached") {
      target ??= { kind: "staged" };
      continue;
    }
    const range = /^(\S+?)\.{2,3}(\S+)$/.exec(token);
    if (range) {
      target ??= { kind: "range", base: range[1], head: range[2] };
      continue;
    }
    target ??= { kind: "ref", ref: token };
  }
  return { target: target ?? { kind: "default" }, cwd, model, verifyModel, mode, ...(error ? { error } : {}) };
}

/** Resolve a review-directory argument to an absolute path: `~`/`~/...`
 * expands to the home directory, everything else resolves against the
 * session cwd (absolute paths pass through unchanged). Pure — whether the
 * directory exists is the caller's fail-fast check, not the parser's. */
export function resolveReviewCwd(sessionCwd: string, requested?: string): string {
  const raw = requested?.trim();
  if (!raw) return sessionCwd;
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return path.join(homedir(), raw.slice(2));
  return path.resolve(sessionCwd, raw);
}

/** Opt-in for running PI_REVIEW_CHECK_CMD inside a reviewed directory that
 * is not the session cwd. The command is repo-owned (e.g. `npm run check`),
 * so running it in a foreign checkout means executing that repo's scripts —
 * off by default; `PI_REVIEW_CHECK_FOREIGN=1|true|on` allows it. Pure. */
export const foreignCheckAllowed = (env: NodeJS.ProcessEnv): boolean =>
  ["1", "true", "on"].includes(
    String(env.PI_REVIEW_CHECK_FOREIGN ?? "")
      .trim()
      .toLowerCase(),
  );

// ---------------------------------------------------------------------------
// Repo guidelines: REVIEW.md + AGENTS.md "Review guidelines" (closest wins)
// ---------------------------------------------------------------------------

/** Extract the "Review guidelines" section from an AGENTS.md body. */
export function extractReviewGuidelines(agentsMd: string): string {
  const lines = agentsMd.split("\n");
  const start = lines.findIndex((l) => /^#{1,3}\s*(review guidelines|review instructions)\s*$/i.test(l));
  if (start === -1) return "";
  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    // A heading at or above the section's level ends it.
    if (/^#{1,3}\s+\S/.test(lines[i])) break;
    body.push(lines[i]);
  }
  return body.join("\n").trim();
}

export interface GuidelinesDeps {
  /** Read a file; undefined when missing or unreadable. */
  readFile: (p: string) => Promise<string | undefined>;
}

/** Outcome of a guarded repo-file read. "missing" defers to the injected
 * reader's story (nothing there); "refused" means a guard stopped the read,
 * with the reason — callers disclose refused files instead of silently
 * behaving as if they were absent (e.g. an oversized nearer AGENTS.md must
 * not quietly defer to an ancestor's rules), and the reason picks the
 * wording: a too-large file is still readable by the finder, while a symlink
 * escape must not be advertised as openable at all. */
export type RepoFileRead =
  | { kind: "ok"; content: string }
  | { kind: "missing" }
  | { kind: "refused"; reason: "outside-repo" | "not-plain-file" | "too-large" | "guard-error" };

/** Bounded, symlink-refusing read of a repo-controlled file, anchored to the
 * repo: the path is realpath'd and refused unless it still lands inside the
 * anchor — git preserves symlinks, so a committed `.pi -> elsewhere` (or a
 * symlinked directory component) must not redirect the read to private files.
 * Also refuse anything that is not a plain file (/dev/zero is endless) or
 * above maxBytes (a huge committed REVIEW.md stalls the review before caps
 * can trim it). Only a plain miss (ENOENT/ENOTDIR) defers to the reader — it
 * owns the missing-file story, and tests inject readers for paths not on
 * disk. Any other stat failure (EACCES, ELOOP, fd exhaustion) is refused:
 * reading past a failed guard is exactly what this function exists to
 * prevent. */
export async function readRepoFile(
  anchor: string,
  p: string,
  maxBytes: number,
  read: (p: string) => Promise<string | undefined>,
): Promise<RepoFileRead> {
  try {
    const [realP, realAnchor] = await Promise.all([realpath(p), realpath(anchor)]);
    if (realP !== realAnchor && !realP.startsWith(realAnchor + path.sep))
      return { kind: "refused", reason: "outside-repo" };
    const st = await lstat(realP);
    if (!st.isFile()) return { kind: "refused", reason: "not-plain-file" };
    if (st.size > maxBytes) return { kind: "refused", reason: "too-large" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return { kind: "refused", reason: "guard-error" }; // guard failed: refuse
  }
  const content = await read(p);
  return content === undefined ? { kind: "missing" } : { kind: "ok", content };
}

/** Cap on collected repo guidelines: they ride in every finder/verifier task,
 * and the repo under review controls their length — without a cap a hostile
 * (or merely accidental) huge REVIEW.md crowds out the diff it is supposed
 * to review. Generous: real guidelines are a few hundred words. */
export const GUIDELINES_MAX_CHARS = 16_000;

/** Byte bound for the on-disk read — UTF-8 can spend up to 4 bytes per
 * character, so comparing st.size against the character cap would silently
 * drop any non-ASCII REVIEW.md/AGENTS.md at exactly the budget edge. */
const GUIDELINES_MAX_BYTES = GUIDELINES_MAX_CHARS * 4;

/**
 * Collect repo review instructions: REVIEW.md from the repo root (whole file),
 * plus the closest AGENTS.md "Review guidelines" section for each changed
 * file — a deeper AGENTS.md overrides a shallower one for files under it, and
 * identical sections are deduplicated (most repos repeat root rules).
 */
export async function collectGuidelines(
  repoRoot: string,
  changedFiles: string[],
  deps: GuidelinesDeps,
): Promise<string> {
  const sections: string[] = [];
  // Reads are bounded and symlink-refusing: a reviewed repo controls these
  // files, and git preserves symlinks — an unbounded or followed read lets a
  // hostile REVIEW.md stall the review or pull private files into prompts.
  // Guard-refused files are named in the output: a refused nearer AGENTS.md
  // must visibly fall through to an ancestor, not silently substitute it.
  const refused: string[] = [];
  const reviewMd = await readRepoFile(repoRoot, path.join(repoRoot, "REVIEW.md"), GUIDELINES_MAX_BYTES, deps.readFile);
  if (reviewMd.kind === "refused") refused.push("REVIEW.md");
  if (reviewMd.kind === "ok" && reviewMd.content.trim()) sections.push(`# REVIEW.md\n${reviewMd.content.trim()}`);
  const byText = new Map<string, string>(); // section text -> originating path (first wins)
  for (const file of changedFiles) {
    // Walk from the file's directory up to the root; the first AGENTS.md with
    // a review section wins for this file.
    let dir = path.posix.dirname(file);
    for (;;) {
      const agentPath = dir === "." ? "AGENTS.md" : `${dir}/AGENTS.md`;
      const body = await readRepoFile(repoRoot, path.join(repoRoot, agentPath), GUIDELINES_MAX_BYTES, deps.readFile);
      if (body.kind === "refused") refused.push(agentPath);
      const section = body.kind === "ok" ? extractReviewGuidelines(body.content) : "";
      if (section) {
        if (!byText.has(section)) byText.set(section, agentPath);
        break;
      }
      const parent = path.posix.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  for (const [section, agentPath] of byText) {
    sections.push(`# Review guidelines (${agentPath})\n${section}`);
  }
  // Truncate only the guideline sections; the refusal notice rides outside
  // the budget — a near-cap REVIEW.md must not truncate away the very
  // disclosure that says a nearer AGENTS.md was refused. Deduped: one refused
  // file is reachable from every changed file under it. The name list itself
  // is capped (paths are repo-controlled) so the notice cannot balloon past
  // the cap it sits outside of.
  const joined = sections.join("\n\n");
  const base =
    joined.length <= GUIDELINES_MAX_CHARS
      ? joined
      : `${joined.slice(0, GUIDELINES_MAX_CHARS)}\n\n(guidelines truncated at ${GUIDELINES_MAX_CHARS} characters)`;
  const unique = [...new Set(refused)];
  const shown = unique.slice(0, 10);
  const full =
    shown.length === unique.length ? shown.join(", ") : `${shown.join(", ")}, and ${unique.length - shown.length} more`;
  // Names are repo-controlled paths; slice the rendered list too so the
  // whole notice stays a small fixed margin beyond the cap.
  const names = full.length > 400 ? `${full.slice(0, 400)}…` : full;
  if (unique.length === 0) return base;
  return `${base}\n\n(guideline file(s) skipped — oversized, not a plain file, or a symlink escape: ${names})`;
}
