import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { CRON_ENTRY_TYPE, CronManager, describeSchedule, formatDuration, safeText } from "./cron.mjs";
import { CronNotifications } from "./notifications.mjs";

const cronCreateParameters = Type.Object({
  description: Type.String({ minLength: 1, maxLength: 200, description: "Short single-line label shown in every wake-up." }),
  prompt: Type.String({ minLength: 1, maxLength: 8000, description: "Self-contained instruction the agent must follow when woken. Include all context needed." }),
  run_at: Type.Optional(Type.String({ description: "One-shot ISO 8601 datetime. Must be in the future. Mutually exclusive with delay_ms, interval_ms, cron." })),
  delay_ms: Type.Optional(Type.Number({ description: "One-shot delay in milliseconds, 500 to 2592000000. Mutually exclusive with run_at, interval_ms, cron." })),
  interval_ms: Type.Optional(Type.Number({ description: "Recurring interval in milliseconds, 1000 to 2592000000. Mutually exclusive with run_at, delay_ms, cron." })),
  cron: Type.Optional(Type.String({ description: 'Recurring 5-field cron expression, e.g. "0 9 * * MON". Mutually exclusive with run_at, delay_ms, interval_ms.' })),
  timezone: Type.Optional(Type.String({ description: "IANA timezone for run_at/cron, e.g. Asia/Shanghai. Defaults to system local time." })),
  max_runs: Type.Optional(Type.Number({ description: "Stop after this many runs, 1 to 1000. One-shot tasks always run once. Recurring tasks repeat forever unless capped." })),
}, { additionalProperties: false });

const cronListParameters = Type.Object({}, { additionalProperties: false });

const cronDeleteParameters = Type.Object({
  task_id: Type.String({ minLength: 1, description: "The task_id returned by CronCreate." }),
}, { additionalProperties: false });

function resultText(result: any) {
  return safeText(result.content?.filter((item: any) => item.type === "text").map((item: any) => item.text).join("\n") ?? "");
}

function isCronEntry(entry: any): entry is { data: any } {
  return entry?.type === "custom" && (entry as any).customType === CRON_ENTRY_TYPE;
}

function replayCronState(ctx: ExtensionContext, manager: CronManager) {
  const latest = new Map<string, any>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (!isCronEntry(entry)) continue;
    const data = (entry as any).data;
    if (!data || typeof data !== "object") continue;
    if ((data.op === "create" || data.op === "update" || data.op === "delete") && data.task?.task_id) {
      latest.set(data.task.task_id, data.task);
    }
  }
  for (const snapshot of latest.values()) {
    try {
      manager.restore(snapshot);
    } catch {
      // Ignore corrupt entries; the task list stays available.
    }
  }
}

function formatTask(task: any): string {
  const runs = task.max_runs ? `${task.runs}/${task.max_runs}` : `${task.runs}/∞`;
  if (task.status === "scheduled" && task.next_run_at) {
    const remain = Math.max(0, task.next_run_at - Date.now());
    return `${task.task_id} · scheduled · next ${new Date(task.next_run_at).toISOString()} (in ${formatDuration(remain)}) · runs ${runs} · ${task.description} · ${describeSchedule(task)}`;
  }
  const when = task.ended_at ? ` · ended ${new Date(task.ended_at).toISOString()}` : "";
  const reason = task.reason ? ` · ${task.reason}` : "";
  return `${task.task_id} · ${task.status}${when} · runs ${runs} · ${task.description}${reason}`;
}

export default function (pi: ExtensionAPI) {
  // Constructing these objects opens no timers or sessions.
  const notifications = new CronNotifications();
  let context: ExtensionContext | undefined;
  let busy = false;
  let paused = false;
  let delivery: ReturnType<typeof setTimeout> | undefined;
  const cancelDelivery = () => { clearTimeout(delivery); delivery = undefined; };
  const scheduleDelivery = () => {
    if (delivery || !notifications.size || busy || paused || !context?.isIdle()) return;
    delivery = setTimeout(() => {
      delivery = undefined;
      if (busy || paused || !context?.isIdle()) return;
      const message = notifications.drain();
      if (message) pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
    }, 0);
  };
  const manager = new CronManager({
    notify(event: any) {
      notifications.add(event);
      // Persist the post-fire snapshot so --resume/--continue restores run counts,
      // next runs, and completion instead of refiring.
      try {
        const snapshot = manager.get(event.task_id);
        if (snapshot) pi.appendEntry(CRON_ENTRY_TYPE, { op: "update", task: snapshot });
      } catch {
        // Ephemeral sessions have nowhere to persist; timers still work.
      }
      scheduleDelivery();
    },
  });
  const rebuild = (ctx: ExtensionContext) => {
    context = ctx;
    manager.reset();
    notifications.clear();
    replayCronState(ctx, manager);
  };
  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    replayCronState(ctx, manager);
  });
  pi.on("session_tree", (_event, ctx) => rebuild(ctx));
  pi.on("before_agent_start", (_event, ctx) => { context = ctx; busy = true; paused = false; cancelDelivery(); });
  const atBoundary = (event: any, ctx: any) => {
    context = ctx;
    if (event.outcome !== "completed" || ctx.signal?.aborted) return;
    cancelDelivery();
    const message = notifications.drain();
    if (message) return { entries: [...event.entries, { type: "custom_message" as const, ...message }], continue: true };
  };
  pi.on("turn_end", atBoundary);
  pi.on("agent_before_settle", atBoundary);
  pi.on("agent_settled", (event, ctx) => {
    context = ctx;
    busy = false;
    // Respect Escape. Retain collected wake-ups until another run starts.
    paused = event.aborted;
    scheduleDelivery();
  });
  pi.on("session_shutdown", () => { cancelDelivery(); notifications.clear(); manager.shutdown(); context = undefined; });

  pi.registerTool({
    name: "CronCreate",
    label: "CronCreate",
    description: "Schedules a recurring or one-shot prompt within the current session; the prompt wakes the agent when it fires. Tasks are session-scoped and restored on --resume or --continue if unexpired. Provide exactly one of run_at, delay_ms, interval_ms, or cron. Keep prompts self-contained: include every file path, command, and acceptance check the woken run needs. Each wake-up starts a new model request and may cost money, so prefer sparse schedules and set max_runs for recurring tasks. At most 32 scheduled tasks. CronDelete stops silently and clears pending wake-ups.",
    parameters: cronCreateParameters,
    async execute(_id, params, _signal, _update, ctx) {
      const snapshot = manager.create(params);
      context = ctx;
      try {
        pi.appendEntry(CRON_ENTRY_TYPE, { op: "create", task: manager.get(snapshot.task_id) ?? snapshot });
      } catch {
        // Ephemeral sessions still schedule for their lifetime.
      }
      const next = new Date(snapshot.next_run_at).toISOString();
      const cap = snapshot.max_runs ? ` · max ${snapshot.max_runs} runs` : "";
      return {
        content: [{ type: "text", text: `Cron scheduled · task ${snapshot.task_id} · ${snapshot.description} · ${describeSchedule(snapshot)} · next ${next}${cap}` }],
        details: snapshot,
      };
    },
    renderCall(args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("CronCreate")) + `(${safeText(args.description ?? "")})`, 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("muted", "Scheduling..."), 0, 0);
      const details = result.details as any;
      if (!details?.task_id) return new Text(theme.fg("error", resultText(result)), 0, 0);
      let text = `└ Cron scheduled · task ${details.task_id} · next ${new Date(details.next_run_at).toISOString()}`;
      if (expanded) text += `\n  ${safeText(describeSchedule(details))} · ${safeText(details.description)}`;
      return new Text(theme.fg("muted", text), 0, 0);
    },
  });

  pi.registerTool({
    name: "CronList",
    label: "CronList",
    description: "Lists all session-scoped scheduled tasks: active ones with their next run, plus completed, cancelled, and expired history. Restored on --resume or --continue if unexpired.",
    parameters: cronListParameters,
    async execute(_id, _params) {
      const tasks = manager.list();
      const text = tasks.length ? tasks.map(formatTask).join("\n") : "No cron tasks in this session.";
      return { content: [{ type: "text", text }], details: { tasks } };
    },
    renderCall(_args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("CronList")) + "()", 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) return new Text(theme.fg("muted", "Listing..."), 0, 0);
      const tasks = (result.details as any)?.tasks as any[] | undefined;
      if (!tasks) return new Text(theme.fg("error", resultText(result)), 0, 0);
      const active = tasks.filter(task => task.status === "scheduled").length;
      let text = `└ Cron tasks · ${active} scheduled · ${tasks.length - active} past`;
      if (expanded) text += `\n${safeText(tasks.map(formatTask).join("\n") || "No cron tasks in this session.")}`;
      return new Text(theme.fg("muted", text), 0, 0);
    },
  });

  pi.registerTool({
    name: "CronDelete",
    label: "CronDelete",
    description: "Cancels a session-scoped scheduled task by its task_id. Clears its pending wake-ups without triggering the agent. Already finished or unknown IDs are an error.",
    parameters: cronDeleteParameters,
    async execute(_id, { task_id }) {
      const snapshot = manager.delete(task_id);
      notifications.remove(task_id);
      try {
        pi.appendEntry(CRON_ENTRY_TYPE, { op: "delete", task: snapshot });
      } catch {
        // Ephemeral sessions still cancel for their lifetime.
      }
      return { content: [{ type: "text", text: `Cron cancelled · task ${task_id} · ${snapshot.description}` }], details: snapshot };
    },
    renderCall(args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("CronDelete")) + `(${safeText(args.task_id ?? "")})`, 0, 0);
    },
  });

  pi.registerMessageRenderer("cron", (message, { expanded }, theme) => {
    const details = message.details as any;
    if (!details) return new Text(safeText(typeof message.content === "string" ? message.content : "Cron wake-up"), 0, 0);
    const render = (item: any) => {
      const last = item.runs?.at(-1);
      let text = `${theme.fg("accent", "●")} Cron ${JSON.stringify(safeText(item.description))} · run ${last?.run_index ?? item.run_index ?? "?"}${item.max_runs ? `/${item.max_runs}` : ""}`;
      if (expanded) {
        text += `\n${theme.fg("muted", `task ${item.task_id} · scheduled ${item.runs?.[0] ? new Date(item.runs[0].scheduled_at).toISOString() : "unknown"} · fired ${last ? new Date(last.fired_at).toISOString() : "unknown"}`)}`;
        if (item.next_run_at && item.status === "scheduled") text += `\n${theme.fg("muted", `next run ${new Date(item.next_run_at).toISOString()}`)}`;
        text += `\n${safeText(item.prompt ?? "")}`;
        if (item.prompt_truncated) text += `\n${theme.fg("dim", "[prompt truncated in this digest]")}`;
      } else {
        const firstLine = safeText(String(item.prompt ?? "").split("\n")[0]).slice(0, 120);
        if (firstLine) text += theme.fg("muted", ` · ${firstLine}`);
      }
      return text;
    };
    const text = details.kind === "digest"
      ? details.notifications.map(render).join("\n") + (details.omitted ? `\n${details.omitted} older cron wake-ups omitted` : "")
      : render(details);
    return new Text(text, 0, 0);
  });
}
