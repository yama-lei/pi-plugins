import assert from "node:assert/strict";
import { test } from "node:test";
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

// Fixed local minute used across tests: 2026-05-10 12:34:00 local time.
const T0 = new Date(2026, 4, 10, 12, 34, 0).getTime();
const MIN = 60000;
const DAY = 24 * 3600 * 1000;

function fixture(t, { now = T0, limits } = {}) {
  let current = now;
  const messages = [];
  const manager = new CronManager({ notify: event => messages.push(event), now: () => current, ...(limits ? { limits } : {}) });
  t.after(() => manager.shutdown());
  return {
    manager, messages,
    now: () => current,
    setNow: value => { current = value; },
    // Advance the fake clock and run the 1-second scheduler check, like the ticker would.
    advance: ms => { current += ms; manager.poll(); },
  };
}

test("validation requires cron and prompt, mirrors Claude Code's contract", t => {
  const f = fixture(t);
  const created = validateCronCreate({ cron: "* * * * *", prompt: "做事" }, T0);
  assert.equal(created.recurring, true);
  assert.equal(created.kind, "cron");
  assert.equal(created.description, "做事");
  assert.equal(created.expires_at, T0 + LIMITS.recurringTtlMs);
  assert.equal(created.next_run_at, T0 + MIN);
  const once = validateCronCreate({ cron: "30 14 15 4 *", prompt: "x", recurring: false }, T0);
  assert.equal(once.kind, "once");
  assert.equal(once.expires_at, null);
  assert.equal(validateCronCreate({ description: " 提醒 ", cron: "* * * * *", prompt: "x" }, T0).description, "提醒");
  for (const input of [
    {},
    { cron: "* * * * *" },
    { prompt: "x" },
    { cron: "* * * * *", prompt: "x", recurring: "yes" },
    { cron: "* * * *", prompt: "x" },
    { cron: "* * * * * *", prompt: "x" },
    { cron: "61 * * * *", prompt: "x" },
    { cron: "*/0 * * * *", prompt: "x" },
    { cron: "0 0 * * MON", prompt: "x" },
    { cron: "0 0 * JAN *", prompt: "x" },
    { cron: "0 0 L * *", prompt: "x" },
    { cron: "0 0 ? * *", prompt: "x" },
    { cron: "5-2 * * * *", prompt: "x" },
    { cron: "* * * * *", prompt: "" },
    { cron: "* * * * *", prompt: "   " },
    { cron: "* * * * *", prompt: "a".repeat(8001) },
    { description: "", cron: "* * * * *", prompt: "x" },
    { description: "bad\nline", cron: "* * * * *", prompt: "x" },
    { description: "a".repeat(201), cron: "* * * * *", prompt: "x" },
    { cron: "* * * * *", prompt: "x", extra: 1 },
    { cron: "* * * * *", prompt: "x", delay_ms: 1000 },
    "string",
    null,
  ]) assert.throws(() => f.manager.create(input), undefined, JSON.stringify(input));
  assert.equal(f.manager.tasks.size, 0);
  assert.equal(f.manager.history.size, 0);
});

test("cron fields support lists, ranges, and steps; day 7 is Sunday", () => {
  const every = parseCron("* * * * *");
  assert.ok(every.minute.has(0) && every.minute.has(59) && every.domIsStar && every.dowIsStar);
  const workdays = parseCron("0 9 * * 1-5");
  assert.ok(workdays.hour.has(9) && workdays.dow.has(1) && workdays.dow.has(5));
  assert.ok(!workdays.dow.has(0) && !workdays.dow.has(6));
  assert.equal(workdays.dowIsStar, false);
  assert.ok(parseCron("*/15 0 * 1,3 *").month.has(1) && parseCron("*/15 0 * 1,3 *").month.has(3));
  assert.ok(parseCron("0 0 * * 7").dow.has(0));
  assert.ok(!parseCron("0 0 * * 7").dow.has(7));
  assert.throws(() => parseCron("0 0 30 2 *x*"), /numbers only/);
  assert.equal(safeText("ok\x1b[31mX\x1b[0m"), "okX");
  assert.equal(formatDuration(90000), "1m 30s");
});

test("cron matching follows the day-of-month/day-of-week OR rule", () => {
  const both = parseCron("0 0 1 * 1");
  assert.equal(matchesCron(both, { minute: 0, hour: 0, dom: 1, month: 5, dow: 2 }), true);
  assert.equal(matchesCron(both, { minute: 0, hour: 0, dom: 2, month: 5, dow: 1 }), true);
  assert.equal(matchesCron(both, { minute: 0, hour: 0, dom: 2, month: 5, dow: 2 }), false);
  const domOnly = parseCron("0 0 15 * *");
  assert.equal(matchesCron(domOnly, { minute: 0, hour: 0, dom: 15, month: 5, dow: 2 }), true);
  assert.equal(matchesCron(domOnly, { minute: 0, hour: 0, dom: 16, month: 5, dow: 2 }), false);
});

test("next occurrence is the coming minute boundary in local time", () => {
  assert.equal(getNextCronOccurrence("* * * * *", T0), T0 + MIN);
  const nine = getNextCronOccurrence("0 9 * * *", T0);
  const parts = getCronParts(nine);
  assert.equal(parts.hour, 9);
  assert.equal(parts.minute, 0);
  assert.ok(nine > T0 && nine <= T0 + DAY);
  const monday = getNextCronOccurrence("0 0 * * 1", new Date(2026, 4, 13, 12, 0, 0).getTime());
  assert.equal(getCronParts(monday).dow, 1);
  assert.throws(() => getNextCronOccurrence("0 0 30 2 *", T0), /no occurrence/);
});

test("one-shot fires once at the next occurrence, then auto-deletes", t => {
  const f = fixture(t);
  const task = f.manager.create({ description: "一次提醒", prompt: "起来喝水", cron: "* * * * *", recurring: false });
  assert.match(task.task_id, /^[0-9a-f-]{8}$/);
  assert.equal(task.status, "scheduled");
  f.advance(MIN);
  assert.equal(f.messages.length, 1);
  const event = f.messages[0];
  assert.equal(event.kind, "fired");
  assert.equal(event.task_id, task.task_id);
  assert.equal(event.prompt, "起来喝水");
  assert.equal(event.run_index, 1);
  assert.equal(event.status, "completed");
  assert.equal(event.final, false);
  const done = f.manager.get(task.task_id);
  assert.equal(done.status, "completed");
  assert.equal(done.runs, 1);
  f.advance(10 * MIN);
  assert.equal(f.messages.length, 1, "one-shot must not refire");
});

test("recurring tasks reschedule from each fire time without catching up", t => {
  const f = fixture(t);
  const task = f.manager.create({ description: "每轮", prompt: "tick", cron: "* * * * *" });
  // Jump three intervals at once: a single fire, no burst.
  f.advance(3 * MIN);
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].run_index, 1);
  const rescheduled = f.manager.get(task.task_id);
  assert.equal(rescheduled.status, "scheduled");
  assert.ok(rescheduled.next_run_at > f.now());
  assert.ok(rescheduled.next_run_at <= f.now() + MIN);
  f.advance(MIN);
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[1].run_index, 2);
});

test("recurring tasks run one final time at the 7-day expiry, then delete", t => {
  const f = fixture(t);
  const task = f.manager.create({ description: "巡检", prompt: "tick", cron: "* * * * *" });
  assert.equal(task.expires_at, T0 + 7 * DAY);
  // A normal fire just before expiry reschedules as usual.
  f.setNow(T0 + 7 * DAY - MIN);
  f.manager.poll();
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].final, false);
  assert.equal(f.manager.get(task.task_id).status, "scheduled");
  // Crossing the expiry runs once more, then the task is gone.
  f.setNow(T0 + 7 * DAY);
  f.manager.poll();
  assert.equal(f.messages.length, 2);
  assert.equal(f.messages[1].final, true);
  assert.equal(f.messages[1].status, "expired");
  const done = f.manager.get(task.task_id);
  assert.equal(done.status, "expired");
  assert.match(done.reason, /7 days/);
  f.advance(DAY);
  assert.equal(f.messages.length, 2);
});

test("delete cancels silently and unknown IDs fail", t => {
  const f = fixture(t);
  const task = f.manager.create({ description: "可取消", prompt: "x", cron: "* * * * *" });
  const removed = f.manager.delete(task.task_id);
  assert.equal(removed.status, "cancelled");
  f.advance(10 * MIN);
  assert.equal(f.messages.length, 0);
  assert.throws(() => f.manager.delete(task.task_id), /not scheduled/);
  assert.throws(() => f.manager.delete("unknown"), /not scheduled/);
});

test("list keeps active first and bounds history", t => {
  const f = fixture(t, { limits: { maxHistory: 2 } });
  const keep = f.manager.create({ description: "active", prompt: "x", cron: "* * * * *" });
  const finished = [];
  for (const description of ["one", "two", "three"]) {
    const task = f.manager.create({ description, prompt: "x", cron: "* * * * *" });
    finished.push(f.manager.delete(task.task_id).task_id);
  }
  const listed = f.manager.list().map(task => task.task_id);
  assert.deepEqual(listed, [keep.task_id, finished[2], finished[1]]);
  assert.equal(f.manager.get(finished[0]), undefined);
});

test("active cap rejects before arming new timers", t => {
  const f = fixture(t, { limits: { maxActive: 1 } });
  f.manager.create({ description: "first", prompt: "x", cron: "* * * * *" });
  assert.throws(() => f.manager.create({ description: "second", prompt: "x", cron: "* * * * *" }), /At most 1/);
});

test("restore reschedules live tasks but expires past and outdated ones", t => {
  const f = fixture(t);
  const live = f.manager.create({ description: "存活", prompt: "tick", cron: "* * * * *" });
  const g = fixture(t);
  const resumed = g.manager.restore({ ...live });
  assert.equal(resumed.status, "scheduled");
  assert.ok(resumed.next_run_at > T0 && resumed.next_run_at <= T0 + MIN);
  g.advance(2 * MIN);
  assert.equal(g.messages.length, 1, "restored recurring tasks fire");

  const expiredOnce = { ...live, task_id: "deadbeef", recurring: false, kind: "once", runs: 0, status: "scheduled", next_run_at: T0 - 1000, last_run_at: null, ended_at: null, reason: null };
  assert.equal(g.manager.restore(expiredOnce).status, "expired");
  const oldRecurring = { ...live, task_id: "oldold12", created_at: T0 - 8 * DAY, expires_at: T0 - DAY, next_run_at: T0 + MIN, runs: 5, status: "scheduled", last_run_at: T0 - MIN, ended_at: null, reason: null };
  const expired = g.manager.restore(oldRecurring);
  assert.equal(expired.status, "expired");
  assert.match(expired.reason, /7 days/);
  const done = { ...live, task_id: "donedone", status: "completed", ended_at: T0, reason: "ran" };
  assert.equal(g.manager.restore(done).status, "completed");
  const before = g.messages.length;
  g.advance(10 * MIN);
  assert.equal(g.messages.length, before + 1, "only the live restored task fires; expired ones never do");
  assert.equal(g.messages.at(-1).task_id, live.task_id);
  assert.throws(() => g.manager.restore({ task_id: "bogus" }), /Invalid cron snapshot/);
  assert.throws(() => g.manager.restore({ ...live, task_id: "badcron1", cron: "MON * * * *" }), /Invalid cron snapshot/);
});

test("shutdown clears timers and rejects new work", t => {
  const f = fixture(t);
  f.manager.create({ description: "closing", prompt: "x", cron: "* * * * *" });
  assert.ok(f.manager.ticker);
  f.manager.shutdown();
  f.manager.shutdown();
  assert.equal(f.manager.ticker, undefined);
  assert.deepEqual(f.manager.list(), []);
  assert.throws(() => f.manager.create({ description: "late", prompt: "x", cron: "* * * * *" }), /session has ended/);
});
