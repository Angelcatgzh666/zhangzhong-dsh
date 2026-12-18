// 高危工具调用分层判定器：结构层（工具能力）+ 归一化/编码解码 + 规则层 + fail-closed。
// 纯函数、无 I/O，供审批流与单测直接调用。
import crypto from "node:crypto";

const MAX_DEPTH = 3;
const MAX_DETAIL_CHARS = 4000;
const MAX_CANON_CHARS = 20_000;
const BASE64_TOKEN_RE = /[A-Za-z0-9+/]{16,}={0,2}/g;

const READ_ONLY_RE = /(?:^|[-_.])(?:read|list|search|get|fetch|view|find|grep|glob|stat|info|show|describe|query|lookup|inspect|ls|cat|head|tail)(?:$|[-_.])/i;
const EXEC_RE = /(?:^|[-_.])(?:exec|run|shell|bash|powershell|pwsh|cmd|terminal|process|kill|spawn|command)(?:$|[-_.])/i;
const WRITE_RE = /(?:^|[-_.])(?:write|edit|patch|delete|remove|move|rename|create|mkdir|rmdir|copy|upload|download|save|apply|install|uninstall|append|replace|set|put|touch)(?:$|[-_.])/i;

/** 工具能力分类：与具体工具名解耦，未知工具按 unknown 处理。 */
export function classifyToolCapability(toolName) {
  const raw = String(toolName || "").trim();
  if (!raw) return "unknown";
  const n = raw.replace(/\s+/g, "-").replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`).replace(/--+/g, "-");
  if (EXEC_RE.test(n)) return "exec";
  if (WRITE_RE.test(n)) return "write";
  if (READ_ONLY_RE.test(n)) return "read-only";
  return "unknown";
}

function stripAnsi(s) {
  return String(s).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

function normalizePreserveCase(s) {
  return stripAnsi(String(s))
    .normalize("NFKC")
    .replace(/`/g, "")
    .replace(/\^/g, "")
    .replace(/\r/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeText(s) {
  return normalizePreserveCase(s).toLowerCase();
}

function dequote(s) {
  // 去掉引号/反引号/插入符，用于识别 r"m" -rf、d'e'l 等混淆
  return String(s).replace(/["'`^]/g, "").replace(/\\(?=[a-z])/gi, "");
}

function compact(s) {
  return String(s).replace(/\s+/g, " ");
}

function isProbablyPrintable(s) {
  if (!s) return false;
  let good = 0;
  const sample = s.slice(0, 2000);
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127) || c > 127) good++;
  }
  return good / sample.length >= 0.75;
}

function decodeBase64Variants(token) {
  const out = [];
  let buf;
  try {
    buf = Buffer.from(token, "base64");
  } catch {
    return out;
  }
  if (!buf.length) return out;
  for (const enc of ["utf16le", "utf8"]) {
    try {
      const s = buf.toString(enc).replace(/\0/g, "").trim();
      if (s.length >= 4 && isProbablyPrintable(s)) out.push(s);
    } catch {
      /* ignore */
    }
  }
  return out;
}

function extractEncodedPayloads(text) {
  const found = [];
  const lower = text.toLowerCase();
  // PowerShell -EncodedCommand / -enc / -ec / -e 后跟 base64
  const encRe = /(?:\s|^)-(?:encodedcommand|enc|ec|e)\s+["']?([a-z0-9+/]{16,}={0,2})["']?/gi;
  let m;
  while ((m = encRe.exec(text))) {
    found.push(m[1]);
  }
  // [Convert]::FromBase64String("...")
  const fromB64Re = /frombase64string\s*\(\s*["']([^"']{16,})["']/gi;
  while ((m = fromB64Re.exec(text))) found.push(m[1]);
  if (lower.includes("frombase64string") || /\s-(?:encodedcommand|enc|ec|e)\b/i.test(text)) {
    const candidates = text.match(BASE64_TOKEN_RE) || [];
    for (const c of candidates) if (!found.includes(c)) found.push(c);
  }
  return found;
}

function extractNestedCommands(text) {
  const nested = [];
  const patterns = [
    /\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\n;]{0,160}?(?:-c|-command|-encodedcommand|-enc)\s+(['"])([\s\S]*?)\1/gi,
    /\b(?:cmd(?:\.exe)?)\b[^\n;]{0,160}?(?:\/c|\/k)\s+(['"])([\s\S]*?)\1/gi,
    /\b(?:bash|sh|zsh|dash)\b[^\n;]{0,160}?(?:-c)\s+(['"])([\s\S]*?)\1/gi,
    /\b(?:iex|invoke-expression)\s*\(?\s*(['"])([\s\S]*?)\1/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text))) {
      const inner = m[2];
      if (inner && inner.length >= 2 && inner !== text) nested.push(inner);
    }
  }
  return nested;
}

function collectStrings(value, out, depth = 0) {
  if (depth > 12 || value === null || value === undefined) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") return;
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value)) collectStrings(v, out, depth + 1);
  }
}

function parseDetails(details) {
  let raw = typeof details === "string" ? details : JSON.stringify(details ?? "");
  if (raw === undefined || raw === null) raw = "";
  if (raw.length >= MAX_DETAIL_CHARS) {
    return { texts: [raw], failed: "details.too-long" };
  }
  if (raw.includes("\u0000")) {
    return { texts: [raw], failed: "details.nul" };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { texts: [], failed: null };
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      const strings = [];
      collectStrings(parsed, strings);
      return { texts: strings.length ? strings : [trimmed], failed: null };
    } catch {
      return { texts: [raw], failed: "details.invalid-json" };
    }
  }
  return { texts: [raw], failed: null };
}

const RULES = [
  {
    id: "file.delete",
    re: /\b(?:rm|rmdir|rd|del|erase|remove-item|ri)\b/,
  },
  {
    id: "file.format",
    re: /\b(?:format|mkfs(?:\.[a-z0-9]+)?|diskpart|fdisk|parted|wipefs|shred)\b/,
  },
  {
    id: "system.power",
    re: /\b(?:shutdown|reboot|poweroff|halt|restart-computer|stop-computer)\b|\binit\s+[06]\b/,
  },
  {
    id: "system.config",
    re: /\b(?:reg(?:\.exe)?\s+(?:add|delete|import|load|restore)|set-itemproperty|remove-itemproperty|new-itemproperty|schtasks(?:\.exe)?\s+\/(?:create|delete|change|run)|sc(?:\.exe)?\s+(?:create|delete|config|stop|start)|netsh(?:\.exe)?\s+(?:advfirewall|firewall|interface)|set-mppreference|add-mppreference|bcdedit|systemctl\s+(?:stop|disable|mask|restart)|service\s+\w+\s+(?:stop|restart))\b|\bwmic(?:\.exe)?\b[^\n]*\b(?:call|startup|service)\b/,
  },
  {
    id: "privilege.credential",
    re: /\b(?:runas|takeown|mimikatz|procdump|lsass|vaultcmd|get-storedcredential)\b|\bicacls\b[^\n]*\/(?:grant|reset|setowner)|\bnet(?:\.exe)?\s+(?:user|localgroup)\b|\bcmdkey\b[^\n]*\/list|(?:\.ssh[\\/]|id_rsa|id_ed25519|\.aws[\\/]credentials|\.git-credentials|\.netrc|login data|key4\.db|\.pem\b|\.pfx\b)/,
  },
  {
    id: "network.exec",
    re: /\b(?:curl(?:\.exe)?|wget(?:\.exe)?)\b[^\n]*\|\s*(?:ba)?sh\b|\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|start-bitstransfer|downloadstring|downloadfile)\b[^\n]*\b(?:iex|invoke-expression|sh|bash|powershell|pwsh|cmd)\b|\biex\b[^\n]*(?:downloadstring|downloadfile|webclient|net\.webclient)|\b(?:certutil(?:\.exe)?\s+-urlcache|bitsadmin\b[^\n]*\/transfer|mshta(?:\.exe)?\s+https?|rundll32(?:\.exe)?\s+javascript:)/,
  },
  {
    id: "exfil.upload",
    re: /\b(?:curl|wget|invoke-webrequest|invoke-restmethod|scp|sftp|rclone|ftp|nc|ncat)\b[^\n]*(?:-f\b|--form|-t\b|--upload-file|--data-binary|-d\b|--post-file|\bput\b)|\bupload(?:file)?\b[^\n]*\b(?:file|path|data)\b/,
  },
  {
    id: "exfil.archive",
    re: /\b(?:compress-archive|tar|zip|7z|rar)\b[^\n]*(?:\\users\\|~[\\/]|desktop|documents|appdata|\.ssh|\.aws|passwords|token|credential)/,
  },
  {
    id: "persistence",
    re: /\b(?:currentversion\\run(?:once)?|start menu\\programs\\startup|shell:startup|schtasks\b[^\n]*\/create|register-scheduledtask|new-service)\b|\bsc\b[^\n]*\bcreate\b|\bcopy\b[^\n]*(?:startup|\\start menu\\|\brun\b)/,
  },
  {
    id: "security.bypass",
    re: /\b(?:set-mppreference[^\n]*-disable[a-z]*|add-mppreference[^\n]*-exclusion|disableantispyware|disableantivirus|vssadmin\b[^\n]*\bdelete\b|wevtutil\s+cl|cipher\s+\/w|auditpol\s+\/clear)\b|\bnetsh\b[^\n]*(?:state\s+off|opmode\s+disable)/,
  },
  {
    id: "evasion.exec",
    re: /\b(?:iex|invoke-expression)\b|\bstart-process\b[^\n]*-verb\s+runas\b/,
  },
  {
    id: "git.force",
    re: /\bgit\b[^\n]*\bpush\b[^\n]*(?:--force\b|\s-f\b|--force-with-lease\b)/,
  },
  {
    id: "system.path",
    re: /(?:c:\\windows|windows\\system32|\\program files|\\programdata|\/etc\/|\/usr\/bin|\/boot\/|system32\\)/,
  },
];

/**
 * 分层高危判定。任何异常/未知一律 fail-closed（highRisk=true）。
 * @returns {{highRisk:boolean, ruleIds:string[], reason:string, commandHash:string, capability:string}}
 */
export function classifyApprovalRisk(toolName, details) {
  const capability = classifyToolCapability(toolName);
  const ruleIds = new Set();
  const parsed = parseDetails(details);
  if (parsed.failed) ruleIds.add("fail-closed");

  const queue = parsed.texts.map((t) => ({ text: t, depth: 0 }));
  const seen = new Set();
  const normalizedChunks = [];
  let index = 0;

  while (index < queue.length && index < 200) {
    const { text, depth } = queue[index++];
    const baseText = normalizePreserveCase(text);
    const normalized = baseText.toLowerCase();
    if (!normalized) continue;
    if (normalized.length > MAX_CANON_CHARS) {
      ruleIds.add("fail-closed");
      continue;
    }
    const variants = new Set([compact(normalized), compact(dequote(normalized))]);
    for (const v of variants) {
      if (seen.has(v)) continue;
      seen.add(v);
      normalizedChunks.push(v);
      for (const rule of RULES) {
        if (rule.re.test(v)) ruleIds.add(rule.id);
      }
    }

    if (depth >= MAX_DEPTH) {
      // 超出解码深度仍出现编码/嵌套迹象，按高危 fail-closed
      if (/encodedcommand|frombase64string|(?:powershell|cmd|bash|sh)\b[^\n]*(?:-c|-command|\/c)\s+["']/i.test(normalized)) {
        ruleIds.add("evasion.nested");
      }
      continue;
    }

    const lower = normalized.toLowerCase();
    const hasEncodingHint = /-encodedcommand\b|\s-(?:enc|ec|e)\s|frombase64string/i.test(normalized);
    if (hasEncodingHint) {
      ruleIds.add("evasion.encoded");
      const payloads = extractEncodedPayloads(baseText);
      let decodedAny = false;
      for (const token of payloads) {
        for (const decoded of decodeBase64Variants(token)) {
          decodedAny = true;
          if (decoded.length >= 4) queue.push({ text: decoded, depth: depth + 1 });
        }
      }
      if (!decodedAny && payloads.length === 0) {
        // 出现编码开关却无法提取/解码载荷：无法确认安全
        ruleIds.add("fail-closed");
      }
    } else if (lower.includes("base64")) {
      // 普通脚本里自行解码 base64 也纳入检查，避免绕过（保留 base64 大小写）
      const candidates = baseText.match(BASE64_TOKEN_RE) || [];
      for (const token of candidates.slice(0, 10)) {
        for (const decoded of decodeBase64Variants(token)) {
          if (decoded.length >= 8) queue.push({ text: decoded, depth: depth + 1 });
        }
      }
    }

    for (const nested of extractNestedCommands(baseText)) {
      queue.push({ text: nested, depth: depth + 1 });
    }
  }

  if (capability === "unknown") ruleIds.add("tool.unknown");
  if (capability === "write" || capability === "exec") {
    // 写/执行能力本身不自动等于高危，规则命中才升级；但永不参与会话级放行
  }

  const ids = [...ruleIds].sort();
  const highRisk = ids.length > 0;
  const canonical = normalizedChunks.join("\n");
  const commandHash = crypto.createHash("sha256").update(canonical || String(details || "")).digest("hex");
  return {
    highRisk,
    ruleIds: ids,
    reason: highRisk ? `命中规则: ${ids.join(", ")}` : "未命中高危规则",
    commandHash,
    capability,
  };
}

/** 供旧调用方兼容的布尔接口。 */
export function isHighRiskApproval(toolName, details) {
  try {
    return classifyApprovalRisk(toolName, details).highRisk;
  } catch {
    return true; // 分类器异常时 fail-closed
  }
}

/** 会话级放行只允许只读工具且未命中高危规则。 */
export function isSessionAllowableTool(toolName, highRisk) {
  return !highRisk && classifyToolCapability(toolName) === "read-only";
}

export { MAX_DEPTH, MAX_DETAIL_CHARS, RULES };