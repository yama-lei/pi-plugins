import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { getNextCronOccurrence } from "../cron.mjs";
import extension from "../index.ts";

async function until(predicate: () => void, timeout = 70000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error("Timed out waiting for cron wake-up");
    await sleep(50);
  }
}

// Cron fires at minute boundaries; busy tests cannot observe the fire, so sleep past it.
async function sleepUntilNextBoundary() {
  await sleep(60000 - (Date.now() % 60000) + 1500);
}

function setup(t: any, branch: any[] = []) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, any>();
  const renderers = new Map<string, any>();
  const messages: any[] = [];
  const appended: any[] = [];
  let idle = true;
  const context: any = {
    cwd: process.cwd(), hasUI: false, mode: "rpc", isIdle: () => idle,
    sessionManager: { getBranch: () => branch },
  };
  extension({
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) => { throw new Error(`unexpected command ${name}: ${command}`); },
    registerMessageRenderer: (name: string, renderer: any) => renderers.set(name, renderer),
    on: (name: string, handler: any) => handlers.set(name, handler),
    getSettings: () => ({}),
    sendMessage: (message: any, options: any) => messages.push({ message, options }),
    appendEntry: (customType: string, data: any) => appended.push({ customType, data }),
  } as any);
  t.after(() => handlers.get("session_shutdown")());
  const execute = (name: string, params: any) =>
    tools.get(name).execute("test", params, new AbortController().signal, undefined, context);
  const begin = () => { idle = false; handlers.get("before_agent_start")({}, context); };
  const boundary = (name = "turn_end", event: any = {}) =>
    handlers.get(name)({ outcome: "completed", entries: [], ...event }, context);
  const settle = (aborted = false) => { idle = true; handlers.get("agent_settled")({ aborted }, context); };
  const startSession = (entries: any[] = branch) => {
    idle = true;
    handlers.get("session_start")({}, { ...context, sessionManager: { getBranch: () => entries } });
  };
  return { tools, handlers, renderers, messages, appended, execute, begin, boundary, settle, startSession };
}

function branchEntry(task: any, op = "create") {
  return { type: "custom", customType: "cron", id: `entry-${task.task_id}-${op}`, parentId: null, timestamp: new Date().toISOString(), data: { op, task } };
}

function liveSnapshot(task_id: string, overrides: any = {}) {
  const now = Date.now();
  return {
    task_id, description: "存活任务", prompt: "继续巡检", cron: "* * * * *", recurring: true, kind: "cron",
    expires_at: now + 7 * 24 * 3600 * 1000, runs: 2, status: "scheduled",
    created_at: now - 120000, next_run_at: getNextCronOccurrence("* * * * *", now),
    last_run_at: now - 61000, ended_at: null, reason: null, ...overrides,
  };
}

test("factory only registers capabilities; schema mirrors Claude Code's contract", t => {
  const f = setup(t);
  assert.deepEqual([...f.tools.keys()], ["CronCreate", "CronList", "CronDelete"]);
  assert.deepEqual([...f.handlers.keys()], ["session_start", "session_tree", "before_agent_start", "turn_end", "agent_before_settle", "agent_settled", "session_shutdown"]);
  assert.equal(f.messages.length, 0);
  const schema = f.tools.get("CronCreate").parameters;
  assert.deepEqual(schema.required, ["cron", "prompt"]);
  assert.equal(schema.properties.recurring.default, true);
  assert.equal(schema.properties.prompt.maxLength, 8000);
  assert.deepEqual(f.tools.get("CronDelete").parameters.required, ["task_id"]);
});

test("CronCreate validates like Claude Code: cron expression required, no names", async t => {
  const f = setup(t);
  f.startSession();
  for (const params of [
    { prompt: "x" },
    { cron: "* * * * *" },
    { cron: "* * * *", prompt: "x" },
    { cron: "0 9 * * MON", prompt: "x" },
    { cron: "0 0 L * *", prompt: "x" },
    { cron: "* * * * *", prompt: "x", delay_ms: 1000 },
    { cron: "* * * * *", prompt: "x", interval_ms: 1000 },
    { cron: "* * * * *", prompt: "x", recurring: "yes" },
    { cron: "* * * * *", prompt: "" },
  ]) await assert.rejects(f.execute("CronCreate", params), undefined, JSON.stringify(params));
  const once = await f.execute("CronCreate", { description: "一次", prompt: "do it", cron: "30 14 15 4 *", recurring: false });
  assert.equal(once.details.kind, "once");
  assert.equal(once.details.expires_at, null);
  const repeating = await f.execute("CronCreate", { prompt: "poll it", cron: "*/5 * * * *" });
  assert.equal(repeating.details.kind, "cron");
  assert.equal(repeating.details.description, "poll it");
  assert.ok(repeating.details.expires_at > Date.now());
});

test("one-shot wakes the idle agent, persists, and auto-deletes", async t => {
  const f = setup(t);
  f.startSession();
  const result = await f.execute("CronCreate", { description: "喝水提醒", prompt: "起来喝水，记录到日志", cron: "* * * * *", recurring: false });
  assert.match(result.content[0].text, /Cron scheduled · task .+ · 喝水提醒/);
  assert.equal(result.details.status, "scheduled");
  assert.equal(f.appended.length, 1);
  assert.equal(f.appended[0].data.op, "create");
  await until(() => f.messages.length > 0);
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].message.customType, "cron");
  assert.equal(f.messages[0].message.display, true);
  assert.match(f.messages[0].message.content, /起来喝水/);
  assert.match(f.messages[0].message.content, /your own scheduled task/);
  assert.deepEqual(f.messages[0].options, { triggerTurn: true, deliverAs: "followUp" });
  const listed = await f.execute("CronList", {});
  assert.match(listed.content[0].text, /completed/);
  assert.ok(f.appended.some(entry => entry.data.op === "update" && entry.data.task.status === "completed"));

  // Renderers stay within width in both themes, including the wake-up message.
  for (const themeName of ["dark", "light"]) {
    const definition = JSON.parse(readFileSync(join(process.env.PI_TEST_HOST_DIR!, "dist/modes/interactive/theme", `${themeName}.json`), "utf8"));
    const resolveColor = (value: string | number): string | number => typeof value === "string" && value in definition.vars ? resolveColor(definition.vars[value]) : value;
    const colors = Object.fromEntries(Object.entries(definition.colors).map(([key, value]) => [key, resolveColor(value as string)]));
    const theme = new Theme(colors as any, colors as any, "truecolor", { appearance: themeName as "dark" | "light" });
    const renderers = [
      f.tools.get("CronCreate").renderResult(result, { expanded: true }, theme),
      f.tools.get("CronList").renderResult(listed, { expanded: true }, theme),
      f.tools.get("CronDelete").renderCall({ task_id: result.details.task_id }, theme),
      f.renderers.get("cron")(f.messages[0].message, { expanded: true }, theme),
      f.renderers.get("cron")(f.messages[0].message, {}, theme),
      f.renderers.get("cron")({ details: { kind: "digest", notifications: [f.messages[0].message.details], omitted: 1 } }, { expanded: true }, theme),
      f.renderers.get("cron")({ content: "older wake-up" }, {}, theme),
    ];
    for (const component of renderers) for (const width of [12, 40, 100]) {
      component.invalidate();
      for (const line of component.render(width)) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}`);
    }
    assert.match(f.renderers.get("cron")(f.messages[0].message, { expanded: true }, theme).render(150).join("\n"), /起来喝水/);
  }
});

test("busy firings merge at the boundary; aborted and errored boundaries retain", async t => {
  const f = setup(t);
  f.startSession();
  f.begin();
  await f.execute("CronCreate", { description: "wake one", prompt: "检查构建状态", cron: "* * * * *", recurring: false });
  await f.execute("CronCreate", { description: "wake two", prompt: "汇报测试结果", cron: "* * * * *", recurring: false });
  await sleepUntilNextBoundary();
  assert.equal(f.messages.length, 0, "must not enqueue busy follow-ups");
  const prior = { type: "custom", customType: "other", data: 1 };
  assert.equal(f.boundary("turn_end", { outcome: "aborted", entries: [prior] }), undefined);
  assert.equal(f.boundary("agent_before_settle", { outcome: "error" }), undefined);
  const result = f.boundary("agent_before_settle", { entries: [prior] });
  assert.equal(result.continue, true);
  assert.equal(result.entries[0], prior);
  assert.equal(result.entries.length, 2);
  const message = result.entries[1];
  assert.equal(message.customType, "cron");
  assert.equal(message.details.kind, "digest");
  assert.equal(message.details.notifications.length, 2);
  assert.match(message.content, /检查构建状态/);
  assert.match(message.content, /汇报测试结果/);
  assert.equal(f.boundary(), undefined, "drained wake-ups must not request another turn");
  f.settle();
  await sleep(100);
  assert.equal(f.messages.length, 0);
});

test("delete clears pending wake-ups; Escape pauses delivery until another run", async t => {
  const deleter = setup(t);
  const escaper = setup(t);
  deleter.startSession();
  escaper.startSession();
  deleter.begin();
  escaper.begin();
  const stale = await deleter.execute("CronCreate", { description: "stale", prompt: "过时提醒", cron: "* * * * *" });
  const paused = await escaper.execute("CronCreate", { description: "paused", prompt: "暂停后提醒", cron: "* * * * *", recurring: false });
  escaper.settle(true);
  // Both tasks fire at the same minute boundary; the waits overlap.
  await sleepUntilNextBoundary();
  await deleter.execute("CronDelete", { task_id: stale.details.task_id });
  assert.equal(deleter.boundary(), undefined, "deleted pending wake-ups must not deliver");
  deleter.settle();
  assert.equal(deleter.messages.length, 0);
  assert.equal(escaper.messages.length, 0, "paused wake-ups must not undo Escape");
  escaper.begin();
  const result = escaper.boundary();
  assert.match(result.entries[0].content, /暂停后提醒/);
  assert.equal((await escaper.execute("CronList", {})).details.tasks.find((task: any) => task.task_id === paused.details.task_id).status, "completed");
  await assert.rejects(deleter.execute("CronDelete", { task_id: "unknown" }), /not scheduled/);
});

test("session resume restores live tasks and drops expired or outdated ones", async t => {
  const f = setup(t);
  const now = Date.now();
  f.startSession([
    branchEntry(liveSnapshot("live1234")),
    branchEntry(liveSnapshot("dead1234", { recurring: false, kind: "once", runs: 0, next_run_at: now - 1000, expires_at: null, last_run_at: null })),
    branchEntry(liveSnapshot("old99999", { task_id: "old99999", created_at: now - 8 * 24 * 3600 * 1000, expires_at: now - 24 * 3600 * 1000, runs: 9 })),
  ]);
  const listed = await f.execute("CronList", {});
  const live = listed.details.tasks.find((task: any) => task.task_id === "live1234");
  assert.equal(live.status, "scheduled");
  assert.ok(new Date(live.next_run_at).getTime() > Date.now());
  assert.equal(listed.details.tasks.find((task: any) => task.task_id === "dead1234").status, "expired");
  const old = listed.details.tasks.find((task: any) => task.task_id === "old99999");
  assert.equal(old.status, "expired");
  assert.match(old.reason, /7 days/);
  await sleep(100);
  assert.equal(f.messages.length, 0, "resume must not fire immediately");
});

test("branch switch rebuilds timers from the active branch", async t => {
  const f = setup(t);
  f.startSession();
  await f.execute("CronCreate", { description: "old branch", prompt: "old", cron: "* * * * *" });
  assert.equal((await f.execute("CronList", {})).details.tasks.length, 1);
  const other = liveSnapshot("branch99", { description: "新分支任务", prompt: "new" });
  f.handlers.get("session_tree")({}, { cwd: process.cwd(), isIdle: () => true, sessionManager: { getBranch: () => [branchEntry(other)] } });
  assert.deepEqual((await f.execute("CronList", {})).details.tasks.map((task: any) => task.task_id), ["branch99"]);
});

test("shutdown suppresses pending wake-ups and rejects new work from the old runtime", async t => {
  const f = setup(t);
  f.startSession();
  await f.execute("CronCreate", { description: "closing", prompt: "关闭前", cron: "* * * * *", recurring: false });
  f.handlers.get("session_shutdown")();
  await sleep(1200);
  assert.equal(f.messages.length, 0);
  await assert.rejects(f.execute("CronCreate", { cron: "* * * * *", prompt: "x" }), /session has ended/);
});
