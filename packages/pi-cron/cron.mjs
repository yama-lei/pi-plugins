import { randomUUID } from "node:crypto";

export const LIMITS = Object.freeze({
  maxActive: 32,
  maxHistory: 100,
  maxPromptChars: 8000,
  maxDescriptionChars: 200,
  minDelayMs: 500,
  maxDelayMs: 30 * 24 * 3600 * 1000,
  minIntervalMs: 1000,
  maxIntervalMs: 30 * 24 * 3600 * 1000,
  minRuns: 1,
  maxRuns: 1000,
  maxTimeoutMs: 2147483647,
  searchDays: 366,
  digestBytes: 32 * 1024,
  perTaskBytes: 8 * 1024,
});

export const CRON_ENTRY_TYPE = "cron";

const MONTH_NAMES = Object.freeze({
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
});

const DOW_NAMES = Object.freeze({
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
});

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

function checkInt(value, name, min, max) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    fail(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function checkTimezone(timezone) {
  if (timezone === undefined) return undefined;
  if (typeof timezone !== "string" || !timezone) fail("timezone must be a nonempty IANA timezone name");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    fail(`timezone ${JSON.stringify(timezone)} is not a valid IANA timezone`);
  }
  return timezone;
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

function parseCronValue(token, min, max, names) {
  const lower = token.toLowerCase();
  if (names && lower in names) return names[lower];
  if (!/^\d+$/.test(token)) fail(`Invalid cron value: ${JSON.stringify(token)}`);
  const value = Number(token);
  if (value < min || value > max) fail(`Cron value ${value} out of range ${min}-${max}`);
  // Day-of-week accepts 7 as Sunday.
  if (names === DOW_NAMES && value === 7) return 0;
  return value;
}

function parseCronPart(field, min, max, names) {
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
      start = parseCronValue(first, min, max, names);
      end = parseCronValue(second, min, max, names);
      if (start > end) fail(`Cron range start exceeds end: ${JSON.stringify(item)}`);
    } else if (base) {
      start = parseCronValue(base, min, max, names);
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

export function parseCron(expr) {
  if (typeof expr !== "string") fail("cron must be a 5-field cron expression string");
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) fail('cron must have 5 fields: "minute hour day-of-month month day-of-week"');
  const [minute, hour, dom, month, dow] = fields;
  const parsed = {
    minute: parseCronPart(minute, 0, 59),
    hour: parseCronPart(hour, 0, 23),
    dom: parseCronPart(dom, 1, 31),
    month: parseCronPart(month, 1, 12, MONTH_NAMES),
    dow: parseCronPart(dow, 0, 7, DOW_NAMES),
  };
  return {
    ...parsed,
    domIsStar: dom.trim() === "*",
    dowIsStar: dow.trim() === "*",
  };
}

const tzFormatterCache = new Map();

function tzFormatter(timezone) {
  let formatter = tzFormatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, weekday: "short", year: "numeric", month: "numeric",
      day: "numeric", hour: "numeric", minute: "numeric", hour12: false,
    });
    tzFormatterCache.set(timezone, formatter);
  }
  return formatter;
}

const DOW_PART = Object.freeze({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 });

export function getCronParts(timestamp, timezone) {
  if (timezone === undefined) {
    const date = new Date(timestamp);
    return { minute: date.getMinutes(), hour: date.getHours(), dom: date.getDate(), month: date.getMonth() + 1, dow: date.getDay() };
  }
  const parts = {};
  for (const part of tzFormatter(timezone).formatToParts(new Date(timestamp))) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  return { minute: Number(parts.minute), hour, dom: Number(parts.day), month: Number(parts.month), dow: DOW_PART[parts.weekday] ?? fail(`Unrecognized weekday: ${parts.weekday}`) };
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

export function getNextCronOccurrence(expr, fromMs = Date.now(), timezone = undefined) {
  const parsed = parseCron(expr);
  checkTimezone(timezone);
  const start = Math.floor(Number(fromMs) / 60000) * 60000 + 60000;
  if (!Number.isFinite(start)) fail("Invalid start time for cron search");
  const limit = LIMITS.searchDays * 24 * 60;
  for (let i = 0; i < limit; i++) {
    const candidate = start + i * 60000;
    if (matchesCron(parsed, getCronParts(candidate, timezone))) return candidate;
  }
  fail("cron expression has no occurrence within 366 days");
  return -1;
}

export function validateCronCreate(input, now = Date.now()) {
  checkObject(input, "CronCreate", ["description", "prompt", "run_at", "delay_ms", "interval_ms", "cron", "timezone", "max_runs"]);
  const description = checkSingleLine(input.description, "description", LIMITS.maxDescriptionChars);
  if (typeof input.prompt !== "string" || !input.prompt.trim()) fail("prompt must be a nonempty string");
  if (input.prompt.length > LIMITS.maxPromptChars) fail(`prompt must be at most ${LIMITS.maxPromptChars} characters`);
  const prompt = input.prompt;
  const kinds = ["run_at", "delay_ms", "interval_ms", "cron"].filter(key => input[key] !== undefined);
  if (kinds.length !== 1) fail("Provide exactly one schedule: run_at, delay_ms, interval_ms, or cron");
  const timezone = checkTimezone(input.timezone);
  let max_runs;
  if (input.max_runs !== undefined) max_runs = checkInt(input.max_runs, "max_runs", LIMITS.minRuns, LIMITS.maxRuns);
  const kind = kinds[0];
  if (kind === "run_at") {
    if (typeof input.run_at !== "string" || !input.run_at) fail("run_at must be an ISO 8601 datetime string");
    const at = Date.parse(input.run_at);
    if (!Number.isFinite(at)) fail("run_at must be an ISO 8601 datetime string");
    if (at <= now) fail("run_at must be in the future");
    return { description, prompt, kind: "once", run_at: new Date(at).toISOString(), timezone, max_runs: 1 };
  }
  if (kind === "delay_ms") {
    const delay_ms = checkInt(input.delay_ms, "delay_ms", LIMITS.minDelayMs, LIMITS.maxDelayMs);
    return { description, prompt, kind: "once", delay_ms, timezone, max_runs: 1 };
  }
  if (kind === "interval_ms") {
    const interval_ms = checkInt(input.interval_ms, "interval_ms", LIMITS.minIntervalMs, LIMITS.maxIntervalMs);
    return { description, prompt, kind: "interval", interval_ms, timezone, max_runs: max_runs ?? null };
  }
  if (typeof input.cron !== "string" || !input.cron.trim()) fail("cron must be a 5-field cron expression string");
  parseCron(input.cron);
  return { description, prompt, kind: "cron", cron: input.cron.trim().replace(/\s+/g, " "), timezone, max_runs: max_runs ?? null };
}

export function describeSchedule(task) {
  if (task.kind === "once") {
    if (task.run_at) return `once at ${task.run_at}`;
    return `once after ${formatDuration(task.delay_ms)}`;
  }
  if (task.kind === "interval") return `every ${formatDuration(task.interval_ms)}`;
  return `cron "${task.cron}"${task.timezone ? ` (${task.timezone})` : ""}`;
}

function nextIntervalRun(task, fromMs) {
  const base = task.last_run_at ?? task.created_at;
  let next = base + task.interval_ms;
  if (next <= fromMs) {
    const skipped = Math.ceil((fromMs - next + 1) / task.interval_ms);
    next += skipped * task.interval_ms;
  }
  return next;
}

export class CronManager {
  constructor({ notify, limits = {} } = {}) {
    if (typeof notify !== "function") fail("CronManager requires a notify callback");
    this.notify = notify;
    this.limits = { maxActive: LIMITS.maxActive, maxHistory: LIMITS.maxHistory, ...limits };
    this.tasks = new Map();
    this.history = new Map();
    this.shutdownListeners = new Set();
    this.closed = false;
  }

  activeCount() {
    return this.tasks.size;
  }

  snapshot(task) {
    const { timer: _timer, ...rest } = task;
    return structuredClone({
      ...rest,
      duration_ms: Math.max(0, (task.ended_at ?? Date.now()) - task.created_at),
    });
  }

  create(input, { now = Date.now() } = {}) {
    const params = validateCronCreate(input, now);
    if (this.closed) fail("Cron session has ended");
    if (this.tasks.size >= this.limits.maxActive) fail(`At most ${this.limits.maxActive} cron tasks may be scheduled at once`);
    let task_id = randomUUID().slice(0, 8);
    while (this.tasks.has(task_id) || this.history.has(task_id)) task_id = randomUUID().slice(0, 8);
    let next_run_at;
    if (params.kind === "once") {
      next_run_at = params.run_at ? Date.parse(params.run_at) : now + params.delay_ms;
    } else if (params.kind === "interval") {
      next_run_at = now + params.interval_ms;
    } else {
      next_run_at = getNextCronOccurrence(params.cron, now, params.timezone);
    }
    const task = {
      ...params, task_id, runs: 0, status: "scheduled",
      created_at: now, next_run_at, last_run_at: null, ended_at: null, reason: null,
    };
    this.tasks.set(task_id, task);
    this.arm(task);
    return this.snapshot(task);
  }

  arm(task) {
    clearTimeout(task.timer);
    task.timer = undefined;
    if (task.status !== "scheduled") return;
    const delay = task.next_run_at - Date.now();
    if (delay <= 0) {
      task.timer = setTimeout(() => this.fire(task.task_id), 0);
      return;
    }
    if (delay > LIMITS.maxTimeoutMs) {
      task.timer = setTimeout(() => {
        if (this.tasks.get(task.task_id) === task && task.status === "scheduled") this.arm(task);
      }, LIMITS.maxTimeoutMs);
      return;
    }
    task.timer = setTimeout(() => this.fire(task.task_id), delay);
  }

  fire(task_id) {
    const task = this.tasks.get(task_id);
    if (!task || task.status !== "scheduled" || this.closed) return;
    const fired_at = Date.now();
    const scheduled_at = task.next_run_at;
    task.runs += 1;
    task.last_run_at = fired_at;
    const run_index = task.runs;
    let event;
    if (task.max_runs !== null && task.max_runs !== undefined && task.runs >= task.max_runs) {
      event = { ...this.snapshot(task), kind: "fired", run_index, scheduled_at, fired_at, status: "completed" };
      this.finish(task, "completed", run_index === 1 && task.kind === "once" ? "ran once as scheduled" : `reached max_runs (${task.max_runs})`, false);
    } else if (task.kind === "once") {
      event = { ...this.snapshot(task), kind: "fired", run_index, scheduled_at, fired_at, status: "completed" };
      this.finish(task, "completed", "ran once as scheduled", false);
    } else {
      task.next_run_at = task.kind === "interval"
        ? nextIntervalRun(task, fired_at)
        : getNextCronOccurrence(task.cron, fired_at, task.timezone);
      event = { ...this.snapshot(task), kind: "fired", run_index, scheduled_at, fired_at, status: "scheduled" };
      this.arm(task);
    }
    if (!this.closed) this.notify(event);
  }

  finish(task, status, reason, notify = true) {
    if (task.status !== "scheduled") return this.snapshot(task);
    clearTimeout(task.timer);
    task.timer = undefined;
    task.status = status;
    task.reason = safeText(reason);
    task.ended_at = Date.now();
    this.tasks.delete(task.task_id);
    if (!this.closed) {
      this.history.set(task.task_id, this.snapshot(task));
      while (this.history.size > this.limits.maxHistory) this.history.delete(this.history.keys().next().value);
    }
    return this.snapshot(task);
  }

  delete(task_id, reason = "cancelled by CronDelete") {
    const task = this.tasks.get(task_id);
    if (!task) fail(`Cron task ${task_id} is not scheduled in this session`);
    return this.finish(task, "cancelled", reason, false);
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

  restore(snapshot, { now = Date.now() } = {}) {
    if (!snapshot || typeof snapshot !== "object" || typeof snapshot.task_id !== "string") fail("Invalid cron snapshot");
    if (this.closed) return undefined;
    const task = structuredClone(snapshot);
    delete task.timer;
    delete task.duration_ms;
    if (task.status !== "scheduled") {
      this.history.set(task.task_id, this.snapshot({ ...task, timer: undefined }));
      while (this.history.size > this.limits.maxHistory) this.history.delete(this.history.keys().next().value);
      return this.get(task.task_id);
    }
    if (task.max_runs !== null && task.max_runs !== undefined && task.runs >= task.max_runs) {
      task.status = "completed";
      task.reason = `reached max_runs (${task.max_runs})`;
      task.ended_at = now;
      task.next_run_at = task.next_run_at ?? task.last_run_at ?? task.created_at;
      this.history.set(task.task_id, this.snapshot(task));
      return this.get(task.task_id);
    }
    if (task.kind === "once") {
      if (!(task.next_run_at > now)) {
        task.status = "expired";
        task.reason = "scheduled time passed while the session was away";
        task.ended_at = now;
        this.history.set(task.task_id, this.snapshot(task));
        return this.get(task.task_id);
      }
      if (this.tasks.size >= this.limits.maxActive) return undefined;
      this.tasks.set(task.task_id, task);
      this.arm(task);
      return this.snapshot(task);
    }
    // Recurring tasks resume on a fresh cadence so a long-absent session does not burst.
    if (task.kind === "interval") {
      task.next_run_at = now + task.interval_ms;
    } else if (task.kind === "cron") {
      try {
        task.next_run_at = getNextCronOccurrence(task.cron, now, task.timezone);
      } catch {
        task.status = "expired";
        task.reason = "cron expression has no future occurrence";
        task.ended_at = now;
        this.history.set(task.task_id, this.snapshot(task));
        return this.get(task.task_id);
      }
    } else {
      fail(`Unknown cron kind: ${task.kind}`);
    }
    if (this.tasks.size >= this.limits.maxActive) return undefined;
    this.tasks.set(task.task_id, task);
    this.arm(task);
    return this.snapshot(task);
  }

  reset() {
    for (const task of this.tasks.values()) clearTimeout(task.timer);
    this.tasks.clear();
    this.history.clear();
  }

  onShutdown(listener) {
    this.shutdownListeners.add(listener);
    return () => this.shutdownListeners.delete(listener);
  }

  shutdown() {
    if (this.closed) {
      for (const task of this.tasks.values()) clearTimeout(task.timer);
      this.tasks.clear();
      this.history.clear();
      return;
    }
    this.closed = true;
    for (const task of this.tasks.values()) clearTimeout(task.timer);
    this.tasks.clear();
    this.history.clear();
    for (const listener of this.shutdownListeners) listener();
    this.shutdownListeners.clear();
  }
}
