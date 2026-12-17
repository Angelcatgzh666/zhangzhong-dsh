# 安全与性能审计（v0.3.0）

审计日期：2026-12-18。范围：Android App 0.3.0、PC Bridge 0.3.0、Relay 0.3.0（源码与本地自动化压测）。本报告只列有复现依据的结论；未进行第三方渗透测试。

## 1. 自动化结果

| 项目 | 结果 | 依据 |
|---|---|---|
| Relay 本地安全/性能压测 | 14 / 14 通过 | `python 源码/relay/audit_relay.py` |
| PC 桥单元与安全回归 | 17 / 17 通过 | `node --test 源码/bridge/test/*.test.mjs` |
| APK 隐私扫描 | CLEAN | 无真实域名、服务器 IP、用户名路径、token、设备序列号；仅第三方库噪声字符串 |
| 传输 | 仅 HTTPS/WSS | App `usesCleartextTraffic=false`；Relay 默认只监听回环，由反代终止 TLS |

Relay 性能基线（本机临时端口，10 并发 × 100 次 `/health`）：约 700 req/s、0 错误、p95 约 24ms；WebSocket ping p50 约 0.3ms；Relay 工作集约 27MB。

## 2. 已修复

- **App Token 明文回退（低）**：`TokenVault` 加密失败时不再回退 `p:` 明文；旧格式启动迁移失败即弃用并提示重新配对。
- **会话级审批范围过宽（中）**：`answerApproval` 仅允许只读工具使用 `allowed-session`；写入/执行类返回 `POLICY_DENIED`，高危返回 `HIGH_RISK_CONFIRM`。
- **高危命令提示**：审批卡显示高危警告并禁止会话放行；审批进入审计日志（`~/.dsh-mobile/audit.jsonl`）。
- **配对码强度与跨进程竞态**：8 位一次性配对码、300 秒 TTL（Relay clamp 30–300 秒）；`store.mjs` 对 `workspace.json` 的读改写加跨进程 `O_EXCL` 文件锁（2 秒超时、10 秒陈旧锁清理）。
- **Relay 信息泄露**：`/health` 只返回 `{"ok": true}`；详细状态移到需 `bridgeToken` 的 `/status`；离线队列不保存消息标题与正文。
- **反向代理按 IP 限速退化（中）**：新增 `DSH_RELAY_TRUSTED_PROXIES`（默认仅信任回环）；只有对端在受信任代理列表中时才采信 `X-Real-IP`（优先）或从右向左取 `X-Forwarded-For` 最近一跳，直连伪造头被忽略。`audit_relay.py` 的 trusted/untrusted/loopback/spoof 四组断言覆盖。
- **生产 Relay 旧版本（高，部署项）**：生产曾运行未包含上述修复的 0.1.0；已升级到 0.3.0 并复核：`/health` 仅返回 `{"ok": true}`，无 token 访问 `/status` 返回 401，桥自动重连成功。升级前保留旧文件备份用于回滚。

## 3. 残余风险与后续项

| 项 | 级别 | 说明 | 计划 |
|---|---|---|---|
| 高危命令识别为启发式规则 | 中 | 仅靠正则/关键字，可能被 `-EncodedCommand`、`cmd /c`、`iex`、多层引号/注释等绕过 | P10-4：归一化 + 编码递归解码 + 规则族 + 确认词 + 绕过样本单测，解析失败 fail-closed |
| 权限模式依赖桌面端 | 中 | App 只能沿用桌面设置，尚无受控的收紧/放宽接口 | P10-5：只读展示 + 只收紧；放宽需锁屏+确认词+仅当前会话；完全权限默认仅桌面端可开 |
| 多分辨率未系统化验证 | 中 | 气泡固定 `widthIn(max=340.dp)`，未做 `WindowSizeClass`/双栏/字体缩放/横竖屏回归 | P10-6：响应式布局 + `wm size/density` 多档回归 |
| 传输无端到端加密 | 中 | Relay 终止 TLS，运维者可见传输层内容 | 长期项：端到端密钥协商（P9-3） |
| 单设备模型 | 低 | 同一部署仅允许一台已配对设备 | 长期项：多设备（P9-4） |
| 审计与本地文件保护 | 低 | 审计日志仅当前用户可读写，但未做完整性链/防篡改 | 长期项：哈希链或系统日志转发 |
| 构建为 debug 签名 | 低 | 默认产物仅适合个人测试 | 发布前使用 release 签名并复核隐私扫描 |

## 4. 结论

0.3.0 已关闭本地代码与已部署 Relay 中的已知高危/中危项；仍不建议在未加固桌面端权限模式的前提下把 Relay 暴露给不受信任公网。上述残余项已列入 [roadmap.md](roadmap.md)。