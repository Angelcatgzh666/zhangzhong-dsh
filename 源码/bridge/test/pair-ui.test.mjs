import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pairui-home-"));
const DSH_HOME = path.join(HOME, "dsh");
const MOBILE_HOME = path.join(HOME, "mobile");
const FAKE_DSH = path.join(HOME, "DeepSeek Harness");
fs.mkdirSync(path.join(DSH_HOME), { recursive: true });
fs.mkdirSync(MOBILE_HOME, { recursive: true });
fs.mkdirSync(FAKE_DSH, { recursive: true });
fs.writeFileSync(path.join(FAKE_DSH, "DeepSeek Harness.exe"), "");
fs.writeFileSync(path.join(DSH_HOME, ".credentials.yaml"), "accounts:\n  test:\n    token: dummy\n");
process.env.DSH_HOME = DSH_HOME;
process.env.DSH_MOBILE_HOME = MOBILE_HOME;
process.env.DSH_INSTALL_DIR = FAKE_DSH;
fs.writeFileSync(
  path.join(MOBILE_HOME, "config.json"),
  JSON.stringify({
    relayUrl: "wss://relay.example.invalid/api/dsh-relay/v1/ws",
    bridgeToken: "test-token-1234567890abcdef",
    channelId: "pc-test-001",
    dshInstallDir: FAKE_DSH,
  }),
);

const { loadConfig } = await import("../src/config.mjs");
const { startPairUiServer } = await import("../src/pair-ui.mjs");

test("pair-ui: 本机页面、状态检查与配对码接口", async () => {
  let resolvePaired;
  const paired = new Promise((r) => {
    resolvePaired = r;
  });
  let closed = false;
  const fakeSession = {
    code: "12345678",
    expiresAt: Date.now() + 60_000,
    paired,
    close() {
      closed = true;
    },
  };
  const cfg = loadConfig();
  const srv = await startPairUiServer({
    cfg,
    createSession: async () => fakeSession,
    openBrowser: false,
  });
  try {
    const page = await fetch(srv.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /掌中DSH 上手指引/);

    const qr = await fetch(`http://127.0.0.1:${srv.port}/qrcode.js`);
    assert.equal(qr.status, 200);
    assert.match(await qr.text(), /QR Code Generator/);

    const forbidden = await fetch(`http://127.0.0.1:${srv.port}/api/status`);
    assert.equal(forbidden.status, 403);

    const headers = { "X-Pair-Token": srv.token };
    const st = await (await fetch(`http://127.0.0.1:${srv.port}/api/status`, { headers })).json();
    assert.equal(st.ok, true);
    assert.equal(st.doctor.ok, true);
    assert.ok(st.doctor.checks.some((c) => c.id === "runtime" && c.ok));
    assert.ok(st.doctor.checks.some((c) => c.id === "dsh" && c.ok));
    assert.equal(st.pair.active, false);
    assert.equal(st.channelId, "pc-test-001");
    assert.ok(st.doctor.checks.some((c) => c.id === "config" && c.detail.includes("pc-test-001")));

    const created = await (
      await fetch(`http://127.0.0.1:${srv.port}/api/pair/new`, { method: "POST", headers })
    ).json();
    assert.equal(created.ok, true);
    assert.equal(created.code, "12345678");
    assert.equal(created.relayUrl, cfg.relayUrl);
    assert.equal(created.pairBase, "https://relay.example.invalid/api/dsh-relay/v1");
    assert.equal(created.channelId, "pc-test-001");

    const active = await (await fetch(`http://127.0.0.1:${srv.port}/api/pair/status`, { headers })).json();
    assert.equal(active.active, true);
    assert.equal(active.paired, false);

    resolvePaired({ deviceName: "Pixel-Test" });
    await new Promise((r) => setTimeout(r, 20));
    const done = await (await fetch(`http://127.0.0.1:${srv.port}/api/pair/status`, { headers })).json();
    assert.equal(done.paired, true);
    assert.equal(done.deviceName, "Pixel-Test");
  } finally {
    srv.close();
    assert.equal(closed, true);
    fs.rmSync(HOME, { recursive: true, force: true });
  }
});

test("pair-ui: 缺少配置时拒绝启动", async () => {
  await assert.rejects(
    () => startPairUiServer({ cfg: { relayUrl: "", bridgeToken: "" }, openBrowser: false }),
    /缺少 relayUrl 或 bridgeToken/,
  );
});