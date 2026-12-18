// P1 编排层离线自测：用假运行时（FakeRuntime）验证
// 文本对话 / 新建与恢复会话 / 审批（允许一次、超时拒绝）/ 提问（回答、取消、运行时取消）/
// 图片块校验 / 运行中断线后 getPending 恢复 / 通知生成。
// 运行：node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

// 测试隔离：使用临时 DSH_HOME 并预置一条“桌面端已有会话”，不依赖运行测试的机器上的 ~/.dsh。
const TEST_DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-orch-home-"));
process.env.DSH_HOME = TEST_DSH_HOME;
process.env.DSH_MOBILE_HOME = path.join(TEST_DSH_HOME, "mobile");
const seedSessionDir = path.join(TEST_DSH_HOME, "sessions", "workspace-test", "session-seed");
fs.mkdirSync(seedSessionDir, { recursive: true });
const seedEvents = [
  { type: "session", id: "session-seed", cwd: "D:\\fake-workspace", createdAt: Date.now() },
  { type: "session/title", data: { title: "测试会话" } },
];
fs.writeFileSync(
  path.join(seedSessionDir, "session.v4.jsonl.zstd"),
  zlib.zstdCompressSync(Buffer.from(seedEvents.map((e) => JSON.stringify(e)).join("\n"), "utf8")),
);
fs.mkdirSync(path.join(TEST_DSH_HOME, "storages"), { recursive: true });
fs.writeFileSync(
  path.join(TEST_DSH_HOME, "storages", "workspace.json"),
  JSON.stringify({
    unit: { name: "workspace", version: 2 },
    global: { defaultWorkspaceId: "w1", workspaceIds: ["w1"], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { w1: { path: "D:\\fake-workspace", title: "fake-workspace", sessionIds: ["session-seed"] } } },
  }),
);

const { Orchestrator } = await import("../src/orchestrator.mjs");

/** 每个测试用独立的临时 workspace.json，避免新建会话登记逻辑写到真实 ~/.dsh。 */
function makeTempRegistry() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-bridge-test-"));
  const file = path.join(dir, "workspace.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      unit: { name: "workspace", version: 2 },
      global: { defaultWorkspaceId: "w1", workspaceIds: ["w1"], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: { w1: { path: "D:\\fake-workspace", title: "fake-workspace", sessionIds: [] } } },
    }),
  );
  return file;
}

class FakeRuntime extends EventEmitter {
  constructor() {
    super();
    this.alive = true;
    this.initialized = false;
    this.owned = new Set();
    this.calls = [];
    this.approvalHandler = null;
    this.questionHandler = null;
  }
  setApprovalHandler(fn) {
    this.approvalHandler = fn;
  }
  setQuestionHandler(fn) {
    this.questionHandler = fn;
  }
  isAlive() {
    return this.alive;
  }
  async start() {
    this.alive = true;
  }
  async initialize() {
    this.initialized = true;
    return { serverInfo: { name: "fake-runtime", version: "0" } };
  }
  async resume(id) {
    if (this.owned.has(id)) return; // 与 DshRuntime.resume 一致：已接管则幂等返回
    this.calls.push(["resume", id]);
    this.owned.add(id);
  }
  async query(id, blocks) {
    this.calls.push(["query", id, blocks]);
    return { kind: "prompt", messageId: "msg-1" };
  }
  async wait() {
    return {};
  }
  async shutdown() {
    this.alive = false;
  }
  kill() {
    this.alive = false;
  }
  evt(sessionId, event) {
    this.emit("session.event", { sessionId, event });
  }
  status(sessionId, status) {
    this.emit("session.status", { sessionId, status });
  }
}

function makeOrch(extra = {}) {
  let fake;
  const events = [];
  const orch = new Orchestrator({
    workspace: "D:\\fake-workspace",
    workspaceRegistryFile: makeTempRegistry(),
    approvalTimeoutMs: 5000,
    questionTimeoutMs: 5000,
    runtimeFactory: () => {
      fake = new FakeRuntime();
      return fake;
    },
    ...extra,
  });
  orch.on("event", (name, data) => events.push({ name, data, at: Date.now() }));
  return { orch, events, getFake: () => fake };
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const last = (events, name) => [...events].reverse().find((e) => e.name === name);

test("hello / listSessions / getTranscript / getPending 基本请求", async () => {
  const { orch } = makeOrch();
  await orch.start();
  const hello = await orch.handleRequest("hello", {});
  assert.equal(hello.protocol, 1);
  assert.equal(hello.runtime, "ready");
  assert.equal(hello.workspace, "D:\\fake-workspace");
  const list = await orch.handleRequest("listSessions", {});
  assert.ok(Array.isArray(list.sessions) && list.sessions.length >= 1, "本机应有会话可列出");
  const tid = list.sessions[0].sessionId;
  const tr = await orch.handleRequest("getTranscript", { sessionId: tid });
  assert.equal(tr.transcript.sessionId, tid);
  assert.ok(Array.isArray(tr.transcript.items));
  await assert.rejects(orch.handleRequest("getTranscript", { sessionId: "session-nope" }), /未找到该会话/);
  const pend = await orch.handleRequest("getPending", {});
  assert.equal(pend.runtime, "ready");
  assert.deepEqual(pend.approvals, []);
  assert.deepEqual(pend.questions, []);
  await assert.rejects(orch.handleRequest("nope", {}), /未知方法/);
  await orch.stop();
});

test("新建会话发文本、完成通知、恢复桌面会话只 resume 一次、运行中拒绝并发", async () => {
  const { orch, events, getFake } = makeOrch();
  await orch.start();
  const fake = getFake();

  // 每个测试里给内存里的假会话一个标题缓存位（不依赖真实磁盘）
  const r1 = await orch.handleRequest("sendPrompt", {
    contentBlocks: [{ type: "text", text: "你好" }],
  });
  assert.match(r1.sessionId, /^session-[0-9a-f-]{36}$/);
  assert.equal(r1.kind, "prompt");
  assert.equal(fake.calls.filter((c) => c[0] === "query").length, 1);
  assert.equal(orch.sessionStatus.get(r1.sessionId), "running");

  // 运行中再发 → BUSY
  await assert.rejects(
    orch.handleRequest("sendPrompt", { sessionId: r1.sessionId, contentBlocks: [{ type: "text", text: "再来" }] }),
    (e) => e.code === "BUSY",
  );

  // 完成一轮
  fake.evt(r1.sessionId, { type: "turn/end", data: { reason: { kind: "completed" } } });
  fake.status(r1.sessionId, "idle");
  const notify = last(events, "notify");
  assert.equal(notify.data.kind, "turn_done");
  assert.equal(notify.data.sessionId, r1.sessionId);
  assert.equal(orch.sessionStatus.get(r1.sessionId), "idle");

  // 同一新会话续聊：不调用 resume（运行期已拥有）
  await orch.handleRequest("sendPrompt", { sessionId: r1.sessionId, contentBlocks: [{ type: "text", text: "继续" }] });
  assert.equal(fake.calls.filter((c) => c[0] === "resume").length, 0);
  fake.evt(r1.sessionId, { type: "turn/end", data: { reason: { kind: "completed" } } });
  fake.status(r1.sessionId, "idle");

  // 桌面已存在会话：首次发消息先 resume
  const list = await orch.handleRequest("listSessions", {});
  const desktopId = list.sessions[0].sessionId;
  if (desktopId !== r1.sessionId) {
    await orch.handleRequest("sendPrompt", { sessionId: desktopId, contentBlocks: [{ type: "text", text: "接管" }] });
    assert.deepEqual(fake.calls.filter((c) => c[0] === "resume"), [["resume", desktopId]]);
    fake.evt(desktopId, { type: "turn/end", data: { reason: { kind: "completed" } } });
    fake.status(desktopId, "idle");
    // 第二次发不再 resume
    await orch.handleRequest("sendPrompt", { sessionId: desktopId, contentBlocks: [{ type: "text", text: "再问" }] });
    assert.equal(fake.calls.filter((c) => c[0] === "resume").length, 1);
  }
  await orch.stop();
});

test("会话标题事件更新通知标题", async () => {
  const { orch, events, getFake } = makeOrch();
  await orch.start();
  const fake = getFake();
  const r = await orch.handleRequest("sendPrompt", { contentBlocks: [{ type: "text", text: "hi" }] });
  fake.evt(r.sessionId, { type: "session/title", data: { title: "写周报" } });
  fake.evt(r.sessionId, { type: "turn/end", data: { reason: { kind: "completed" } } });
  fake.status(r.sessionId, "idle");
  const notify = last(events, "notify");
  assert.equal(notify.data.kind, "turn_done");
  assert.match(notify.data.title, /写周报/);
  await orch.stop();
});

test("审批：推送卡片与通知，允许一次后放行；重复回答被拒", async () => {
  const { orch, events, getFake } = makeOrch();
  await orch.start();
  const fake = getFake();
  const pending = fake.approvalHandler({ sessionId: "session-x", toolName: "pwsh", callId: "call_1", reason: "运行命令" });
  const reqEvt = last(events, "approval.request");
  assert.ok(reqEvt, "应推送 approval.request");
  assert.equal(reqEvt.data.toolName, "pwsh");
  assert.equal(reqEvt.data.reason, "运行命令");
  assert.match(reqEvt.data.requestId, /^a-/);
  const notif = last(events, "notify");
  assert.equal(notif.data.kind, "approval_needed");
  assert.ok(!notif.data.body.includes("运行命令"), "通知正文不回显 reason 原文");

  const pend = await orch.handleRequest("getPending", {});
  assert.equal(pend.approvals.length, 1);

  const res = await orch.handleRequest("answerApproval", { requestId: reqEvt.data.requestId, outcome: "allowed-once" });
  assert.equal(res.outcome, "allowed-once");
  assert.deepEqual(await pending, { outcome: "allowed-once" });
  const resolved = last(events, "approval.resolved");
  assert.equal(resolved.data.outcome, "allowed-once");
  assert.equal(resolved.data.by, "phone");

  await assert.rejects(
    orch.handleRequest("answerApproval", { requestId: reqEvt.data.requestId, outcome: "rejected" }),
    (e) => e.code === "NOT_PENDING",
  );
  await assert.rejects(
    orch.handleRequest("answerApproval", { requestId: "a-999", outcome: "always" }),
    (e) => e.code === "INVALID_PARAM",
  );
  await orch.stop();
});

test("审批超时默认拒绝（fail-closed）", async () => {
  // 审批超时定时器带 unref（生产环境由服务进程维持事件循环）；单测需自己保活
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const { orch, events, getFake } = makeOrch({ approvalTimeoutMs: 60 });
    await orch.start();
    const fake = getFake();
    const result = await fake.approvalHandler({ sessionId: "session-x", toolName: "edit_file" });
    assert.deepEqual(result, { outcome: "rejected" });
    const resolved = last(events, "approval.resolved");
    assert.equal(resolved.data.by, "timeout");
    assert.equal(resolved.data.outcome, "rejected");
    assert.equal(last(events, "notify").data.kind, "approval_timeout");
    assert.equal((await orch.handleRequest("getPending", {})).approvals.length, 0);
    await orch.stop();
  } finally {
    clearInterval(keepAlive);
  }
});

test("提问：下发问题、回答回传、取消、运行时取消、非法回答被拒", async () => {
  const { orch, events, getFake } = makeOrch();
  await orch.start();
  const fake = getFake();
  const question = {
    requestId: "dsh-q-1",
    sessionId: "session-x",
    questions: [
      { id: "q1", question: "选哪个方案？", options: [{ label: "A" }, { label: "B" }], multiSelect: false },
    ],
  };
  let p = fake.questionHandler(question);
  let ask = last(events, "question.ask");
  assert.equal(ask.data.requestId, "q-1");
  assert.equal(ask.data.questions[0].question, "选哪个方案？");
  assert.equal(last(events, "notify").data.kind, "question_asked");

  await assert.rejects(
    orch.handleRequest("answerQuestion", { requestId: "q-1", answers: [] }),
    (e) => e.code === "INVALID_PARAM",
  );
  await orch.handleRequest("answerQuestion", { requestId: "q-1", answers: [{ id: "q1", selected: ["A"] }] });
  assert.deepEqual(await p, { answers: [{ id: "q1", selected: ["A"] }] });
  assert.equal(last(events, "question.resolved").data.cancelled, false);

  // 手机取消
  p = fake.questionHandler({ requestId: "dsh-q-2", sessionId: "session-x", questions: [{ id: "q1", question: "继续吗" }] });
  await tick();
  ask = last(events, "question.ask");
  await orch.handleRequest("cancelQuestion", { requestId: ask.data.requestId });
  assert.deepEqual(await p, { cancelled: true });
  assert.equal(last(events, "question.cancelled").data.by, "phone");

  // 运行时取消（通知带 dsh requestId）
  p = fake.questionHandler({ requestId: "dsh-q-3", sessionId: "session-x", questions: [{ id: "q1", question: "还在吗" }] });
  await tick();
  await tick();
  fake.emit("user-question.cancelled", { requestId: "dsh-q-3", sessionId: "session-x" });
  assert.deepEqual(await p, { cancelled: true });
  assert.equal(last(events, "question.cancelled").data.by, "runtime");

  await assert.rejects(orch.handleRequest("cancelQuestion", { requestId: "q-404" }), (e) => e.code === "NOT_PENDING");
  await orch.stop();
});

test("图片块：合法 base64 透传，MIME/格式不合法被拒", async () => {
  const { orch, getFake } = makeOrch();
  await orch.start();
  const fake = getFake();
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const r = await orch.handleRequest("sendPrompt", {
    contentBlocks: [
      { type: "image", data: `data:image/png;base64,${png}`, mimeType: "image/png", name: "dot.png" },
      { type: "text", text: "这张图是什么颜色？" },
    ],
  });
  const q = fake.calls.find((c) => c[0] === "query");
  assert.equal(q[1], r.sessionId);
  assert.deepEqual(q[2][0], { type: "image", data: png, mimeType: "image/png", name: "dot.png" });
  assert.equal(q[2][1].type, "text");

  await assert.rejects(
    orch.handleRequest("sendPrompt", { contentBlocks: [{ type: "image", data: png, mimeType: "image/svg+xml" }] }),
    (e) => e.code === "INVALID_PARAM",
  );
  await assert.rejects(
    orch.handleRequest("sendPrompt", { contentBlocks: [{ type: "image", data: "not base64!!", mimeType: "image/png" }] }),
    (e) => e.code === "INVALID_PARAM",
  );
  await assert.rejects(
    orch.handleRequest("sendPrompt", { contentBlocks: [{ type: "text", text: "   " }] }),
    (e) => e.code === "INVALID_PARAM",
  );
  await assert.rejects(orch.handleRequest("sendPrompt", { contentBlocks: [] }), (e) => e.code === "INVALID_PARAM");
  await assert.rejects(
    orch.handleRequest("sendPrompt", { contentBlocks: [{ type: "video", data: "x" }] }),
    (e) => e.code === "INVALID_PARAM",
  );
  await orch.stop();
});

test("运行中退线：未决审批/提问 fail-closed，running 会话转 idle(interrupted)，getPending 反映 down", async () => {
  const { orch, events, getFake } = makeOrch();
  await orch.start();
  const fake = getFake();
  const r = await orch.handleRequest("sendPrompt", { contentBlocks: [{ type: "text", text: "长任务" }] });
  const pendingApproval = fake.approvalHandler({ sessionId: r.sessionId, toolName: "pwsh" });
  const pendingQuestion = fake.questionHandler({ requestId: "dsh-q-9", sessionId: r.sessionId, questions: [] });
  await tick();
  const pending = await orch.handleRequest("getPending", {});
  assert.equal(pending.approvals.length, 1);
  assert.equal(pending.questions.length, 1);
  assert.equal(pending.statuses[r.sessionId], "running");

  fake.alive = false;
  fake.emit("exit", { code: 1, signal: null });
  assert.deepEqual(await pendingApproval, { outcome: "cancelled" });
  assert.deepEqual(await pendingQuestion, { cancelled: true });
  const after = await orch.handleRequest("getPending", {});
  assert.equal(after.runtime, "down");
  assert.equal(after.approvals.length, 0);
  assert.equal(after.questions.length, 0);
  assert.equal(after.statuses[r.sessionId], "idle");
  const interrupted = events.filter((e) => e.name === "session.status" && e.data.interrupted);
  assert.equal(interrupted.length, 1);
  assert.ok(events.some((e) => e.name === "notify" && e.data.kind === "error"));
  await orch.stop();
});