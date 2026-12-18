// 端到端加密（P9-3）：ECDH P-256 + HKDF-SHA256 + AES-256-GCM。
// 选用 P-256 而不是 X25519：Android 8.0（minSdk 26）系统 JCA 原生支持 EC ECDH 与 AES-GCM，
// 无需引入第三方密码库；Relay 只转发密文信封，无法解密正文、标题或请求参数。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MOBILE_HOME } from "./paths.mjs";

export const E2E_VERSION = 1;
export const E2E_INFO = "zhangzhong-dsh-e2e-v1/ws";
export const E2E_SALT = "zhangzhong-dsh-e2e-v1";
const NONCE_LEN = 12;
const TAG_LEN = 16;

export function defaultIdentityFile() {
  return path.join(MOBILE_HOME, "e2e-identity.json");
}

export function defaultPeerFile() {
  return path.join(MOBILE_HOME, "e2e-peer.json");
}

export function isValidPublicKey(text) {
  if (typeof text !== "string" || text.length < 40 || text.length > 512) return false;
  try {
    const der = Buffer.from(text, "base64");
    if (der.length < 40 || der.length > 512 || der[0] !== 0x30) return false;
    // 拒绝非法 base64 字符造成的“宽松解码”，也允许省略 = 填充
    return der.toString("base64").replace(/=+$/, "") === text.replace(/=+$/, "");
  } catch {
    return false;
  }
}

function writePrivateJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* Windows 上忽略 chmod */
  }
  fs.renameSync(tmp, file);
}

export function loadOrCreateIdentity(file = defaultIdentityFile()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw && typeof raw.privateKey === "string" && isValidPublicKey(raw.publicKey)) {
      return { privateKey: raw.privateKey, publicKey: raw.publicKey };
    }
  } catch {
    /* 文件不存在或损坏则重建 */
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const identity = {
    version: E2E_VERSION,
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    createdAt: Date.now(),
  };
  writePrivateJson(file, identity);
  return { privateKey: identity.privateKey, publicKey: identity.publicKey };
}

export function loadPeerKey(file = defaultPeerFile()) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw && isValidPublicKey(raw.devicePublicKey)) return raw.devicePublicKey;
  } catch {
    /* ignore */
  }
  return null;
}

export function savePeerKey(devicePublicKey, file = defaultPeerFile()) {
  if (!isValidPublicKey(devicePublicKey)) throw new Error("设备公钥格式不合法");
  writePrivateJson(file, { version: E2E_VERSION, devicePublicKey, updatedAt: Date.now() });
  return true;
}

export function clearPeerKey(file = defaultPeerFile()) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* ignore */
  }
}

/** 由本端私钥与对端 SPKI 公钥派生 32 字节会话密钥。 */
export function deriveSessionKey(privateKeyPem, peerPublicKeyB64) {
  if (!isValidPublicKey(peerPublicKeyB64)) throw new Error("对端公钥格式不合法");
  const priv = crypto.createPrivateKey(privateKeyPem);
  const pub = crypto.createPublicKey({
    key: Buffer.from(peerPublicKeyB64, "base64"),
    format: "der",
    type: "spki",
  });
  const shared = crypto.diffieHellman({ privateKey: priv, publicKey: pub });
  return Buffer.from(crypto.hkdfSync("sha256", shared, Buffer.from(E2E_SALT, "utf8"), Buffer.from(E2E_INFO, "utf8"), 32));
}

/** 建立会话对象：encrypt(obj) -> base64 密文盒；decrypt(box) -> obj。 */
export function createE2eSession(privateKeyPem, peerPublicKeyB64) {
  const key = deriveSessionKey(privateKeyPem, peerPublicKeyB64);
  return {
    key,
    encrypt(obj) {
      const nonce = crypto.randomBytes(NONCE_LEN);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_LEN });
      const plain = Buffer.from(JSON.stringify(obj), "utf8");
      const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
      const tag = cipher.getAuthTag();
      // 布局：nonce(12) || ciphertext || tag(16)，与 Android JCE AES/GCM doFinal 输出一致
      return Buffer.concat([nonce, ct, tag]).toString("base64");
    },
    decrypt(box) {
      if (typeof box !== "string" || box.length < 40) throw new Error("密文盒无效");
      const buf = Buffer.from(box, "base64");
      if (buf.length < NONCE_LEN + TAG_LEN + 2) throw new Error("密文盒过短");
      const nonce = buf.subarray(0, NONCE_LEN);
      const ct = buf.subarray(NONCE_LEN, buf.length - TAG_LEN);
      const tag = buf.subarray(buf.length - TAG_LEN);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_LEN });
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
      return JSON.parse(plain);
    },
  };
}