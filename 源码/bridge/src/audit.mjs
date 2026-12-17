// 审批审计日志：只追加写入 ~/.dsh-mobile/audit.jsonl（权限 0600），
// 记录时间、会话、工具、命令/参数摘要与处理结果；不保存完整会话正文。
import fs from "node:fs";
import path from "node:path";
import { MOBILE_HOME } from "./paths.mjs";

export const AUDIT_FILE = path.join(MOBILE_HOME, "audit.jsonl");

// 高危特征：命中后无论会话策略如何都必须人工逐次确认
const HIGH_RISK_PATTERNS = [
  /(^|[^a-z])rm\s+(-[a-z]*f[a-z]*|-[a-z]*r[a-z]*f[a-z]*)\s/i,
  /\bRemove-Item\b[^\n]*-Recurse/i,
  /\bdel\s+(\/[a-z]\s+)+[a-z]:\\/i,
  /\bformat\s+[a-z]:/i,
  /\b(shutdown|reboot|Stop-Computer|Restart-Computer)\b/i,
  /\breg(\.exe)?\s+(delete|add)\b/i,
  /\btakeown\b|\bicacls\b[^\n]*\/grant/i,
  /\bgit\s+push\b[^\n]*--force/i,
  /\b(curl|wget|Invoke-WebRequest|iwr)\b[^\n]*\|\s*(sh|bash|iex|pwsh|powershell)/i,
  /\b(mimikatz|net\s+user\s+[^\n]*\/add|net\s+localgroup\s+administrators)/i,
  /\b(Set-ItemProperty|reg\s+add)\b[^\n]*(Run|Winlogon|Image File Execution)/i,
  /\\windows\\system32\\/i,
  /(^|\s)(sudo\s+)?(chmod\s+777|chown\s+-R\s+root)/i,
];

export function isHighRiskApproval(toolName, details) {
  const text = `${toolName || ""} ${details || ""}`;
  return HIGH_RISK_PATTERNS.some((re) => re.test(text));
}

// 只有名称明确的只读/检索类工具才允许“本会话同类放行”，写文件/执行命令一律逐次确认
const READ_ONLY_TOOL_RE = /(^|[_-])(read|view|list|ls|search|grep|glob|find|stat|cat|head|tail|show|tree|inspect|query|fetch|web_search|webfetch|get)([_-]|$)/i;
const WRITE_EXEC_TOOL_RE = /(write|edit|patch|delete|remove|create|move|copy|rename|exec|shell|bash|pwsh|powershell|cmd|run|terminal|kill|install|upload|download|http|browser|computer|desktop)/i;

export function isSessionAllowable(toolName, highRisk) {
  if (highRisk) return false;
  const name = String(toolName || "");
  if (!name || WRITE_EXEC_TOOL_RE.test(name)) return false;
  return READ_ONLY_TOOL_RE.test(name);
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