// 审批审计日志：只追加写入 ~/.dsh-mobile/audit.jsonl（权限 0600），
// 记录时间、会话、工具、命令/参数摘要与处理结果；不保存完整会话正文。
import fs from "node:fs";
import path from "node:path";
import { MOBILE_HOME } from "./paths.mjs";
import {
  classifyApprovalRisk,
  isHighRiskApproval,
  isSessionAllowableTool,
} from "./risk.mjs";

export const AUDIT_FILE = path.join(MOBILE_HOME, "audit.jsonl");

export { classifyApprovalRisk, isHighRiskApproval };

export function isSessionAllowable(toolName, highRisk) {
  return isSessionAllowableTool(toolName, highRisk);
}

/** 追加一条审计记录；失败不影响主流程。 */
export function appendAudit(entry, file = AUDIT_FILE) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = {
      ts: Date.now(),
      requestId: String(entry.requestId || ""),
      sessionId: String(entry.sessionId || ""),
      action: String(entry.action || ""),
      toolName: String(entry.toolName || "").slice(0, 120),
      details: String(entry.details || "").slice(0, 500),
      outcome: String(entry.outcome || ""),
      by: String(entry.by || ""),
      highRisk: Boolean(entry.highRisk),
      ruleIds: Array.isArray(entry.ruleIds) ? entry.ruleIds.map(String).slice(0, 20) : [],
      commandHash: String(entry.commandHash || "").slice(0, 64),
      capability: String(entry.capability || "").slice(0, 20),
    };
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* Windows 下忽略 */
    }
  } catch {
    /* 审计写失败不阻断审批 */
  }
}

/** 读取最近 N 条审计记录（新→旧）。 */
export function readAudit(limit = 100, file = AUDIT_FILE) {
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const lines = text.split("\n").filter(Boolean);
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    try {
      out.push(JSON.parse(lines[i]));
    } catch {
      /* 跳过损坏行 */
    }
  }
  return out;
}