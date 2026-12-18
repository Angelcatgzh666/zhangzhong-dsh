// 权限模式面板（P10-5）单测：日志折叠当前权限、只收紧校验、命令回执后回读确认。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { EventEmitter } from "node:events";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-permission-test-"));
process.env.DSH_HOME = path.join(tmp, "dsh");
process.env.DSH_MOBILE_HOME = path.join(tmp, "mobile");
const SESSIONS_DIR = path.join(process.env.DSH_HOME, "sessions");
const WS_DIR = path.join(SESSIONS_DIR, "workspace-test");

function writeSessionEvents(sessionId, events) {
  const dir = path.join(WS_DIR, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const text = events.map((e) => JSON.stringify(e)).join("\n");
  const zst = zlib.zstdCompressSync(Buffer.from(text, "utf8"));
  fs.writeFileSync(path.join(dir, "session.v4.jsonl.zstd"), zst);
}

function baseEvents(sessionId, { preset = null, sandbox = null, approval = null } = {}) {
  const events = [{ type: "session", id: sessionId, cwd: "D:\\Test\\workspace" }];
  if (preset) events.push({ type: "permission/preset", data: { preset } });
  if (sandbox) events.push({ type: "sandbox/mode", data: { mode: sandbox } });
  if (approval) events.push({ type: "approval/policy", data: { policy: approval } });
  return events;
}

const { getSessionPermissions } = await import("../src/store.mjs");
const { Orchestrator } = await import("../src/orchestrator.mjs");

class FakeRuntime extends EventEmitter {
  constructor(eventsBySession) {
    super();
    this.eventsBySession = eventsBySession;
    this.queries = [];
    this.alive = true;
  }
  setApprovalHandler() {}
  setQuestionHandler() {}
  isAlive() {
    return this.alive;
  }
  async start() {}
  async initialize() {
    return { serverInfo: { name: "fake" } };
  }
  async resume() {}
  async query(sessionId, blocks) {
    this.queries.push({ sessionId, blocks });
    const text = blocks?.map((b) => b.text || "").join("");
    const m = /^\/permission\s+(read-only|workspace-write)$/.exec(text || "");
    if (m) {
      const cur = this.eventsBySession.get(sessionId) || [];
      cur.push({ type: "permission/preset", data: { preset: m[1] } });
      cur.push({ type: "sandbox/mode", data: { mode: m[1] } });
      cur.push({ type: "approval/policy", data: { policy: "ask" } });
      this.eventsBySession.set(sessionId, cur);
      writeSessionEvents(sessionId, cur);
    }
    return { kind: "command", matched: Boolean(m) };
  }
  async shutdown() {}
  kill() {
    this.alive = false;
  }
}

test("getSessionPermissions 折叠权限事件并推导当前预设", () => {
  writeSessionEvents("s-write", baseEvents("s-write", { preset: "workspace-write", sandbox: "workspace-write", approval: "ask" }));
  writeSessionEvents("s-full", baseEvents("s-full", { preset: "auto", sandbox: "danger-full-access", approval: "ask" }));
  writeSessionEvents("s-empty", baseEvents("s-empty"));
  assert.equal(getSessionPermissions("s-write").current, "workspace-write");
  assert.equal(getSessionPermissions("s-full").current, "auto");
  const empty = getSessionPermissions("s-empty");
  assert.equal(empty.known, false);
  assert.equal(empty.current, null);
  assert.equal(getSessionPermissions("missing").known, false);
});

test("权限面板：只允许收紧，放宽/保持/非法预设被拒绝，收紧后回读确认", async () => {
  const sid = "s-write";
  writeSessionEvents(sid, baseEvents(sid, { preset: "workspace-write", sandbox: "workspace-write", approval: "ask" }));
  const events = new Map([[sid, baseEvents(sid, { preset: "workspace-write", sandbox: "workspace-write", approval: "ask" })]]);
  const rt = new FakeRuntime(events);
  const auditFile = path.join(tmp, "audit.jsonl");
  const orch = new Orchestrator({ runtimeFactory: () => rt, auditFile, logger: () => {} });
  await orch.start();

  const before = orch._getPermissionState({ sessionId: sid });
  assert.equal(before.current, "workspace-write");
  assert.equal(before.tightenOnly, true);
  const ro = before.options.find((o) => o.name === "read-only");
  const ww = before.options.find((o) => o.name === "workspace-write");
  assert.equal(ro.canApply, true);
  assert.equal(ww.canApply, false);

  await assert.rejects(
    () => orch._setPermissionPreset({ sessionId: sid, preset: "workspace-write" }),
    (e) => e.code === "PERMISSION_NOT_TIGHTENING",
  );
  await assert.rejects(
    () => orch._setPermissionPreset({ sessionId: sid, preset: "danger-full-access" }),
    (e) => e.code === "INVALID_PARAM",
  );
  await assert.rejects(
    () => orch._setPermissionPreset({ sessionId: sid, preset: "auto" }),
    (e) => e.code === "INVALID_PARAM",
  );

  const res = await orch._setPermissionPreset({ sessionId: sid, preset: "read-only" });
  assert.equal(res.confirmed, true);
  assert.equal(res.current, "read-only");
  assert.equal(res.sandbox, "read-only");
  assert.equal(rt.queries.length, 1);
  assert.deepEqual(rt.queries[0].blocks, [{ type: "text", text: "/permission read-only" }]);

  await assert.rejects(
    () => orch._setPermissionPreset({ sessionId: sid, preset: "workspace-write" }),
    (e) => e.code === "PERMISSION_NOT_TIGHTENING",
  );

  const auditText = fs.readFileSync(auditFile, "utf8");
  assert.match(auditText, /"action":"permission_switch"/);
  assert.match(auditText, /"outcome":"confirmed"/);
  assert.match(auditText, /"ruleIds":\["permission\.tighten"\]/);
  await orch.stop();
});

test("未知/旧会话：只允许先收紧到只读，拒绝直接设工作区写", async () => {
  const sid = "s-empty";
  writeSessionEvents(sid, baseEvents(sid));
  const events = new Map([[sid, baseEvents(sid)]]);
  const rt = new FakeRuntime(events);
  const orch = new Orchestrator({ runtimeFactory: () => rt, auditFile: path.join(tmp, "audit2.jsonl"), logger: () => {} });
  await orch.start();
  const st = orch._getPermissionState({ sessionId: sid });
  assert.equal(st.current, "unknown");
  assert.equal(st.options.find((o) => o.name === "read-only").canApply, true);
  assert.equal(st.options.find((o) => o.name === "workspace-write").canApply, false);
  await assert.rejects(
    () => orch._setPermissionPreset({ sessionId: sid, preset: "workspace-write" }),
    (e) => e.code === "PERMISSION_NOT_TIGHTENING",
  );
  const res = await orch._setPermissionPreset({ sessionId: sid, preset: "read-only" });
  assert.equal(res.current, "read-only");
  assert.equal(res.confirmed, true);
  await orch.stop();
});

test("运行中会话拒绝调整权限", async () => {
  const sid = "s-write";
  const events = new Map([[sid, baseEvents(sid, { preset: "workspace-write", sandbox: "workspace-write", approval: "ask" })]]);
  const rt = new FakeRuntime(events);
  const orch = new Orchestrator({ runtimeFactory: () => rt, auditFile: path.join(tmp, "audit3.jsonl"), logger: () => {} });
  await orch.start();
  orch.sessionStatus.set(sid, "running");
  await assert.rejects(
    () => orch._setPermissionPreset({ sessionId: sid, preset: "read-only" }),
    (e) => e.code === "BUSY",
  );
  await orch.stop();
});