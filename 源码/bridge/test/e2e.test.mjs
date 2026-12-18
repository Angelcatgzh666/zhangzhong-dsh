// 端到端加密（P9-3）单测：ECDH 协商一致性、AES-GCM 完整性、Transport 自动加解密。
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createE2eSession, isValidPublicKey, E2E_VERSION } from "../src/e2e.mjs";
import { RelayClient } from "../src/transport.mjs";

function makeIdentity() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
}

test("ECDH P-256 + HKDF：双方派生出相同密钥并可互相加解密", () => {
  const a = makeIdentity();
  const b = makeIdentity();
  assert.equal(isValidPublicKey(a.publicKey), true);
  const sa = createE2eSession(a.privateKey, b.publicKey);
  const sb = createE2eSession(b.privateKey, a.publicKey);
  assert.equal(sa.key.toString("hex"), sb.key.toString("hex"));
  assert.equal(sa.key.length, 32);

  const box = sa.encrypt({ type: "req", id: "c-1", method: "getTranscript", params: { sessionId: "s-1" } });
  assert.equal(box.includes("getTranscript"), false, "密文不应包含明文方法名");
  const msg = sb.decrypt(box);
  assert.equal(msg.method, "getTranscript");
  assert.equal(msg.params.sessionId, "s-1");

  // 篡改密文必须认证失败
  const buf = Buffer.from(box, "base64");
  buf[buf.length - 1] ^= 0xff;
  assert.throws(() => sb.decrypt(buf.toString("base64")));
  assert.throws(() => createE2eSession(a.privateKey, "not-a-key"));
});

test("公钥校验拒绝非法输入", () => {
  assert.equal(isValidPublicKey(""), false);
  assert.equal(isValidPublicKey("A".repeat(80)), false);
  const id = makeIdentity();
  assert.equal(isValidPublicKey(id.publicKey), true);
  assert.equal(isValidPublicKey(id.publicKey.replace(/.$/, "!" )), false);
});

test("Transport：桥端 evt/res 自动加密，手机端密文请求可被桥解密并回复密文", async () => {
  const bridgeId = makeIdentity();
  const phoneId = makeIdentity();
  const bridge = new RelayClient({
    url: "ws://127.0.0.1:1/ws",
    role: "bridge",
    token: "t",
    e2eIdentity: bridgeId,
    peerPublicKey: phoneId.publicKey,
    autoReconnect: false,
  });
  const phone = new RelayClient({
    url: "ws://127.0.0.1:1/ws",
    role: "device",
    token: "t",
    e2eIdentity: phoneId,
    peerPublicKey: bridgeId.publicKey,
    autoReconnect: false,
  });
  assert.equal(bridge.isE2eActive(), true);
  assert.equal(phone.isE2eActive(), true);

  // 手机端发出的 req 被包成 enc，外层不泄露方法名
  const wrappedReq = phone._wrapOutgoing({ type: "req", id: "c-7", method: "getPending", params: {} });
  assert.equal(wrappedReq.type, "enc");
  assert.equal(wrappedReq.id, "c-7");
  assert.equal(JSON.stringify(wrappedReq).includes("getPending"), false);
  assert.equal(wrappedReq.box.length > 40, true);

  // 桥端解密后交给 requestHandler，并用密文回复
  let sent = [];
  bridge.send = (obj) => {
    sent.push(obj);
    return true;
  };
  bridge.onRequest((method) => ({ okMethod: method }));
  bridge._onMessage(wrappedReq);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 1);
  // send 负责包装；这里 monkeypatch 捕获原始响应，再手动走 _wrapOutgoing 验证
  const wrappedRes = bridge._wrapOutgoing(sent[0]);
  assert.equal(wrappedRes.type, "enc");
  const inner = phone._e2e.decrypt(wrappedRes.box);
  assert.equal(inner.type, "res");
  assert.equal(inner.ok, true);
  assert.equal(inner.result.okMethod, "getPending");

  // 桥端通知事件自动标 queueable；手机端解出原 evt
  const wrappedEvt = bridge._wrapOutgoing({ type: "evt", event: "notify", data: { title: "secret-title", kind: "turn_done" } });
  assert.equal(wrappedEvt.type, "enc");
  assert.equal(wrappedEvt.queueable, true);
  assert.equal(JSON.stringify(wrappedEvt).includes("secret-title"), false);
  const got = [];
  phone.on("event", (name, data) => got.push({ name, data }));
  phone._onMessage(wrappedEvt);
  assert.equal(got.length, 1);
  assert.equal(got[0].name, "notify");
  assert.equal(got[0].data.title, "secret-title");

  // 非敏感控制消息保持明文
  const ctrl = bridge._wrapOutgoing({ type: "ctrl", op: "pair.register", codeHash: "x" });
  assert.equal(ctrl.type, "ctrl");
});

test("Transport：未协商密钥时发送保持明文；收到密文则丢弃并报 e2e_error", () => {
  const legacy = new RelayClient({ url: "ws://127.0.0.1:1/ws", role: "bridge", token: "t", autoReconnect: false });
  assert.equal(legacy.isE2eActive(), false);
  const plain = { type: "evt", event: "turn_done", data: { sessionId: "s" } };
  assert.deepEqual(legacy._wrapOutgoing(plain), plain);
  let errEvt = null;
  legacy.on("e2e_error", (e) => { errEvt = e; });
  legacy._onMessage({ type: "enc", box: "x".repeat(80) });
  assert.deepEqual(errEvt, { reason: "no_session" });
  assert.equal(E2E_VERSION, 1);
});