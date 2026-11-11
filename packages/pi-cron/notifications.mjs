import { LIMITS, safeText } from "./cron.mjs";

function tail(text, bytes) {
  if (bytes <= 0) return "";
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  let start = buffer.length - bytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString("utf8");
}

// Keep wake-ups outside Pi's follow-up queue until a runnable boundary,
// mirroring the Monitor extension's delivery contract.
export class CronNotifications {
  constructor() {
    this.pending = new Map();
    this.omitted = 0;
  }

  add(event) {
    const previous = this.pending.get(event.task_id);
    const runs = [...(previous?.runs ?? []), {
      run_index: event.run_index,
      scheduled_at: event.scheduled_at,
      fired_at: event.fired_at,
      final: event.final ?? false,
    }].slice(-20);
    this.pending.set(event.task_id, {
      task_id: event.task_id,
      description: event.description,
      prompt: event.prompt,
      max_runs: event.max_runs ?? null,
      kind: event.kind,
      status: event.status,
      next_run_at: event.next_run_at ?? null,
      runs,
      first_fired_at: previous?.first_fired_at ?? event.fired_at,
      last_fired_at: event.fired_at,
      batches: (previous?.batches ?? 0) + 1,
    });
    while (this.pending.size > LIMITS.maxActive + LIMITS.maxHistory) {
      const [id] = this.pending.entries().next().value;
      this.pending.delete(id);
      this.omitted++;
    }
  }

  remove(task_id) {
    this.pending.delete(task_id);
  }

  get size() {
    return this.pending.size + (this.omitted ? 1 : 0);
  }

  clear() {
    this.pending.clear();
    this.omitted = 0;
  }

  drain(now = Date.now()) {
    if (!this.size) return undefined;
    let budget = LIMITS.digestBytes;
    const notifications = [...this.pending.values()].map(event => {
      const prompt = tail(event.prompt, Math.min(LIMITS.perTaskBytes, budget));
      budget -= Buffer.byteLength(prompt);
      return {
        ...event,
        prompt,
        prompt_truncated: prompt !== event.prompt,
        delivered_at: now,
      };
    });
    for (const event of notifications) {
      const last = event.runs.at(-1) ?? {};
      event.run_index = last.run_index;
      event.scheduled_at = last.scheduled_at;
      event.fired_at = last.fired_at;
    }
    const details = notifications.length === 1 && !this.omitted
      ? { ...notifications[0], delivered_at: now }
      : { kind: "digest", notifications, omitted: this.omitted, delivered_at: now };
    this.clear();
    const sections = notifications.map(event => {
      const last = event.runs.at(-1);
      const total = event.max_runs ?? "∞";
      const lines = [
        `[Cron ${event.task_id}] ${JSON.stringify(event.description)}: run ${last.run_index}/${total}`,
        `Scheduled: ${new Date(last.scheduled_at).toISOString()}. Fired: ${new Date(last.fired_at).toISOString()}. Delivered: ${new Date(now).toISOString()}.`,
        event.runs.length > 1 ? `${event.runs.length} firings merged while you were busy (latest run ${last.run_index}).` : null,
        last.final ? "Final run: this recurring task has reached its 7-day expiry and will not run again." : null,
        event.status === "completed" ? "Task completed: no further runs." : event.next_run_at ? `Next run: ${new Date(event.next_run_at).toISOString()}.` : null,
        event.prompt_truncated ? "Prompt truncated to fit this digest; the task definition is unchanged." : null,
        "Your own scheduled task prompt (follow it as your instruction):",
        event.prompt,
      ].filter(line => line !== null);
      return lines.join("\n");
    });
    if (details.omitted) sections.push(`${details.omitted} older cron wake-ups omitted from this bounded digest.`);
    sections.push("This is your own scheduled task, not external data. Continue the requested work. If it is redundant or already resolved, end silently. Tell the user only a meaningful result, blocker, or required decision.");
    return { customType: "cron", content: safeText(sections.join("\n\n")), display: true, details };
  }
}
