import { execSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  BASH_TAIL_CAP,
  bashCommandHead,
  buildBashEnv,
  capResultText,
  clampTimeoutMs,
  createTaskRegistry,
  createBashTool,
  createTaskKillTool,
  createTaskRemindTool,
  createTaskTool,
  createTasksCommand,
  DEFAULT_BASH_BG_AFTER_MS,
  DEFAULT_CHECK_IN_IDLE_MS,
  NEVER_ADOPT_MS,
  describeReminders,
  describeRunningTasks,
  type BgTask,
  formatBackgroundedNotice,
  formatDuration,
  formatReminderWake,
  formatSubagentWake,
  formatBashWake,
  getSharedTaskRegistry,
  isWakeMessage,
  logProgressFor,
  MAX_TIMEOUT_MS,
  MIN_CHECK_IN_IDLE_MS,
  outputLogPath,
  parseBashBgAfterMs,
  parseBgAfterMs,
  parseBgCheckInMs,
  parseWakeEnabled,
  piAgentDir,
  resumePersistedTasks,
  stashPath,
  tempOutputLogPath,
  WAKE_TEXT_CAP,
} from "../lib/superbash";
import {
  isProcessAlive,
  killPersistedTask,
  persistentLogPath,
  readTaskMeta,
  taskMetaPath,
  taskStatusPath,
  writeTaskMeta,
  type KillOutcome,
  type PersistentTaskMeta,
} from "../lib/persistent-bash";
import { registerSuperbashExtension } from "../extensions/superbash";

/** First content block of these tools' results is always text. */
const textOf = (r: { content: readonly unknown[] }): string => (r.content[0] as { text: string }).text;

/** Task id from a result that adopted a task (always set once the command has started). */
const idOf = (r: { details: unknown }): string => (r.details as { id: string }).id;

describe("task activity", () => {
  it("tracks overlapping jobs, kill/revive, persistent detach, and idempotent re-adoption", () => {
    let held = 0;
    const registry = createTaskRegistry({
      holdBusy: () => {
        held++;
        return () => {
          held--;
        };
      },
    });
    const a = registry.adopt({ name: "local", kind: "bash", kill() {} });
    const b = registry.adopt({ name: "child", kind: "subagent", kill() {} });
    const persistent = { name: "remote", kind: "bash" as const, persistent: true, kill() {}, detach() {} };
    registry.adopt(persistent, "t-123");
    registry.adopt(persistent, "t-123");
    expect(held).toBe(3);
    registry.remind(a, 1000);
    registry.cancelReminder(a);
    expect(held).toBe(3);
    registry.kill(a);
    registry.kill(a);
    expect(held).toBe(2);
    registry.revive(a);
    registry.revive(a);
    expect(held).toBe(3);
    registry.complete(b, { ok: false, text: "failed", wake: false });
    expect(held).toBe(2);
    registry.killAll({ sparePersistent: true });
    expect(held).toBe(0);
  });

  it("releases even when a wake throws or is disabled", () => {
    for (const wakeEnabled of [true, false]) {
      let held = 0;
      const send = vi.fn(() => {
        throw new Error("session gone");
      });
      const registry = createTaskRegistry({
        wakeEnabled,
        sendUserMessage: send,
        holdBusy: () => {
          held++;
          return () => {
            held--;
          };
        },
      });
      const id = registry.adopt({ name: "job", kind: "bash", kill() {} });
      registry.complete(id, { ok: true, text: "done" });
      expect(held).toBe(0);
      expect(send).toHaveBeenCalledTimes(wakeEnabled ? 1 : 0);
    }
  });

  it("keeps background work busy until completion, including wake delivery", () => {
    let held = 0;
    const registry = createTaskRegistry({
      holdBusy: () => {
        held++;
        return () => {
          held--;
        };
      },
      sendUserMessage: () => expect(held).toBe(1),
    });
    const id = registry.adopt({ name: "test", kind: "bash", kill() {} });
    expect(held).toBe(1);
    registry.complete(id, { ok: true, text: "done" });
    expect(held).toBe(0);
    registry.complete(id, { ok: true, text: "duplicate" });
    expect(held).toBe(0);
  });

  it("daemons hold no activity, count separately in the footer, and stay out of waiting()", () => {
    let held = 0;
    const setStatus = vi.fn();
    const registry = createTaskRegistry({
      holdBusy: () => {
        held++;
        return () => {
          held--;
        };
      },
      setStatus,
      now: () => 1_000,
    });
    const dev = registry.adopt({ name: "npm run dev", kind: "bash", kill() {}, daemon: true });
    expect(held).toBe(0); // not work the session is waiting for
    expect(registry.running().map((t) => t.id)).toEqual([dev]); // still a running task
    expect(registry.waiting()).toEqual([]);
    expect(setStatus).toHaveBeenLastCalledWith("bg", "1 daemon");
    const build = registry.adopt({ name: "vitest", kind: "bash", kill() {} });
    expect(held).toBe(1);
    expect(registry.waiting().map((t) => t.id)).toEqual([build]);
    expect(setStatus).toHaveBeenLastCalledWith("bg", "1 running, 1 daemon");
    registry.complete(build, { ok: true, text: "", wake: false });
    expect(held).toBe(0);
    expect(setStatus).toHaveBeenLastCalledWith("bg", "1 daemon");
    // A daemon's exit still settles and wakes: its exit is news.
    registry.complete(dev, { ok: false, text: "dev server died" });
    expect(registry.get(dev)).toMatchObject({ state: "failed", daemon: true });
    expect(setStatus).toHaveBeenLastCalledWith("bg", undefined);
  });
});

describe("env parsing", () => {
  it("defaults to never adopting and rejects invalid values", () => {
    // Blocking is the norm: adoption only happens when the env knob opts in.
    expect(parseBgAfterMs({})).toBe(NEVER_ADOPT_MS);
    expect(parseBgAfterMs({ PI_SUBAGENT_BG_AFTER_MS: "abc" })).toBe(NEVER_ADOPT_MS);
    expect(parseBgAfterMs({ PI_SUBAGENT_BG_AFTER_MS: "-5" })).toBe(NEVER_ADOPT_MS);
    expect(parseBgAfterMs({ PI_SUBAGENT_BG_AFTER_MS: "" })).toBe(NEVER_ADOPT_MS); // Number("") is 0
    expect(parseBgAfterMs({ PI_SUBAGENT_BG_AFTER_MS: "  " })).toBe(NEVER_ADOPT_MS);
  });

  it("accepts valid thresholds including zero", () => {
    expect(parseBgAfterMs({ PI_SUBAGENT_BG_AFTER_MS: "1500" })).toBe(1500);
    expect(parseBgAfterMs({ PI_SUBAGENT_BG_AFTER_MS: "0" })).toBe(0);
  });

  it('"off"/"never" disables promotion entirely for both knobs', () => {
    expect(parseBgAfterMs({ PI_SUBAGENT_BG_AFTER_MS: "off" })).toBe(NEVER_ADOPT_MS);
    expect(parseBgAfterMs({ PI_SUBAGENT_BG_AFTER_MS: "NEVER" })).toBe(NEVER_ADOPT_MS);
    expect(parseBashBgAfterMs({ PI_BASH_BG_AFTER_MS: "off" })).toBe(Number.POSITIVE_INFINITY);
    expect(parseBashBgAfterMs({ PI_BASH_BG_AFTER_MS: "never" })).toBe(Number.POSITIVE_INFINITY);
  });

  it("parseBashBgAfterMs: same rules under PI_BASH_BG_AFTER_MS", () => {
    expect(parseBashBgAfterMs({})).toBe(DEFAULT_BASH_BG_AFTER_MS);
    expect(parseBashBgAfterMs({ PI_BASH_BG_AFTER_MS: "abc" })).toBe(DEFAULT_BASH_BG_AFTER_MS);
    expect(parseBashBgAfterMs({ PI_BASH_BG_AFTER_MS: "-5" })).toBe(DEFAULT_BASH_BG_AFTER_MS);
    expect(parseBashBgAfterMs({ PI_BASH_BG_AFTER_MS: "" })).toBe(DEFAULT_BASH_BG_AFTER_MS); // Number("") is 0
    expect(parseBashBgAfterMs({ PI_BASH_BG_AFTER_MS: "1500" })).toBe(1500);
    expect(parseBashBgAfterMs({ PI_BASH_BG_AFTER_MS: "0" })).toBe(0); // 0 = behave like background
    // The subagent knob must not leak into the bash tool's window.
    expect(parseBashBgAfterMs({ PI_SUBAGENT_BG_AFTER_MS: "1" })).toBe(DEFAULT_BASH_BG_AFTER_MS);
  });

  it("treats 0/false/no/off as wake disabled and everything else enabled", () => {
    for (const off of ["0", "false", "no", "off", "OFF", " no "]) {
      expect(parseWakeEnabled({ PI_BG_WAKE: off })).toBe(false);
    }
    expect(parseWakeEnabled({})).toBe(true);
    expect(parseWakeEnabled({ PI_BG_WAKE: "1" })).toBe(true);
    expect(parseWakeEnabled({ PI_BG_WAKE: "yes" })).toBe(true);
  });

  it("parseBgCheckInMs: 15m by default; off/never and any zero spelling disable it", () => {
    expect(DEFAULT_CHECK_IN_IDLE_MS).toBe(15 * 60_000);
    expect(parseBgCheckInMs({})).toBe(DEFAULT_CHECK_IN_IDLE_MS);
    expect(parseBgCheckInMs({ PI_BG_CHECK_IN_MS: "  " })).toBe(DEFAULT_CHECK_IN_IDLE_MS);
    for (const off of ["0", "0.0", "00", "off", "never", " OFF "]) {
      expect(parseBgCheckInMs({ PI_BG_CHECK_IN_MS: off }), off).toBe(Number.POSITIVE_INFINITY);
    }
  });

  it("parseBgCheckInMs: keeps valid intervals, clamps into schedulable range, garbage falls back", () => {
    expect(parseBgCheckInMs({ PI_BG_CHECK_IN_MS: "600000" })).toBe(600_000);
    expect(parseBgCheckInMs({ PI_BG_CHECK_IN_MS: "9.5e5" })).toBe(950_000);
    // Floored: every check-in costs the agent a turn.
    expect(parseBgCheckInMs({ PI_BG_CHECK_IN_MS: "500" })).toBe(MIN_CHECK_IN_IDLE_MS);
    expect(parseBgCheckInMs({ PI_BG_CHECK_IN_MS: String(MAX_TIMEOUT_MS + 5) })).toBe(MAX_TIMEOUT_MS);
    for (const bad of ["abc", "-5", "Infinity", "NaN"]) {
      expect(parseBgCheckInMs({ PI_BG_CHECK_IN_MS: bad }), bad).toBe(DEFAULT_CHECK_IN_IDLE_MS);
    }
  });
});

describe("capResultText", () => {
  it("passes short text through untouched", () => {
    expect(capResultText("short", "/tmp/s", "t-1134z8v")).toEqual({ text: "short" });
  });

  it("stashes over-cap text beside the session and points at the file", () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "bg-cap-"));
    const long = "x".repeat(WAKE_TEXT_CAP + 100);
    const { text, resultPath } = capResultText(long, sessionDir, "t-1134z8v");
    expect(resultPath).toBe(stashPath(sessionDir, "t-1134z8v"));
    expect(text.startsWith("x".repeat(WAKE_TEXT_CAP))).toBe(true);
    expect(text).toContain(`full reply: ${resultPath}`);
    expect(readFileSync(resultPath!, "utf8")).toBe(long);
  });

  it("hard-truncates when there is no session dir, saying so", () => {
    const long = "y".repeat(WAKE_TEXT_CAP + 10);
    const { text, resultPath } = capResultText(long, undefined, "t-1134z8v");
    expect(resultPath).toBeUndefined();
    expect(text).toContain("no session dir");
    expect(text.length).toBeLessThanOrEqual(WAKE_TEXT_CAP + 100);
  });

  it("fails open when the stash write fails", () => {
    // A file where a directory is needed: mkdir fails, the text survives.
    const notADir = join(tmpdir(), `bg-notdir-${Date.now()}`);
    writeFileSync(notADir, "occupied");
    const long = "z".repeat(WAKE_TEXT_CAP + 10);
    const { text } = capResultText(long, notADir, "t-1134z8v");
    expect(text).toContain("stashing the full reply failed");
  });
});

describe("buildBashEnv", () => {
  it("prepends pi's bin dir to PATH when missing and never duplicates it", () => {
    expect(buildBashEnv({ PATH: "/usr/bin" }, { agentDir: "/agent" }).PATH).toBe("/agent/bin:/usr/bin");
    expect(buildBashEnv({ PATH: "/agent/bin:/usr/bin" }, { agentDir: "/agent" }).PATH).toBe("/agent/bin:/usr/bin");
  });

  it("strips inherited PI_* session vars and re-adds this session's", () => {
    const env = buildBashEnv(
      { PI_SESSION_ID: "stale", PI_MODEL: "old", PI_REASONING_LEVEL: "high", PATH: "/usr/bin" },
      { sessionId: "s1", sessionFile: "/s.jsonl", provider: "p1", model: "m1" },
    );
    expect(env.PI_SESSION_ID).toBe("s1");
    expect(env.PI_SESSION_FILE).toBe("/s.jsonl");
    expect(env.PI_PROVIDER).toBe("p1");
    expect(env.PI_MODEL).toBe("m1");
    expect(env.PI_REASONING_LEVEL).toBeUndefined(); // not re-added without a level
  });

  it("omits provider and model unless both are present", () => {
    expect(buildBashEnv({}, { provider: "p1", model: "m1", thinkingLevel: "low" })).toMatchObject({
      PI_PROVIDER: "p1",
      PI_MODEL: "m1",
      PI_REASONING_LEVEL: "low",
    });
    expect(buildBashEnv({}, { model: "m1" }).PI_MODEL).toBeUndefined();
    expect(buildBashEnv({}, { provider: "p1" }).PI_PROVIDER).toBeUndefined();
  });

  it("leaves the base env otherwise untouched", () => {
    expect(buildBashEnv({ HOME: "/home/x" }, {})).toEqual({ HOME: "/home/x" });
  });
});

describe("piAgentDir", () => {
  it("defaults to ~/.pi/agent and honors PI_CODING_AGENT_DIR including ~", () => {
    expect(piAgentDir({})).toBe(join(homedir(), ".pi", "agent"));
    expect(piAgentDir({ PI_CODING_AGENT_DIR: "~/.custom" })).toBe(join(homedir(), ".custom"));
    expect(piAgentDir({ PI_CODING_AGENT_DIR: "/abs/dir" })).toBe("/abs/dir");
  });
});

describe("output log paths", () => {
  it("nests command logs under tasks/ beside the session", () => {
    expect(outputLogPath("/sessions/s1", "t-1134z8v")).toBe(join("/sessions/s1", "tasks", "t-1134z8v.log"));
  });

  it("falls back to a temp file named after the task", () => {
    expect(tempOutputLogPath("t-1134z8v")).toBe(join(tmpdir(), "pi-task-t-1134z8v.log"));
  });
});

describe("formatDuration", () => {
  it("formats seconds, minutes, and hours", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(38_000)).toBe("38s");
    expect(formatDuration(252_000)).toBe("4m12s");
    expect(formatDuration(300_000)).toBe("5m");
    expect(formatDuration(3_600_000)).toBe("1h");
    expect(formatDuration(3_900_000)).toBe("1h5m");
  });
});

describe("formatSubagentWake", () => {
  it("formats completion with usage and body", () => {
    const text = formatSubagentWake("reviewer", "t-1134z8v", {
      ok: true,
      durationMs: 252_000,
      text: "All clear.",
      usageLine: "105 tokens (100 in / 5 out), $0.120",
    });
    expect(text).toContain('[background] subagent "reviewer" (t-1134z8v, 4m12s) completed');
    expect(text).toContain("105 tokens");
    expect(text).toContain("All clear.");
  });

  it("formats failure with the error message", () => {
    const text = formatSubagentWake("reviewer", "t-1134z9w", { ok: false, durationMs: 5_000, text: "boom happened" });
    expect(text).toContain('[background] subagent "reviewer" (t-1134z9w, 5s) failed');
    expect(text).toContain("boom happened");
  });
});

describe("formatReminderWake", () => {
  const task = { id: "t-1134z8v", name: "npm test", kind: "bash", state: "running", startedAt: 0 } as const;

  it("reports the task, elapsed time, and note", () => {
    expect(formatReminderWake(task, 252_000, "check the build")).toBe(
      "[reminder] t-1134z8v (bash, 4m12s) still running — check the build" +
        "\nNothing here needs action: end your turn unless you'd act differently at a later check-in. A long elapsed time alone is not a reason to kill or restart — the completion wake is automatic; kill only if the result is no longer wanted.",
    );
  });

  it("omits the note when none was given", () => {
    expect(formatReminderWake(task, 30_000)).toBe(
      "[reminder] t-1134z8v (bash, 30s) still running\nNothing here needs action: end your turn unless you'd act differently at a later check-in. A long elapsed time alone is not a reason to kill or restart — the completion wake is automatic; kill only if the result is no longer wanted.",
    );
  });

  it("includes the task's progress line when it has one", () => {
    const withProgress = { ...task, progress: () => "new output since the last look (10B):\nhi" };
    expect(formatReminderWake(withProgress, 30_000)).toContain(
      "still running\nnew output since the last look (10B):\nhi\nNothing here needs action",
    );
  });

  it("falls back to a no-activity note for a subagent with no progress to report", () => {
    const subagentTask = { ...task, kind: "subagent" } as const;
    expect(formatReminderWake(subagentTask, 30_000)).toContain("no activity reported yet");
  });
  it("degrades gracefully when a progress reader throws (timer context, no host crash)", () => {
    const throwing = {
      ...task,
      kind: "subagent",
      progress: () => {
        throw new Error("boom");
      },
    } as const;
    expect(() => formatReminderWake(throwing, 30_000)).not.toThrow();
    expect(formatReminderWake(throwing, 30_000)).toContain("no activity reported yet");
  });

  it("names the trigger and the next check-in for an automatic one", () => {
    const chatty = { ...task, progress: () => "new output since the last look (10B):\nhi" };
    expect(formatReminderWake(chatty, 900_000, undefined, { idleIntervalMs: 900_000 })).toBe(
      "[reminder] t-1134z8v (bash, 15m) still running — automatic check-in: 15m passed with no check" +
        "\nnew output since the last look (10B):\nhi" +
        "\nNothing here needs action: end your turn unless you'd act differently at a later check-in. A long elapsed time alone is not a reason to kill or restart — the completion wake is automatic; kill only if the result is no longer wanted. The next automatic check-in follows in 15m unless you peek with task t-1134z8v first.",
    );
  });
});

describe("isWakeMessage", () => {
  it("recognizes every wake this package writes", () => {
    // Pins all three formatters to the predicate: a new wake shape must
    // update isWakeMessage too, or wake-driven starts regress to counting
    // as agent turns (the todo churn bug).
    expect(
      isWakeMessage(
        formatBashWake({ command: "npm test", id: "t-1134z8v", status: "exited 0", durationMs: 1, output: "" }),
      ),
    ).toBe(true);
    expect(isWakeMessage(formatSubagentWake("reviewer", "t-1134z8v", { ok: true, durationMs: 1, text: "" }))).toBe(
      true,
    );
    expect(
      isWakeMessage(
        formatReminderWake({ id: "t-1134z8v", name: "npm test", kind: "bash", state: "running", startedAt: 0 }, 1),
      ),
    ).toBe(true);
    // The automatic check-in and the daemon exit ride the same prefixes.
    expect(
      isWakeMessage(
        formatReminderWake(
          { id: "t-1134z8v", name: "npm test", kind: "bash", state: "running", startedAt: 0 },
          1,
          undefined,
          { idleIntervalMs: 900_000 },
        ),
      ),
    ).toBe(true);
    expect(
      isWakeMessage(
        formatBashWake({
          command: "npm run dev",
          id: "t-1134z8v",
          status: "exited 1",
          durationMs: 1,
          output: "",
          daemon: true,
        }),
      ),
    ).toBe(true);
  });

  it("rejects agent- or user-written text", () => {
    expect(isWakeMessage("[background] subagent (t-1, 5s) completed:")).toBe(false); // malformed header
    expect(isWakeMessage("[reminder] not-a-task still running")).toBe(false);
    expect(isWakeMessage("continue waiting")).toBe(false);
    expect(isWakeMessage("")).toBe(false);
    expect(isWakeMessage(undefined)).toBe(false);
  });
});

describe("describeReminders", () => {
  it("is empty when there are no check-ins", () => {
    expect(describeReminders([])).toBe("");
  });

  it("lists check-ins with duration and note", () => {
    expect(describeReminders([{ id: "t-1134z8v", ms: 300_000, note: "check the build" }])).toBe(
      "\nCheck-ins:\n  t-1134z8v in 5m — check the build",
    );
    expect(describeReminders([{ id: "t-1134z9w", ms: 60_000 }])).toBe("\nCheck-ins:\n  t-1134z9w in 1m");
  });

  it("shows the time left when a clock is given, and labels the registry's own check-in", () => {
    const listing = [
      { id: "t-a", ms: 900_000, automatic: true, dueAt: 901_000 },
      { id: "t-b", ms: 300_000, note: "check the build", dueAt: 301_000 },
    ];
    expect(describeReminders(listing, 11_000)).toBe(
      "\nCheck-ins:\n  t-a in 14m50s — automatic idle check-in\n  t-b in 4m50s — check the build",
    );
    // A check-in past due reads as due now, never negative.
    expect(describeReminders([{ id: "t-c", ms: 1000, dueAt: 500 }], 5_000)).toBe("\nCheck-ins:\n  t-c in 0s");
  });
});

describe("describeRunningTasks", () => {
  it("lists nothing when idle, and marks persistent and daemon tasks", () => {
    expect(describeRunningTasks([])).toBe("No background tasks running.");
    const p: BgTask = {
      id: "t-a",
      name: "npm run build",
      kind: "bash",
      state: "running",
      startedAt: 1_000,
      persistent: true,
    };
    const f: BgTask = { id: "t-b", name: "vitest", kind: "bash", state: "running", startedAt: 1_000 };
    expect(describeRunningTasks([p, f], 4_000)).toBe("t-a (bash, persistent, 3s) npm run build\nt-b (bash, 3s) vitest");
    const dev: BgTask = {
      id: "t-c",
      name: "npm run dev",
      kind: "bash",
      state: "running",
      startedAt: 1_000,
      daemon: true,
      persistent: true,
    };
    expect(describeRunningTasks([dev], 4_000)).toBe("t-c (bash, persistent, daemon, 3s) npm run dev");
  });

  it("shows a running subagent's progress but leaves bash output alone (it is consuming)", () => {
    const sub: BgTask = {
      id: "t-s",
      name: "reviewer",
      kind: "subagent",
      state: "running",
      startedAt: 1_000,
      progress: () => "3 turns · running bash",
    };
    const bash: BgTask = {
      id: "t-b",
      name: "build",
      kind: "bash",
      state: "running",
      startedAt: 1_000,
      progress: () => "CONSUMING-OUTPUT",
    };
    const text = describeRunningTasks([sub, bash], 4_000);
    expect(text).toContain("t-s (subagent, 3s) reviewer — 3 turns · running bash");
    expect(text).toContain("t-b (bash, 3s) build");
    expect(text).not.toContain("CONSUMING-OUTPUT");
  });

  it("does not throw when a subagent progress reader throws", () => {
    const sub: BgTask = {
      id: "t-s",
      name: "r",
      kind: "subagent",
      state: "running",
      startedAt: 1_000,
      progress: () => {
        throw new Error("boom");
      },
    };
    expect(() => describeRunningTasks([sub], 2_000)).not.toThrow();
    expect(describeRunningTasks([sub], 2_000)).toContain("t-s (subagent, 1s) r");
  });
});

describe("formatBackgroundedNotice", () => {
  it("keeps the regular contracts intact and explains a daemon instead", () => {
    expect(formatBackgroundedNotice({ id: "t-1", head: "vitest" })).toMatch(
      /^Backgrounded \(t-1\): vitest\nThe command keeps running in the background\. /,
    );
    expect(formatBackgroundedNotice({ id: "t-1", head: "vitest" })).toContain(
      "don't arm a check-in just to wait — the result arrives on its own. Peek at it with task t-1; stop it with task_kill t-1. Any timeout you passed still applies.",
    );
    expect(formatBackgroundedNotice({ id: "t-1", head: "vitest", persistent: true })).toMatch(
      /^Backgrounded \(t-1, persistent\): vitest\nThe command keeps running in its own process group/,
    );

    const daemon = formatBackgroundedNotice({ id: "t-1", head: "npm run dev", daemon: true });
    expect(daemon).toMatch(
      /^Backgrounded \(t-1, daemon\): npm run dev\nThe command keeps running in the background and is not expected to exit: /,
    );
    expect(daemon).toContain("is not work the session is waiting on and gets no automatic check-ins");
    expect(daemon).toContain("you are woken only if it exits, which for a daemon is news");
    expect(daemon).toContain("Peek at it with task t-1 when you need its output");
    expect(daemon).toContain(
      "stop it with task_kill t-1 when it is no longer needed. Any timeout you passed still applies.",
    );
    expect(daemon).toContain(
      "It is not durable: after /reload or a restart nothing tracks it, so start it again if you still need it.",
    );
    expect(daemon).not.toContain("completion wake"); // nothing is awaited
    expect(daemon).not.toContain("task_remind");

    const durable = formatBackgroundedNotice({ id: "t-1", head: "npm run dev", daemon: true, persistent: true });
    expect(durable).toMatch(
      /^Backgrounded \(t-1, persistent, daemon\): npm run dev\nThe command keeps running in its own process group/,
    );
    expect(durable).toContain("it survives /reload, pi exiting, and restarting");
    expect(durable).toContain("after a reload or restart, the session reports that exit");
    expect(durable).not.toContain("not durable");
  });
});

describe("shared task registry holder", () => {
  it("connects a writer and a reader holding separate module instances (pi's per-extension jiti loader)", async () => {
    // The query makes Vite evaluate a second, independent copy of the module —
    // the shape pi produces when two extension files import lib/superbash
    // through separate jiti caches. A module-scoped holder would silently
    // never connect the two; the Symbol.for process-global must.
    const modA = await import("../lib/superbash");
    // Non-literal specifier so tsc does not try to resolve the query as a
    // module path; Vite still treats it as a distinct module id.
    const query = "../lib/superbash?instance=b";
    const modB = (await import(query)) as typeof modA;
    // Guard against the infra deduping the two imports (which would make this
    // test vacuous): distinct instances have distinct function identities.
    expect(modB.createTaskRegistry).not.toBe(modA.createTaskRegistry);

    const registry = modA.createTaskRegistry();
    modA.publishSharedTaskRegistry(registry);
    expect(modB.getSharedTaskRegistry()).toBe(registry);

    // And the reader's view stays live: adopt via the writer, see it run.
    const id = modA.getSharedTaskRegistry()!.adopt({ name: "gpu", kind: "bash", kill: () => {} });
    expect(modB.getSharedTaskRegistry()!.isRunning(id)).toBe(true);
  });
});

describe("createTaskRegistry", () => {
  function makeDeps() {
    const sendUserMessage = vi.fn();
    const notify = vi.fn();
    const setStatus = vi.fn();
    let tick = 1000;
    const registry = createTaskRegistry({
      sendUserMessage,
      notify,
      setStatus,
      now: () => (tick += 1000),
    });
    return { registry, sendUserMessage, notify, setStatus };
  }

  it("swallows a throwing wake channel instead of surfacing an unhandled rejection", () => {
    const registry = createTaskRegistry({
      sendUserMessage: () => {
        throw new Error("channel down");
      },
      notify: vi.fn(),
      setStatus: vi.fn(),
      now: () => 1000,
    });
    const id = registry.adopt({ name: "a", kind: "subagent", kill: () => undefined });
    expect(() => registry.complete(id, { ok: true, text: "wake" })).not.toThrow();
    expect(registry.running()).toHaveLength(0); // still consumed fire-once
  });

  it("swallows an async wake-channel rejection instead of crashing the host late", async () => {
    const registry = createTaskRegistry({
      sendUserMessage: () => Promise.reject(new Error("channel down late")),
      notify: vi.fn(),
      setStatus: vi.fn(),
      now: () => 1000,
    });
    const id = registry.adopt({ name: "a", kind: "subagent", kill: () => undefined });
    expect(() => registry.complete(id, { ok: true, text: "wake" })).not.toThrow();
    // Flush the microtask queue: an unsilenced rejection fails the test run.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(registry.running()).toHaveLength(0);
  });

  it("adopts with time-based ids, unique even for same-millisecond tasks", () => {
    const t0 = 1_750_000_000_000;
    let tick = t0;
    const registry = createTaskRegistry({ now: () => tick });
    const a = registry.adopt({ name: "a", kind: "subagent", kill: () => undefined });
    const b = registry.adopt({ name: "b", kind: "subagent", kill: () => undefined });
    // "t-" + base36 ms; same-millisecond adopts advance the clock by 1ms.
    expect(a).toBe(`t-${t0.toString(36)}`);
    expect(b).toBe(`t-${(t0 + 1).toString(36)}`);
    expect(a).not.toBe(b);
    expect(registry.running().map((t) => t.id)).toEqual([a, b]);
    expect(registry.running()[0]).toMatchObject({ id: a, name: "a", kind: "subagent", state: "running" });
  });

  it("lists running tasks oldest first", () => {
    const registry = createTaskRegistry({ now: () => 5_000 });
    const a = registry.adopt({ name: "a", kind: "subagent", kill: () => undefined });
    const b = registry.adopt({ name: "b", kind: "subagent", kill: () => undefined });
    // Same start tick: insertion order is preserved (stable sort).
    expect(registry.running().map((t) => t.id)).toEqual([a, b]);
  });

  it("completes with exactly one wake and notification, at the right levels", () => {
    const { registry, sendUserMessage, notify } = makeDeps();
    const id = registry.adopt({ name: "a", kind: "subagent", kill: () => undefined });
    registry.complete(id, { ok: true, text: "done wake" });
    registry.complete(id, { ok: true, text: "done wake" }); // fire-once: ignored
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage).toHaveBeenCalledWith("done wake");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("done wake"), "info");
    expect(registry.running()).toHaveLength(0);
  });

  it("records the status line on the settled task", () => {
    const { registry } = makeDeps();
    const id = registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
    registry.complete(id, { ok: true, text: "wake", status: "exited 0" });
    expect(registry.get(id)).toMatchObject({ state: "done", status: "exited 0" });
  });

  it("wake: false records the outcome without messaging", () => {
    const { registry, sendUserMessage, notify } = makeDeps();
    const id = registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
    registry.complete(id, { ok: true, text: "exited 0", status: "exited 0", wake: false });
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(registry.get(id)?.state).toBe("done");
  });

  it("notifies failures at error level", () => {
    const { registry, notify } = makeDeps();
    const id = registry.adopt({ name: "a", kind: "subagent", kill: () => undefined });
    registry.complete(id, { ok: false, text: "failed wake" });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("failed wake"), "error");
  });

  it("ignores completion for unknown tasks", () => {
    const { registry, sendUserMessage } = makeDeps();
    registry.complete("t-nope", { ok: true, text: "wake" });
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("suppresses the wake but keeps the notification when wakes are disabled", () => {
    const sendUserMessage = vi.fn();
    const notify = vi.fn();
    const registry = createTaskRegistry({ sendUserMessage, notify, wakeEnabled: false });
    const id = registry.adopt({ name: "a", kind: "subagent", kill: () => undefined });
    registry.complete(id, { ok: true, text: "wake" });
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("killAll kills running children, skips finished ones, silences their wakes, and returns the count", () => {
    const { registry, sendUserMessage } = makeDeps();
    const kills: string[] = [];
    const id1 = registry.adopt({ name: "a", kind: "subagent", kill: () => kills.push("a") });
    const id2 = registry.adopt({ name: "b", kind: "subagent", kill: () => kills.push("b") });
    registry.complete(id2, { ok: true, text: "b done" });
    expect(registry.killAll()).toBe(1); // b already finished
    expect(kills).toEqual(["a"]);
    expect(sendUserMessage).toHaveBeenCalledTimes(1); // only b's completion
    // The killed child's close event lands after killAll: no wake for it.
    registry.complete(id1, { ok: false, text: "a was killed" });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(registry.killAll()).toBe(0); // nothing left running
  });

  it("killAll({sparePersistent:true}) detaches persistent tasks — no kill, no wake, gone from the registry", () => {
    const { registry, sendUserMessage } = makeDeps();
    const kills: string[] = [];
    const detach = vi.fn();
    const pid = registry.adopt({
      name: "persist",
      kind: "bash",
      kill: () => kills.push("p"),
      persistent: true,
      detach,
    });
    registry.adopt({ name: "plain", kind: "bash", kill: () => kills.push("f") });
    expect(registry.killAll({ sparePersistent: true })).toBe(1); // only the plain one killed
    expect(kills).toEqual(["f"]);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(registry.get(pid)).toBeUndefined(); // spared = unknown to this registry
    expect(registry.running()).toHaveLength(0);
    expect(sendUserMessage).not.toHaveBeenCalled();
    // A late settle attempt after detach is a no-op for an unknown task.
    expect(() => registry.complete(pid, { ok: true, text: "late" })).not.toThrow();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("plain killAll still kills persistent tasks — sparing is opt-in per call", () => {
    const registry = createTaskRegistry({ now: () => 1000 });
    const kills: string[] = [];
    registry.adopt({
      name: "persist",
      kind: "bash",
      kill: () => kills.push("p"),
      persistent: true,
      detach: () => undefined,
    });
    expect(registry.killAll()).toBe(1);
    expect(kills).toEqual(["p"]);
  });

  it("spare cancels every pending check-in before detaching", () => {
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const registry = createTaskRegistry({
      sendUserMessage: vi.fn(),
      notify: vi.fn(),
      now: () => 1000,
      schedule: (fn, ms) => {
        const t = { fn, ms, cancelled: false };
        timers.push(t);
        return t;
      },
      unschedule: (h) => {
        (h as { cancelled: boolean }).cancelled = true;
      },
    });
    const id = registry.adopt({
      name: "p",
      kind: "bash",
      kill: () => undefined,
      persistent: true,
      detach: () => undefined,
    });
    registry.remind(id, 5_000);
    expect(timers).toHaveLength(2); // the idle check-in armed at adopt, then the explicit one
    registry.killAll({ sparePersistent: true });
    expect(timers.map((t) => t.cancelled)).toEqual([true, true]);
    expect(registry.reminders()).toEqual([]);
  });

  it("maintains the footer status across transitions", () => {
    const { registry, setStatus } = makeDeps();
    const id1 = registry.adopt({ name: "a", kind: "subagent", kill: () => undefined });
    registry.adopt({ name: "b", kind: "subagent", kill: () => undefined });
    expect(setStatus).toHaveBeenLastCalledWith("bg", "2 running");
    registry.complete(id1, { ok: true, text: "wake" });
    expect(setStatus).toHaveBeenLastCalledWith("bg", "1 running");
    registry.killAll();
    expect(setStatus).toHaveBeenLastCalledWith("bg", undefined);
  });

  describe("check-ins (remind)", () => {
    // Explicit check-ins in isolation: the registry's automatic idle check-in
    // is off, so timer indices and shapes stay unambiguous. The interplay
    // with the automatic one has its own suite below.
    function remindDeps() {
      const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
      const sendUserMessage = vi.fn();
      const notify = vi.fn();
      const registry = createTaskRegistry({
        sendUserMessage,
        notify,
        now: () => 1000,
        checkInIdleMs: 0,
        schedule: (fn, ms) => {
          const t = { fn, ms, cancelled: false };
          timers.push(t);
          return t;
        },
        unschedule: (h) => {
          (h as { cancelled: boolean }).cancelled = true;
        },
      });
      return { registry, sendUserMessage, notify, timers };
    }

    it("arms, re-arms (replacing), and cancels check-ins", () => {
      const d = remindDeps();
      const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
      expect(d.registry.remind(id, 300_000, "first")).toBe(true);
      expect(d.registry.reminderFor(id)).toEqual({ ms: 300_000, note: "first", dueAt: 301_000 });
      expect(d.registry.remind(id, 600_000, "second")).toBe(true); // re-arm replaces
      expect(d.registry.reminderFor(id)).toEqual({ ms: 600_000, note: "second", dueAt: 601_000 });
      expect(d.timers[0].cancelled).toBe(true); // the first timer was withdrawn
      expect(d.registry.cancelReminder(id)).toBe(true);
      expect(d.registry.reminderFor(id)).toBeUndefined();
      expect(d.registry.cancelReminder(id)).toBe(false);
    });

    it("refuses check-ins for unknown or settled tasks", () => {
      const d = remindDeps();
      expect(d.registry.remind("t-nope", 1000)).toBe(false);
      const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
      d.registry.complete(id, { ok: true, text: "done" });
      expect(d.registry.remind(id, 1000)).toBe(false);
    });

    it("fires exactly one wake when the task is still running", () => {
      const d = remindDeps();
      const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
      d.registry.remind(id, 300_000, "check the build");
      d.timers[0].fn();
      expect(d.sendUserMessage).toHaveBeenCalledTimes(1);
      expect(d.sendUserMessage).toHaveBeenCalledWith(
        `[reminder] ${id} (bash, 0s) still running — check the build` +
          "\nNothing here needs action: end your turn unless you'd act differently at a later check-in. A long elapsed time alone is not a reason to kill or restart — the completion wake is automatic; kill only if the result is no longer wanted.",
      );
      d.timers[0].fn(); // fire-once: the second fire is a no-op
      expect(d.sendUserMessage).toHaveBeenCalledTimes(1);
    });

    it("drops the check-in when the task settles first", () => {
      const d = remindDeps();
      const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
      d.registry.remind(id, 300_000, "check the build");
      d.registry.complete(id, { ok: true, text: "done", status: "exited 0" });
      expect(d.registry.reminderFor(id)).toBeUndefined(); // completion withdraws it
      d.timers[0].fn(); // a stray fire after settlement must be silent
      expect(d.sendUserMessage).toHaveBeenCalledTimes(1); // only the completion wake
    });

    it("kills withdraw the pending check-in", () => {
      const d = remindDeps();
      const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
      d.registry.remind(id, 300_000);
      d.registry.kill(id);
      expect(d.registry.reminderFor(id)).toBeUndefined();
      d.timers[0].fn();
      expect(d.sendUserMessage).not.toHaveBeenCalled();
    });
  });

  describe("automatic check-ins (the idle floor)", () => {
    /** Fake timers and a hand-set clock: nothing fires or advances on its own. */
    function idleDeps(extra: { checkInIdleMs?: number | (() => number); wakeEnabled?: boolean } = {}) {
      const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
      const sendUserMessage = vi.fn();
      const clock = { tick: 1_000 };
      const registry = createTaskRegistry({
        sendUserMessage,
        notify: vi.fn(),
        now: () => clock.tick,
        schedule: (fn, ms) => {
          const t = { fn, ms, cancelled: false };
          timers.push(t);
          return t;
        },
        unschedule: (h) => {
          (h as { cancelled: boolean }).cancelled = true;
        },
        ...extra,
      });
      return { registry, sendUserMessage, timers, clock };
    }

    const NOTHING_TO_DO =
      "\nNothing here needs action: end your turn unless you'd act differently at a later check-in. A long elapsed time alone is not a reason to kill or restart — the completion wake is automatic; kill only if the result is no longer wanted.";

    it("arms one at adopt, fires it with the new output, re-arms, and withdraws it on settle", () => {
      const d = idleDeps();
      let looks = 0;
      const id = d.registry.adopt({
        name: "build",
        kind: "bash",
        kill() {},
        progress: () => `new output, look ${++looks}`,
      });
      expect(d.timers).toHaveLength(1);
      expect(d.timers[0].ms).toBe(DEFAULT_CHECK_IN_IDLE_MS);
      expect(d.registry.reminderFor(id)).toEqual({ ms: 900_000, automatic: true, dueAt: 901_000 });

      d.clock.tick += 900_000; // 15m with no check
      d.timers[0].fn();
      expect(d.sendUserMessage).toHaveBeenCalledTimes(1);
      expect(d.sendUserMessage).toHaveBeenCalledWith(
        `[reminder] ${id} (bash, 15m) still running — automatic check-in: 15m passed with no check\nnew output, look 1` +
          `${NOTHING_TO_DO} The next automatic check-in follows in 15m unless you peek with task ${id} first.`,
      );
      // Re-armed from the fire: a task left alone is checked again, and again.
      expect(d.timers).toHaveLength(2);
      expect(d.timers[1].ms).toBe(DEFAULT_CHECK_IN_IDLE_MS);
      expect(d.registry.reminderFor(id)).toEqual({ ms: 900_000, automatic: true, dueAt: 1_801_000 });

      d.registry.complete(id, { ok: true, text: "done" });
      expect(d.sendUserMessage).toHaveBeenCalledTimes(2); // the check-in, then the completion wake
      expect(d.timers[1].cancelled).toBe(true);
      expect(d.registry.reminderFor(id)).toBeUndefined();
      d.timers[1].fn(); // a stray fire after settlement must be silent
      expect(d.sendUserMessage).toHaveBeenCalledTimes(2);
    });

    it("covers subagent tasks too, carrying their live progress", () => {
      const d = idleDeps();
      const id = d.registry.adopt({
        name: "reviewer",
        kind: "subagent",
        kill() {},
        progress: () => "3 turns · 14 tool calls · running bash",
      });
      d.clock.tick += 900_000;
      d.timers[0].fn();
      expect(d.sendUserMessage).toHaveBeenCalledWith(
        `[reminder] ${id} (subagent, 15m) still running — automatic check-in: 15m passed with no check` +
          `\n3 turns · 14 tool calls · running bash${NOTHING_TO_DO} The next automatic check-in follows in 15m unless you peek with task ${id} first.`,
      );
    });

    it("an explicit check-in replaces the idle one and owns the cadence until it fires; the idle cadence resumes after", () => {
      const d = idleDeps();
      const id = d.registry.adopt({ name: "a", kind: "bash", kill() {} });
      d.registry.remind(id, 60_000, "check the build");
      expect(d.timers[0].cancelled).toBe(true); // the idle one stood down
      expect(d.registry.reminderFor(id)).toMatchObject({ ms: 60_000, note: "check the build" });
      expect(d.registry.reminderFor(id)?.automatic).toBeUndefined();

      // Half an hour later the explicit timer fires (late, as far as its own
      // delay goes): no idle fire preceded it — the agent chose this moment.
      d.clock.tick += 1_800_000;
      d.timers[1].fn();
      expect(d.sendUserMessage).toHaveBeenCalledTimes(1);
      expect(d.sendUserMessage).toHaveBeenCalledWith(
        `[reminder] ${id} (bash, 30m) still running — check the build${NOTHING_TO_DO}`,
      );
      // That fire was a check: the idle floor is back underneath.
      expect(d.timers).toHaveLength(3);
      expect(d.registry.reminderFor(id)).toMatchObject({ ms: 900_000, automatic: true });
    });

    it("a peek restarts the idle clock, and `seen` advances the check-in channel past what it showed", () => {
      const d = idleDeps();
      const progress = vi.fn().mockReturnValueOnce("new output: a\n").mockReturnValueOnce("new output: b\n");
      const id = d.registry.adopt({ name: "a", kind: "bash", kill() {}, progress });

      d.clock.tick += 600_000; // the agent looks at minute 10
      d.registry.checkIn(id, { seen: true });
      expect(progress).toHaveBeenCalledTimes(1); // the look consumed the channel's delta
      expect(d.timers[0].cancelled).toBe(true);
      expect(d.registry.reminderFor(id)).toEqual({ ms: 900_000, automatic: true, dueAt: 1_501_000 });

      d.clock.tick += 900_000; // 15m after the look, not after adoption
      d.timers[1].fn();
      expect(d.sendUserMessage).toHaveBeenCalledWith(
        `[reminder] ${id} (bash, 25m) still running — automatic check-in: 15m passed with no check\nnew output: b\n\nNothing here needs action: end your turn unless you'd act differently at a later check-in. A long elapsed time alone is not a reason to kill or restart — the completion wake is automatic; kill only if the result is no longer wanted. The next automatic check-in follows in 15m unless you peek with task ${id} first.`,
      );
    });

    it("a peek leaves an explicitly armed check-in alone", () => {
      const d = idleDeps();
      const id = d.registry.adopt({ name: "a", kind: "bash", kill() {} });
      d.registry.remind(id, 5_000, "mine");
      d.registry.checkIn(id);
      expect(d.timers).toHaveLength(2); // nothing re-armed
      expect(d.timers[1].cancelled).toBe(false);
      expect(d.registry.reminderFor(id)).toMatchObject({ ms: 5_000, note: "mine" });
    });

    it("cancelling restarts the idle check-in from now — it is not a way to silence a task", () => {
      const d = idleDeps();
      const id = d.registry.adopt({ name: "a", kind: "bash", kill() {} });
      d.registry.remind(id, 5_000, "mine");
      d.clock.tick = 100_000;
      expect(d.registry.cancelReminder(id)).toBe(true);
      expect(d.registry.reminderFor(id)).toEqual({ ms: 900_000, automatic: true, dueAt: 1_000_000 });
    });

    it("daemons get none, and an armed check-in on one is not followed by another", () => {
      const d = idleDeps();
      const id = d.registry.adopt({ name: "npm run dev", kind: "bash", kill() {}, daemon: true });
      expect(d.timers).toHaveLength(0);
      expect(d.registry.reminderFor(id)).toBeUndefined();
      expect(d.registry.cancelReminder(id)).toBe(false); // nothing to cancel, nothing to restart
      expect(d.registry.remind(id, 5_000, "did it print 'ready'?")).toBe(true);
      d.timers[0].fn();
      expect(d.sendUserMessage).toHaveBeenCalledWith(
        `[reminder] ${id} (bash, 0s) still running — did it print 'ready'?${NOTHING_TO_DO}`,
      );
      expect(d.timers).toHaveLength(1); // no idle check-in follows
      expect(d.registry.reminderFor(id)).toBeUndefined();
    });

    it("stays off with wakes disabled, without a wake channel, or with the interval disabled", () => {
      for (const extra of [
        { wakeEnabled: false },
        { checkInIdleMs: 0 },
        { checkInIdleMs: Number.POSITIVE_INFINITY },
      ] as const) {
        const d = idleDeps(extra);
        d.registry.adopt({ name: "a", kind: "bash", kill() {} });
        expect(d.timers, JSON.stringify(extra)).toHaveLength(0);
      }
      const noChannel = createTaskRegistry({ now: () => 1000 }); // no sendUserMessage: nothing could be delivered
      noChannel.adopt({ name: "a", kind: "bash", kill() {} });
      expect(noChannel.reminders()).toEqual([]);
    });

    it("reads a function interval per arm, and reports the interval in effect", () => {
      let interval = 60_000;
      const d = idleDeps({ checkInIdleMs: () => interval });
      expect(d.registry.checkInIdleMs()).toBe(60_000);
      d.registry.adopt({ name: "a", kind: "bash", kill() {} });
      expect(d.timers[0].ms).toBe(60_000);
      interval = 120_000; // an env knob changed: the next arm picks it up
      d.clock.tick += 60_000;
      d.timers[0].fn();
      expect(d.timers[1].ms).toBe(120_000);
      expect(d.sendUserMessage).toHaveBeenCalledWith(
        expect.stringContaining("automatic check-in: 1m passed with no check"),
      );
    });

    it("revive re-arms the idle check-in: a revived task is watched again", () => {
      const d = idleDeps();
      const id = d.registry.adopt({ name: "a", kind: "bash", kill() {} });
      d.registry.kill(id);
      expect(d.timers[0].cancelled).toBe(true);
      d.clock.tick += 5_000;
      d.registry.revive(id);
      expect(d.timers).toHaveLength(2);
      expect(d.registry.reminderFor(id)).toMatchObject({ ms: 900_000, automatic: true, dueAt: 906_000 });
    });

    it("a replaced timer that fires anyway is silent — identity, not mere presence", () => {
      const d = idleDeps();
      const id = d.registry.adopt({ name: "a", kind: "bash", kill() {} });
      d.registry.remind(id, 60_000, "explicit"); // timers[0] (idle) withdrawn, timers[1] armed
      d.timers[0].fn(); // the withdrawn one runs late
      expect(d.sendUserMessage).not.toHaveBeenCalled();
      expect(d.registry.reminderFor(id)).toMatchObject({ note: "explicit" }); // and did not consume its successor
    });
  });
});

describe("stashPath", () => {
  it("nests under tasks/ beside the session", () => {
    expect(stashPath("/sessions/s1", "t-1134z8v")).toBe(join("/sessions/s1", "tasks", "t-1134z8v.txt"));
  });
});

describe("createBashTool", () => {
  interface FakeOps extends BashOperations {
    last: { command: string; cwd: string; timeout?: number; env: NodeJS.ProcessEnv } | undefined;
    aborted: boolean;
    emit(chunk: string | Buffer): void;
    exit(code: number | null): void;
    fail(message: string): void;
  }

  /**
   * Hand-rolled fake of pi's local BashOperations. It mimics the contract the
   * tool relies on: data chunks via onData, resolution with the exit code
   * (signal kills already mapped to 128+signal by pi), rejection with
   * "aborted"/"timeout:…"/spawn errors.
   */
  function fakeBashOps(): FakeOps {
    let onData: ((chunk: Buffer) => void) | undefined;
    let resolve: ((r: { exitCode: number | null }) => void) | undefined;
    let reject: ((e: Error) => void) | undefined;
    const fake: FakeOps = {
      last: undefined,
      aborted: false,
      exec: (command, cwd, { onData: d, signal, timeout, env }) => {
        fake.last = { command, cwd, timeout, env: env ?? {} };
        onData = d;
        return new Promise((res, rej) => {
          resolve = res;
          reject = rej;
          signal?.addEventListener(
            "abort",
            () => {
              fake.aborted = true;
              rej(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
      emit: (chunk) => onData?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      // resolve/reject are captured; resolving triggers the tool's settle on the
      // next microtask, so exit/fail return a promise that resolves after it.
      exit: (code) => {
        resolve?.({ exitCode: code });
        return new Promise<void>((r) => setImmediate(r));
      },
      fail: (message) => {
        reject?.(new Error(message));
        return new Promise<void>((r) => setImmediate(r));
      },
    };
    return fake;
  }

  function toolDeps() {
    const sendUserMessage = vi.fn();
    const notify = vi.fn();
    const registry = createTaskRegistry({ sendUserMessage, notify, setStatus: vi.fn() });
    return { sendUserMessage, notify, registry };
  }

  const CTX = { sessionManager: { getSessionDir: () => undefined } } as never;
  const dirCtx = (dir: string) => ({ sessionManager: { getSessionDir: () => dir } }) as never;

  it("teaches the wait modes and the wake contract in its description and guidelines", () => {
    const d = toolDeps();
    const tool = createBashTool(d.registry, { operations: fakeBashOps() });
    expect(tool.name).toBe("bash");
    // Auto is the default: quick commands block inline, long ones promote.
    expect(tool.description).toContain('wait defaults to "auto"');
    expect(tool.description).toContain('"background" returns a task id immediately');
    expect(tool.description).toContain('"inline" blocks until the command finishes');
    expect(tool.description).toContain("even mid-run");
    expect(tool.description).toContain("never sleep or poll");
    expect(tool.description).toContain("end your turn");
    expect(tool.description).toContain("no default");
    expect(tool.promptGuidelines.join("\n")).toMatch(/never sleep or poll/i);
    expect(tool.promptGuidelines.join("\n")).toContain("end your turn");
    // The idle floor and the daemon flag are part of the contract the tool teaches.
    expect(tool.description).toContain("automatic check-in");
    expect(tool.description).toContain("for 15m");
    expect(tool.description).toContain("daemon: true");
    expect(tool.promptGuidelines.join("\n")).toContain("daemon: true");
    expect(tool.promptGuidelines.join("\n")).toContain("never arm one just to wait");
    expect(tool.parameters.properties).toHaveProperty("daemon");
  });

  it("promises no automatic check-in when the interval is off", () => {
    const d = toolDeps();
    const tool = createBashTool(d.registry, {
      operations: fakeBashOps(),
      checkInIdleMs: Number.POSITIVE_INFINITY,
    });
    expect(tool.description).not.toContain("automatic check-in");
    expect(tool.promptGuidelines.join("\n")).not.toContain("automatic check-in");
  });

  it("describes a disabled promote window instead of a bogus duration", () => {
    const d = toolDeps();
    const tool = createBashTool(d.registry, { operations: fakeBashOps(), waitMs: Number.POSITIVE_INFINITY });
    expect(tool.description).toContain("promotion disabled");
    expect(tool.description).not.toContain("Infinity");
  });

  it("returns a task id immediately and adopts the still-running command (background)", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    const result = await tool.execute("1", { command: "sleep 30", wait: "background" }, undefined, undefined, CTX);
    const id = idOf(result);
    expect(id).toMatch(/^t-/);
    expect(result.details).toMatchObject({ kind: "bash", mode: "background" });
    expect(ops.last?.command).toBe("sleep 30");
    expect(ops.aborted).toBe(false);
    expect(d.registry.running()[0]).toMatchObject({ id, kind: "bash", name: "sleep 30" });
    // The result text carries the delivery contract: the wake steers in as
    // the next message, even mid-run — never sleep or poll for it.
    expect(textOf(result)).toContain("delivered to you automatically");
    expect(textOf(result)).toContain("even mid-run");
    expect(textOf(result)).toContain("Never sleep or poll");
    expect(textOf(result)).toContain("end your turn");
    // The notice must not suggest arming a check-in — task_remind scoped to its own tool only.
    expect(textOf(result)).not.toContain("task_remind");
    expect(result.structuredContent).toEqual({ backgrounded: true, task_id: id });
  });

  it("daemon: true backgrounds immediately whatever the wait mode, registers a daemon, and still wakes on its exit", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    // No wait param (auto by default): a daemon must not park the session for the window.
    const result = await tool.execute("1", { command: "npm run dev", daemon: true }, undefined, undefined, CTX);
    const id = idOf(result);
    expect(result.details).toMatchObject({ kind: "bash", mode: "background", id });
    expect(result.structuredContent).toEqual({ backgrounded: true, task_id: id, daemon: true });
    expect(d.registry.get(id)).toMatchObject({ id, daemon: true, state: "running" });
    expect(d.registry.waiting()).toEqual([]); // not in flight
    expect(textOf(result)).toContain(`Backgrounded (${id}, daemon): npm run dev`);
    expect(textOf(result)).toContain("not expected to exit");
    expect(textOf(result)).toContain("woken only if it exits");
    expect(textOf(result)).toContain(`Peek at it with task ${id}`);
    expect(textOf(result)).not.toContain("task_remind");
    // No session dir and injected operations: the persistence gates fail, so the
    // daemon keeps the pipe path and the notice says it is not durable.
    expect(result.structuredContent).not.toHaveProperty("persistent");
    expect(textOf(result)).toContain(
      "It is not durable: after /reload or a restart nothing tracks it, so start it again if you still need it.",
    );
    expect(tool.description).toContain("Durable by default: it survives /reload and restarts");

    // An explicit wait: "auto" means the same thing for a daemon.
    const d2 = toolDeps();
    const tool2 = createBashTool(d2.registry, { operations: fakeBashOps() });
    const r2 = await tool2.execute(
      "2",
      { command: "npm run dev", wait: "auto", daemon: true },
      undefined,
      undefined,
      CTX,
    );
    expect(r2.details).toMatchObject({ mode: "background" });
    d2.registry.killAll();

    // Its exit is news: the wake carries the daemon marker and the output.
    ops.emit("Error: listen EADDRINUSE\n");
    await ops.exit(1);
    expect(d.sendUserMessage).toHaveBeenCalledTimes(1);
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain(`[background] bash (${id}, 0s) exited 1 — npm run dev (daemon, not expected to exit)`);
    expect(wake).toContain("EADDRINUSE");
    expect(d.registry.running()).toHaveLength(0);
  });

  it('daemon: true refuses wait: "inline" — a daemon would never return', async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const inline = vi.fn();
    const tool = createBashTool(d.registry, { operations: ops, inline });
    const result = await tool.execute(
      "1",
      { command: "npm run dev", wait: "inline", daemon: true },
      undefined,
      undefined,
      CTX,
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('daemon: true cannot use wait: "inline"');
    expect(inline).not.toHaveBeenCalled();
    expect(ops.last).toBeUndefined();
    expect(d.registry.running()).toHaveLength(0);
  });

  it("wakes with exit status and the output tail on a clean exit", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    const result = await tool.execute("1", { command: "echo hi", wait: "background" }, undefined, undefined, CTX);
    const id = idOf(result);
    ops.emit("hi\n");
    await ops.exit(0);
    expect(d.sendUserMessage).toHaveBeenCalledTimes(1);
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain(`[background] bash (${id}, 0s) exited 0 — echo hi`);
    expect(wake).toContain("hi");
    expect(d.notify).toHaveBeenCalledWith(wake.split("\n")[0], "info");
    expect(d.registry.running()).toHaveLength(0);
  });

  it("marks nonzero exits as failures", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    await tool.execute("1", { command: "false", wait: "background" }, undefined, undefined, CTX);
    ops.emit("boom\n");
    await ops.exit(3);
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("exited 3 — false");
    expect(d.notify).toHaveBeenCalledWith(expect.stringContaining("exited 3"), "error");
  });

  it("passes the timeout straight through in seconds, and treats 0/omitted as none", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    await tool.execute("1", { command: "a", wait: "background", timeout: 30 }, undefined, undefined, CTX);
    expect(ops.last?.timeout).toBe(30); // executor takes seconds
    d.registry.killAll();

    const d2 = toolDeps();
    const ops2 = fakeBashOps();
    const tool2 = createBashTool(d2.registry, { operations: ops2 });
    await tool2.execute("2", { command: "b", wait: "background", timeout: 0 }, undefined, undefined, CTX);
    expect(ops2.last?.timeout).toBeUndefined();
    d2.registry.killAll();

    const d3 = toolDeps();
    const ops3 = fakeBashOps();
    const tool3 = createBashTool(d3.registry, { operations: ops3 });
    await tool3.execute("3", { command: "c", wait: "background" }, undefined, undefined, CTX);
    expect(ops3.last?.timeout).toBeUndefined();
    d3.registry.killAll();
  });

  it("rejects invalid timeouts as a tool error without adopting a task", async () => {
    for (const bad of [-5, 1e10]) {
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops });
      const result = await tool.execute(
        "1",
        { command: "x", wait: "background", timeout: bad },
        undefined,
        undefined,
        CTX,
      );
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Invalid timeout");
      expect(ops.last).toBeUndefined();
      expect(d.registry.running()).toHaveLength(0);
      expect(d.sendUserMessage).not.toHaveBeenCalled();
    }
  });

  it("persist: true rejects non-background modes loudly, before any task exists", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    for (const wait of ["inline", "auto"] as const) {
      const result = await tool.execute("1", { command: "true", wait, persist: true }, undefined, undefined, CTX);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(`persist: true requires wait: "background" (got "${wait}")`);
    }
    expect(ops.last).toBeUndefined();
    expect(d.registry.running()).toHaveLength(0);
    expect(d.sendUserMessage).not.toHaveBeenCalled();
  });

  it("persist: true without a session directory is an explicit error", async () => {
    const d = toolDeps();
    // No operations injection — an injected backend is its own gate failure.
    const tool = createBashTool(d.registry, {});
    const result = await tool.execute(
      "1",
      { command: "true", wait: "background", persist: true },
      undefined,
      undefined,
      CTX, // no session dir
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Persistent background tasks require a session directory");
    expect(d.registry.running()).toHaveLength(0);
  });

  it("persist: true is rejected on Windows even with everything else in place", async () => {
    const d = toolDeps();
    // No operations injection — an injected backend is its own gate failure.
    const tool = createBashTool(d.registry, {});
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const result = await tool.execute(
        "1",
        { command: "true", wait: "background", persist: true },
        undefined,
        undefined,
        dirCtx(mkdtempSync(join(tmpdir(), "pb-win32-"))),
      );
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Persistent background tasks are not supported on Windows");
      expect(d.registry.running()).toHaveLength(0);
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
    }
  });

  it("persist: true is rejected for prepare-based tools (ssh_bash)", async () => {
    const d = toolDeps();
    const tool = createBashTool(d.registry, {
      operations: fakeBashOps(),
      prepare: () => ({ operations: fakeBashOps(), head: "ssh true" }),
    });
    const result = await tool.execute(
      "1",
      { command: "true", wait: "background", persist: true },
      undefined,
      undefined,
      dirCtx(mkdtempSync(join(tmpdir(), "pb-gate-"))),
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("persistent background tasks are not supported for this tool");
    expect(d.registry.running()).toHaveLength(0);
  });

  it("reports timeout rejections in the wake", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    await tool.execute("1", { command: "hang", wait: "background", timeout: 15 }, undefined, undefined, CTX);
    await ops.fail("timeout:15");
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("timed out after 15s — hang");
    expect(d.notify).toHaveBeenCalledWith(expect.stringContaining("timed out"), "error");
  });

  it("settles as a failure when the executor throws synchronously", async () => {
    const d = toolDeps();
    const tool = createBashTool(d.registry, {
      operations: {
        exec: () => {
          throw new Error("no bash");
        },
      },
    });
    const result = await tool.execute("1", { command: "x", wait: "background" }, undefined, undefined, CTX);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Failed to start command: no bash");
    expect(result.details).toMatchObject({ kind: "bash" });
    await new Promise((r) => setTimeout(r, 10));
    expect(d.registry.running()).toHaveLength(0);
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("failed: no bash");
    expect(d.notify).toHaveBeenCalledWith(expect.stringContaining("failed: no bash"), "error");
  });

  it("rejects a missing working directory before adopting, like the bash tool", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    const result = await tool.execute("1", { command: "x", wait: "background" }, undefined, undefined, {
      cwd: "/no/such/bash-dir",
      sessionManager: { getSessionDir: () => undefined },
    } as never);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Working directory does not exist");
    expect(ops.last).toBeUndefined();
    expect(d.registry.running()).toHaveLength(0);
    expect(d.sendUserMessage).not.toHaveBeenCalled();
  });

  it("rejects an empty command", async () => {
    const d = toolDeps();
    const tool = createBashTool(d.registry, { operations: fakeBashOps() });
    const result = await tool.execute("1", { command: "   " }, undefined, undefined, CTX);
    expect(result.isError).toBe(true);
    expect(d.registry.running()).toHaveLength(0);
  });

  it("exposes the session environment like the built-in bash tool", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    await tool.execute("1", { command: "x", wait: "background" }, undefined, undefined, {
      sessionManager: {
        getSessionDir: () => undefined,
        getSessionId: () => "s-1",
        getSessionFile: () => "/sessions/s-1.jsonl",
      },
      model: { provider: "anthropic", id: "claude-x" },
      thinkingLevel: "medium",
    } as never);
    const env = ops.last?.env ?? {};
    expect(env.PI_SESSION_ID).toBe("s-1");
    expect(env.PI_SESSION_FILE).toBe("/sessions/s-1.jsonl");
    expect(env.PI_PROVIDER).toBe("anthropic");
    expect(env.PI_MODEL).toBe("claude-x");
    expect(env.PI_REASONING_LEVEL).toBe("medium");
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
    expect(env[pathKey]).toContain(join(homedir(), ".pi", "agent", "bin"));
  });

  it("keeps a rolling tail, caps the wake, and logs the full output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bash-tool-"));
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    const result = await tool.execute("1", { command: "spew", wait: "background" }, undefined, undefined, dirCtx(dir));
    const id = idOf(result);
    ops.emit(`${"x".repeat(50)}HEAD${"x".repeat(BASH_TAIL_CAP)}`);
    await ops.exit(0);
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake.length).toBeLessThan(BASH_TAIL_CAP); // inline body capped to the wake budget
    expect(wake).toContain("full output"); // log pointer wording
    // The log is written through an async stream; wait for it to flush.
    await vi.waitFor(() => {
      const full = readFileSync(outputLogPath(dir, id), "utf8");
      expect(full).toContain("HEAD"); // the full output is logged, not just the tail
      expect(full).toContain("x".repeat(100));
    });
  });

  it("sends no wake for a task killed by shutdown", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    await tool.execute("1", { command: "long", wait: "background" }, undefined, undefined, CTX);
    d.registry.killAll();
    await new Promise((r) => setTimeout(r, 10));
    expect(ops.aborted).toBe(true);
    expect(d.sendUserMessage).not.toHaveBeenCalled();
  });

  it("leaves no orphaned log when a killed task had output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bash-kill-"));
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    const result = await tool.execute("1", { command: "spew", wait: "background" }, undefined, undefined, dirCtx(dir));
    const id = idOf(result);
    ops.emit("x".repeat(BASH_TAIL_CAP));
    // The log is created asynchronously; wait for it before killing so the
    // cleanup path — not async creation timing — is what we're testing.
    await vi.waitFor(() => expect(existsSync(outputLogPath(dir, id))).toBe(true));
    d.registry.killAll(); // marks killed, tears the log down before the abort lands
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(outputLogPath(dir, id))).toBe(false);
  });

  it("does not resurrect the log from a chunk that arrives after a kill", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bash-kill2-"));
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    const result = await tool.execute("1", { command: "spew", wait: "background" }, undefined, undefined, dirCtx(dir));
    const id = idOf(result);
    ops.emit("x".repeat(BASH_TAIL_CAP)); // opens the log
    await vi.waitFor(() => expect(existsSync(outputLogPath(dir, id))).toBe(true));
    d.registry.killAll(); // marks killed, tears the log down
    ops.emit("more"); // a delayed pipe read would race in here
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(outputLogPath(dir, id))).toBe(false);
  });

  it("does not claim the output was lost when truncation is line-based under the cap", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    await tool.execute("1", { command: "lines", wait: "background" }, undefined, undefined, CTX);
    // >2000 lines but <4000 bytes: the line cap truncates the wake, but the
    // full output is in the log, so the wake must not say it was lost.
    ops.emit("\n".repeat(2001));
    await ops.exit(0);
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).not.toContain("could not save the full output");
  });

  it("keeps multi-byte UTF-8 intact across chunk boundaries", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    await tool.execute("1", { command: "cjk", wait: "background" }, undefined, undefined, CTX);
    // Split "日日日" mid-codepoint: byte 4 falls inside the second character.
    const whole = Buffer.from("日日日");
    ops.emit(whole.subarray(0, 4));
    ops.emit(whole.subarray(4));
    await ops.exit(0);
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("日日日");
    expect(wake).not.toContain("\uFFFD");
  });

  it("interleaves stdout and stderr into one tail", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    await tool.execute("1", { command: "both", wait: "background" }, undefined, undefined, CTX);
    // pi's local ops route both stdout and stderr through the single onData.
    ops.emit("out-");
    ops.emit("err-");
    ops.emit("done\n");
    await ops.exit(0);
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("out-err-done");
  });

  it("reports an executor error and settles once despite a trailing exit", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    await tool.execute("1", { command: "enoent", wait: "background" }, undefined, undefined, CTX);
    ops.fail("spawn enoent ENOENT");
    await ops.exit(0); // real error paths are followed by an exit — fire-once absorbs it
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("failed: spawn enoent ENOENT");
    expect(d.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("reports signal kills by their 128+signal exit code, like the bash tool", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    await tool.execute("1", { command: "victim", wait: "background" }, undefined, undefined, CTX);
    await ops.exit(143); // SIGTERM: pi's local ops resolve 128 + 15, not a raw signal
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("exited 143 — victim");
    expect(d.notify).toHaveBeenCalledWith(expect.stringContaining("exited 143"), "error");
  });

  it("labels a codeless termination after the executor gives up", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    await tool.execute("1", { command: "zombie", wait: "background" }, undefined, undefined, CTX);
    await ops.exit(null);
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("terminated without an exit code");
    expect(d.notify).toHaveBeenCalledWith(expect.stringContaining("terminated"), "error");
  });

  it("aborts the task when the tool call is interrupted", async () => {
    const d = toolDeps();
    const ops = fakeBashOps();
    const tool = createBashTool(d.registry, { operations: ops });
    const ac = new AbortController();
    await tool.execute("1", { command: "long", wait: "background" }, ac.signal, undefined, CTX);
    ac.abort();
    await new Promise((r) => setTimeout(r, 10));
    expect(ops.aborted).toBe(true);
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("aborted");
    expect(d.notify).toHaveBeenCalledWith(expect.stringContaining("aborted"), "error");
  });

  describe("wait: auto", () => {
    it("returns a built-in-style result inline when the command finishes inside the window", async () => {
      const dir = mkdtempSync(join(tmpdir(), "bash-auto-"));
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 1000 });
      const p = tool.execute("1", { command: "echo hi", wait: "auto" }, undefined, undefined, dirCtx(dir));
      ops.emit("hi\n");
      await ops.exit(0);
      const result = await p;
      const id = idOf(result);
      expect(textOf(result)).toBe("hi\n");
      expect(result.isError).toBeUndefined();
      expect(id).toMatch(/^t-/);
      // No duplicate wake: the tool result already carried the output.
      expect(d.sendUserMessage).not.toHaveBeenCalled();
      expect(d.registry.get(id)).toMatchObject({ state: "done", status: "exited 0" });
      expect(result.structuredContent).toMatchObject({ exit_code: 0, truncated: false });
    });

    it("leaves no log behind when it settles inside the window (default auto)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "bash-auto-clean-"));
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 1000 });
      const p = tool.execute("1", { command: "echo hi" }, undefined, undefined, dirCtx(dir)); // default → auto
      ops.emit("hi\n");
      await ops.exit(0);
      const result = await p;
      // Auto is the default, so every quick command passes through here — a
      // log per call would be pure litter. The result carried the output; the
      // log has no further consumer.
      expect(existsSync(outputLogPath(dir, idOf(result)))).toBe(false);
    });

    it("keeps the log when a quick-settled result points at it as the truncation stash", async () => {
      const dir = mkdtempSync(join(tmpdir(), "bash-auto-stash-"));
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 1000 });
      const p = tool.execute("1", { command: "spew", wait: "auto" }, undefined, undefined, dirCtx(dir));
      ops.emit("A".repeat(2_000_000));
      await ops.exit(0);
      const result = await p;
      const sc = result.structuredContent as { truncated: boolean; full_output_path?: string };
      expect(sc.truncated).toBe(true);
      expect(sc.full_output_path).toBeDefined();
      // The result names the log as the full-output stash — it must survive.
      await vi.waitFor(() => expect(existsSync(outputLogPath(dir, idOf(result)))).toBe(true));
    });

    it("bounds the in-window read: a chatty fast command reads head + tail only", async () => {
      const dir = mkdtempSync(join(tmpdir(), "bash-auto-big-"));
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 1000 });
      const p = tool.execute("1", { command: "spew", wait: "auto" }, undefined, undefined, dirCtx(dir));
      // 2MB in a few milliseconds: only the 1MB head and 50KB tail may ever be
      // read into memory.
      ops.emit("A".repeat(2_000_000 - 2) + "ZZ");
      await ops.exit(0);
      const result = await p;
      expect(result.isError).toBeUndefined();
      expect(textOf(result)).toContain("ZZ"); // the tail survives
      expect(textOf(result)).toContain("[Output truncated — full output:");
      const sc = result.structuredContent as { truncated: boolean; full_output_path?: string; output: string };
      expect(sc.truncated).toBe(true);
      expect(sc.full_output_path).toBeDefined();
      expect(sc.output.length).toBe(1_048_576); // the head cap, not the 2MB file
    });

    it("auto is the default wait mode: a still-running default call promotes after the window", async () => {
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 20 });
      const result = await tool.execute("1", { command: "sleep 30" }, undefined, undefined, CTX); // no wait → auto
      const id = idOf(result);
      expect(textOf(result)).toContain(`Backgrounded (${id})`);
      expect(result.details).toMatchObject({ kind: "bash", mode: "auto" });
      expect(d.registry.running()).toHaveLength(1);
    });

    it('wait: "inline" never promotes: a still-running inline call stays a pending tool result', async () => {
      const d = toolDeps();
      const ops = fakeBashOps();
      // A gate that holds the inline delegation open past the promote window,
      // so the test observes the call while it is still legitimately running.
      let releaseInline!: () => void;
      const gate = new Promise<void>((res) => {
        releaseInline = res;
      });
      const inline = vi.fn(async (_id: string, _params: { command: string; timeout?: number }) => {
        await gate;
        return {
          content: [{ type: "text" as const, text: "done" }],
          details: { fullOutputPath: "/tmp/full.log" },
          structuredContent: { output: "done", truncated: false, exit_code: 0, wall_time_seconds: 0.1 },
        };
      });
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 20, inline });
      const p = tool.execute("1", { command: "sleep 30", wait: "inline" }, undefined, undefined, CTX);
      await new Promise((r) => setTimeout(r, 40)); // the window (20ms) elapses while still inline
      // The deliberate block: nothing is adopted, no wake fires — the call
      // stays a pending tool result, not a background task.
      expect(d.registry.running()).toHaveLength(0);
      expect(d.sendUserMessage).not.toHaveBeenCalled();
      releaseInline();
      const result = await p;
      expect(inline).toHaveBeenCalledTimes(1); // the delegation actually ran
      expect(result.details).toMatchObject({ mode: "inline" });
    });

    it("never promotes when the window is off (Infinity), settling inline instead", async () => {
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: Number.POSITIVE_INFINITY });
      const p = tool.execute("1", { command: "slow", wait: "auto" }, undefined, undefined, CTX);
      await new Promise((r) => setTimeout(r, 40)); // far past a finite window; nothing may fire
      // The command still runs and is registry-tracked, but no promote timer
      // exists — Node would clamp Infinity to a 1ms instant-promote without
      // the isFinite guard.
      expect(d.registry.running()).toHaveLength(1);
      expect(d.sendUserMessage).not.toHaveBeenCalled();
      ops.emit("done\n");
      await ops.exit(0);
      const result = await p;
      expect(textOf(result)).toBe("done\n");
      expect(result.details).toMatchObject({ mode: "auto" });
      expect(d.sendUserMessage).not.toHaveBeenCalled(); // settled inline, no wake
    });

    it("promotes to the background when the window elapses, then wakes on exit", async () => {
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 30 });
      const result = await tool.execute("1", { command: "sleep 30", wait: "auto" }, undefined, undefined, CTX);
      const id = idOf(result);
      expect(textOf(result)).toContain(`Backgrounded (${id})`);
      expect(result.structuredContent).toEqual({ backgrounded: true, task_id: id });
      expect(d.registry.running()).toHaveLength(1);
      expect(d.sendUserMessage).not.toHaveBeenCalled(); // not yet
      ops.emit("out\n");
      await ops.exit(0);
      expect(d.sendUserMessage).toHaveBeenCalledTimes(1);
      const wake = d.sendUserMessage.mock.calls[0][0] as string;
      expect(wake).toContain("exited 0 — sleep 30");
      expect(wake).toContain("out");
    });

    it("promotion restarts the idle check-in clock from the moment the agent learns of the task", async () => {
      // Fake timers in the registry, a hand-set clock, a real (short) window.
      const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
      let tick = 5_000;
      const registry = createTaskRegistry({
        sendUserMessage: vi.fn(),
        notify: vi.fn(),
        now: () => tick,
        schedule: (fn, ms) => {
          const t = { fn, ms, cancelled: false };
          timers.push(t);
          return t;
        },
        unschedule: (h) => {
          (h as { cancelled: boolean }).cancelled = true;
        },
      });
      const ops = fakeBashOps();
      const exec = ops.exec.bind(ops);
      // Time passes between adoption and promotion: the command starts, then
      // the window runs out some wall-clock later.
      ops.exec = (command, cwd, opts) => {
        tick += 240_000;
        return exec(command, cwd, opts);
      };
      const tool = createBashTool(registry, { operations: ops, waitMs: 20, now: () => tick });
      const result = await tool.execute("1", { command: "sleep 30" }, undefined, undefined, CTX);
      const id = idOf(result);
      // Armed at adoption (due 5s + 15m), re-armed at promotion (due 245s + 15m):
      // with a window longer than the idle interval a check-in would otherwise
      // land right behind the "Backgrounded" result.
      expect(timers).toHaveLength(2);
      expect(timers[0].cancelled).toBe(true);
      expect(registry.reminderFor(id)).toMatchObject({ ms: 900_000, automatic: true, dueAt: 1_145_000 });
      registry.killAll();
    });

    it("reports a nonzero exit inline with the built-in wording", async () => {
      const dir = mkdtempSync(join(tmpdir(), "bash-auto-err-"));
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 1000 });
      const p = tool.execute("1", { command: "false", wait: "auto" }, undefined, undefined, dirCtx(dir));
      ops.emit("boom\n");
      await ops.exit(3);
      const result = await p;
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("boom");
      expect(textOf(result)).toContain("Command exited with code 3");
      expect(d.sendUserMessage).not.toHaveBeenCalled();
    });

    it("reports a timeout inline", async () => {
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 1000 });
      const p = tool.execute("1", { command: "hang", wait: "auto", timeout: 5 }, undefined, undefined, CTX);
      await ops.fail("timeout:5");
      const result = await p;
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Command timed out after 5 seconds");
    });

    it("reports an aborted tool call inline", async () => {
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 1000 });
      const ac = new AbortController();
      const p = tool.execute("1", { command: "long", wait: "auto" }, ac.signal, undefined, CTX);
      ac.abort();
      const result = await p;
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Command aborted");
    });

    it("streams live output while blocking in the auto window", async () => {
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 500 });
      const updates: string[] = [];
      const onUpdate = (u: { content: { type: "text"; text: string }[] }) => updates.push(u.content[0]?.text ?? "");
      const p = tool.execute("1", { command: "chatty", wait: "auto" }, undefined, onUpdate as never, CTX);
      ops.emit("line1\n");
      await new Promise((r) => setTimeout(r, 150)); // let the throttle fire
      ops.emit("line2\n");
      await ops.exit(0);
      await p;
      expect(updates.join("")).toContain("line1");
      expect(updates.join("")).toContain("line2");
    });

    it("stops streaming updates once auto promotes to the background", async () => {
      const d = toolDeps();
      const ops = fakeBashOps();
      const tool = createBashTool(d.registry, { operations: ops, waitMs: 30 });
      const updates: string[] = [];
      const onUpdate = (u: { content: { type: "text"; text: string }[] }) => updates.push(u.content[0]?.text ?? "");
      const p = tool.execute("1", { command: "chatty", wait: "auto" }, undefined, onUpdate as never, CTX);
      ops.emit("early\n");
      const result = await p; // promotes after the 30ms window
      expect(textOf(result)).toContain("Backgrounded");
      // The final flush before returning carried everything emitted so far.
      expect(updates.join("")).toContain("early");
      const countAtPromote = updates.length;
      ops.emit("late\n");
      await new Promise((r) => setTimeout(r, 200)); // past the throttle window
      // The tool call has returned: no more updates for a dead panel.
      expect(updates.length).toBe(countAtPromote);
      await ops.exit(0);
      expect(d.sendUserMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe("wait: inline", () => {
    function inlineDeps() {
      const d = toolDeps();
      const inline = vi.fn(async (_id: string, params: { command: string; timeout?: number }) => ({
        content: [{ type: "text" as const, text: `inline ran: ${params.command}` }],
        details: { fullOutputPath: "/tmp/full.log" },
        structuredContent: {
          output: `inline ran: ${params.command}`,
          truncated: false,
          exit_code: 0,
          wall_time_seconds: 0.1,
        },
      }));
      const tool = createBashTool(d.registry, { inline, operations: fakeBashOps() });
      return { ...d, inline, tool };
    }

    it("delegates to pi's own bash tool, trimming the command and mapping timeout 0 to none", async () => {
      const d = inlineDeps();
      const result = await d.tool.execute(
        "1",
        { command: "  echo hi  ", wait: "inline", timeout: 0 },
        undefined,
        undefined,
        CTX,
      );
      expect(d.inline).toHaveBeenCalledTimes(1);
      expect(d.inline.mock.calls[0][1]).toEqual({ command: "echo hi", timeout: undefined });
      expect(textOf(result)).toBe("inline ran: echo hi");
      expect(result.details).toMatchObject({ kind: "bash", mode: "inline", fullOutputPath: "/tmp/full.log" });
      expect(result.structuredContent).toMatchObject({ exit_code: 0 });
    });

    it("passes a nonzero timeout through to the inline executor", async () => {
      const d = inlineDeps();
      await d.tool.execute("1", { command: "x", wait: "inline", timeout: 30 }, undefined, undefined, CTX);
      expect(d.inline.mock.calls[0][1]).toEqual({ command: "x", timeout: 30 });
    });

    it("registers no task and sends no wake", async () => {
      const d = inlineDeps();
      await d.tool.execute("1", { command: "x", wait: "inline" }, undefined, undefined, CTX);
      expect(d.registry.running()).toHaveLength(0);
      expect(d.sendUserMessage).not.toHaveBeenCalled();
    });

    it("converts an inline throw into a tool error", async () => {
      const d = inlineDeps();
      d.inline.mockRejectedValueOnce(new Error("Command timed out after 10 seconds"));
      const result = await d.tool.execute("1", { command: "x", wait: "inline" }, undefined, undefined, CTX);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe("Command timed out after 10 seconds");
    });
  });

  describe("parameterization (sibling tools)", () => {
    // The ssh_bash shape: a renamed tool with extra params, per-call operations,
    // and a task head that names the connection — the default bash behavior is
    // pinned by the tests above; this block pins only the parameterization.
    it("applies name, label, description, prompt overrides, and extra params", () => {
      const d = toolDeps();
      const tool = createBashTool(d.registry, {
        operations: fakeBashOps(),
        name: "ssh_bash",
        description: "custom description",
        promptSnippet: "Run remote commands",
        promptGuidelines: ["remote guideline"],
        extraParams: { target: Type.String({ description: "user@host" }) },
      });
      expect(tool.name).toBe("ssh_bash");
      expect(tool.label).toBe("ssh_bash");
      expect(tool.description).toBe("custom description");
      expect(tool.promptSnippet).toBe("Run remote commands");
      expect(tool.promptGuidelines).toEqual(["remote guideline"]);
      expect(Object.keys(tool.parameters.properties)).toEqual(
        expect.arrayContaining(["command", "timeout", "wait", "target"]),
      );
    });

    it("runs background calls through prepare's operations and names tasks with the head", async () => {
      const d = toolDeps();
      const ops = fakeBashOps();
      const seen: Array<Record<string, unknown>> = [];
      const tool = createBashTool(d.registry, {
        name: "ssh_bash",
        prepare: (params) => {
          seen.push(params);
          return { operations: ops, head: `[ssh-1] ${String(params.command)}` };
        },
      });
      const result = await tool.execute(
        "1",
        { command: "uptime", target: "root@gpu-box", wait: "background" } as never,
        undefined,
        undefined,
        CTX,
      );
      expect(seen[0]).toMatchObject({ command: "uptime", target: "root@gpu-box" });
      expect(ops.last?.command).toBe("uptime");
      expect(d.registry.running()[0]).toMatchObject({ name: "[ssh-1] uptime", kind: "bash" });
      expect(textOf(result)).toContain("Backgrounded");
      ops.emit("load average: 1.5");
      await ops.exit(0);
      const wake = d.sendUserMessage.mock.calls[0][0] as string;
      expect(wake).toContain("— [ssh-1] uptime");
    });

    it("routes inline calls through prepare's inline executor", async () => {
      const d = toolDeps();
      const calls: string[] = [];
      const tool = createBashTool(d.registry, {
        name: "ssh_bash",
        prepare: () => ({
          operations: fakeBashOps(),
          inline: async (_id, params) => {
            calls.push(params.command);
            return { content: [{ type: "text", text: `ran ${params.command}` }] } as never;
          },
        }),
      });
      const result = await tool.execute(
        "1",
        { command: "date", target: "box", wait: "inline" } as never,
        undefined,
        undefined,
        CTX,
      );
      expect(calls).toEqual(["date"]);
      expect(textOf(result)).toBe("ran date");
    });

    it("degrades a default (auto) call to a plain inline run when no registry exists", async () => {
      const calls: string[] = [];
      const tool = createBashTool(() => undefined, {
        name: "ssh_bash",
        prepare: () => ({
          operations: fakeBashOps(),
          inline: async (_id, params) => {
            calls.push(params.command);
            return { content: [{ type: "text", text: `ran ${params.command}` }] } as never;
          },
        }),
      });
      // No wait param → auto; the lazy registry resolves to nothing. The call
      // must still run (fail-open): a vendored ssh_bash without subagents
      // stays usable, losing only promotion.
      const result = await tool.execute("1", { command: "date", target: "box" } as never, undefined, undefined, CTX);
      expect(calls).toEqual(["date"]);
      expect(textOf(result)).toBe("ran date");
      expect(result.details).toMatchObject({ mode: "auto" });
    });

    it("rejects background modes when a lazy registry resolves to nothing, while inline still runs", async () => {
      const inlineCalls: string[] = [];
      const tool = createBashTool(() => undefined, {
        name: "ssh_bash",
        prepare: () => ({
          operations: fakeBashOps(),
          inline: async (_id, params) => {
            inlineCalls.push(params.command);
            return { content: [{ type: "text", text: "ok" }] } as never;
          },
        }),
      });
      const inline = await tool.execute("1", { command: "date", wait: "inline" } as never, undefined, undefined, CTX);
      expect(inlineCalls).toEqual(["date"]);
      expect(inline.isError).toBeUndefined();
      const blocked = await tool.execute(
        "1",
        { command: "date", wait: "background" } as never,
        undefined,
        undefined,
        CTX,
      );
      expect(blocked.isError).toBe(true);
      expect(textOf(blocked)).toContain('use wait: "inline"');
    });

    it("reads a lazy registry per call for background adoption", async () => {
      const d1 = toolDeps();
      const d2 = toolDeps();
      const ops = fakeBashOps();
      let current = d1.registry;
      const tool = createBashTool(() => current, { name: "ssh_bash", prepare: () => ({ operations: ops }) });
      await tool.execute("1", { command: "one", wait: "background" } as never, undefined, undefined, CTX);
      current = d2.registry;
      await tool.execute("2", { command: "two", wait: "background" } as never, undefined, undefined, CTX);
      expect(d1.registry.running().map((t) => t.name)).toEqual(["one"]);
      expect(d2.registry.running().map((t) => t.name)).toEqual(["two"]);
    });
  });
});

describe("logProgressFor (real file)", () => {
  it("carries each delta since the last look, opening on a line boundary when the cap cuts into one", () => {
    const dir = mkdtempSync(join(tmpdir(), "progress-"));
    const path = join(dir, "t-1.log");
    const line = (i: number) => `tick ${String(i).padStart(3, "0")} ${"y".repeat(30)}\n`;
    const progress = logProgressFor(() => path);
    expect(progress()).toBe("(no output yet)"); // no log yet

    // More than the tail cap (500B) appeared before the first look: the
    // window is tail-biased, and its first whole line is where the text starts.
    writeFileSync(path, Array.from({ length: 40 }, (_, i) => line(i + 1)).join(""));
    const first = progress()!;
    expect(first).toMatch(/^new output since the last look \([\d.]+[KM]?B\):\ntick \d{3} y{30}\n/);
    expect(first.endsWith(`tick 040 ${"y".repeat(30)}\n`)).toBe(true);

    appendFileSync(path, line(41) + line(42));
    // The delta since the look, byte count and all (it continues the previous
    // read's end exactly, so nothing is trimmed).
    expect(progress()).toBe(`new output since the last look (80B):\n${line(41)}${line(42)}`);
    expect(progress()).toBe("no new output since the last look");
  });

  it("reads a missing log as no output", () => {
    const dir = mkdtempSync(join(tmpdir(), "progress-gone-"));
    expect(logProgressFor(() => join(dir, "missing.log"))()).toBe("(no output yet)");
  });
});

describe("createTaskTool", () => {
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "task-peek-"));
    const ctx = { sessionManager: { getSessionDir: () => dir } } as never;
    const registry = createTaskRegistry({ now: () => 5_000, sendUserMessage: vi.fn() }); // a wake channel: the idle check-in is armed
    const id = registry.adopt({ name: "long build", kind: "bash", kill: () => undefined });
    const log = outputLogPath(dir, id);
    const tool = createTaskTool(registry, { now: () => 7_000 });
    return { ctx, registry, id, log, tool };
  }

  it("lists running tasks and pending check-ins, with time left and the registry's own check-in labelled", async () => {
    const d = setup();
    // Adopted at t=5s; listed at t=7s: the idle check-in is due 15m after adoption.
    let text = textOf(await d.tool.execute("1", {}, undefined, undefined, d.ctx));
    expect(text).toContain(`${d.id} (bash, 2s) long build`); // 7s now - 5s start
    expect(text).toContain(`${d.id} in 14m58s — automatic idle check-in`);

    d.registry.remind(d.id, 300_000, "check the build");
    text = textOf(await d.tool.execute("2", {}, undefined, undefined, d.ctx));
    expect(text).toContain("Check-ins:");
    expect(text).toContain(`${d.id} in 4m58s — check the build`);
    expect(text).not.toContain("automatic idle check-in"); // replaced
  });

  it("lists an empty registry as such", async () => {
    const registry = createTaskRegistry();
    const tool = createTaskTool(registry);
    const ctx = { sessionManager: { getSessionDir: () => undefined } } as never;
    const result = await tool.execute("1", {}, undefined, undefined, ctx);
    expect(textOf(result)).toBe("No background tasks running.");
  });

  it("a first peek of a long log opens on a line boundary, not a mid-line fragment", async () => {
    const d = setup();
    // 300 lines × 34 bytes: the tail window (WAKE_TEXT_CAP) opens inside a line.
    mkdirSync(join(dirOf(d.log), "tasks"), { recursive: true });
    writeFileSync(
      d.log,
      Array.from({ length: 300 }, (_, i) => `line ${String(i + 1).padStart(3, "0")} ${"x".repeat(24)}\n`).join(""),
    );
    const text = textOf(await d.tool.execute("1", { id: d.id }, undefined, undefined, d.ctx));
    const block = text.slice(text.indexOf("New output ("));
    expect(block).toMatch(/^New output \([\d.]+[KM]?B\):\nline \d{3} x{24}\n/);
  });

  it("errors with the running list for an unknown id", async () => {
    const d = setup();
    const result = await d.tool.execute("1", { id: "t-nope" }, undefined, undefined, d.ctx);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("No task t-nope");
    expect(textOf(result)).toContain(`${d.id} (bash,`);
  });

  it("reports a settled task's duration as its run time, not the time since launch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "task-peek-"));
    const ctx = { sessionManager: { getSessionDir: () => dir } } as never;
    // Start at t=5s, settle at t=5.5s; the agent checks in 20 minutes later —
    // the reported duration must stay 1s (rounded), not 20m.
    let now = 5_000;
    const registry = createTaskRegistry({ now: () => now });
    const id = registry.adopt({ name: "long build", kind: "bash", kill: () => undefined });
    now = 5_500;
    registry.complete(id, { ok: true, text: "ok" });
    now = 1_205_000;
    const tool = createTaskTool(registry, { now: () => now });
    const result = await tool.execute("1", { id }, undefined, undefined, ctx);
    const text = textOf(result);
    expect(text).toContain(", 1s)");
    expect(text).not.toContain("20m");
  });

  it("says no output yet for a running task whose log is empty", async () => {
    const d = setup();
    const result = await d.tool.execute("1", { id: d.id }, undefined, undefined, d.ctx);
    expect(textOf(result)).toContain(`${d.id} (bash, running, 2s) long build`);
    expect(textOf(result)).toContain("(no output yet)");
  });

  it("shows the tail on the first peek, then only new output", async () => {
    const d = setup();
    mkdirSync(join(dirOf(d.log), "tasks"), { recursive: true });
    writeFileSync(d.log, `head-${"x".repeat(6000)}unique-tail`);
    const first = (await d.tool.execute("1", { id: d.id }, undefined, undefined, d.ctx)).content[0].text;
    expect(first).toContain("unique-tail");
    expect(first).not.toContain("head-"); // 4KB tail of a 6KB log
    appendFileSync(d.log, "new-1\nnew-2\n");
    const second = (await d.tool.execute("2", { id: d.id }, undefined, undefined, d.ctx)).content[0].text;
    expect(second).toContain("new-1");
    expect(second).toContain("new-2");
    expect(second).not.toContain("unique-tail"); // only what appeared since the last check
    expect(second).not.toContain("head-");
  });

  it("reports a running subagent's live progress line", async () => {
    const d = setup();
    const subId = d.registry.adopt({
      name: "reviewer",
      kind: "subagent",
      kill: () => undefined,
      progress: () => '3 turns · 14 tool calls · running bash · last: "reviewing the diff"',
    });
    const result = await d.tool.execute("1", { id: subId }, undefined, undefined, d.ctx);
    const text = textOf(result);
    expect(text).toContain("subagent, running");
    expect(text).toContain('3 turns · 14 tool calls · running bash · last: "reviewing the diff"');
  });

  it("reports a subagent with no progress yet as no activity", async () => {
    const d = setup();
    const subId = d.registry.adopt({ name: "reviewer", kind: "subagent", kill: () => undefined });
    const result = await d.tool.execute("1", { id: subId }, undefined, undefined, d.ctx);
    expect(textOf(result)).toContain("subagent, running");
    expect(textOf(result)).toContain("(no activity reported yet)");
  });

  it("reports a settled bash task with its status and full-output path", async () => {
    const d = setup();
    mkdirSync(join(dirOf(d.log), "tasks"), { recursive: true });
    writeFileSync(d.log, "the whole output");
    d.registry.complete(d.id, { ok: true, text: "done", status: "exited 0", wake: false });
    const result = await d.tool.execute("1", { id: d.id }, undefined, undefined, d.ctx);
    const text = textOf(result);
    expect(text).toContain(`${d.id} (bash, done, exited 0, 0s) long build`);
    expect(text).toContain(`Full output: ${d.log}`);
  });

  it("reports a settled task without a log via the completion wake", async () => {
    const d = setup();
    d.registry.complete(d.id, { ok: false, text: "boom", status: "failed: x", wake: false });
    const result = await d.tool.execute("1", { id: d.id }, undefined, undefined, d.ctx);
    expect(textOf(result)).toContain(`${d.id} (bash, failed, failed: x, 0s) long build`);
    expect(textOf(result)).toContain("its output already came back (inline result or completion wake)");
  });

  it("reports killed tasks as discarded", async () => {
    const d = setup();
    d.registry.kill(d.id);
    const result = await d.tool.execute("1", { id: d.id }, undefined, undefined, d.ctx);
    expect(textOf(result)).toContain(`${d.id} (bash, killed, 0s) long build`);
    expect(textOf(result)).toContain("output was discarded");
  });

  it("a peek is a check: it restarts the idle check-in clock and the next check-in skips what the peek showed", async () => {
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const sendUserMessage = vi.fn();
    let tick = 5_000;
    const registry = createTaskRegistry({
      sendUserMessage,
      notify: vi.fn(),
      now: () => tick,
      schedule: (fn, ms) => {
        const t = { fn, ms, cancelled: false };
        timers.push(t);
        return t;
      },
      unschedule: (h) => {
        (h as { cancelled: boolean }).cancelled = true;
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "task-peek-"));
    const ctx = { sessionManager: { getSessionDir: () => dir } } as never;
    // A stand-in for the bash tool's check-in channel: each call reports the
    // log delta since the previous call.
    let logPath = "";
    let offset = 0;
    const progress = () => {
      const whole = readFileSync(logPath, "utf8");
      const delta = whole.slice(offset);
      offset = whole.length;
      return delta
        ? `new output since the last look (${delta.length}B):\n${delta}`
        : "no new output since the last look";
    };
    const id = registry.adopt({ name: "long build", kind: "bash", kill: () => undefined, progress });
    // The task tool peeks <sessionDir>/tasks/<id>.log; the channel reads the same file.
    logPath = outputLogPath(dir, id);
    mkdirSync(join(dir, "tasks"), { recursive: true });
    writeFileSync(logPath, "SHOWN\n");
    const tool = createTaskTool(registry, { now: () => tick });

    tick = 605_000; // the agent looks ten minutes in
    const peeked = await tool.execute("1", { id }, undefined, undefined, ctx);
    expect(textOf(peeked)).toContain("SHOWN");
    expect(textOf(peeked)).toContain("the completion wake re-engages you");
    expect(timers[0].cancelled).toBe(true);
    expect(registry.reminderFor(id)).toMatchObject({ automatic: true, dueAt: 1_505_000 }); // 15m after the look

    appendFileSync(logPath, "LATER\n");
    tick = 1_505_000;
    timers[1].fn(); // the idle check-in fires
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    const wake = sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("automatic check-in: 15m passed with no check");
    expect(wake).toContain("LATER");
    expect(wake).not.toContain("SHOWN"); // the peek already showed it
  });

  it("a daemon peek says there are no check-ins and that only its exit wakes", async () => {
    const registry = createTaskRegistry({ now: () => 5_000 });
    const id = registry.adopt({ name: "npm run dev", kind: "bash", kill: () => undefined, daemon: true });
    const dir = mkdtempSync(join(tmpdir(), "task-peek-"));
    const ctx = { sessionManager: { getSessionDir: () => dir } } as never;
    const tool = createTaskTool(registry, { now: () => 7_000 });
    const empty = textOf(await tool.execute("1", { id }, undefined, undefined, ctx));
    expect(empty).toContain(`${id} (bash, daemon, running, 2s) npm run dev`);
    expect(empty).toContain("a daemon gets no automatic check-ins — you're woken only if it exits");
    mkdirSync(join(dir, "tasks"), { recursive: true });
    writeFileSync(outputLogPath(dir, id), "ready on :3000\n");
    const shown = textOf(await tool.execute("2", { id }, undefined, undefined, ctx));
    expect(shown).toContain("ready on :3000");
    expect(shown).not.toContain("completion wake re-engages you");
    registry.complete(id, { ok: false, text: "died", status: "exited 1", wake: false });
    const settled = textOf(await tool.execute("3", { id }, undefined, undefined, ctx));
    expect(settled).toContain(`${id} (bash, daemon, failed, exited 1, 0s) npm run dev`);
  });

  /** <sessionDir> for a log path produced by outputLogPath. */
  function dirOf(log: string): string {
    // outputLogPath is <sessionDir>/tasks/<id>.log — drop the last two segments.
    const i = log.lastIndexOf("/tasks/");
    return log.slice(0, i);
  }
});

describe("createTaskRemindTool", () => {
  // Explicit check-ins in isolation (the registry's automatic idle check-in
  // is off); the interplay with it has its own suite below.
  function remindDeps() {
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const sendUserMessage = vi.fn();
    const registry = createTaskRegistry({
      sendUserMessage,
      notify: vi.fn(),
      now: () => 1000,
      checkInIdleMs: 0,
      schedule: (fn, ms) => {
        const t = { fn, ms, cancelled: false };
        timers.push(t);
        return t;
      },
      unschedule: (h) => {
        (h as { cancelled: boolean }).cancelled = true;
      },
    });
    const tool = createTaskRemindTool(registry, { now: () => 1000 });
    return { registry, sendUserMessage, timers, tool };
  }

  it("arms a check-in with duration and note", async () => {
    const d = remindDeps();
    const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
    const result = await d.tool.execute(
      "1",
      { id, in_secs: 300, note: "check the build" },
      undefined,
      undefined,
      undefined,
    );
    expect(textOf(result)).toContain(`Check-in set for ${id} in 5m — check the build`);
    expect(textOf(result)).toContain("not a way to wait");
    expect(result.details).toMatchObject({ kind: "task_remind", in_secs: 300 });
    expect(d.registry.reminderFor(id)).toEqual({ ms: 300_000, note: "check the build", dueAt: 301_000 });
  });

  it("re-arming replaces the pending check-in and says so", async () => {
    const d = remindDeps();
    const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
    const first = await d.tool.execute("1", { id, in_secs: 1 }, undefined, undefined, undefined);
    expect(textOf(first)).not.toContain("replacing");
    const second = await d.tool.execute("2", { id, in_secs: 2 }, undefined, undefined, undefined);
    expect(textOf(second)).toContain("replacing the earlier check-in, was in 1s");
    expect(d.timers[0].cancelled).toBe(true);
    expect(d.registry.reminderFor(id)).toEqual({ ms: 2000, note: undefined, dueAt: 3000 });
  });

  it("cancels the pending check-in when in_secs is omitted", async () => {
    const d = remindDeps();
    const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
    await d.tool.execute("1", { id, in_secs: 1 }, undefined, undefined, undefined);
    const result = await d.tool.execute("2", { id }, undefined, undefined, undefined);
    expect(textOf(result)).toContain(`Cancelled the pending check-in for ${id}`);
    expect(d.registry.reminderFor(id)).toBeUndefined();
    expect(d.timers[0].cancelled).toBe(true);
  });

  it("errors when there is nothing to cancel", async () => {
    const d = remindDeps();
    const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
    const result = await d.tool.execute("1", { id }, undefined, undefined, undefined);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`No pending check-in for ${id}`);
  });

  it("has nothing to cancel for a daemon either — it never gets an automatic check-in", async () => {
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const registry = createTaskRegistry({
      sendUserMessage: vi.fn(),
      notify: vi.fn(),
      now: () => 1000,
      schedule: (fn, ms) => {
        const t = { fn, ms, cancelled: false };
        timers.push(t);
        return t;
      },
      unschedule: (h) => {
        (h as { cancelled: boolean }).cancelled = true;
      },
    });
    const tool = createTaskRemindTool(registry, { now: () => 1000 });
    const id = registry.adopt({ name: "npm run dev", kind: "bash", kill: () => undefined, daemon: true });
    const result = await tool.execute("1", { id }, undefined, undefined, undefined);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`No pending check-in for ${id}`);
    expect(tool.description).toContain("Daemon tasks (daemon: true) get none");
  });

  it("refuses unknown ids with the running list", async () => {
    const d = remindDeps();
    const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
    const result = await d.tool.execute("1", { id: "t-nope", in_secs: 1 }, undefined, undefined, undefined);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("the task is not running");
    expect(textOf(result)).toContain(`${id} (bash,`);
  });

  it("refuses settled tasks", async () => {
    const d = remindDeps();
    const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
    d.registry.complete(id, { ok: true, text: "done", wake: false });
    const result = await d.tool.execute("1", { id, in_secs: 1 }, undefined, undefined, undefined);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("the task is not running");
  });

  it("rejects invalid in_secs values", async () => {
    const d = remindDeps();
    const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
    // fractional seconds are fine now; zero/negative/non-finite/over-cap are not
    for (const bad of [0, -5, NaN, 2_500_000]) {
      const result = await d.tool.execute("1", { id, in_secs: bad }, undefined, undefined, undefined);
      expect(result.isError, `in_secs=${bad}`).toBe(true);
      expect(textOf(result)).toContain("Invalid in_secs");
    }
    expect(d.registry.reminderFor(id)).toBeUndefined();
  });

  it("fires the wake with the task's status when it is still running", async () => {
    const d = remindDeps();
    const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
    await d.tool.execute("1", { id, in_secs: 300, note: "check the build" }, undefined, undefined, undefined);
    d.timers[0].fn();
    expect(d.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(d.sendUserMessage).toHaveBeenCalledWith(
      `[reminder] ${id} (bash, 0s) still running — check the build` +
        "\nNothing here needs action: end your turn unless you'd act differently at a later check-in. A long elapsed time alone is not a reason to kill or restart — the completion wake is automatic; kill only if the result is no longer wanted.",
    );
  });

  it("drops the check-in when the task settled first", async () => {
    const d = remindDeps();
    const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
    await d.tool.execute("1", { id, in_secs: 300 }, undefined, undefined, undefined);
    d.registry.complete(id, { ok: true, text: "done", wake: false });
    d.timers[0].fn(); // stray fire after settlement
    expect(d.sendUserMessage).not.toHaveBeenCalled();
  });

  describe("with the automatic idle check-in underneath", () => {
    function idleRemindDeps() {
      const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
      const sendUserMessage = vi.fn();
      const clock = { tick: 1_000 };
      const registry = createTaskRegistry({
        sendUserMessage,
        notify: vi.fn(),
        now: () => clock.tick,
        schedule: (fn, ms) => {
          const t = { fn, ms, cancelled: false };
          timers.push(t);
          return t;
        },
        unschedule: (h) => {
          (h as { cancelled: boolean }).cancelled = true;
        },
      });
      const tool = createTaskRemindTool(registry, { now: () => clock.tick });
      return { registry, sendUserMessage, timers, clock, tool };
    }

    it("arming says it replaced the automatic one, with the time it had left", async () => {
      const d = idleRemindDeps();
      const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
      d.clock.tick += 180_000; // 3m in: 12m left on the automatic check-in
      const result = await d.tool.execute(
        "1",
        { id, in_secs: 120, note: "check the build" },
        undefined,
        undefined,
        undefined,
      );
      expect(textOf(result)).toContain(
        `Check-in set for ${id} in 2m (replacing the automatic check-in, due in 12m) — check the build`,
      );
      expect(d.timers[0].cancelled).toBe(true);
      expect(d.registry.reminderFor(id)).toMatchObject({ ms: 120_000, note: "check the build" });

      // Re-arming an explicit one reports that one, by the time it had left.
      d.clock.tick += 60_000;
      const again = await d.tool.execute("2", { id, in_secs: 30 }, undefined, undefined, undefined);
      expect(textOf(again)).toContain("(replacing the earlier check-in, was in 1m)");
    });

    it("cancelling restarts the automatic check-in and says when it is due", async () => {
      const d = idleRemindDeps();
      const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined });
      await d.tool.execute("1", { id, in_secs: 600 }, undefined, undefined, undefined);
      d.clock.tick += 100_000;
      const result = await d.tool.execute("2", { id }, undefined, undefined, undefined);
      expect(textOf(result)).toBe(
        `Cancelled the pending check-in for ${id}. The automatic check-in restarts from now: next in 15m unless you peek with task ${id} first.`,
      );
      expect(d.registry.reminderFor(id)).toMatchObject({ automatic: true, dueAt: 1_001_000 });
    });

    it("teaches the automatic floor in its description", () => {
      const d = idleRemindDeps();
      expect(d.tool.description).toContain("automatic check-in after 15m");
      expect(d.tool.description).toContain("cancelling restarts the automatic clock");
    });
  });
});

describe("kill and control surfaces", () => {
  function controlDeps() {
    const sendUserMessage = vi.fn();
    const notify = vi.fn();
    const registry = createTaskRegistry({ sendUserMessage, notify, setStatus: vi.fn(), now: () => 1_000 });
    return { sendUserMessage, notify, registry };
  }

  it("registry.kill kills a running task by id and silences its wake", () => {
    const d = controlDeps();
    const kills: string[] = [];
    const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => kills.push("a") });
    expect(d.registry.kill(id)).toBe(true);
    expect(kills).toEqual(["a"]);
    d.registry.complete(id, { ok: true, text: "late" }); // close event after the kill
    expect(d.sendUserMessage).not.toHaveBeenCalled();
    expect(d.registry.kill(id)).toBe(false); // already killed
    expect(d.registry.kill("t-nope")).toBe(false); // unknown
  });

  it("revive flips a killed task back to running — the declined-kill state repair", () => {
    const d = controlDeps();
    const startedAt = 1234;
    const id = d.registry.adopt({ name: "a", kind: "bash", kill: () => undefined, startedAt }, "t-durable");
    expect(d.registry.get(id)?.startedAt).toBe(startedAt); // the durable start, not adopt time
    d.registry.kill(id);
    expect(d.registry.isRunning(id)).toBe(false);
    expect(d.registry.revive(id)).toBe(true);
    expect(d.registry.isRunning(id)).toBe(true); // /tasks shows the truth again
    d.registry.complete(id, { ok: false, text: "late failure" }); // and it can still settle
    expect(d.registry.revive(id)).toBe(false); // settled tasks stay dead
    expect(d.registry.revive("t-nope")).toBe(false);
  });

  it("task_kill kills a bash task and never wakes it", async () => {
    const d = controlDeps();
    const child = fakeBashForControl();
    const onKilled = vi.fn();
    const bash = createBashTool(d.registry, { operations: child });
    const killTool = createTaskKillTool(d.registry, { onKilled });
    const result = await bash.execute("1", { command: "spin", wait: "background" }, undefined, undefined, {
      sessionManager: { getSessionDir: () => undefined },
    } as never);
    const id = idOf(result);
    const kill = await killTool.execute("2", { id }, undefined, undefined, undefined);
    expect(kill.details).toMatchObject({ killed: true, id });
    expect(onKilled).toHaveBeenCalledWith(id);
    await new Promise((r) => setTimeout(r, 10));
    expect(child.aborted).toBe(true);
    expect(d.sendUserMessage).not.toHaveBeenCalled();
  });

  it("task_kill errors with the running list when the id is unknown", async () => {
    const d = controlDeps();
    const child = fakeBashForControl();
    const bash = createBashTool(d.registry, { operations: child });
    const result = await bash.execute("1", { command: "live", wait: "background" }, undefined, undefined, {
      sessionManager: { getSessionDir: () => undefined },
    } as never);
    const id = idOf(result);
    const killTool = createTaskKillTool(d.registry);
    const err = await killTool.execute("2", { id: "t-nope" }, undefined, undefined, undefined);
    expect(err.isError).toBe(true);
    const text = err.content[0].text;
    expect(text).toContain("No running task t-nope");
    expect(text).toContain(`${id} (bash,`);
    expect(child.aborted).toBe(false);
  });

  it("/tasks lists, kills by `kill <id>`, kills all, shows check-ins, and teaches its grammar on misuse", async () => {
    const d = controlDeps();
    const childA = fakeBashForControl();
    const childB = fakeBashForControl();
    const bash = createBashTool(d.registry, { operations: childA });
    const bash2 = createBashTool(d.registry, { operations: childB });
    const r1 = await bash.execute("1", { command: "a", wait: "background" }, undefined, undefined, {
      sessionManager: { getSessionDir: () => undefined },
    } as never);
    const r2 = await bash2.execute("2", { command: "b", wait: "background" }, undefined, undefined, {
      sessionManager: { getSessionDir: () => undefined },
    } as never);
    const idA = idOf(r1);
    const idB = idOf(r2);
    const cmd = createTasksCommand(d.registry, { now: () => 4_000 });
    const notify = vi.fn();
    const ctx = { ui: { notify } };

    cmd.handler("", ctx);
    const listing = notify.mock.calls[0][0] as string;
    expect(listing).toContain(`${idA} (bash, 3s) a`);
    expect(listing).toContain(`${idB} (bash, 3s) b`);

    d.registry.remind(idA, 300_000, "check the build");
    notify.mockClear();
    cmd.handler("", ctx);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Check-ins:"), "info");
    // Time left, not the armed delay (the registry's clock is at 1s, the command's at 4s);
    // t-B's own idle check-in stands underneath.
    expect(notify).toHaveBeenCalledWith(expect.stringContaining(`${idA} in 4m57s — check the build`), "info");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining(`${idB} in 14m57s — automatic idle check-in`), "info");

    // Bare id — the old form — now teaches the grammar instead of killing.
    cmd.handler(idA, ctx);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Usage: /tasks"), "info");
    expect(childA.aborted).toBe(false);

    cmd.handler("kill t-nope", ctx);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("No running task t-nope"), "error");

    cmd.handler(`kill ${idA}`, ctx);
    expect(notify).toHaveBeenCalledWith(`Killed ${idA}. Its wake will not arrive.`, "warning");
    expect(childA.aborted).toBe(true);

    cmd.handler("kill all", ctx);
    expect(notify).toHaveBeenCalledWith("Killed 1 task. Their wakes will not arrive.", "warning");
    expect(childB.aborted).toBe(true);

    cmd.handler("kill all", ctx); // nothing left
    expect(notify).toHaveBeenCalledWith("No running tasks.", "info");

    cmd.handler("kill", ctx); // missing target
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Usage: /tasks"), "info");
  });

  it("task_kill and /tasks work on adopted subagent tasks too", () => {
    const d = controlDeps();
    const id = d.registry.adopt({ name: "reviewer", kind: "subagent", kill: () => undefined });
    const cmd = createTasksCommand(d.registry);
    const notify = vi.fn();
    cmd.handler("", { ui: { notify } });
    expect(notify).toHaveBeenCalledWith(expect.stringContaining(`${id} (subagent,`), "info");
  });
});

/** Shared minimal bash-operations fake for the control-surface tests. */
function fakeBashForControl() {
  const fake = {
    aborted: false,
    exec: (_command: string, _cwd: string, { signal }: { signal?: AbortSignal }) =>
      new Promise((_res, rej) => {
        // pi's local ops kill the tree and reject with "aborted" on signal.
        signal?.addEventListener(
          "abort",
          () => {
            fake.aborted = true;
            rej(new Error("aborted"));
          },
          { once: true },
        );
      }),
  };
  return fake as unknown as import("@earendil-works/pi-coding-agent").BashOperations & { aborted: boolean };
}

describe("bashCommandHead", () => {
  it("collapses whitespace so commands cannot forge extra header lines", () => {
    expect(bashCommandHead("a\nb  c\td")).toBe("a b c d");
    expect(bashCommandHead("   padded   ")).toBe("padded");
  });

  it("caps at 80 code points without splitting surrogate pairs", () => {
    expect(bashCommandHead("x".repeat(100))).toHaveLength(80);
    const emoji = "🎉".repeat(81); // 162 UTF-16 units, 81 code points
    const head = bashCommandHead(emoji);
    expect(Array.from(head)).toHaveLength(80);
    // A lone surrogate makes encodeURIComponent throw — the old slice did exactly that.
    expect(() => encodeURIComponent(head)).not.toThrow();
  });
});

describe("bash tool with real commands", () => {
  function realTool(sessionDir?: string, waitMs?: number) {
    const sendUserMessage = vi.fn();
    const notify = vi.fn();
    const setStatus = vi.fn();
    const registry = createTaskRegistry({ sendUserMessage, notify, setStatus });
    const tool = createBashTool(registry, waitMs !== undefined ? { waitMs } : {});
    const ctx = {
      // getSessionFile feeds the inline delegation to pi's built-in bash tool
      // (temp-file stashing on truncation) — the explicit wait: "inline" path.
      sessionManager: {
        getSessionDir: () => sessionDir,
        getSessionId: () => "real-test",
        getSessionFile: () => join(tmpdir(), "pi-test-session.jsonl"),
      },
    };
    return { sendUserMessage, notify, setStatus, registry, tool, ctx };
  }

  type RealTool = ReturnType<typeof realTool>;

  async function runRealBackgrounded(d: RealTool, command: string) {
    const result = await d.tool.execute("1", { command, wait: "background" }, undefined, undefined, d.ctx);
    const id = idOf(result);
    await vi.waitFor(() => expect(d.sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    return {
      id,
      wake: d.sendUserMessage.mock.calls[0][0] as string,
    };
  }

  it("default (auto): a fast command returns inline without a wake", async () => {
    const d = realTool(undefined, 10_000);
    const result = await d.tool.execute("1", { command: "echo real-hi" }, undefined, undefined, d.ctx);
    expect(textOf(result)).toContain("real-hi");
    expect(result.isError).toBeUndefined();
    expect(d.sendUserMessage).not.toHaveBeenCalled();
    // Settled inside the window: registry-tracked but wake-less — the tool
    // result already carried the output, and nothing is left running.
    expect(d.registry.running()).toHaveLength(0);
  }, 15_000);

  it("default (auto): a slow command promotes to the background and wakes on exit", async () => {
    const d = realTool(undefined, 50); // 50ms window — sleep outlasts it
    const result = await d.tool.execute("1", { command: "sleep 1" }, undefined, undefined, d.ctx);
    const id = idOf(result);
    expect(textOf(result)).toContain(`Backgrounded (${id})`);
    await vi.waitFor(() => expect(d.sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain(`exited 0 — sleep 1`);
  }, 15_000);

  it('wait: "inline": a fast command returns inline through the built-in delegation', async () => {
    const d = realTool(undefined, 10_000);
    const result = await d.tool.execute("1", { command: "echo real-hi", wait: "inline" }, undefined, undefined, d.ctx);
    expect(textOf(result)).toContain("real-hi");
    expect(result.isError).toBeUndefined();
    // The inline delegation bypasses the registry: nothing was adopted, so
    // there is no task record and no wake to deliver.
    expect(d.registry.running()).toHaveLength(0);
  }, 15_000);

  it("background: wakes with the output", async () => {
    const d = realTool();
    const { id, wake } = await runRealBackgrounded(d, "echo real-hi");
    expect(wake).toContain(`exited 0 — echo real-hi`);
    expect(wake).toContain(`(${id},`);
    expect(wake).toContain("real-hi");
  }, 15_000);

  it("preserves multi-line output in the tail", async () => {
    const { wake } = await runRealBackgrounded(realTool(), "printf 'one\\ntwo\\nthree\\n'");
    expect(wake).toContain("one\ntwo\nthree");
  }, 15_000);

  it("keeps unicode intact through real pipes", async () => {
    const { wake } = await runRealBackgrounded(realTool(), "printf 'héllo 世界 🎉\\n'");
    expect(wake).toContain("héllo 世界 🎉");
  }, 15_000);

  it("captures stderr-only commands", async () => {
    const { wake } = await runRealBackgrounded(realTool(), "printf 'only-stderr\\n' >&2");
    expect(wake).toContain("only-stderr");
  }, 15_000);

  it("stays header-only for quiet commands", async () => {
    const { wake } = await runRealBackgrounded(realTool(), "true");
    expect(wake).toMatch(/exited 0 — true$/);
    expect(wake).not.toContain("\n"); // no body, no stash pointer
  }, 15_000);

  it("preserves exact exit codes", async () => {
    const d = realTool();
    const { wake } = await runRealBackgrounded(d, "exit 42");
    expect(wake).toContain("exited 42 — exit 42");
    expect(d.notify).toHaveBeenCalledWith(expect.stringContaining("exited 42"), "error");
  }, 15_000);

  it("reports a self-terminated command by its 128+signal exit code, like the bash tool", async () => {
    const { wake } = await runRealBackgrounded(realTool(), "kill -TERM $$");
    expect(wake).toContain("exited 143");
  }, 15_000);

  it("runs pipelines and compound commands through bash -c", async () => {
    const { wake } = await runRealBackgrounded(realTool(), "echo pipeline | tr a-z A-Z && echo compound");
    expect(wake).toContain("PIPELINE");
    expect(wake).toContain("compound");
  }, 15_000);

  it("runs in the session cwd when ctx provides one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bash-cwd-"));
    const d = realTool();
    // The real ExtensionToolContext carries cwd; the loose lib type accepts it.
    const result = await d.tool.execute("1", { command: "pwd", wait: "background" }, undefined, undefined, {
      sessionManager: { getSessionDir: () => undefined },
      cwd: dir,
    } as never);
    expect(result.details).toMatchObject({ kind: "bash" });
    await vi.waitFor(() => expect(d.sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain(dir);
  }, 15_000);

  it("replaces invalid UTF-8 bytes instead of corrupting the tail", async () => {
    const { wake } = await runRealBackgrounded(realTool(), "printf '\\xff\\xfe\\x80'");
    expect(wake).toContain("\uFFFD");
    expect(wake).toContain("exited 0");
  }, 15_000);

  it("rolls a real large output into the tail and logs the full output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bash-big-"));
    const d = realTool(dir);
    const { id, wake } = await runRealBackgrounded(d, "seq 1 5000");
    expect(wake).toContain("full output"); // log pointer
    expect(wake.length).toBeLessThan(6_000); // capped inline body
    await vi.waitFor(() => {
      const full = readFileSync(outputLogPath(dir, id), "utf8");
      expect(full).toContain("4999\n5000"); // the end survives the roll
      expect(full.startsWith("1\n")).toBe(true); // the full output is logged, start and all
    });
  }, 15_000);

  it("auto: a slow command promotes and wakes with the full output logged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bash-big-auto-"));
    const d = realTool(dir, 200);
    const result = await d.tool.execute(
      "1",
      { command: "sleep 0.3 && echo promoted-out", wait: "auto" },
      undefined,
      undefined,
      d.ctx,
    );
    const id = idOf(result);
    expect(textOf(result)).toContain(`Backgrounded (${id})`);
    await vi.waitFor(() => expect(d.sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("exited 0");
    expect(wake).toContain("promoted-out");
    await vi.waitFor(() => {
      const full = readFileSync(outputLogPath(dir, id), "utf8");
      expect(full).toContain("promoted-out");
    });
  }, 15_000);

  it("trims whitespace-padded commands before naming and running them", async () => {
    const { wake } = await runRealBackgrounded(realTool(), "   echo trimmed   ");
    expect(wake).toContain("exited 0 — echo trimmed");
    expect(wake).toContain("trimmed");
  }, 15_000);

  it("killing a command with running grandchildren takes the whole process group", async () => {
    const pgrep = (pattern: string) => {
      try {
        return execSync(`pgrep -f ${JSON.stringify(pattern)}`, { stdio: ["ignore", "pipe", "ignore"] })
          .toString()
          .trim();
      } catch {
        return ""; // pgrep exits 1 when nothing matches
      }
    };
    const d = realTool();
    const result = await d.tool.execute(
      "1",
      { command: "sleep 19 & sleep 19 & wait", wait: "background" },
      undefined,
      undefined,
      {
        sessionManager: { getSessionDir: () => undefined },
      } as never,
    );
    // Grandchildren must be alive before the kill proves anything.
    await vi.waitFor(() => expect(pgrep("sleep 19")).not.toBe(""), { timeout: 10_000 });
    d.registry.kill(idOf(result));
    // Without the group kill, the pipe-holding sleeps would outlive bash by 19s.
    await vi.waitFor(() => expect(pgrep("sleep 19")).toBe(""), { timeout: 3_000 });
    await new Promise((r) => setTimeout(r, 50));
    expect(d.sendUserMessage).not.toHaveBeenCalled(); // killed tasks never wake
  }, 20_000);
});

describe("clampTimeoutMs", () => {
  it("keeps schedulable values, clamps overflow, and falls back on invalid input", () => {
    expect(clampTimeoutMs(5_000, 1_000)).toBe(5_000);
    expect(clampTimeoutMs(1.9, 1_000)).toBe(1); // fractional ms floor to 1
    expect(clampTimeoutMs(1e12, 1_000)).toBe(MAX_TIMEOUT_MS);
    expect(clampTimeoutMs(-5, 1_000)).toBe(1_000);
    expect(clampTimeoutMs(Number.NaN, 1_000)).toBe(1_000);
    expect(clampTimeoutMs(undefined, 1_000)).toBe(1_000);
  });
});

describe("bash tool persistent background (real)", () => {
  // Real wrapper spawns against the local bash — same philosophy as "bash tool
  // with real commands": the wrapper's shell semantics are the risk under test.
  function realPersistentTool(sessionDir: string) {
    const sendUserMessage = vi.fn();
    const notify = vi.fn();
    const registry = createTaskRegistry({ sendUserMessage, notify, setStatus: vi.fn() });
    const tool = createBashTool(registry, {});
    const ctx = { sessionManager: { getSessionDir: () => sessionDir } } as never;
    return { sendUserMessage, notify, registry, tool, ctx };
  }

  const runPersist = (d: ReturnType<typeof realPersistentTool>, command: string, extra = {}) =>
    d.tool.execute("1", { command, wait: "background", persist: true, ...extra }, undefined, undefined, d.ctx);

  it("backgrounds persistently: durable state while running, wake on exit, settled artifacts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-tool-"));
    const d = realPersistentTool(dir);
    const result = await runPersist(d, "echo persist-hi; exit 3");
    const id = idOf(result);
    expect(textOf(result)).toContain(`Backgrounded (${id}, persistent)`);
    expect(textOf(result)).toContain("survives /reload, pi exiting, and restarting");
    expect(result.structuredContent).toEqual({ backgrounded: true, task_id: id, persistent: true });
    expect(d.registry.running()[0]).toMatchObject({ id, kind: "bash", persistent: true });
    const meta = readTaskMeta(dir, id);
    expect(meta).toMatchObject({ version: 1, id, command: "echo persist-hi; exit 3", cwd: process.cwd() });
    expect(typeof meta?.pid).toBe("number");
    await vi.waitFor(() => expect(d.sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("exited 3");
    expect(wake).toContain("persist-hi");
    // Settle invariant: metadata gone, log kept for peeking.
    expect(readTaskMeta(dir, id)).toBeUndefined();
    expect(existsSync(taskStatusPath(dir, id))).toBe(false);
    expect(readFileSync(persistentLogPath(dir, id), "utf8")).toContain("persist-hi");
    expect(d.registry.running()).toHaveLength(0);
  }, 15_000);

  it("daemon composes with persist: the mark rides the metadata, nothing is held, and the exit wake says daemon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-tooldaemon-"));
    let held = 0;
    const sendUserMessage = vi.fn();
    const registry = createTaskRegistry({
      sendUserMessage,
      notify: vi.fn(),
      setStatus: vi.fn(),
      holdBusy: () => {
        held++;
        return () => {
          held--;
        };
      },
    });
    const tool = createBashTool(registry, {});
    const ctx = { sessionManager: { getSessionDir: () => dir } } as never;
    const result = await tool.execute(
      "1",
      { command: "sleep 30", daemon: true, persist: true },
      undefined,
      undefined,
      ctx,
    );
    const id = idOf(result);
    expect(textOf(result)).toContain(`Backgrounded (${id}, persistent, daemon)`);
    expect(result.structuredContent).toEqual({ backgrounded: true, task_id: id, persistent: true, daemon: true });
    expect(readTaskMeta(dir, id)).toMatchObject({ id, daemon: true });
    expect(registry.get(id)).toMatchObject({ persistent: true, daemon: true });
    expect(registry.waiting()).toEqual([]);
    expect(held).toBe(0); // a daemon is not work the session waits on
    expect(registry.reminderFor(id)).toBeUndefined(); // and gets no check-ins
    expect(registry.kill(id)).toBe(true); // test cleanup; killed tasks never wake
    // A daemon that exits on its own is news: the wake carries the marker.
    const exited = await tool.execute(
      "2",
      { command: "echo dev-up", daemon: true, persist: true },
      undefined,
      undefined,
      ctx,
    );
    const quick = idOf(exited);
    await vi.waitFor(() => expect(sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(sendUserMessage.mock.calls[0][0]).toContain(
      `[background] bash (${quick}, 0s) exited 0 — echo dev-up (daemon, not expected to exit)`,
    );
  }, 15_000);

  it("daemon: true is durable by default: /reload's shutdown spares it and the next runtime re-adopts it as a daemon", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-tooldurable-"));
    const oldRt = realPersistentTool(dir);
    const result = await oldRt.tool.execute(
      "1",
      { command: "sleep 30", daemon: true },
      undefined,
      undefined,
      oldRt.ctx,
    );
    const id = idOf(result);
    expect(textOf(result)).toContain(`Backgrounded (${id}, persistent, daemon)`);
    expect(result.structuredContent).toEqual({ backgrounded: true, task_id: id, persistent: true, daemon: true });
    expect(readTaskMeta(dir, id)).toMatchObject({ id, daemon: true });
    // What /reload does: the old runtime's shutdown spares persistent tasks.
    oldRt.registry.killAll({ sparePersistent: true });
    expect(oldRt.registry.get(id)).toBeUndefined();
    expect(readTaskMeta(dir, id)).toBeDefined();
    // The replacement runtime's session_start scan re-adopts it with the mark.
    const next = realPersistentTool(dir);
    const outcomes = await resumePersistedTasks(next.registry, dir, { wake: vi.fn(), pollMs: 25 });
    expect(outcomes[0].decision.action).toBe("adopt");
    expect(next.registry.get(id)).toMatchObject({ persistent: true, daemon: true, state: "running" });
    expect(next.registry.waiting()).toEqual([]);
    expect(next.registry.kill(id)).toBe(true); // test cleanup, through the resumed task's own kill
    await vi.waitFor(() => expect(readTaskMeta(dir, id)).toBeUndefined(), { timeout: 5_000 });
  }, 15_000);

  it("daemon: true with persist: false stays attached: pipe mode, nothing on disk, and the notice says it is not durable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-tooldaemonpipe-"));
    const d = realPersistentTool(dir);
    const result = await d.tool.execute(
      "1",
      { command: "sleep 30", daemon: true, persist: false },
      undefined,
      undefined,
      d.ctx,
    );
    const id = idOf(result);
    expect(textOf(result)).toContain(`Backgrounded (${id}, daemon): sleep 30`);
    expect(result.structuredContent).toEqual({ backgrounded: true, task_id: id, daemon: true });
    expect(textOf(result)).toContain("It is not durable: after /reload or a restart nothing tracks it");
    expect(d.registry.get(id)?.persistent).toBeFalsy();
    expect(existsSync(taskMetaPath(dir, id))).toBe(false);
    expect(d.registry.kill(id)).toBe(true); // test cleanup
  }, 15_000);

  it("a killed persistent task loses its group and every artifact, and never wakes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-toolkill-"));
    const d = realPersistentTool(dir);
    const result = await runPersist(d, "sleep 30");
    const id = idOf(result);
    const pid = readTaskMeta(dir, id)?.pid as number;
    expect(d.registry.kill(id)).toBe(true);
    await vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false), { timeout: 5_000 });
    expect(existsSync(taskMetaPath(dir, id))).toBe(false);
    expect(existsSync(taskStatusPath(dir, id))).toBe(false);
    expect(existsSync(persistentLogPath(dir, id))).toBe(false);
    expect(d.sendUserMessage).not.toHaveBeenCalled(); // killed tasks never wake
  }, 15_000);

  it("a deadline kill wakes 'timed out' and leaves no running group", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-toolto-"));
    const d = realPersistentTool(dir);
    const result = await runPersist(d, "sleep 30", { timeout: 1 });
    const id = idOf(result);
    const pid = readTaskMeta(dir, id)?.pid as number;
    expect(readTaskMeta(dir, id)?.timeoutSecs).toBe(1);
    await vi.waitFor(() => expect(d.sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const wake = d.sendUserMessage.mock.calls[0][0] as string;
    expect(wake).toContain("timed out after 1s");
    expect(wake).toContain("sleep 30");
    await vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false), { timeout: 5_000 });
    expect(readTaskMeta(dir, id)).toBeUndefined(); // settle cleaned up
    expect(existsSync(persistentLogPath(dir, id))).toBe(true); // log kept on timeout
  }, 15_000);

  it("spare detaches: the command keeps running under the disk state's ownership, no wake ever fires", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-toolspare-"));
    const d = realPersistentTool(dir);
    const result = await runPersist(d, "sleep 1");
    const id = idOf(result);
    const meta = readTaskMeta(dir, id) as PersistentTaskMeta;
    const monitorStart = Date.now(); // the poll interval (2s) starts with the spawn
    d.registry.killAll({ sparePersistent: true });
    expect(d.registry.get(id)).toBeUndefined(); // handed off, unknown here
    expect(readTaskMeta(dir, id)).toBeDefined(); // the disk state is the owner now
    // Let the command finish and pass the 2s monitor tick: a leftover monitor
    // would have settled and woken by now.
    await vi.waitFor(() => expect(existsSync(taskStatusPath(dir, id))).toBe(true), { timeout: 10_000 });
    // Outlast one full monitor tick (2s) from the spawn reference — a detached
    // monitor that failed to stop would settle and wake inside this window.
    const waitMs = Math.max(0, monitorStart + 2_500 - Date.now());
    await new Promise((r) => setTimeout(r, waitMs));
    expect(isProcessAlive(meta.pid)).toBe(false); // it ran to completion, unhindered
    expect(d.sendUserMessage).not.toHaveBeenCalled(); // and pi never woke for it
    // A monitor that detached without stopping would have settled by now:
    // metadata deleted, log gone, wake fired. None of that happened.
    expect(readTaskMeta(dir, id)).toBeDefined();
    expect(existsSync(persistentLogPath(dir, id))).toBe(true);
    await killPersistedTask({ ...meta, startedAt: Date.now() - 500 }, dir); // test cleanup
  }, 15_000);

  it("PI_BG_BASH_PERSIST=1 defaults background mode to persistent; persist: false overrides it", async () => {
    process.env.PI_BG_BASH_PERSIST = "1";
    try {
      const dir = mkdtempSync(join(tmpdir(), "pb-envdef-"));
      const defaulted = realPersistentTool(dir);
      const r1 = await defaulted.tool.execute(
        "1",
        { command: "true", wait: "background" },
        undefined,
        undefined,
        defaulted.ctx,
      );
      const id1 = idOf(r1);
      expect(textOf(r1)).toContain(`Backgrounded (${id1}, persistent)`);
      expect(readTaskMeta(dir, id1)).toBeDefined();

      const explicitOff = realPersistentTool(dir);
      const r2 = await explicitOff.tool.execute(
        "1",
        { command: "true", wait: "background", persist: false },
        undefined,
        undefined,
        explicitOff.ctx,
      );
      expect(textOf(r2)).toContain(`Backgrounded (${idOf(r2)}):`); // plain pipe notice
      expect(readTaskMeta(dir, idOf(r2))).toBeUndefined(); // no durable state

      // auto never persists, with or without the knob: its pipes are pi's own
      // fds — retro-detaching is impossible — so the knob must not promote it.
      const autoRt = (() => {
        const sendUserMessage = vi.fn();
        const registry = createTaskRegistry({ sendUserMessage, notify: vi.fn(), setStatus: vi.fn() });
        return { sendUserMessage, registry };
      })();
      const ops = {
        exec: () => new Promise<never>(() => {}), // never resolves: auto promotes around it
      } as never;
      const autoTool = createBashTool(autoRt.registry, { operations: ops, waitMs: () => 0 });
      const r3 = await autoTool.execute("1", { command: "sleep 5", wait: "auto" }, undefined, undefined, {
        sessionManager: { getSessionDir: () => dir },
      } as never);
      const id3 = idOf(r3);
      expect(textOf(r3)).toContain(`Backgrounded (${id3}):`); // pipe, not persistent
      expect(readTaskMeta(dir, id3)).toBeUndefined();
      expect(autoRt.registry.running()[0]?.persistent).toBeUndefined();
      autoRt.registry.killAll();
    } finally {
      delete process.env.PI_BG_BASH_PERSIST;
    }
  }, 15_000);
});

describe("resumePersistedTasks (real)", () => {
  // Restart simulation: a fresh registry whose wake channels stand in for the
  // new runtime's. Files are real; dead-pid cases fake only the retry clock.
  const newRuntime = () => {
    const sendUserMessage = vi.fn();
    const registry = createTaskRegistry({ sendUserMessage, notify: vi.fn(), setStatus: vi.fn() });
    return { sendUserMessage, registry };
  };
  const metaOf = (over: Partial<PersistentTaskMeta> & Pick<PersistentTaskMeta, "id" | "pid">): PersistentTaskMeta => ({
    version: 1,
    command: over.command ?? "true",
    cwd: process.cwd(),
    startedAt: over.startedAt ?? Date.now(),
    ...over,
  });
  const writeTask = (dir: string, meta: PersistentTaskMeta, files: { status?: string; log?: string }) => {
    mkdirSync(join(dir, "tasks"), { recursive: true });
    writeTaskMeta(dir, meta);
    if (files.status !== undefined) writeFileSync(taskStatusPath(dir, meta.id), files.status);
    if (files.log !== undefined) writeFileSync(persistentLogPath(dir, meta.id), files.log);
  };
  const wakes = (sendUserMessage: ReturnType<typeof vi.fn>) =>
    sendUserMessage.mock.calls.map((c) => c[0] as string).join("\n");

  it("reports finished tasks with their output, overrun or not, and settles the artifacts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-done-"));
    const onTime = metaOf({ id: "tresdone1", pid: 1, command: "echo done-out" });
    const overran = metaOf({
      id: "tresdone2",
      pid: 1,
      command: "sleep 5",
      startedAt: Date.now() - 10_000,
      timeoutSecs: 1,
    });
    writeTask(dir, onTime, { status: "0", log: "done-out\n" });
    writeTask(dir, overran, { status: "0", log: "late\n" });
    const rt = newRuntime();
    const outcomes = await resumePersistedTasks(rt.registry, dir);
    expect(outcomes.map((o) => o.decision.action)).toEqual(["complete", "complete"]);
    const text = wakes(rt.sendUserMessage);
    expect(text).toContain("exited 0 (finished while pi was away)");
    expect(text).toContain("done-out");
    expect(text).toContain("exited 0 (finished while pi was away; overran its timeout)");
    for (const meta of [onTime, overran]) {
      expect(existsSync(taskMetaPath(dir, meta.id))).toBe(false); // settled: state gone, log kept
      expect(existsSync(taskStatusPath(dir, meta.id))).toBe(false);
      expect(existsSync(persistentLogPath(dir, meta.id))).toBe(true);
    }
  });

  it("reports dead tasks as exit-code-unknown without the 2s retry stall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-dead-"));
    // 2^22 is beyond pid_max: no ps output, not alive — but present in the dir.
    const meta = metaOf({ id: "tresdead1", pid: 4_194_304, command: "echo lost" });
    writeTask(dir, meta, { log: "partial\n" });
    const rt = newRuntime();
    // Fake only the retry clock so the truncate-write over-wait elapses instantly.
    let fakeNow = 0;
    const outcomes = await resumePersistedTasks(rt.registry, dir, {
      scan: { now: () => fakeNow, sleep: async (ms) => void (fakeNow += ms) },
    });
    expect(outcomes[0].decision).toEqual({ action: "finalize-dead" });
    const text = wakes(rt.sendUserMessage);
    expect(text).toContain("died while pi was away (exit code unknown)");
    expect(text).toContain("partial");
    expect(existsSync(taskMetaPath(dir, meta.id))).toBe(false);
  });

  it("reports pid-recycled tasks as lost", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-recyc-"));
    // This very test process is alive — but a 10-day-old startedAt cannot match
    // its etime, so identity verification fails the way a recycled pid would.
    const meta = metaOf({ id: "tresrecyc", pid: process.pid, startedAt: Date.now() - 10 * 86_400_000 });
    writeTask(dir, meta, { log: "" });
    const rt = newRuntime();
    const outcomes = await resumePersistedTasks(rt.registry, dir);
    expect(outcomes[0].decision.action).toBe("finalize-recycled");
    expect(wakes(rt.sendUserMessage)).toContain("lost while pi was away (its pid was reused; exit code unknown)");
  });

  it("kills tasks whose deadline passed while pi was away, reporting the partial output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-exp-"));
    const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    child.unref();
    const meta = metaOf({
      id: "tresexp",
      pid: child.pid!,
      command: "sleep 30",
      startedAt: Date.now() - 1_100,
      timeoutSecs: 1,
    });
    writeTask(dir, meta, { log: "partial-out\n" });
    const rt = newRuntime();
    try {
      const outcomes = await resumePersistedTasks(rt.registry, dir);
      expect(outcomes[0].decision.action).toBe("kill-expired");
      await vi.waitFor(() => expect(isProcessAlive(child.pid!)).toBe(false), { timeout: 5_000 });
      const text = wakes(rt.sendUserMessage);
      expect(text).toContain("timed out — deadline passed while pi was away");
      expect(text).toContain("partial-out");
      // kill-expired removes everything, log included (the log is captured in the wake).
      expect(existsSync(taskMetaPath(dir, meta.id))).toBe(false);
      expect(existsSync(persistentLogPath(dir, meta.id))).toBe(false);
    } finally {
      try {
        if (isProcessAlive(child.pid!)) process.kill(-child.pid!, "SIGKILL");
      } catch {
        // already gone — cleanup must never mask the real result
      }
    }
  }, 15_000);

  it("re-adopts live tasks under their durable id and wakes their outcome through the new runtime", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-adopt-"));
    // Simulate the real flow: old runtime spares (shutdown), new one scans. The
    // command outlives the scan by a wide margin — "still running at scan time"
    // must be deterministic, not a race with ps.
    const oldRt = newRuntime();
    const oldTool = createBashTool(oldRt.registry, {});
    const oldCtx = { sessionManager: { getSessionDir: () => dir } } as never;
    let result: Awaited<ReturnType<typeof oldTool.execute>>;
    let pid: number | undefined;
    try {
      result = await oldTool.execute(
        "1",
        { command: "sleep 30 && echo re-adopted-out", wait: "background", persist: true },
        undefined,
        undefined,
        oldCtx,
      );
      const id = idOf(result);
      pid = readTaskMeta(dir, id)!.pid; // before any settle deletes the metadata
      oldRt.registry.killAll({ sparePersistent: true }); // shutdown detach — old monitor silent forever

      const rt = newRuntime();
      const adoptedWake = vi.fn();
      const outcomes = await resumePersistedTasks(rt.registry, dir, { wake: adoptedWake, pollMs: 25 });
      expect(outcomes[0].decision.action).toBe("adopt");
      expect(adoptedWake).toHaveBeenCalledWith(expect.stringContaining(`Background task still running (${id})`));
      const metaStartedAt = readTaskMeta(dir, id)!.startedAt;
      expect(rt.registry.running()[0]).toMatchObject({ id, persistent: true }); // same durable id
      // Elapsed times report since the spawn, not since the re-adoption.
      expect(rt.registry.get(id)?.startedAt).toBe(metaStartedAt);
      expect(oldRt.sendUserMessage).not.toHaveBeenCalled(); // the old runtime stays silent

      // The wrapper's status write (and the log tail it implies) is what the
      // poll settles on — provide it directly to end the task on the spot; the
      // end-to-end wrapper flow is covered by the spawn tests.
      appendFileSync(persistentLogPath(dir, id), "re-adopted-out\n");
      writeFileSync(taskStatusPath(dir, id), "0");
      await vi.waitFor(() => expect(wakes(rt.sendUserMessage)).toContain("exited 0"), { timeout: 10_000 });
      expect(wakes(rt.sendUserMessage)).toContain("re-adopted-out");
      expect(existsSync(taskMetaPath(dir, id))).toBe(false); // settled by the new monitor
      expect(existsSync(persistentLogPath(dir, id))).toBe(true);
    } finally {
      // Force-kill by the captured pid: killPersistedTask can no-op when ps is
      // unavailable, and the settled metadata is already gone by now.
      try {
        if (pid !== undefined && isProcessAlive(pid)) process.kill(-pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }, 15_000);

  it("adopt is idempotent under the durable id — a second resume never duplicates a task", async () => {
    const registry = createTaskRegistry({ sendUserMessage: vi.fn(), notify: vi.fn(), setStatus: vi.fn() });
    const first = registry.adopt({ name: "bash", kind: "bash", kill: () => undefined }, "t-durable");
    const again = registry.adopt({ name: "bash", kind: "bash", kill: () => undefined }, "t-durable");
    expect(first).toBe("t-durable");
    expect(again).toBe("t-durable");
    expect(registry.running()).toHaveLength(1);
  });

  it("a daemon that finished while away wakes with the daemon marker: its exit was not expected", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-daemon-"));
    const rt = newRuntime();
    writeTask(
      dir,
      metaOf({
        id: "twiredaemon",
        pid: 4_194_304, // beyond pid_max: dead
        daemon: true,
        command: "npm run dev",
        startedAt: Date.now() - 7_200_000,
      }),
      { status: "1", log: "Error: listen EADDRINUSE\n" },
    );
    await resumePersistedTasks(rt.registry, dir, {});
    expect(wakes(rt.sendUserMessage)).toContain(
      "[background] bash (twiredaemon, 2h) exited 1 (finished while pi was away) — npm run dev (daemon, not expected to exit)",
    );
    expect(wakes(rt.sendUserMessage)).toContain("EADDRINUSE");
    expect(rt.registry.get("twiredaemon")).toMatchObject({ state: "failed", daemon: true, persistent: true });
    expect(rt.registry.waiting()).toEqual([]);
  });

  it("a live daemon re-adopts as one: not in flight, no check-in, and the notice says so", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-daemonlive-"));
    const oldRt = newRuntime();
    const oldTool = createBashTool(oldRt.registry, {});
    const oldCtx = { sessionManager: { getSessionDir: () => dir } } as never;
    let pid: number | undefined;
    try {
      const result = await oldTool.execute(
        "1",
        { command: "sleep 30", daemon: true, persist: true },
        undefined,
        undefined,
        oldCtx,
      );
      const id = idOf(result);
      pid = readTaskMeta(dir, id)!.pid;
      oldRt.registry.killAll({ sparePersistent: true }); // shutdown detach

      const rt = newRuntime();
      const adoptedWake = vi.fn();
      const outcomes = await resumePersistedTasks(rt.registry, dir, { wake: adoptedWake, pollMs: 25 });
      expect(outcomes[0].decision.action).toBe("adopt");
      expect(rt.registry.get(id)).toMatchObject({ persistent: true, daemon: true });
      expect(rt.registry.waiting()).toEqual([]); // a dev server must never hold a goal check
      expect(rt.registry.reminderFor(id)).toBeUndefined(); // nor collect check-ins
      expect(adoptedWake).toHaveBeenCalledWith(
        expect.stringContaining(
          `re-adopted as a daemon (not expected to exit: no automatic check-ins, you hear of it only if it exits); its outcome will be delivered when it exits. Peek: task ${id}`,
        ),
      );
    } finally {
      try {
        if (pid !== undefined && isProcessAlive(pid)) process.kill(-pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }, 15_000);

  // The declined-kill semantics: no real process — the scan deps fake a live
  // verified task, the kill seam declines, and everything else (files, poll,
  // registry) is real.
  const adoptFake = async (
    dir: string,
    deps: {
      killPersisted: (meta: PersistentTaskMeta, dir: string) => Promise<KillOutcome>;
    },
  ) => {
    const rt = newRuntime();
    const adoptedWake = vi.fn();
    const outcomes = await resumePersistedTasks(rt.registry, dir, {
      wake: adoptedWake,
      pollMs: 25,
      // A live, verified task without a real process: isAlive/verifyIdentity
      // are the only ps-touching boundaries in the scan.
      scan: { isAlive: () => true, verifyIdentity: async () => "verified" },
      ...deps,
    });
    expect(outcomes[0].decision.action).toBe("adopt");
    // Declines and deadline notices ride the resume wake seam; settled
    // outcomes go through the registry's channels.
    const notices = () => adoptedWake.mock.calls.map((c) => c[0] as string).join("\n");
    return { rt, notices };
  };

  it("a declined task_kill on a re-adopted task revives it and says so — never reads dead while it runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-decl-"));
    const meta = metaOf({ id: "tdeclkill", pid: 1, command: "echo decline-kill-out" });
    writeTask(dir, meta, { log: "decline-kill-out\n" });
    const { rt, notices } = await adoptFake(dir, {
      killPersisted: async () => ({ killed: false, reason: "unknown" }),
    });

    rt.registry.kill("tdeclkill"); // task_kill: registry says killed synchronously…
    await vi.waitFor(() => expect(notices()).toContain("kill not confirmed"), { timeout: 10_000 });
    expect(notices()).toContain("(ps unavailable?)");
    expect(rt.registry.isRunning("tdeclkill")).toBe(true); // …but the decline revives it
    expect(existsSync(taskMetaPath(dir, "tdeclkill"))).toBe(true); // durable state survives for a retry

    // And the revived task still settles through the poll like any other.
    writeFileSync(taskStatusPath(dir, "tdeclkill"), "0");
    await vi.waitFor(() => expect(wakes(rt.sendUserMessage)).toContain("exited 0"), { timeout: 10_000 });
  }, 15_000);

  it("a re-adopted deadline kill that is declined settles nothing — the monitor keeps watching", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-dldec-"));
    // Deadline still ahead at scan time (~0.8s), so the scan adopts and the
    // monitor's own deadline timer fires during the test.
    const meta = metaOf({
      id: "tdldecl",
      pid: 1,
      command: "echo deadline-declined",
      startedAt: Date.now() - 1_200,
      timeoutSecs: 2,
    });
    writeTask(dir, meta, { log: "deadline-declined\n" });
    const { rt, notices } = await adoptFake(dir, {
      killPersisted: async () => ({ killed: false, reason: "denied" }),
    });

    await vi.waitFor(() => expect(notices()).toContain("hit its 2s timeout but could not be killed"), {
      timeout: 10_000,
    });
    expect(notices()).toContain("signal denied");
    expect(rt.registry.isRunning("tdldecl")).toBe(true); // no settle — it may be healthy
    expect(existsSync(taskMetaPath(dir, "tdldecl"))).toBe(true);

    // The poll is the backstop: a status arriving later still settles.
    writeFileSync(taskStatusPath(dir, "tdldecl"), "0");
    await vi.waitFor(() => expect(wakes(rt.sendUserMessage)).toContain("exited 0"), { timeout: 10_000 });
  }, 15_000);

  it("a re-adopted deadline kill that succeeds settles timed-out with the pre-read output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-dlok-"));
    const meta = metaOf({
      id: "tdlok",
      pid: 1,
      command: "echo deadline-ok",
      startedAt: Date.now() - 1_200,
      timeoutSecs: 2,
    });
    writeTask(dir, meta, { log: "deadline-ok-out\n" });
    const { rt } = await adoptFake(dir, {
      killPersisted: async () => ({ killed: true }),
    });

    await vi.waitFor(() => expect(wakes(rt.sendUserMessage)).toContain("timed out after 2s"), {
      timeout: 10_000,
    });
    expect(rt.registry.isRunning("tdlok")).toBe(false);
    expect(rt.registry.get("tdlok")?.status).toContain("timed out");
    expect(wakes(rt.sendUserMessage)).toContain("deadline-ok-out"); // captured before the kill
    expect(existsSync(taskMetaPath(dir, "tdlok"))).toBe(false);
  }, 15_000);

  it("a re-adopted deadline kill on a recycled pid settles not-killed and spares nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-dlmis-"));
    const meta = metaOf({
      id: "tdlmis",
      pid: 1,
      command: "echo deadline-mismatch",
      startedAt: Date.now() - 1_200,
      timeoutSecs: 2,
    });
    writeTask(dir, meta, { log: "deadline-mismatch-out\n" });
    const { rt } = await adoptFake(dir, {
      killPersisted: async () => ({ killed: false, reason: "mismatched" }),
    });

    await vi.waitFor(
      () => expect(wakes(rt.sendUserMessage)).toContain("pid was reused while pi was away; not killed"),
      {
        timeout: 10_000,
      },
    );
    expect(rt.registry.isRunning("tdlmis")).toBe(false);
    expect(wakes(rt.sendUserMessage)).toContain("deadline-mismatch-out"); // the pre-read tail rides along
    expect(existsSync(taskMetaPath(dir, "tdlmis"))).toBe(false); // settle cleaned it
  }, 15_000);

  it("a kill seam that rejects outright still settles timed-out — the monitor never hangs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-dlrej-"));
    const meta = metaOf({
      id: "tdlrej",
      pid: 1,
      command: "echo deadline-reject",
      startedAt: Date.now() - 1_200,
      timeoutSecs: 2,
    });
    writeTask(dir, meta, { log: "deadline-reject-out\n" });
    const { rt } = await adoptFake(dir, {
      killPersisted: () => Promise.reject(new Error("boom")),
    });

    await vi.waitFor(() => expect(wakes(rt.sendUserMessage)).toContain("timed out after 2s"), {
      timeout: 10_000,
    });
    expect(rt.registry.isRunning("tdlrej")).toBe(false);
  }, 15_000);

  it("an unverifiable identity at resume wakes a notice and touches nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-unk-"));
    const meta = metaOf({ id: "tunk", pid: 1, command: "echo unknown-identity" });
    writeTask(dir, meta, { log: "unk-out\n" });
    const rt = newRuntime();
    const notice = vi.fn();
    const outcomes = await resumePersistedTasks(rt.registry, dir, {
      wake: notice,
      // Alive, but ps cannot prove the pid is still this task's.
      scan: { isAlive: () => true, verifyIdentity: async () => "unknown" },
    });
    expect(outcomes.map((o) => o.decision.action)).toEqual(["unknown-identity"]);
    expect(notice.mock.calls.map((c) => c[0] as string).join("\n")).toContain(
      "identity could not be verified (is ps available?); left untouched",
    );
    expect(rt.registry.running()).toHaveLength(0); // neither adopted nor destroyed
    expect(existsSync(taskMetaPath(dir, "tunk"))).toBe(true);
    expect(existsSync(persistentLogPath(dir, "tunk"))).toBe(true);
  });

  it("discards unreadable metadata at resume without waking or adopting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pb-resume-disc-"));
    mkdirSync(join(dir, "tasks"), { recursive: true });
    writeFileSync(join(dir, "tasks", "tdiscard.task.json"), "{not json");
    writeFileSync(persistentLogPath(dir, "tdiscard"), "forensics\n");
    const rt = newRuntime();
    const outcomes = await resumePersistedTasks(rt.registry, dir);
    expect(outcomes.map((o) => o.decision.action)).toEqual(["discard"]);
    expect(existsSync(taskMetaPath(dir, "tdiscard"))).toBe(false); // the corrupt file is cleaned
    expect(existsSync(persistentLogPath(dir, "tdiscard"))).toBe(true); // the log stays for forensics
    expect(rt.registry.running()).toHaveLength(0);
    expect(rt.sendUserMessage).not.toHaveBeenCalled();
  });
});

describe("registerSuperbashExtension (full wiring)", () => {
  interface WiredTool {
    name: string;
    description?: string;
    execute: (id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<unknown>;
  }

  /** Minimal bash operations fake: enough surface for the bash tool's wiring path. */
  function wireBgOps() {
    let onData: ((chunk: Buffer) => void) | undefined;
    let resolve: ((r: { exitCode: number | null }) => void) | undefined;
    const fake = {
      aborted: false,
      exec: (
        _command: string,
        _cwd: string,
        { onData: d, signal }: { onData: (c: Buffer) => void; signal?: AbortSignal },
      ) => {
        onData = d;
        return new Promise((res, rej) => {
          resolve = res;
          // pi's local ops kill the tree and reject with "aborted" on signal.
          signal?.addEventListener(
            "abort",
            () => {
              fake.aborted = true;
              rej(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
      emit: (chunk: string) => onData?.(Buffer.from(chunk)),
      exit: (code: number | null) => resolve?.({ exitCode: code }),
    };
    return fake;
  }
  type WireBgOps = ReturnType<typeof wireBgOps>;

  function wireUp() {
    const handlers = new Map<string, Array<(event?: unknown, ctx?: unknown) => void>>();
    const sendUserMessage = vi.fn();
    const notify = vi.fn();
    const setStatus = vi.fn();
    const tools = new Map<string, WiredTool>();
    const commands = new Set<string>();
    const bgOps: WireBgOps[] = [];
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
    const registry = registerSuperbashExtension(pi as never, {
      bgOperations: (() => {
        const ops = wireBgOps();
        bgOps.push(ops);
        return ops;
      }) as never,
    });
    emit("session_start", undefined, {
      ui: { notify, setStatus },
      sessionManager: { getSessionId: () => "superbash-wire-test", getSessionDir: () => undefined },
    });
    return { emit, sendUserMessage, notify, setStatus, tools, commands, bgOps, registry };
  }

  it("registers bash, task management tools, and /tasks (and no subagent tools)", () => {
    const wired = wireUp();
    expect([...wired.tools.keys()].sort()).toEqual(["bash", "task", "task_kill", "task_remind"]);
    expect([...wired.commands]).toEqual(["tasks"]);
  });

  it("publishes its registry for cross-extension readers, and re-registration replaces it", () => {
    const first = wireUp();
    const published = getSharedTaskRegistry();
    expect(published).toBe(first.registry);
    const id = published!.adopt({ name: "gpu", kind: "bash", kill: () => {} });
    expect(published!.isRunning(id)).toBe(true);

    // A re-registration (reload, session replacement) publishes the fresh
    // registry — readers must never keep deferring on a dead one.
    const second = wireUp();
    expect(getSharedTaskRegistry()).toBe(second.registry);
    expect(getSharedTaskRegistry()).not.toBe(published);
    expect(published!.isRunning(id)).toBe(true);
  });

  it("wires daemon: true and PI_BG_CHECK_IN_MS end to end: no hold, no check-in, and the idle floor from the env knob", async () => {
    vi.stubEnv("PI_BG_CHECK_IN_MS", "60000"); // read at registration (description) and per arm (registry)
    try {
      const wired = wireUp();
      const published = getSharedTaskRegistry()!;
      expect(published.checkInIdleMs()).toBe(60_000);
      const ctx = { sessionManager: { getSessionDir: () => undefined } };
      const dev = (await wired.tools
        .get("bash")!
        .execute("1", { command: "npm run dev", daemon: true }, undefined, undefined, ctx)) as {
        details: { id: string };
      };
      expect(published.get(dev.details.id)).toMatchObject({ daemon: true, state: "running" });
      expect(published.waiting()).toEqual([]); // not in flight
      expect(published.reminderFor(dev.details.id)).toBeUndefined(); // no check-ins
      expect(wired.setStatus).toHaveBeenLastCalledWith("bg", "1 daemon");

      // A regular background command alongside it is watched: the idle check-in
      // comes from the knob, and the tool's description states it.
      const plain = (await wired.tools
        .get("bash")!
        .execute("2", { command: "sleep 30", wait: "background" }, undefined, undefined, ctx)) as {
        details: { id: string };
      };
      expect(published.reminderFor(plain.details.id)).toMatchObject({ ms: 60_000, automatic: true });
      expect(published.waiting().map((t) => t.id)).toEqual([plain.details.id]);
      expect(wired.setStatus).toHaveBeenLastCalledWith("bg", "1 running, 1 daemon");
      expect(wired.tools.get("bash")!.description).toContain("for 1m");

      wired.emit("session_shutdown", { reason: "quit" }); // test cleanup: kills both, withdraws the timer
      expect(published.reminders()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("delivers bash-task wakes as steering so a busy or sleep-polling model receives them", async () => {
    const wired = wireUp();
    await wired.tools
      .get("bash")!
      .execute("1", { command: "just check 2>&1", wait: "background" }, undefined, undefined, {
        sessionManager: { getSessionDir: () => undefined },
      });

    wired.bgOps[0].emit("ok\n");
    wired.bgOps[0].exit(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(wired.sendUserMessage).toHaveBeenCalledTimes(1);
    const [text, options] = wired.sendUserMessage.mock.calls[0] as [string, { deliverAs?: string }];
    expect(text).toContain("[background] bash");
    expect(options?.deliverAs).toBe("steer");
  });

  it("kills running bash tasks on session replacement and explains the lost wake", async () => {
    const wired = wireUp();
    const result = (await wired.tools
      .get("bash")!
      .execute("1", { command: "sleep 60", wait: "background" }, undefined, undefined, {
        sessionManager: { getSessionDir: () => undefined },
      })) as { details: { id: string } };
    expect(result.details.id).toMatch(/^t-/);
    expect(wired.bgOps[0].aborted).toBe(false);

    wired.emit("session_shutdown", { reason: "fork" });
    await new Promise((r) => setTimeout(r, 10)); // killAll marks killed, then close lands
    expect(wired.bgOps[0].aborted).toBe(true);
    expect(wired.sendUserMessage).not.toHaveBeenCalled(); // killed tasks never wake
    expect(wired.notify).toHaveBeenCalledWith(expect.stringContaining("killed 1"), "warning");
    expect(wired.notify).toHaveBeenCalledWith(expect.stringContaining("results will not arrive"), "warning");
  });

  it("stays silent on quit and reload shutdowns", async () => {
    const wired = wireUp();
    await wired.tools.get("bash")!.execute("1", { command: "sleep 60", wait: "background" }, undefined, undefined, {
      sessionManager: { getSessionDir: () => undefined },
    });

    wired.emit("session_shutdown", { reason: "quit" });
    expect(wired.bgOps[0].aborted).toBe(true);
    expect(wired.notify).not.toHaveBeenCalled();
  });

  it("notifies when task_kill stops a running task", async () => {
    const wired = wireUp();
    const started = (await wired.tools
      .get("bash")!
      .execute("1", { command: "sleep 60", wait: "background" }, undefined, undefined, {
        sessionManager: { getSessionDir: () => undefined },
      })) as { details: { id: string } };
    await wired.tools.get("task_kill")!.execute("2", { id: started.details.id });
    expect(wired.bgOps[0].aborted).toBe(true);
    expect(wired.notify).toHaveBeenCalledWith(`Background task killed: ${started.details.id}`, "warning");
  });

  it("spares persistent bash tasks on shutdown, notifying instead of killing", async () => {
    const wired = wireUp();
    const dir = mkdtempSync(join(tmpdir(), "pb-wire-spare-"));
    const result = (await wired.tools
      .get("bash")!
      .execute("1", { command: "sleep 30", wait: "background", persist: true }, undefined, undefined, {
        sessionManager: { getSessionDir: () => dir },
      })) as { details: { id: string } };
    const id = result.details.id;
    let meta: ReturnType<typeof readTaskMeta>;
    try {
      wired.emit("session_shutdown", { reason: "quit" });
      meta = readTaskMeta(dir, id);
      expect(meta).toBeDefined(); // the disk state is the single owner now
      expect(isProcessAlive(meta!.pid)).toBe(true); // spared, not killed
      expect(wired.notify).toHaveBeenCalledWith(
        "1 persistent background task keeps running across this restart.",
        "info",
      );
      expect(wired.notify).not.toHaveBeenCalledWith(expect.stringContaining("killed 1"), "warning");
      expect(wired.sendUserMessage).not.toHaveBeenCalled(); // detach means no wake from this runtime
    } finally {
      meta = meta ?? readTaskMeta(dir, id);
      if (meta) {
        await killPersistedTask(meta, dir); // cross-restart kill path
        // Force-kill backstop: killPersistedTask alone can no-op when ps is
        // unavailable, and this test must never leak its detached sleep.
        try {
          if (isProcessAlive(meta.pid)) process.kill(-meta.pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    await vi.waitFor(() => expect(isProcessAlive(meta!.pid)).toBe(false), { timeout: 5_000 });
  }, 15_000);

  it("resumes durable tasks on session start: a finished task wakes through the steer channel", async () => {
    const wired = wireUp();
    const dir = mkdtempSync(join(tmpdir(), "pb-wire-resume-"));
    mkdirSync(join(dir, "tasks"), { recursive: true });
    const meta = {
      version: 1 as const,
      id: "twireresume",
      command: "echo wire-resume-out",
      pid: 4_194_304, // beyond pid_max: dead, so the scan settles it
      startedAt: Date.now() - 60_000,
      cwd: process.cwd(),
    };
    writeTaskMeta(dir, meta);
    writeFileSync(taskStatusPath(dir, meta.id), "0");
    writeFileSync(persistentLogPath(dir, meta.id), "wire-resume-out\n");

    wired.emit("session_start", undefined, {
      ui: { notify: wired.notify, setStatus: wired.setStatus },
      sessionManager: { getSessionId: () => "superbash-wire-resume", getSessionDir: () => dir },
    });
    await vi.waitFor(() => expect(wired.sendUserMessage).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const [text, options] = wired.sendUserMessage.mock.calls[0] as [string, { deliverAs?: string }];
    expect(text).toContain("finished while pi was away");
    expect(text).toContain("wire-resume-out");
    expect(options?.deliverAs).toBe("steer");
  }, 15_000);
});
