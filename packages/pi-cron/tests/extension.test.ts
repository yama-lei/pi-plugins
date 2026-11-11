import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import extension from "../index.ts";

async function until(predicate: () => void, timeout = 6000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error("Timed out waiting for cron wake-up");
    await sleep(10);
  }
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
  return { tools, handlers, renderers, messages, appended, execute, begin, boundary, settle, startSession, setIdle: (value: boolean) => { idle = value; } };
}

function branchEntry(task: any, op = "create") {
  return { type: "custom", customType: "cron", id: `entry-${task.task_id}-${op}`, parentId: null, timestamp: new Date().toISOString(), data: { op, task } };
}

test("factory only registers capabilities; schema exposes the Cron contract", t => {
  const f = setup(t);
  assert.deepEqual([...f.tools.keys()], ["CronCreate", "CronList", "CronDelete"]);
  assert.deepEqual([...f.handlers.keys()], ["session_start", "session_tree", "before_agent_start", "turn_end", "agent_before_settle", "agent_settled", "session_shutdown"]);
  assert.equal(f.messages.length, 0);
  const schema = f.tools.get("CronCreate").parameters;
  assert.deepEqual(schema.required, ["description", "prompt"]);
  assert.equal(schema.properties.description.maxLength, 200);
  assert.equal(schema.properties.prompt.maxLength, 8000);
  assert.deepEqual(f.tools.get("CronDelete").parameters.required, ["task_id"]);
});

test("one-shot wakes the idle agent and persists its snapshot", async t => {
  const f = setup(t);
  f.startSession();
  const result = await f.execute("CronCreate", { description: "喝水提醒", prompt: "起来喝水，记录到日志", delay_ms: 600 });
  assert.match(result.content[0].text, /Cron scheduled · task .+ · 喝水提醒/);
  assert.match(result.content[0].text, /next /);
  assert.equal(result.details.status, "scheduled");
  assert.equal(result.details.runs, 0);
  assert.equal(f.appended.length, 1);
  assert.equal(f.appended[0].customType, "cron");
  assert.equal(f.appended[0].data.op, "create");
  assert.equal(f.appended[0].data.task.task_id, result.details.task_id);
  await until(() => f.messages.length > 0);
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].message.customType, "cron");
  assert.equal(f.messages[0].message.display, true);
  assert.match(f.messages[0].message.content, /起来喝水/);
  assert.match(f.messages[0].message.content, /your own scheduled task/);
  assert.deepEqual(f.messages[0].options, { triggerTurn: true, deliverAs: "followUp" });
  const listed = await f.execute("CronList", {});
  assert.match(listed.content[0].text, /completed/);
  assert.equal(listed.details.tasks.find((task: any) => task.task_id === result.details.task_id).status, "completed");
  // The post-fire update is persisted so resume restores completion, not a refire.
  assert.ok(f.appended.some(entry => entry.data.op === "update" && entry.data.task.status === "completed"));
});

test("CronList shows scheduled tasks with next runs; CronDelete cancels silently", async t => {
  const f = setup(t);
  f.startSession();
  const empty = await f.execute("CronList", {});
  assert.equal(empty.content[0].text, "No cron tasks in this session.");
  const first = await f.execute("CronCreate", { description: "first", prompt: "do first", delay_ms: 60000 });
  const second = await f.execute("CronCreate", { description: "second", prompt: "do second", interval_ms: 60000, max_runs: 5 });
  const listed = await f.execute("CronList", {});
  assert.match(listed.content[0].text, /first/);
  assert.match(listed.content[0].text, /second/);
  assert.equal(listed.details.tasks.filter((task: any) => task.status === "scheduled").length, 2);
  const removed = await f.execute("CronDelete", { task_id: first.details.task_id });
  assert.match(removed.content[0].text, /Cron cancelled/);
  assert.equal(f.messages.length, 0);
  const after = await f.execute("CronList", {});
  assert.equal(after.details.tasks.find((task: any) => task.task_id === first.details.task_id).status, "cancelled");
  assert.equal(after.details.tasks.find((task: any) => task.task_id === second.details.task_id).status, "scheduled");
  await assert.rejects(f.execute("CronDelete", { task_id: "unknown" }), /not scheduled/);
  await assert.rejects(f.execute("CronCreate", { description: "bad", prompt: "x" }), /exactly one schedule/);
});

test("busy firings merge at the turn boundary and preserve other entries", async t => {
  const f = setup(t);
  f.startSession();
  f.begin();
  await f.execute("CronCreate", { description: "wake one", prompt: "检查构建状态", delay_ms: 600 });
  await f.execute("CronCreate", { description: "wake two", prompt: "汇报测试结果", delay_ms: 700 });
  await sleep(1100);
  assert.equal(f.messages.length, 0, "must not enqueue busy follow-ups");
  const prior = { type: "custom", customType: "other", data: 1 };
  const result = f.boundary("turn_end", { entries: [prior] });
  assert.equal(result.continue, true);
  assert.equal(result.entries[0], prior);
  assert.equal(result.entries.length, 2);
  const message = result.entries[1];
  assert.equal(message.customType, "cron");
  assert.equal(message.details.kind, "digest");
  assert.equal(message.details.notifications.length, 2);
  assert.match(message.content, /检查构建状态/);
  assert.match(message.content, /汇报测试结果/);
  assert.match(message.content, /your own scheduled task/);
  assert.equal(f.boundary(), undefined, "drained wake-ups must not request another turn");
  f.settle();
  await sleep(30);
  assert.equal(f.messages.length, 0);
});

test("final settlement delivers late wake-ups once and aborted boundaries retain data", async t => {
  const f = setup(t);
  f.startSession();
  f.begin();
  await f.execute("CronCreate", { description: "late", prompt: "稍后提醒", delay_ms: 600 });
  await sleep(800);
  assert.equal(f.boundary("turn_end", { outcome: "aborted" }), undefined);
  assert.equal(f.boundary("agent_before_settle", { outcome: "error" }), undefined);
  assert.equal(f.messages.length, 0);
  const result = f.boundary("agent_before_settle");
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].details.kind, "fired");
  assert.match(result.entries[0].content, /稍后提醒/);
  assert.equal(f.boundary("agent_before_settle"), undefined);
});

test("manual delete clears pending wake-ups; Escape pauses until another run", async t => {
  const f = setup(t);
  f.startSession();
  f.begin();
  const task = await f.execute("CronCreate", { description: "stale", prompt: "过时提醒", interval_ms: 1000, max_runs: 10 });
  await sleep(1300);
  await f.execute("CronDelete", { task_id: task.details.task_id });
  assert.equal(f.boundary(), undefined);
  f.settle();
  assert.equal(f.messages.length, 0);

  f.begin();
  await f.execute("CronCreate", { description: "paused", prompt: "暂停后提醒", delay_ms: 600 });
  f.settle(true);
  await sleep(900);
  assert.equal(f.messages.length, 0, "later wake-ups must not immediately undo Escape");
  f.begin();
  assert.match(f.boundary().entries[0].content, /暂停后提醒/);
});

test("session resume restores unexpired tasks and drops expired one-shots", async t => {
  const f = setup(t);
  const live = {
    task_id: "live1234", description: "存活任务", prompt: "继续巡检", kind: "interval",
    interval_ms: 60000, timezone: undefined, max_runs: null, runs: 2,
    status: "scheduled", created_at: Date.now() - 120000, next_run_at: Date.now() - 1000,
    last_run_at: Date.now() - 61000, ended_at: null, reason: null,
  };
  const expired = {
    task_id: "dead1234", description: "过期任务", prompt: "过期提醒", kind: "once",
    delay_ms: 600, timezone: undefined, max_runs: 1, runs: 0,
    status: "scheduled", created_at: Date.now() - 60000, next_run_at: Date.now() - 1000,
    last_run_at: null, ended_at: null, reason: null,
  };
  f.startSession([branchEntry(live), branchEntry(expired)]);
  const listed = await f.execute("CronList", {});
  const liveTask = listed.details.tasks.find((task: any) => task.task_id === "live1234");
  const deadTask = listed.details.tasks.find((task: any) => task.task_id === "dead1234");
  assert.equal(liveTask.status, "scheduled");
  assert.ok(new Date(liveTask.next_run_at).getTime() > Date.now(), "recurring tasks resume on a fresh cadence");
  assert.equal(deadTask.status, "expired");
  await sleep(50);
  assert.equal(f.messages.length, 0, "resume must not fire immediately");
});

test("branch switch rebuilds timers from the active branch", async t => {
  const f = setup(t);
  f.startSession();
  await f.execute("CronCreate", { description: "old branch", prompt: "old", delay_ms: 60000 });
  assert.equal((await f.execute("CronList", {})).details.tasks.length, 1);
  const other = {
    task_id: "branch99", description: "新分支任务", prompt: "new", kind: "once",
    delay_ms: 60000, timezone: undefined, max_runs: 1, runs: 0,
    status: "scheduled", created_at: Date.now(), next_run_at: Date.now() + 60000,
    last_run_at: null, ended_at: null, reason: null,
  };
  f.handlers.get("session_tree")({}, { cwd: process.cwd(), isIdle: () => true, sessionManager: { getBranch: () => [branchEntry(other)] } });
  const listed = await f.execute("CronList", {});
  assert.deepEqual(listed.details.tasks.map((task: any) => task.task_id), ["branch99"]);
});

test("shutdown suppresses pending wake-ups and rejects new work from the old runtime", async t => {
  const f = setup(t);
  f.startSession();
  await f.execute("CronCreate", { description: "closing", prompt: "关闭前", delay_ms: 600 });
  f.handlers.get("session_shutdown")();
  await sleep(900);
  assert.equal(f.messages.length, 0);
  await assert.rejects(f.execute("CronCreate", { description: "late", prompt: "x", delay_ms: 600 }), /session has ended/);
});

test("renderers support narrow widths, Chinese labels, expansion, and both themes", async t => {
  const f = setup(t);
  f.startSession();
  const result = await f.execute("CronCreate", { description: "演示：每小时喝水提醒", prompt: "起来喝水\n记录健康日志", delay_ms: 600 });
  await until(() => f.messages.length > 0);
  for (const themeName of ["dark", "light"]) {
    const definition = JSON.parse(readFileSync(join(process.env.PI_TEST_HOST_DIR!, "dist/modes/interactive/theme", `${themeName}.json`), "utf8"));
    const resolveColor = (value: string | number): string | number => typeof value === "string" && value in definition.vars ? resolveColor(definition.vars[value]) : value;
    const colors = Object.fromEntries(Object.entries(definition.colors).map(([key, value]) => [key, resolveColor(value as string)]));
    const theme = new Theme(colors as any, colors as any, "truecolor", { appearance: themeName as "dark" | "light" });
    const create = f.tools.get("CronCreate");
    const list = f.tools.get("CronList");
    const remove = f.tools.get("CronDelete");
    const renderers = [
      create.renderCall({ description: result.details.description }, theme),
      create.renderResult(result, { expanded: false }, theme),
      create.renderResult(result, { expanded: true }, theme),
      create.renderResult({ content: [{ type: "text", text: "error" }] }, {}, theme),
      create.renderResult({}, { isPartial: true }, theme),
      list.renderCall({}, theme),
      list.renderResult(await f.execute("CronList", {}), { expanded: true }, theme),
      remove.renderCall({ task_id: result.details.task_id }, theme),
      ...f.messages.map(item => f.renderers.get("cron")(item.message, { expanded: true }, theme)),
      f.renderers.get("cron")(f.messages[0].message, {}, theme),
      f.renderers.get("cron")({ details: { kind: "digest", notifications: [f.messages[0].message.details], omitted: 1 } }, { expanded: true }, theme),
      f.renderers.get("cron")({ content: "older wake-up" }, {}, theme),
    ];
    for (const component of renderers) for (const width of [12, 40, 100]) {
      component.invalidate();
      for (const line of component.render(width)) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}`);
    }
    assert.match(create.renderResult(result, {}, theme).render(150).join("\n"), /Cron scheduled/);
    assert.match(f.renderers.get("cron")(f.messages[0].message, { expanded: true }, theme).render(150).join("\n"), /起来喝水/);
  }
});
