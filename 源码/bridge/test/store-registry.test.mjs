// 桌面端可见性口径自测：workspace.json 登记读取、按登记口径过滤、桥新建会话登记。
// 运行：node --test test/store-registry.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readWorkspaceRegistry,
  filterVisibleByRegistry,
  registerSessionInWorkspace,
} from "../src/store.mjs";

function withTempRegistry(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-registry-test-"));
  const file = path.join(dir, "workspace.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      unit: { name: "workspace", version: 2 },
      global: {
        initialized: true,
        defaultWorkspaceId: "w-default",
        workspaceIds: ["w-default"],
        archivedSessionIds: ["session-archived"],
        pinnedSessionIds: [],
      },
      tables: {
        workspaces: {
          "w-default": {
            path: "D:\\Users\\Test\\default-workspace",
            title: "default-workspace",
            sessionIds: ["session-a", "session-archived", "session-b"],
            createdAt: "2026-11-12T12:09:49.725Z",
            updatedAt: "2026-12-17T18:58:00.967Z",
          },
        },
      },
    }),
  );
  if (mutate) mutate(file);
  return file;
}

test("readWorkspaceRegistry：解析登记、归档与归属，缺文件返回 null", () => {
  const file = withTempRegistry();
  const reg = readWorkspaceRegistry(file);
  assert.ok(reg);
  assert.deepEqual([...reg.owner.keys()].sort(), ["session-a", "session-archived", "session-b"]);
  assert.ok(reg.archived.has("session-archived"));
  assert.equal(reg.owner.get("session-a"), "w-default");
  assert.equal(reg.rows.size, 1);
  assert.equal(readWorkspaceRegistry(path.join(path.dirname(file), "missing.json")), null);
});

test("filterVisibleByRegistry：隐藏桌面已删除（未登记）与已归档会话，登记缺失时回退全量", () => {
  const file = withTempRegistry();
  const reg = readWorkspaceRegistry(file);
  const items = [
    { sessionId: "session-a" },
    { sessionId: "session-deleted" }, // 桌面上已删除：不在任何 workspace.sessionIds
    { sessionId: "session-archived" }, // 已归档
    { sessionId: "session-bridge-test" }, // 桥单测留下、未登记的孤儿会话
    { sessionId: "session-b" },
  ];
  assert.deepEqual(
    filterVisibleByRegistry(items, reg).map((s) => s.sessionId),
    ["session-a", "session-b"],
  );
  assert.equal(filterVisibleByRegistry(items, null).length, items.length);
  assert.equal(filterVisibleByRegistry(items, { rows: new Map() }).length, items.length);
});

test("registerSessionInWorkspace：新会话插到最前、幂等、按路径匹配工作区、保留其他字段", () => {
  const file = withTempRegistry();
  assert.equal(registerSessionInWorkspace("session-new", "D:/Users/Test/default-workspace/", file), true);
  let ws = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(ws.tables.workspaces["w-default"].sessionIds, [
    "session-new",
    "session-a",
    "session-archived",
    "session-b",
  ]);
  assert.notEqual(ws.tables.workspaces["w-default"].updatedAt, "2026-12-17T18:58:00.967Z");
  assert.equal(ws.unit.name, "workspace");
  assert.equal(ws.global.defaultWorkspaceId, "w-default");

  // 重复登记不产生第二条
  assert.equal(registerSessionInWorkspace("session-new", "D:\\Users\\Test\\default-workspace", file), true);
  ws = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(ws.tables.workspaces["w-default"].sessionIds.filter((x) => x === "session-new").length, 1);

  // 未知 cwd 回退到默认工作区
  assert.equal(registerSessionInWorkspace("session-other", "D:\\elsewhere", file), true);
  ws = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(ws.tables.workspaces["w-default"].sessionIds[0], "session-other");

  // 文件不存在时不抛错、返回 false
  assert.equal(registerSessionInWorkspace("session-x", "D:\\any", path.join(path.dirname(file), "nope.json")), false);
});