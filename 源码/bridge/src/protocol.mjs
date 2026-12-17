// 手机遥控信封协议 v1 的常量与校验（桥与中转、App 共用同一份口径）。
export const PROTOCOL_VERSION = 1;
export const BRIDGE_VERSION = "0.2.0";
export const DSH_VERSION_TARGET = "0.2.2-rc.2";

export const LIMITS = {
  maxTotalChars: 8 * 1024 * 1024, // 单条 sendPrompt 全部块的字符上限（base64 计）
  maxTextChars: 100_000,
  maxImageBase64Chars: 2_400_000, // ≈1.8MB 原图，App 侧压缩到 ≤1.5MB
  maxImagesPerPrompt: 4,
  maxIdChars: 64,
  maxMethodChars: 64,
};

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
  }
}

export function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * 校验并规范化手机发来的 contentBlocks。
 * 只放行文本块与图片块；未知类型、空文本、超限、非白名单 MIME 一律拒绝。
 */
export function normalizeBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new BridgeError("INVALID_PARAM", "contentBlocks 不能为空");
  }
  const out = [];
  let total = 0;
  let images = 0;
  for (const raw of blocks) {
    if (!isPlainObject(raw)) throw new BridgeError("INVALID_PARAM", "内容块格式不正确");
    if (raw.type === "text") {
      if (typeof raw.text !== "string" || !raw.text.trim()) {
        throw new BridgeError("INVALID_PARAM", "文本块内容为空");
      }
      if (raw.text.length > LIMITS.maxTextChars) {
        throw new BridgeError("TOO_LARGE", `单段文本超过 ${LIMITS.maxTextChars} 字上限`);
      }
      total += raw.text.length;
      out.push({ type: "text", text: raw.text });
    } else if (raw.type === "image") {
      images += 1;
      if (images > LIMITS.maxImagesPerPrompt) {
        throw new BridgeError("INVALID_PARAM", `一次最多发送 ${LIMITS.maxImagesPerPrompt} 张图片`);
      }
      if (typeof raw.data !== "string" || !raw.data) {
        throw new BridgeError("INVALID_PARAM", "图片块缺少 base64 数据");
      }
      const data = raw.data.replace(/^data:[^;]+;base64,/, "");
      if (data.length > LIMITS.maxImageBase64Chars) {
        throw new BridgeError("TOO_LARGE", "图片过大（压缩后单张不超过 1.5MB）");
      }
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
        throw new BridgeError("INVALID_PARAM", "图片 base64 数据格式不正确");
      }
      if (!IMAGE_MIMES.has(raw.mimeType)) {
        throw new BridgeError("INVALID_PARAM", "图片类型仅支持 png/jpeg/webp/gif");
      }
      total += data.length;
      const block = { type: "image", data, mimeType: raw.mimeType };
      if (typeof raw.name === "string" && raw.name.trim()) block.name = raw.name.trim().slice(0, 80);
      out.push(block);
    } else {
      throw new BridgeError("INVALID_PARAM", `不支持的内容块类型: ${String(raw.type)}`);
    }
  }
  if (total > LIMITS.maxTotalChars) {
    throw new BridgeError("TOO_LARGE", "本条消息总大小超过上限");
  }
  return out;
}

/** 校验手机回答提问的结构：answers 为数组，每项 {id, selected:[...], custom?}。 */
export function normalizeAnswers(answers) {
  if (!Array.isArray(answers) || answers.length === 0) {
    throw new BridgeError("INVALID_PARAM", "answers 不能为空");
  }
  return answers.map((a) => {
    if (!isPlainObject(a) || typeof a.id !== "string" || !a.id) {
      throw new BridgeError("INVALID_PARAM", "answers 每项必须包含 id");
    }
    const selected = Array.isArray(a.selected) ? a.selected.map(String) : [];
    const item = { id: a.id, selected };
    if (typeof a.custom === "string" && a.custom.length > 0) {
      if (a.custom.length > 4000) throw new BridgeError("TOO_LARGE", "自定义回答过长");
      item.custom = a.custom;
    }
    return item;
  });
}

/** 服务端（桥）发往手机的统一错误对象。 */
export function errorPayload(err) {
  if (err instanceof BridgeError) return { code: err.code, message: err.message };
  return { code: "INTERNAL", message: String(err?.message || err).slice(0, 300) };
}
