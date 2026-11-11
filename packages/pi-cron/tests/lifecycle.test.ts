import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import extension from "../index.ts";

async function fixture(t: any, respond: (request: number, context: any) => Promise<any[]> | any[]) {
  const root = mkdtempSync(join(tmpdir(), "pi-cron-lifecycle-"));
  const project = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(project); mkdirSync(agentDir);
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, modelsStorePath: join(agentDir, "models-store.json"), refreshOnCreate: false });
  let requests = 0;
  runtime.registerProvider("cron-test", {
    api: "openai-completions", apiKey: "local-test-only", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "scripted", name: "Scripted local test", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model: any, context: any) {
      const stream = createAssistantMessageEventStream();
      const request = ++requests;
      void (async () => {
        const content = await respond(request, context);
        const message: any = {
          role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
          timestamp: Date.now(), stopReason: content.some((item: any) => item.type === "toolCall") ? "toolUse" : "stop",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end();
      })().catch(error => stream.end({ role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: "error", errorMessage: String(error), timestamp: Date.now() } as any));
      return stream;
    },
  });
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false }, followUpMode: "one-at-a-time", enableAnalytics: false });
  const loader = new DefaultResourceLoader({
    cwd: project, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
    extensionFactories: [extension],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd: project, agentDir, resourceLoader: loader, modelRuntime: runtime,
    model: runtime.getModel("cron-test", "scripted"), thinkingLevel: "off", tools: ["CronCreate", "CronList", "CronDelete"],
    settingsManager, sessionManager: SessionManager.inMemory(project),
  });
  const errors: any[] = [];
  await session.bindExtensions({ mode: "rpc", onError: error => errors.push(error) });
  let settlements = 0;
  session.subscribe(event => {
    if (event.type === "agent_settled") settlements++;
  });
  t.after(async () => {
    await session.abort();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "exit" });
    session.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  return { session, errors, requests: () => requests, settlements: () => settlements };
}

const tool = (id: string, arguments_: any, name = "CronCreate") => ({ type: "toolCall", id, name, arguments: arguments_ });
const done = [{ type: "text", text: "done" }];

// These tests run the real Pi session and extension runner with an in-process,
// scripted provider. No external model, credentials, or resource installation.
test("real Pi delivers a busy cron firing as one boundary continuation without queued follow-ups", async t => {
  let deliveredContext = "";
  const f = await fixture(t, async (request, context) => {
    if (request === 1) return [tool("reminder", { description: "喝水提醒", prompt: "起来喝水，记录到日志", delay_ms: 600 })];
    if (request === 2) { await sleep(1200); return done; }
    if (request === 3) { deliveredContext = JSON.stringify(context); return done; }
    throw new Error(`Unexpected extra model request ${request}`);
  });
  await f.session.prompt("schedule a reminder and do other work");
  assert.deepEqual(f.errors, []);
  assert.equal(f.requests(), 3, "two work requests and exactly one wake-up continuation");
  const notices = f.session.messages.filter((message: any) => message.customType === "cron") as any[];
  assert.equal(notices.length, 1);
  assert.equal(notices[0].details.kind, "fired");
  assert.equal(notices[0].details.run_index, 1);
  assert.match(deliveredContext, /起来喝水/);
  assert.equal(f.session.agent.hasQueuedMessages(), false);
  await sleep(300);
  assert.equal(f.requests(), 3, "no stale wake-ups after the main task settles");
});

test("real Pi wakes once for an idle cron firing and restores no stale follow-ups", async t => {
  let deliveredContext = "";
  const f = await fixture(t, async (request, context) => {
    if (request === 1) return [tool("late", { description: "稍后提醒", prompt: "检查构建状态", delay_ms: 1200 })];
    if (request > 3) throw new Error(`Unexpected request ${request}`);
    if (request === 3) deliveredContext = JSON.stringify(context);
    return done;
  });
  await f.session.prompt("schedule a reminder");
  assert.equal(f.requests(), 2);
  const deadline = Date.now() + 6000;
  while (f.settlements() < 2 && Date.now() < deadline) await sleep(20);
  assert.equal(f.settlements(), 2);
  assert.deepEqual(f.errors, []);
  assert.equal(f.requests(), 3, "idle firing wakes the agent exactly once");
  const notices = f.session.messages.filter((message: any) => message.customType === "cron") as any[];
  assert.equal(notices.length, 1);
  assert.equal(notices[0].details.kind, "fired");
  assert.match(notices[0].content, /检查构建状态/);
  assert.match(deliveredContext, /检查构建状态/);
  assert.equal(f.session.agent.hasQueuedMessages(), false);
});
