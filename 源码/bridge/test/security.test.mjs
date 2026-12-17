// P7 加固回归：会话级审批策略 / 高危强制确认 / 审批审计 / workspace.json 并发写锁。
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Orchestrator } from "../src/orchestrator.mjs";
import { registerSessionInWorkspace } from "../src/store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STORE_URL = new URL("../src/store.mjs", import.meta.url).href;

function makeRegistry() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-sec-test-"));
  const file = path.join(dir, "workspace.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      unit: { name: "workspace", version: 2 },
      global: { defaultWorkspaceId: "w1", workspaceIds: ["w1"], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: { w1: { path: "D:\\fake-workspace", title: "fake-workspace", sessionIds: [] } } },
    }),
  );
  return { dir, file };
}

class FakeRuntime extends EventEmitter {
  constructor() {
    super();
    this.alive = true;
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
    return { serverInfo: { name: "fake", version: "0" } };
  }
  async shutdown() {
    this.alive = false;
  }
}

test("P7-7/P9-1/P9-8: 会话同类放行、高危强制拒绝放行、审计可读", async () => {
  const { dir, file } = makeRegistry();
  const auditFile = path.join(dir, "audit.jsonl");
  let fake;
  const events = [];
  const orch = new Orchestrator({
    workspace: "D:\\fake-workspace",
    workspaceRegistryFile: file,
    auditFile,
    approvalTimeoutMs: 5000,
    runtimeFactory: () => {
      fake = new FakeRuntime();
      return fake;
    },
  });
  orch.on("event", (n, d) => events.push({ n, d }));
  await orch.start();

  // 1) 普通工具：允许本会话同类
  const p1 = fake.approvalHandler({ sessionId: "s1", toolName: "read_file", details: "README.md" });
  const req1 = [...events].reverse().find((e) => e.n === "approval.request").d;
  assert.equal(req1.highRisk, false);
  const r1 = await orch.handleRequest("answerApproval", { requestId: req1.requestId, outcome: "allowed-session" });
  assert.equal(r1.outcome, "allowed-once");
  assert.equal((await p1).outcome, "allowed-once");

  // 2) 同会话同类工具自动放行，不再产生 approval.request
  const before = events.filter((e) => e.n === "approval.request").length;
  const r2 = await fake.approvalHandler({ sessionId: "s1", toolName: "read_file", details: "a.txt" });
  assert.equal(r2.outcome, "allowed-once");
  assert.equal(events.filter((e) => e.n === "approval.request").length, before);

  // 3) 高危命令始终强制确认，且禁止 allowed-session
  const p3 = fake.approvalHandler({ sessionId: "s1", toolName: "pwsh", details: "Remove-Item C:\\Windows\\System32 -Recurse -Force" });
  const req3 = [...events].reverse().find((e) => e.n === "approval.request").d;
  assert.equal(req3.highRisk, true);
  assert.equal(req3.sessionAllowable, false);
  await assert.rejects(
    orch.handleRequest("answerApproval", { requestId: req3.requestId, outcome: "allowed-session" }),
    /高危/,
  );
  await orch.handleRequest("answerApproval", { requestId: req3.requestId, outcome: "rejected" });
  assert.equal((await p3).outcome, "rejected");

  // 3b) 非只读工具（即使命令看起来无害）也不能本会话放行
  const p4 = fake.approvalHandler({ sessionId: "s1", toolName: "write_file", details: "a.txt" });
  const req4 = [...events].reverse().find((e) => e.n === "approval.request").d;
  assert.equal(req4.sessionAllowable, false);
  await assert.rejects(
    orch.handleRequest("answerApproval", { requestId: req4.requestId, outcome: "allowed-session" }),
    /POLICY_DENIED|只读/,
  );
  await orch.handleRequest("answerApproval", { requestId: req4.requestId, outcome: "rejected" });
  assert.equal((await p4).outcome, "rejected");

  // 4) 审计日志包含请求/处理，且记录高危标记
  const audit = await orch.handleRequest("getApprovalAudit", { limit: 50 });
  assert.ok(audit.items.length >= 3);
  assert.ok(audit.items.some((x) => x.action === "approval_auto_allowed" && x.by === "session-policy"));
  assert.ok(audit.items.some((x) => x.highRisk === true && x.outcome === "rejected"));
  const mode = fs.statSync(auditFile).mode & 0o777;
  assert.ok(mode === 0o600 || process.platform === "win32", `audit file mode ${mode.toString(8)}`);
  await orch.stop();
});

test("P7-8: 多进程并发写 workspace.json 不丢 sessionId", async () => {
  const { dir, file } = makeRegistry();
  const procs = 4;
  const per = 12;
  const work = `import(${JSON.stringify(STORE_URL)}).then((m) => {
    const file = process.argv[1];
    const worker = Number(process.argv[2]);
    for (let i = 0; i < ${per}; i++) m.registerSessionInWorkspace('s' + worker + '-' + i, 'D:\\\\fake-workspace', file);
  });`;
  await Promise.all(
    Array.from({ length: procs }, (_, w) =>
      new Promise((resolve, reject) => {
        const c = spawn(process.execPath, ["--input-type=module", "-e", work, file, String(w)], { stdio: "pipe" });
        let err = "";
        c.stderr.on("data", (d) => (err += d));
        c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker ${w} exit ${code}: ${err}`))));
      }),
    ),
  );
  const ws = JSON.parse(fs.readFileSync(file, "utf8"));
  const ids = ws.tables.workspaces.w1.sessionIds;
  assert.equal(ids.length, procs * per, `expected ${procs * per} ids, got ${ids.length}`);
  assert.equal(new Set(ids).size, procs * per);
  assert.ok(!fs.existsSync(`${file}.bridge-lock`), "lock should be released");
  // 直接单测 is idempotent
  assert.equal(registerSessionInWorkspace("s0-0", "D:\\fake-workspace", file), true);
  assert.equal(new Set(JSON.parse(fs.readFileSync(file, "utf8")).tables.workspaces.w1.sessionIds).size, procs * per);
});