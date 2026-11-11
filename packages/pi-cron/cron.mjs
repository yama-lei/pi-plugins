import { randomUUID } from "node:crypto";

export const LIMITS = Object.freeze({
  maxActive: 50,
  maxHistory: 100,
  maxPromptChars: 8000,
  maxDescriptionChars: 200,
  tickMs: 1000,
  recurringTtlMs: 7 * 24 * 3600 * 1000,
  searchDays: 366,
  digestBytes: 32 * 1024,
  perTaskBytes: 8 * 1024,
});

export const CRON_ENTRY_TYPE = "cron";

function fail(message) {
  throw new Error(message);
}

function checkObject(value, name, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${name} must be an object`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail(`Unknown ${name} field: ${key}`);
  }
}

function checkSingleLine(value, name, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    fail(`${name} must be a nonempty string, at most ${max} characters`);
  }
  if (/[\x00-\x1f\x7f-\x9f]/u.test(value)) fail(`${name} must be a single line without control characters`);
  return value.trim();
}

function checkBoolean(value, name) {
  if (typeof value !== "boolean") fail(`${name} must be boolean`);
  return value;
}

// Never send terminal control sequences from stored text to a renderer.
export function safeText(text) {
  return String(text).replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\uFFF9-\uFFFB]/g, "");
}

export function formatDuration(milliseconds) {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor(total / 3600) % 24;
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function parseCronValue(token, min, max) {
  if (!/^\d+$/.test(token)) fail(`Invalid cron value: ${JSON.stringify(token)}. Use numbers only: no names (MON/JAN) and no L, W, or ?`);
  let value = Number(token);
  // Day-of-week accepts 7 as Sunday.
  if (max === 7 && value === 7) value = 0;
  if (value < min || value > max) fail(`Cron value ${value} out of range ${min}-${max}`);
  return value;
}

function parseCronPart(field, min, max) {
  const values = new Set();
  for (const item of String(field).split(",")) {
    if (!item) fail("Cron field contains an empty list item");
    const slash = item.indexOf("/");
    let base = slash === -1 ? item : item.slice(0, slash);
    const stepText = slash === -1 ? undefined : item.slice(slash + 1);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1 || Number(stepText) > (max - min + 1)) {
        fail(`Invalid cron step: ${JSON.stringify(item)}`);
      }
      step = Number(stepText);
    }
    let start;
    let end;
    if (base === "*") {
      start = min;
      end = max;
    } else if (base.includes("-")) {
      const [first, second, ...rest] = base.split("-");
      if (rest.length || !first || !second) fail(`Invalid cron range: ${JSON.stringify(item)}`);
      start = parseCronValue(first, min, max);
      end = parseCronValue(second, min, max);
      if (start > end) fail(`Cron range start exceeds end: ${JSON.stringify(item)}`);
    } else if (base) {
      start = parseCronValue(base, min, max);
      // A bare value with a step (e.g. 2/15) spans value-max.
      end = stepText === undefined ? start : max;
    } else {
      fail(`Invalid cron item: ${JSON.stringify(item)}`);
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  if (!values.size) fail("Cron field matched no values");
  return values;
}

// Standard 5-field cron, local time: minute hour day-of-month month day-of-week.
// Wildcards, lists, ranges, and steps only: no names and no L, W, or ?.
export function parseCron(expr) {
  if (typeof expr !== "string") fail("cron must be a 5-field cron expression string");
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) fail('cron must have 5 fields: "minute hour day-of-month month day-of-week"');
  const [minute, hour, dom, month, dow] = fields;
  const parsed = {
    minute: parseCronPart(minute, 0, 59),
    hour: parseCronPart(hour, 0, 23),
    dom: parseCronPart(dom, 1, 31),
    month: parseCronPart(month, 1, 12),
    dow: parseCronPart(dow, 0, 7),
  };
  return {
    ...parsed,
    domIsStar: dom.trim() === "*",
    dowIsStar: dow.trim() === "*",
  };
}

export function getCronParts(timestamp) {
  const date = new Date(timestamp);
  return { minute: date.getMinutes(), hour: date.getHours(), dom: date.getDate(), month: date.getMonth() + 1, dow: date.getDay() };
}

export function matchesCron(parsed, parts) {
  if (!parsed.minute.has(parts.minute)) return false;
  if (!parsed.hour.has(parts.hour)) return false;
  if (!parsed.month.has(parts.month)) return false;
  const domMatch = parsed.dom.has(parts.dom);
  const dowMatch = parsed.dow.has(parts.dow);
  if (parsed.domIsStar && parsed.dowIsStar) return true;
  if (parsed.domIsStar) return dowMatch;
  if (parsed.dowIsStar) return domMatch;
  return domMatch || dowMatch;
}

export function getNextCronOccurrence(expr, fromMs = Date.now()) {
  const parsed = parseCron(expr);
  const start = Math.floor(Number(fromMs) / 60000) * 60000 + 60000;
  if (!Number.isFinite(start)) fail("Invalid start time for cron search");
  const limit = LIMITS.searchDays * 24 * 60;
  for (let i = 0; i < limit; i++) {
    const candidate = start + i * 60000;
    if (matchesCron(parsed, getCronParts(candidate))) return candidate;
  }
  fail("cron expression has no occurrence within 366 days");
  return -1;
}

function defaultDescription(prompt, max) {
  const first = String(prompt).split("\n")[0].trim().slice(0, max);
  return first || "scheduled task";
}

export function validateCronCreate(input, now = Date.now()) {
  checkObject(input, "CronCreate", ["description", "cron", "prompt", "recurring"]);
  if (typeof input.prompt !== "string" || !input.prompt.trim()) fail("prompt must be a nonempty string");
  if (input.prompt.length > LIMITS.maxPromptChars) fail(`prompt must be at most ${LIMITS.maxPromptChars} characters`);
  if (typeof input.cron !== "string" || !input.cron.trim()) fail("cron must be a 5-field cron expression string");
  const cron = input.cron.trim().replace(/\s+/g, " ");
  parseCron(cron);
  const recurring = input.recurring === undefined ? true : checkBoolean(input.recurring, "recurring");
  const description = input.description === undefined
    ? defaultDescription(input.prompt, LIMITS.maxDescriptionChars)
    : checkSingleLine(input.description, "description", LIMITS.maxDescriptionChars);
  const next_run_at = getNextCronOccurrence(cron, now);
  return {
    description, prompt: input.prompt, cron, recurring,
    kind: recurring ? "cron" : "once",
    expires_at: recurring ? now + LIMITS.recurringTtlMs : null,
    next_run_at,
  };
}

export function describeSchedule(task) {
  return task.recurring ? `every ${task.cron} (cron)` : `once at ${new Date(task.next_run_at).toISOString()}`;
}

export class CronManager {
  constructor({ notify, limits = {}, now = () => Date.now() } = {}) {
    if (typeof notify !== "function") fail("CronManager requires a notify callback");
    this.notify = notify;
    this.limits = { maxActive: LIMITS.maxActive, maxHistory: LIMITS.maxHistory, ...limits };
    this.now = now;
    this.tasks = new Map();
    this.history = new Map();
    this.shutdownListeners = new Set();
    this.ticker = undefined;
    this.closed = false;
  }

  ensureTicker() {
    if (this.ticker || this.closed || !this.tasks.size) return;
    this.ticker = setInterval(() => this.poll(), LIMITS.tickMs);
  }

  maybeStopTicker() {
    if (!this.tasks.size && this.ticker) {
      clearInterval(this.ticker);
      this.ticker = undefined;
    }
  }

  snapshot(task) {
    const { ticker: _ticker, ...rest } = task;
    void _ticker;
    return structuredClone({
      ...rest,
      duration_ms: Math.max(0, (task.ended_at ?? this.now()) - task.created_at),
    });
  }

  create(input, { now = this.now() } = {}) {
    const params = validateCronCreate(input, now);
    if (this.closed) fail("Cron session has ended");
    if (this.tasks.size >= this.limits.maxActive) fail(`At most ${this.limits.maxActive} cron tasks may be scheduled at once`);
    let task_id = randomUUID().slice(0, 8);
    while (this.tasks.has(task_id) || this.history.has(task_id)) task_id = randomUUID().slice(0, 8);
    const task = {
      ...params, task_id, runs: 0, status: "scheduled",
      created_at: now, last_run_at: null, ended_at: null, reason: null,
    };
    this.tasks.set(task_id, task);
    this.ensureTicker();
    return this.snapshot(task);
  }

  // The scheduler checks every second and fires what is due. No catch-up:
  // a task whose time passed fires once, then reschedules from the fire time.
  poll(now = this.now()) {
    if (this.closed) return;
    for (const task of [...this.tasks.values()].sort((a, b) => a.next_run_at - b.next_run_at)) {
      if (this.tasks.get(task.task_id) !== task || task.status !== "scheduled") continue;
      if (task.recurring && task.expires_at !== null && now >= task.expires_at) {
        this.fire(task, now, true);
        continue;
      }
      if (task.next_run_at <= now) this.fire(task, now, false);
    }
    this.maybeStopTicker();
  }

  fire(task, now, final) {
    const scheduled_at = task.next_run_at;
    task.runs += 1;
    task.last_run_at = now;
    const run_index = task.runs;
    if (!task.recurring || final) {
      const event = { ...this.snapshot(task), kind: "fired", run_index, scheduled_at, fired_at: now, status: final ? "expired" : "completed", final };
      this.finish(task, final ? "expired" : "completed", final ? "expired after 7 days: ran one final time" : "ran once as scheduled");
      if (!this.closed) this.notify(event);
      return;
    }
    let next_run_at;
    try {
      next_run_at = getNextCronOccurrence(task.cron, now);
    } catch {
      const event = { ...this.snapshot(task), kind: "fired", run_index, scheduled_at, fired_at: now, status: "completed", final: false };
      this.finish(task, "completed", "cron expression has no future occurrence");
      if (!this.closed) this.notify(event);
      return;
    }
    task.next_run_at = next_run_at;
    const event = { ...this.snapshot(task), kind: "fired", run_index, scheduled_at, fired_at: now, status: "scheduled", final: false };
    if (!this.closed) this.notify(event);
  }

  finish(task, status, reason) {
    if (task.status !== "scheduled") return this.snapshot(task);
    task.status = status;
    task.reason = safeText(reason);
    task.ended_at = this.now();
    this.tasks.delete(task.task_id);
    if (!this.closed) {
      this.history.set(task.task_id, this.snapshot(task));
      while (this.history.size > this.limits.maxHistory) this.history.delete(this.history.keys().next().value);
    }
    this.maybeStopTicker();
    return this.snapshot(task);
  }

  delete(task_id, reason = "cancelled by CronDelete") {
    const task = this.tasks.get(task_id);
    if (!task) fail(`Cron task ${task_id} is not scheduled in this session`);
    task.status = "cancelled";
    task.reason = safeText(reason);
    task.ended_at = this.now();
    this.tasks.delete(task.task_id);
    if (!this.closed) {
      this.history.set(task.task_id, this.snapshot(task));
      while (this.history.size > this.limits.maxHistory) this.history.delete(this.history.keys().next().value);
    }
    this.maybeStopTicker();
    return this.snapshot(task);
  }

  get(task_id) {
    if (this.closed) return undefined;
    const active = this.tasks.get(task_id);
    if (active) return this.snapshot(active);
    const past = this.history.get(task_id);
    return past ? structuredClone(past) : undefined;
  }

  list() {
    if (this.closed) return [];
    return [
      ...[...this.tasks.values()].sort((a, b) => a.next_run_at - b.next_run_at).map(task => this.snapshot(task)),
      ...[...this.history.values()].reverse().map(task => structuredClone(task)),
    ];
  }

  restore(snapshot, { now = this.now() } = {}) {
    if (!snapshot || typeof snapshot !== "object" || typeof snapshot.task_id !== "string") fail("Invalid cron snapshot");
    if (this.closed) return undefined;
    if (typeof snapshot.cron !== "string" || typeof snapshot.prompt !== "string") fail("Invalid cron snapshot");
    try {
      parseCron(snapshot.cron);
    } catch {
      fail("Invalid cron snapshot");
    }
    const task = structuredClone(snapshot);
    delete task.duration_ms;
    if (task.status !== "scheduled") {
      this.history.set(task.task_id, this.snapshot({ ...task }));
      return this.get(task.task_id);
    }
    if (task.recurring && task.expires_at !== null && now >= task.expires_at) {
      task.status = "expired";
      task.reason = "recurring task expired after 7 days while the session was away";
      task.ended_at = now;
      this.history.set(task.task_id, this.snapshot(task));
      return this.get(task.task_id);
    }
    if (!task.recurring) {
      if (!(task.next_run_at > now)) {
        task.status = "expired";
        task.reason = "scheduled time passed while the session was away";
        task.ended_at = now;
        this.history.set(task.task_id, this.snapshot(task));
        return this.get(task.task_id);
      }
    } else {
      try {
        task.next_run_at = getNextCronOccurrence(task.cron, now);
      } catch {
        task.status = "expired";
        task.reason = "cron expression has no future occurrence";
        task.ended_at = now;
        this.history.set(task.task_id, this.snapshot(task));
        return this.get(task.task_id);
      }
    }
    if (this.tasks.size >= this.limits.maxActive) return undefined;
    this.tasks.set(task.task_id, task);
    this.ensureTicker();
    return this.snapshot(task);
  }

  reset() {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = undefined;
    }
    this.tasks.clear();
    this.history.clear();
  }

  onShutdown(listener) {
    this.shutdownListeners.add(listener);
    return () => this.shutdownListeners.delete(listener);
  }

  shutdown() {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = undefined;
    }
    if (this.closed) {
      this.tasks.clear();
      this.history.clear();
      return;
    }
    this.closed = true;
    this.tasks.clear();
    this.history.clear();
    for (const listener of this.shutdownListeners) listener();
    this.shutdownListeners.clear();
  }
}
