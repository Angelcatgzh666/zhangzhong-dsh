// P6 新增能力离线自测：停止当前轮次（重启运行时 + fail-closed）、账号概览（假 fetch）、
// 别名/置顶（临时文件）、未知工作区拒绝。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Orchestrator } from "../src/orchestrator.mjs";
import { renameSession, readAliases, setPinned, readWorkspaceRegistry } from "../src/store.mjs";
import { readAccountToken } from "../src/account.mjs";

function tmpFile(name, obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-p6-test-"));
  const file = path.join(dir, name);
  if (obj !== undefined) fs.writeFileSync(file, JSON.stringify(obj));
  return file;
}

function registry() {
  return tmpFile("workspace.json", {
    unit: { name: "workspace", version: 2 },
    global: { defaultWorkspaceId: "w1", workspaceIds: ["w1"], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { w1: { path: "D:\\fake-workspace", title: "fake-workspace", sessionIds: [] } } },
  });
}

class FakeRuntime extends EventEmitter {
  constructor() {
    super();
    this.alive = true;
    this.owned = new Set();
    this.approvalHandler = null;
    this.questionHandler = null;
  }
  setApprovalHandler(fn) { this.approvalHandler = fn; }
  setQuestionHandler(fn) { this.questionHandler = fn; }
  isAlive() { return this.alive; }
  async start() { this.alive = true; }
  async initialize() { return { serverInfo: { name: "fake" } }; }
  async resume(id) { this.owned.add(id); }
  async query(id) { return { kind: "prompt" }; }
  async shutdown() { this.alive = false; }
  kill() { this.alive = false; }
}

function makeOrch(extra = {}) {
  const events = [];
  const runtimes = [];
  const reg = registry();
  const aliasFile = tmpFile("aliases.json", {});
  const orch = new Orchestrator({
    workspace: "D:\\fake-workspace",
    workspaceRegistryFile: reg,
    aliasFile,
    approvalTimeoutMs: 5000,
    questionTimeoutMs: 5000,
    runtimeFactory: () => {
      const rt = new FakeRuntime();
      runtimes.push(rt);
      return rt;
    },
    ...extra,
  });
  orch.on("event", (name, data) => events.push({ name, data }));
  return { orch, events, runtimes, reg, aliasFile };
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

test("stopTurn：结算挂起审批/提问、会话转 idle(stopped) 并重启运行时", async () => {
  const { orch, events, runtimes } = makeOrch();
  await orch.start();
  assert.equal(runtimes.length, 1);
  const first = runtimes[0];
  orch.sessionStatus.set("s-run", "running");
  const approvalPromise = first.approvalHandler({ sessionId: "s-run", toolName: "bash", reason: "执行 ls", command: "ls -la" });
  const qPromise = first.questionHandler({ sessionId: "s-run", requestId: "dq-1", questions: [{ id: "q1", question: "选哪个" }] });
  await tick();
  assert.equal(orch.getPending().approvals.length, 1);
  assert.equal(orch.getPending().approvals[0].details, "ls -la");

  const res = await orch.handleRequest("stopTurn", { sessionId: "s-run" });
  assert.equal(res.stopped, true);
  assert.deepEqual(res.affected, ["s-run"]);
  const ap = await approvalPromise;
  const qp = await qPromise;
  assert.equal(ap.outcome, "cancelled");
  assert.equal(qp.cancelled, true);
  assert.equal(orch.sessionStatus.get("s-run"), "idle");
  assert.equal(orch.getPending().approvals.length, 0);
  assert.equal(orch.getPending().questions.length, 0);
  assert.ok(events.some((e) => e.name === "session.status" && e.data.stopped === true));
  assert.equal(runtimes.length, 2, "应启动新的运行时进程");
  assert.equal(orch.runtimeState, "ready");
  await assert.rejects(() => orch.handleRequest("stopTurn", {}), (e) => e.code === "NOT_RUNNING");
  await orch.stop();
});

test("getAccountOverview：正常解析、缓存、401 失效与格式错误", async () => {
  let calls = 0;
  const now = 1_000_000;
  const fakeOk = async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: {
      normal_wallets: [{ currency: "CNY", balance: "25.5" }],
      bonus_wallets: [{ currency: "CNY", balance: "1" }],
      total_costs: [{ currency: "CNY", amount: "30.2" }],
    } } }), { status: 200 });
  };
  const { fetchAccountOverview } = await import("../src/account.mjs");
  const credOk = tmpFile(".credentials.yaml", undefined);
  fs.writeFileSync(credOk, "accounts:\n  deepseek-account-platform/default:\n    token: abcdef\n");
  const { orch } = makeOrch({
    fetchAccount: () => fetchAccountOverview({ credentialsFile: credOk, fetchImpl: fakeOk }),
    accountCacheMs: 60_000,
    accountNow: () => now,
    lowBalanceCny: 5,
  });
  await orch.start();
  const a = await orch.handleRequest("getAccountOverview", { force: true });
  assert.equal(a.normalWallets[0].balance, "25.5");
  assert.equal(a.lowBalanceAlert, false);
  assert.equal(a.links.topUpUrl, "https://platform.deepseek.com/top_up");
  await orch.handleRequest("getAccountOverview", {});
  assert.equal(calls, 1, "缓存期内不重复请求");
  await orch.stop();

  // 401 -> ACCOUNT_AUTH_EXPIRED
  const cred = tmpFile(".credentials.yaml", undefined);
  fs.writeFileSync(cred, "accounts:\n  deepseek-account-platform/default:\n    token: abcdef\n");
  assert.equal(readAccountToken(cred), "abcdef");
  await assert.rejects(
    () => fetchAccountOverview({ credentialsFile: cred, fetchImpl: async () => new Response("", { status: 401 }) }),
    (e) => e.code === "ACCOUNT_AUTH_EXPIRED",
  );
  await assert.rejects(
    () => fetchAccountOverview({ credentialsFile: cred, fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: { biz_code: 40003 } }), { status: 200 }) }),
    (e) => e.code === "ACCOUNT_AUTH_EXPIRED",
  );
  await assert.rejects(
    () => fetchAccountOverview({ credentialsFile: tmpFile(".credentials.yaml", undefined) }),
    (e) => e.code === "NO_LOGIN",
  );
});

test("别名与置顶：写临时文件并正确读回", () => {
  const aliasFile = tmpFile("aliases.json", {});
  renameSession("session-abc", "我的会话", aliasFile);
  assert.equal(readAliases(aliasFile)["session-abc"], "我的会话");
  renameSession("session-abc", "   ", aliasFile);
  assert.equal(readAliases(aliasFile)["session-abc"], undefined);
  const reg = registry();
  setPinned("session-abc", true, reg);
  assert.ok(readWorkspaceRegistry(reg).pinned.has("session-abc"));
  setPinned("session-abc", false, reg);
  assert.equal(readWorkspaceRegistry(reg).pinned.has("session-abc"), false);
});

test("新会话指定未登记工作区被拒绝；删除不存在的会话报错", async () => {
  const { orch } = makeOrch();
  await orch.start();
  await assert.rejects(
    () => orch.handleRequest("sendPrompt", { workspaceId: "no-such-ws", contentBlocks: [{ type: "text", text: "hi" }] }),
    (e) => e.code === "INVALID_PARAM",
  );
  await assert.rejects(
    () => orch.handleRequest("deleteSession", { sessionId: "session-does-not-exist" }),
    (e) => e.code === "DELETE_FAILED",
  );
  await orch.stop();
  await assert.rejects(() => orch.handleRequest("deleteSession", {}), (e) => e.code === "INVALID_PARAM");
});