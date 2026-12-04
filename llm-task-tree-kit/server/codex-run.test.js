import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { archiveCodexThread, isTaskTreeSystemThread, listProjectThreads, normalizeThreadTokenUsage, readCodexRolloutContextSnapshot, readCodexThread, readCodexThreadRolloutPath, startCodexTurn } from "./codex-run.js";

function fakeAppServer({ requests = [], resumeCwd = "E:\\project", ignoreMethods = [], tokenUsage = null, completeOnTurn = false, threadPages = [] } = {}) {
  const child = new EventEmitter();
  child.killed = false;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    child.killed = true;
    child.emit("exit", 0);
  };
  child.stdin = new Writable({
    write(chunk, _encoding, done) {
      for (const line of chunk.toString("utf8").trim().split("\n")) {
        const request = JSON.parse(line);
        requests.push(request);
        if (request.id === undefined) continue;
        if (ignoreMethods.includes(request.method)) continue;
        const result = request.method === "thread/list"
          ? threadPages[request.params.cursor ? 1 : 0] || { data: [] }
          : request.method === "thread/start"
          ? { thread: { id: "thread-test", cwd: "E:\\project" } }
          : request.method === "thread/fork"
            ? { thread: { id: "thread-forked", cwd: request.params.cwd, forkedFromId: request.params.threadId } }
          : request.method === "thread/resume"
            ? { thread: { id: request.params.threadId, cwd: resumeCwd } }
          : request.method === "thread/read"
            ? { thread: { id: request.params.threadId, cwd: resumeCwd, path: "E:\\rollout.jsonl", turns: request.params.includeTurns ? [{ id: "turn-old", items: [] }] : undefined } }
          : request.method === "turn/start"
            ? { turn: { id: "turn-test" } }
            : {};
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
          if (request.method === "turn/start") {
            if (tokenUsage) child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: result.thread?.id || "thread-test", tokenUsage } })}\n`);
            if (completeOnTurn) child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: result.thread?.id || "thread-test", turn: { id: "turn-test", status: "completed", items: [{ type: "agentMessage", text: "done" }] } } })}\n`);
          }
        });
      }
      done();
    }
  });
  return child;
}

test("global Codex conversation listing pages across projects and exposes active state without starting turns",async()=>{
  const requests=[];
  const spawnCodex=()=>fakeAppServer({requests,threadPages:[
    {data:[{id:'one',cwd:'/projects/a',name:'A',status:'active'},{id:'two',cwd:'/projects/b',preview:'B'}],nextCursor:'page-2'},
    {data:[{id:'three',cwd:'/projects/c',name:'C',status:'completed'}]}
  ]});
  const threads=await listProjectThreads({cwd:'/projects/current',allProjects:true,limit:20,spawnCodex});
  assert.deepEqual(threads.map(thread=>thread.id),['one','two','three']);
  assert.equal(threads[0].active,true);
  assert.equal(threads[1].active,false);
  assert.equal(threads[2].status,'completed');
  assert.deepEqual(requests.map(request=>request.method),['initialize','initialized','thread/list','thread/list']);
  assert.equal(requests.some(request=>request.method==='turn/start'),false);
});

test("task-tree system conversations are separated from project conversations", () => {
  assert.equal(isTaskTreeSystemThread({ name: "任务图 · 自动规划（系统）", preview: "" }), true);
  assert.equal(isTaskTreeSystemThread({ name: "", preview: "【Task Tree · Automatic Parallel Planner】" }), true);
  assert.equal(isTaskTreeSystemThread({ name: "界面讨论", preview: "讨论任务图里的节点交互" }), false);
});

test("normalizes app-server token usage", () => {
  assert.deepEqual(normalizeThreadTokenUsage({ tokenUsage: { totalTokens: 900, contextWindow: 1000 } }).percent, 0.9);
  const currentCodexShape = normalizeThreadTokenUsage({ tokenUsage: { total: { totalTokens: 17464, inputTokens: 17459, outputTokens: 5 }, modelContextWindow: 258400 } });
  assert.equal(currentCodexShape.totalTokens, 17464);
  assert.equal(currentCodexShape.contextWindow, 258400);
  assert.ok(currentCodexShape.percent > 0.067 && currentCodexShape.percent < 0.068);
});

test("reports token usage from app-server notifications", async () => {
  const usage = [];
  const result = await startCodexTurn({
    cwd: "E:\\project",
    prompt: "measure context",
    waitForCompletion: true,
    onUsage: (value) => usage.push(value),
    spawnCodex: () => fakeAppServer({ tokenUsage: { totalTokens: 900, contextWindow: 1000 }, completeOnTurn: true })
  });
  assert.equal(result.tokenUsage.percent, 0.9);
  assert.equal(usage.at(-1).percent, 0.9);
});

test("interactive launch returns after Codex accepts the turn", async () => {
  const requests = [];
  const startedAt = performance.now();
  const outputSchema = {
    type: "object",
    additionalProperties: false,
    required: ["status"],
    properties: { status: { type: "string" } }
  };
  const result = await startCodexTurn({
    cwd: "E:\\project",
    prompt: "test",
    outputSchema,
    spawnCodex: () => fakeAppServer({ requests })
  });
  const elapsed = performance.now() - startedAt;

  assert.equal(result.threadId, "thread-test");
  assert.equal(result.turnId, "turn-test");
  assert.ok(elapsed < 500, `launch took ${elapsed.toFixed(1)}ms`);
  assert.deepEqual(
    requests.map((request) => request.method).slice(0, 4),
    ["initialize", "initialized", "thread/start", "turn/start"]
  );
  assert.equal(requests.find((request) => request.method === "initialized")?.id, undefined);
  assert.deepEqual(requests.find((request) => request.method === "turn/start")?.params.outputSchema, outputSchema);
});

test("optional naming cannot exhaust the budget before turn start", async () => {
  const requests = [];
  const result = await startCodexTurn({
    cwd: "E:\\project",
    prompt: "test",
    totalTimeoutMs: 100,
    spawnCodex: () => fakeAppServer({ requests, ignoreMethods: ["thread/name/set"] })
  });

  assert.equal(result.turnId, "turn-test");
  assert.ok(requests.findIndex((request) => request.method === "turn/start") >= 0);
  assert.ok(requests.findIndex((request) => request.method === "turn/start") < requests.findIndex((request) => request.method === "thread/name/set"));
});

test("matching persistent cwd resumes the requested branch context", async () => {
  const requests = [];
  const result = await startCodexTurn({
    cwd: "E:\\project",
    prompt: "continue branch",
    threadId: "thread-existing",
    spawnCodex: () => fakeAppServer({ requests })
  });

  assert.equal(result.threadId, "thread-existing");
  assert.equal(result.resumed, true);
  assert.ok(requests.some((request) => request.method === "thread/resume" && request.params.threadId === "thread-existing"));
  assert.equal(requests.some((request) => request.method === "thread/start"), false);
  assert.equal(requests.find((request) => request.method === "turn/start")?.params.threadId, "thread-existing");
});

test("context rotation starts a successor thread instead of resuming the old one", async () => {
  const requests = [];
  const result = await startCodexTurn({
    cwd: "E:\\project",
    prompt: "continue from handoff",
    threadId: "thread-old",
    forceNewThread: true,
    spawnCodex: () => fakeAppServer({ requests })
  });
  assert.equal(result.threadId, "thread-test");
  assert.equal(requests.some((request) => request.method === "thread/resume"), false);
  assert.equal(requests.some((request) => request.method === "thread/start"), true);
  const started = requests.find((request) => request.method === "thread/start");
  assert.equal("sandbox" in started.params, false, "a successor must inherit the user's effective sandbox configuration");
  assert.equal("approvalPolicy" in started.params, false, "a successor must inherit the user's effective approval policy");
});

test("old context generations are archived without deletion", async () => {
  const requests = [];
  assert.equal(await archiveCodexThread("thread-old", { spawnCodex: () => fakeAppServer({ requests }) }), true);
  assert.ok(requests.some((request) => request.method === "thread/archive" && request.params.threadId === "thread-old"));
  assert.equal(requests.some((request) => request.method === "thread/delete"), false);
});

test("reads complete turns for a context checkpoint", async () => {
  const requests = [];
  const thread = await readCodexThread("thread-old", { spawnCodex: () => fakeAppServer({ requests }) });
  assert.equal(thread.id, "thread-old");
  assert.equal(thread.turns[0].id, "turn-old");
  const read = requests.find((request) => request.method === "thread/read");
  assert.equal(read.params.includeTurns, true);
});

test("resolves a rollout path without loading conversation turns", async () => {
  const requests = [];
  assert.equal(await readCodexThreadRolloutPath("thread-old", { spawnCodex: () => fakeAppServer({ requests }) }), "E:\\rollout.jsonl");
  const read = requests.find((request) => request.method === "thread/read");
  assert.equal(read.params.includeTurns, false);
});

test("reads direct desktop turn pressure from rollout lifecycle events without message content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-rollout-context-"));
  const rollout = path.join(root, "rollout.jsonl");
  const entries = [
    { timestamp: "2026-08-20T00:00:00.000Z", type: "event_msg", payload: { type: "task_started" } },
    { timestamp: "2026-08-20T00:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "must never be returned" } },
    { timestamp: "2026-08-20T00:00:02.000Z", type: "event_msg", payload: { type: "context_compacted" } },
    {
      timestamp: "2026-08-20T00:00:03.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 890, output_tokens: 20, cached_input_tokens: 100, total_tokens: 910 },
          model_context_window: 1000
        }
      }
    },
    { timestamp: "2026-08-20T00:00:04.000Z", type: "event_msg", payload: { type: "task_complete" } }
  ];
  try {
    await writeFile(rollout, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
    const snapshot = await readCodexRolloutContextSnapshot(rollout);
    assert.equal(snapshot.tokenUsage.percent, 0.91);
    assert.equal(snapshot.turnComplete, true);
    assert.equal(snapshot.latestCompactionAt, "2026-08-20T00:00:02.000Z");
    assert.doesNotMatch(JSON.stringify(snapshot), /must never be returned/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a selected project conversation is forked into the isolated worker cwd", async () => {
  const requests = [];
  const result = await startCodexTurn({
    cwd: "E:\\isolated-worker",
    prompt: "continue from selected context",
    forkThreadId: "thread-source",
    sandbox: "workspace-write",
    approvalPolicy: "never",
    spawnCodex: () => fakeAppServer({ requests })
  });

  assert.equal(result.threadId, "thread-forked");
  assert.equal(result.forked, true);
  assert.equal(result.resumed, false);
  const fork = requests.find((request) => request.method === "thread/fork");
  assert.equal(fork.params.threadId, "thread-source");
  assert.equal(fork.params.cwd, "E:\\isolated-worker");
  assert.equal(fork.params.sandbox, "workspace-write");
  assert.equal(fork.params.approvalPolicy, "never");
  assert.equal(requests.some((request) => request.method === "thread/start" || request.method === "thread/resume"), false);
});

test("onAccepted exposes the thread before the model completes", async () => {
  const child = fakeAppServer();
  let acceptedInfo;
  let revealAccepted;
  const accepted = new Promise((resolve) => { revealAccepted = resolve; });
  let settled = false;
  const running = startCodexTurn({
    cwd: "E:\\project",
    prompt: "test",
    waitForCompletion: true,
    onAccepted: async (info) => {
      acceptedInfo = info;
      revealAccepted();
    },
    spawnCodex: () => child
  }).finally(() => { settled = true; });

  await accepted;
  assert.deepEqual(acceptedInfo, { threadId: "thread-test", turnId: "turn-test" });
  assert.equal(settled, false, "the task must be visible while the model is still running");
  child.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: {
      threadId: "thread-test",
      turn: { id: "turn-test", status: "completed", items: [{ type: "agentMessage", text: "done" }] }
    }
  })}\n`);
  const result = await running;
  assert.equal(result.output, "done");
});

test("interactive turns report final usage and compaction after completion", async () => {
  const child = fakeAppServer();
  let resolveCompleted;
  const completed = new Promise((resolve) => { resolveCompleted = resolve; });
  const launched = await startCodexTurn({
    cwd: "E:\\project",
    prompt: "continue normally",
    onCompleted: resolveCompleted,
    spawnCodex: () => child
  });

  child.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    method: "thread/tokenUsage/updated",
    params: { threadId: launched.threadId, tokenUsage: { totalTokens: 910, contextWindow: 1000 } }
  })}\n`);
  child.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    method: "item/completed",
    params: { threadId: launched.threadId, item: { type: "contextCompaction" } }
  })}\n`);
  child.stdout.write(`${JSON.stringify({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId: launched.threadId, turn: { id: launched.turnId, status: "completed", items: [] } }
  })}\n`);

  const outcome = await completed;
  assert.equal(outcome.threadId, launched.threadId);
  assert.equal(outcome.turnId, launched.turnId);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.tokenUsage.percent, 0.91);
  assert.equal(outcome.contextCompactions, 1);
});

test("legacy app-server completion has no IDE wall-clock limit", async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const child = fakeAppServer();
  let ready;const accepted=new Promise(r=>ready=r);
  const pending=startCodexTurn({
      cwd: "E:\\project",
      prompt: "test",
      waitForCompletion: true,
      completionTimeoutMs: 1_000,
      totalTimeoutMs: 20,
      onAccepted:ready,
      spawnCodex: () => child
    });
  await accepted;t.mock.timers.tick(3600000);
  assert.equal(child.killed,false);
  child.stdout.write(`${JSON.stringify({method:'turn/completed',params:{threadId:'thread-test',turn:{id:'turn-test',status:'completed',items:[{type:'agentMessage',text:'done'}]}}})}\n`);
  const result=await pending;assert.equal(result.status,'completed');
  assert.equal(child.killed, true);
});
