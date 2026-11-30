/**
 * superbash — unified `bash` replacement and session background-task runtime.
 *
 * Design (deliberate cuts):
 * - Owns the session's shared TaskRegistry (published via
 *   `publishSharedTaskRegistry`) so sibling extensions (`subagents`, `sshbash`,
 *   `goal`) share one wake channel, one status footer, one activity hold, and
 *   one `/tasks` / `task` / `task_kill` / `task_remind` surface without
 *   coupling to each other or to subagent recursion.
 * - Replaces pi's built-in `bash` tool by name: wait defaults to `auto`
 *   (inline within `PI_BASH_BG_AFTER_MS`, auto-promoted to the registry past
 *   the window), `inline` delegates to pi's own bash tool, `background` adopts
 *   immediately, `persist: true` detaches across restarts, and `daemon: true`
 *   marks long-lived processes that hold no activity or check-ins.
 * - Wakes steer in (`deliverAs: "steer"`) so busy or sleep-polling models
 *   receive results at the next turn boundary rather than livelocking behind
 *   follow-up queues.
 * - Session lifecycle: `session_start` fail-open reconciles persisted tasks on
 *   disk (`resumePersistedTasks`); `session_shutdown` kills attached tasks and
 *   spares persistent ones so they survive restarts and `/reload`.
 */

import type { BashOperations, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bindActivity } from "../../lib/activity";
import {
  type TaskRegistry,
  createBashTool,
  createTaskKillTool,
  createTaskRegistry,
  createTaskRemindTool,
  createTasksCommand,
  createTaskTool,
  parseBashBgAfterMs,
  parseBgCheckInMs,
  parseWakeEnabled,
  publishSharedTaskRegistry,
  resumePersistedTasks,
} from "../../lib/superbash";

/**
 * Register the superbash extension against pi. Extracted from the default
 * export so tests can drive the full wiring — registry, tools, commands,
 * activity holds, and session lifecycle — with a fake pi and injected ops.
 */
export function registerSuperbashExtension(
  pi: ExtensionAPI,
  opts: { bgOperations?: () => BashOperations } = {},
): TaskRegistry {
  // UI channels arrive with the first event context; the wake channel is pi itself.
  let ui: ExtensionContext["ui"] | undefined;
  // Wakes steer in rather than follow up: a followUp message queues until the
  // run ends, so a model that "waits" by calling tools — sleep-polling — can
  // never receive it (delivery is turn-boundary-based, not time-based).
  // Steering lands at the parent's next turn boundary, even mid-run: a busy
  // model gets the result as its next message, and a sleep-polling model gets
  // it the moment its sleep returns — the livelock is impossible by mechanism,
  // not by instruction.
  const steer = (text: string) => {
    // The registry's deliver() and the resume path both swallow rejections —
    // a rejected steer (session gone) must not become an unhandled rejection.
    try {
      const sent = pi.sendUserMessage(text, { deliverAs: "steer" }) as unknown;
      if (sent != null && typeof (sent as { then?: unknown }).then === "function") {
        void (sent as Promise<unknown>).catch(() => {});
      }
    } catch {
      // a synchronous failure (session gone) must not surface on the wake path
    }
  };
  const activity = bindActivity(pi, "background-tasks");
  const registry = createTaskRegistry({
    holdBusy: activity.hold,
    sendUserMessage: steer,
    notify: (message, level) => ui?.notify(message, level),
    setStatus: (key, text) => ui?.setStatus(key, text),
    wakeEnabled: parseWakeEnabled(process.env),
    // Read per arm, like the bash tool's window: PI_BG_CHECK_IN_MS changes
    // apply without a reload.
    checkInIdleMs: () => parseBgCheckInMs(process.env),
  });
  // Cross-extension visibility (subagents, sshbash, and goal's settle check):
  // publish after creation so readers never see a half-built registry. A
  // re-registration (reload, session replacement) publishes the new registry.
  publishSharedTaskRegistry(registry);

  pi.on("session_start", (_event, ctx) => {
    ui = ctx.ui;
    // Reconcile durable background tasks with this fresh runtime: finished
    // ones wake with their outcome, expired ones die, live ones are re-adopted.
    // Floating and fail-open — session start must never block on disk I/O, and
    // the scan itself never throws (per-task failures are swallowed there).
    const sessionDir = ctx?.sessionManager?.getSessionDir?.();
    if (sessionDir) {
      // The wake seam carries the resume-time notices (re-adopted,
      // unverifiable); settled outcomes go through the registry's channels.
      // Same PI_BG_WAKE gate as the registry: PI_BG_WAKE=0 silences every
      // resume-time steer, not just the settled wakes — one turn per task at
      // every session start is exactly what the knob turns off.
      const wake = parseWakeEnabled(process.env) ? steer : undefined;
      void resumePersistedTasks(registry, sessionDir, { wake }).catch(() => {});
    }
  });

  pi.on("session_shutdown", (event) => {
    // Every shutdown reason converges here — quit, reload, and session
    // replacement (new/resume/fork): the registry and its children belong to
    // the runtime being torn down, and an orphaned subagent burns tokens with
    // nobody consuming the result. Replacement kills break the promised wake,
    // so they say so; quit and reload need no explanation. Persistent bash
    // tasks are the exception: they were spawned detached with their state on
    // disk, so they are spared (handed off, not killed) — the next session's
    // scan re-adopts or settles them.
    const persistent = registry.running().filter((t) => t.persistent).length;
    const killed = registry.killAll({ sparePersistent: true });
    if (killed > 0 && (event.reason === "new" || event.reason === "resume" || event.reason === "fork")) {
      ui?.notify(
        `Background tasks killed (${event.reason}): killed ${killed}, their results will not arrive.`,
        "warning",
      );
    }
    if (persistent > 0) {
      ui?.notify(
        `${persistent} persistent background task${persistent === 1 ? "" : "s"} keep${persistent === 1 ? "s" : ""} running across this restart.`,
        "info",
      );
    }
  });

  // The unified bash tool replaces the built-in by name: wait defaults to
  // auto — quick commands return inline, and one still running after the
  // window promotes to this registry like a backgrounded subagent. Explicit
  // wait: inline delegates to pi's own bash tool (the deliberate unbounded
  // block); background adopts immediately. The wait window is read per call
  // so PI_BASH_BG_AFTER_MS changes apply live. daemon: true registers a
  // process that is not expected to exit as such — no activity hold, no
  // check-ins, woken only on exit.
  pi.registerTool(
    createBashTool(registry, {
      // bgOperations is a test harness faking pi's own LOCAL bash operations —
      // declare it local so the persistence gate keeps passing under tests.
      operations: opts.bgOperations?.(),
      persistent: opts.bgOperations ? { localOperations: true } : undefined,
      waitMs: () => parseBashBgAfterMs(process.env),
      // For the description: the registry's interval, read the same way.
      checkInIdleMs: () => parseBgCheckInMs(process.env),
    }),
  );

  // Task management: peek (pull-based check-in), kill, and scheduled check-ins.
  pi.registerTool(createTaskTool(registry));
  pi.registerTool(
    createTaskKillTool(registry, { onKilled: (id) => ui?.notify(`Background task killed: ${id}`, "warning") }),
  );
  pi.registerTool(createTaskRemindTool(registry));
  pi.registerCommand("tasks", createTasksCommand(registry));
  return registry;
}

export default function (pi: ExtensionAPI) {
  registerSuperbashExtension(pi);
}
