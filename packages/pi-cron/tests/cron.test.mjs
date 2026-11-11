import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CronManager,
  LIMITS,
  formatDuration,
  getCronParts,
  getNextCronOccurrence,
  matchesCron,
  parseCron,
  safeText,
  validateCronCreate,
} from "../cron.mjs";

async function until(predicate, timeout = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error("Timed out waiting for cron");
    await sleep(10);
  }
}

function fixture(t, options = {}) {
  const messages = [];
  const manager = new CronManager({ notify: event => messages.push(event), ...options });
  t.after(() => manager.shutdown());
  return { manager, messages };
}

test("validation happens before any timer side effects", t => {
  const f = fixture(t);
  const base = { description: "提醒", prompt: "做事" };
  assert.equal(validateCronCreate({ ...base, delay_ms: 60000 }).max_runs, 1);
  assert.equal(validateCronCreate({ ...base, interval_ms: 60000 }).max_runs, null);
  assert.equal(validateCronCreate({ ...base, interval_ms: 60000, max_runs: 3 }).max_runs, 3);
  for (const input of [
    {},
    { ...base },
    { ...base, delay_ms: 1000, interval_ms: 1000 },
    { ...base, run_at: new Date(Date.now() + 60000).toISOString(), cron: "* * * * *" },
    { description: "", prompt: "x", delay_ms: 1000 },
    { description: "bad\nline", prompt: "x", delay_ms: 1000 },
    { description: "a".repeat(201), prompt: "x", delay_ms: 1000 },
    { description: "x", prompt: "", delay_ms: 1000 },
    { description: "x", prompt: "   ", delay_ms: 1000 },
    { description: "x", prompt: "a".repeat(8001), delay_ms: 1000 },
    { ...base, delay_ms: 499 },
    { ...base, delay_ms: 1000.5 },
    { ...base, delay_ms: NaN },
    { ...base, delay_ms: LIMITS.maxDelayMs + 1 },
    { ...base, interval_ms: 999 },
    { ...base, interval_ms: LIMITS.maxIntervalMs + 1 },
    { ...base, run_at: "not a date", },
    { ...base, run_at: new Date(Date.now() - 60000).toISOString() },
    { ...base, cron: "* * * *" },
    { ...base, cron: "* * * * * *" },
    { ...base, cron: "61 * * * *" },
    { ...base, cron: "*/0 * * * *" },
    { ...base, cron: "JAN * * * *" },
    { ...base, cron: "* * * *", extra: 1 },
    { ...base, delay_ms: 1000, extra: 1 },
    { ...base, delay_ms: 1000, timezone: "Mars/Olympus" },
    { ...base, delay_ms: 1000, max_runs: 0 },
    { ...base, delay_ms: 1000, max_runs: 1001 },
    { ...base, delay_ms: 1000, max_runs: 1.5 },
    "string",
    null,
  ]) assert.throws(() => f.manager.create(input), undefined, JSON.stringify(input));
  assert.equal(f.manager.tasks.size, 0);
  assert.equal(f.manager.history.size, 0);
});

test("cron fields support lists, ranges, steps, and names", () => {
  const every = parseCron("* * * * *");
  assert.ok(every.minute.has(0) && every.minute.has(59) && every.domIsStar && every.dowIsStar);
  const workdays = parseCron("0 9 * * MON-FRI");
  assert.ok(workdays.minute.has(0) && !workdays.minute.has(1));
  assert.ok(workdays.dow.has(1) && workdays.dow.has(5) && !workdays.dow.has(0) && !workdays.dow.has(6));
  assert.equal(workdays.dowIsStar, false);
  assert.ok(parseCron("*/15 0 * JAN,MAR mon").month.has(1) && parseCron("*/15 0 * JAN,MAR mon").month.has(3));
  assert.ok(parseCron("0 0 * * 7").dow.has(0));
  assert.throws(() => parseCron("0 0 30 2 *x*"), /Invalid|range|value/);
  assert.throws(() => parseCron("5-2 * * * *"), /exceeds/);
  assert.throws(() => parseCron("* * * *"), /5 fields/);
  assert.equal(safeText("ok\x1b[31mX\x1b[0m"), "okX");
  assert.equal(formatDuration(90000), "1m 30s");
});

test("cron matching follows the day-of-month/day-of-week OR rule", () => {
  const both = parseCron("0 0 1 * MON");
  assert.equal(matchesCron(both, { minute: 0, hour: 0, dom: 1, month: 5, dow: 2 }), true);
  assert.equal(matchesCron(both, { minute: 0, hour: 0, dom: 2, month: 5, dow: 1 }), true);
  assert.equal(matchesCron(both, { minute: 0, hour: 0, dom: 2, month: 5, dow: 2 }), false);
  const domOnly = parseCron("0 0 15 * *");
  assert.equal(matchesCron(domOnly, { minute: 0, hour: 0, dom: 15, month: 5, dow: 2 }), true);
  assert.equal(matchesCron(domOnly, { minute: 0, hour: 0, dom: 16, month: 5, dow: 2 }), false);
});

test("next cron occurrence is the coming minute for every-minute schedules", () => {
  const from = Date.UTC(2026, 4, 10, 12, 34, 45);
  const next = getNextCronOccurrence("* * * * *", from);
  assert.equal(next, Date.UTC(2026, 4, 10, 12, 35, 0));
  const nine = getNextCronOccurrence("0 9 * * *", Date.UTC(2026, 4, 10, 12, 0, 0), "UTC");
  assert.equal(nine, Date.UTC(2026, 4, 11, 9, 0, 0));
  const monday = getNextCronOccurrence("0 0 * * MON", Date.UTC(2026, 4, 13, 0, 0, 0), "UTC");
  assert.equal(new Date(monday).getUTCDay(), 1);
  assert.throws(() => getNextCronOccurrence("0 0 30 2 *", from), /no occurrence/);
  // Timezone-aware lookup returns a valid future timestamp.
  const tzNext = getNextCronOccurrence("0 9 * * *", from, "Asia/Shanghai");
  assert.ok(tzNext > from);
  const parts = getCronParts(tzNext, "Asia/Shanghai");
  assert.equal(parts.hour, 9);
  assert.equal(parts.minute, 0);
});

test("one-shot delay fires once with the prompt and completes", async t => {
  const f = fixture(t);
  const task = f.manager.create({ description: "一次提醒", prompt: "起来喝水", delay_ms: 600 });
  assert.match(task.task_id, /^[0-9a-f-]{8}$/);
  assert.equal(task.status, "scheduled");
  assert.ok(task.next_run_at > Date.now());
  await until(() => f.messages.length > 0);
  assert.equal(f.messages.length, 1);
  const event = f.messages[0];
  assert.equal(event.kind, "fired");
  assert.equal(event.task_id, task.task_id);
  assert.equal(event.prompt, "起来喝水");
  assert.equal(event.run_index, 1);
  assert.equal(event.status, "completed");
  const done = f.manager.get(task.task_id);
  assert.equal(done.status, "completed");
  assert.equal(done.runs, 1);
  await sleep(300);
  assert.equal(f.messages.length, 1, "one-shot must not refire");
});

test("run_at one-shot fires and interval repeats until max_runs", async t => {
  const f = fixture(t);
  const once = f.manager.create({ description: "at", prompt: "at-prompt", run_at: new Date(Date.now() + 600).toISOString() });
  assert.ok(once.run_at);
  await until(() => f.messages.some(m => m.task_id === once.task_id));
  assert.equal(f.manager.get(once.task_id).status, "completed");

  const g = fixture(t);
  const repeating = g.manager.create({ description: "每轮", prompt: "tick", interval_ms: 1000, max_runs: 2 });
  await until(() => g.messages.length >= 2);
  assert.deepEqual(g.messages.map(m => m.run_index), [1, 2]);
  assert.equal(g.manager.get(repeating.task_id).status, "completed");
  await sleep(1300);
  assert.equal(g.messages.length, 2, "max_runs must stop the schedule");
});

test("cron expression schedules the next minute boundary and fires", async t => {
  const f = fixture(t);
  const task = f.manager.create({ description: "每分钟", prompt: "cron-tick", cron: "* * * * *", max_runs: 1 });
  assert.equal(task.next_run_at % 60000, 0);
  assert.ok(task.next_run_at > Date.now() && task.next_run_at <= Date.now() + 61000);
  // Simulate the timer expiring instead of waiting for the wall-clock minute.
  f.manager.fire(task.task_id);
  await until(() => f.messages.length > 0);
  assert.equal(f.messages[0].prompt, "cron-tick");
  assert.equal(f.messages[0].run_index, 1);
  assert.equal(f.manager.get(task.task_id).status, "completed");
});

test("delete cancels silently and unknown IDs fail", async t => {
  const f = fixture(t);
  const task = f.manager.create({ description: "可取消", prompt: "x", delay_ms: 600 });
  const removed = f.manager.delete(task.task_id);
  assert.equal(removed.status, "cancelled");
  await sleep(900);
  assert.equal(f.messages.length, 0);
  assert.throws(() => f.manager.delete(task.task_id), /not scheduled/);
  assert.throws(() => f.manager.delete("unknown"), /not scheduled/);
});

test("list keeps active first and bounds history", t => {
  const f = fixture(t, { limits: { maxHistory: 2 } });
  const keep = f.manager.create({ description: "active", prompt: "x", delay_ms: 60000 });
  const finished = [];
  for (const description of ["one", "two", "three"]) {
    const task = f.manager.create({ description, prompt: "x", delay_ms: 60000 });
    finished.push(f.manager.delete(task.task_id).task_id);
  }
  const listed = f.manager.list().map(task => task.task_id);
  assert.deepEqual(listed, [keep.task_id, finished[2], finished[1]]);
  assert.equal(f.manager.get(finished[0]), undefined);
});

test("active cap rejects before arming new timers", t => {
  const f = fixture(t, { limits: { maxActive: 1 } });
  f.manager.create({ description: "first", prompt: "x", delay_ms: 60000 });
  assert.throws(() => f.manager.create({ description: "second", prompt: "x", delay_ms: 60000 }), /At most 1/);
});

test("restore reschedules recurring tasks but expires past one-shots", async t => {
  const f = fixture(t);
  const live = f.manager.create({ description: "interval", prompt: "tick", interval_ms: 60000 });
  const expiredSnapshot = {
    ...live, task_id: "deadbeef", kind: "once", run_at: undefined, delay_ms: 600,
    status: "scheduled", runs: 0, next_run_at: Date.now() - 1000,
    created_at: Date.now() - 60000, last_run_at: null, ended_at: null, reason: null,
  };
  const g = fixture(t);
  const resumed = g.manager.restore({ ...live });
  assert.equal(resumed.status, "scheduled");
  assert.ok(resumed.next_run_at > Date.now());
  assert.ok(resumed.next_run_at <= Date.now() + 60000);
  const expired = g.manager.restore(expiredSnapshot);
  assert.equal(expired.status, "expired");
  await sleep(50);
  assert.equal(g.messages.length, 0, "restore must not fire immediately");
  const done = { ...live, task_id: "donedone", status: "completed", ended_at: Date.now(), reason: "ran" };
  assert.equal(g.manager.restore(done).status, "completed");
});

test("shutdown clears timers and rejects new work", async t => {
  const f = fixture(t);
  f.manager.create({ description: "closing", prompt: "x", delay_ms: 600 });
  f.manager.shutdown();
  f.manager.shutdown();
  await sleep(800);
  assert.equal(f.messages.length, 0);
  assert.deepEqual(f.manager.list(), []);
  assert.throws(() => f.manager.create({ description: "late", prompt: "x", delay_ms: 600 }), /session has ended/);
});
