// DeepSeek 账户概览：使用本机 DSH 已保存的账号凭证查询余额与累计消费。
// 凭证只在本模块内存中读取用于请求头，绝不写入日志、事件或返回给手机端。
import fs from "node:fs";
import { CREDENTIALS_FILE } from "./paths.mjs";
import { BridgeError } from "./protocol.mjs";

export const PLATFORM_ORIGIN = "https://platform.deepseek.com";
const SUMMARY_PATH = "/api/v0/users/get_user_summary";
const PROFILE_PATH = "/auth-api/v0/users/current";
const CLIENT_HEADERS = {
  "x-client-bundle-id": "",
  "x-client-platform": "desktop-win",
  "x-client-version": "0.2.2-rc.2",
  "x-client-locale": "zh_CN",
  "x-client-timezone-offset": "-28800",
};

/** 从 ~/.dsh/.credentials.yaml 提取 deepseek-account-platform/default 的 token；找不到返回 null。 */
export function readAccountToken(file = CREDENTIALS_FILE) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let inRec = false;
  for (const ln of raw.split(/\r?\n/)) {
    if (/^\s{2}deepseek-account-platform\/default:/.test(ln)) {
      inRec = true;
      continue;
    }
    if (!inRec) continue;
    if (/^\s{2}\S/.test(ln)) break;
    const m = ln.match(/^\s+token:\s*(.+?)\s*$/);
    if (m) {
      const t = m[1].replace(/^["']|["']$/g, "");
      return t || null;
    }
  }
  return null;
}

function toWallets(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((w) => ({
      currency: String(w?.currency || "CNY"),
      balance: String(w?.balance ?? "0"),
    }))
    .filter((w) => w.currency);
}

function toCosts(list) {
  if (!Array.isArray(list)) return [];
  return list.map((c) => ({
    currency: String(c?.currency || "CNY"),
    amount: String(c?.amount ?? "0"),
  }));
}

/**
 * 查询账户概览。
 * 失败时抛出 BridgeError：
 *  - NO_LOGIN：本机未找到账号凭证（电脑端未登录 DSH）
 *  - ACCOUNT_AUTH_EXPIRED：登录已失效（401 / 业务码 40003）
 *  - ACCOUNT_UNAVAILABLE：网络或平台侧错误
 * @returns {Promise<{fetchedAt:number, normalWallets:Array, bonusWallets:Array, totalCosts:Array, links:object}>}
 */
export async function fetchAccountOverview(opts = {}) {
  const token = readAccountToken(opts.credentialsFile);
  if (!token) {
    throw new BridgeError("NO_LOGIN", "电脑端 DSH 未找到 DeepSeek 账号登录凭证，请先在电脑端登录");
  }
  const fetchImpl = opts.fetchImpl || fetch;
  const base = opts.platformOrigin || PLATFORM_ORIGIN;
  const headers = { ...CLIENT_HEADERS, "x-dsh-auth-token": token };

  let res;
  try {
    res = await fetchImpl(`${base}${SUMMARY_PATH}`, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs || 12_000),
    });
  } catch (e) {
    throw new BridgeError("ACCOUNT_UNAVAILABLE", `查询余额失败：${e?.message || e}`);
  }
  if (res.status === 401 || res.status === 403) {
    throw new BridgeError("ACCOUNT_AUTH_EXPIRED", "电脑端 DSH 登录已失效，请在电脑上重新登录 DeepSeek 账号");
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (body?.code === 40003 || body?.data?.biz_code === 40003) {
    throw new BridgeError("ACCOUNT_AUTH_EXPIRED", "电脑端 DSH 登录已失效，请在电脑上重新登录 DeepSeek 账号");
  }
  if (!res.ok || !body || body?.data?.biz_code !== 0 || !body?.data?.biz_data) {
    throw new BridgeError("ACCOUNT_UNAVAILABLE", `查询余额失败：平台返回异常（HTTP ${res.status}）`);
  }
  const biz = body.data.biz_data;
  return {
    fetchedAt: Date.now(),
    normalWallets: toWallets(biz.normal_wallets),
    bonusWallets: toWallets(biz.bonus_wallets),
    totalCosts: toCosts(biz.total_costs),
    links: {
      usageUrl: `${base}/usage`,
      topUpUrl: `${base}/top_up`,
    },
    profileUrl: `${base}${PROFILE_PATH}`,
  };
}

/** 余额数值（CNY 充值余额，缺失返回 null） */
export function cnyBalance(overview) {
  const w = overview?.normalWallets?.find((x) => x.currency === "CNY") || overview?.normalWallets?.[0];
  if (!w) return null;
  const n = Number(w.balance);
  return Number.isFinite(n) ? n : null;
}