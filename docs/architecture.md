# 架构设计

## 1. 目标

让 Android 手机远程接入长期在线 PC 上的 DeepSeek Harness（DSH），在**同一条原生会话**里完成：

- 查看历史并发消息；中途审批工具调用、回答模型提问；
- 拍照/相册图片上传；
- 任务完成、待审批/提问、余额不足时接收主动通知。

PC 端长期开机不睡眠，不开放任何入站端口；不修改 DSH 本体，不要求 DSH 安装插件。

## 2. 组件

```text
Android App (Kotlin + Compose)
        │  HTTPS/WSS 443
        ▼
Relay（单文件 Python asyncio，自建于有公网入口的主机）
        ▲  WSS（PC 仅主动出站）
        │
PC Bridge（Node ESM，`node cli.mjs serve`）
        │  JSON-RPC（stdio 子进程）
        ▼
`dsh --profile sdk` 无头运行时 → ~/.dsh 会话与项目工作区
```

### 2.1 Android App（`源码/app`）

- Kotlin 2.0 + Jetpack Compose，minSdk 26 / targetSdk 35，包名 `com.dshremote.app`。
- 页面：配对页、会话列表、聊天页、额度与用量页、设置。
- 前台服务 `LinkService` 保持 WebSocket 连接；收到审批/提问/完成事件时发通知。
- 设备令牌与 E2E 私钥存 AndroidKeyStore（AES-GCM）；Keystore 异常时拒绝保存，不回退明文。禁用明文 HTTP（`usesCleartextTraffic=false`）。
- 不内置任何服务器地址：中转地址由用户在配对页输入；可保存多台电脑档案并切换，同一电脑（Relay + `channelId`）重新配对时覆盖旧档案。
- 0.4.0 起与 PC 桥做端到端加密（ECDH P-256 + HKDF-SHA256 + AES-256-GCM），应用层只收发密文信封。

### 2.2 PC Bridge（`源码/bridge`）

- Node.js ESM，零第三方运行时依赖；通过 `child_process.spawn` 启动并托管 `dsh --profile sdk`。
- 对下通过 JSON-RPC 驱动原生会话：`initialize`、创建/恢复会话、发送用户消息、接收工具调用与审批/提问事件、提交审批与回答。
- `runtime.mjs` 管理运行时生命周期；`orchestrator.mjs` 维护会话投影、待审批/提问状态、超时自动结算；`store.mjs` 读写 `~/.dsh/storages/workspace.json` 与配对状态；`audit.mjs` 写审批审计日志；`account.mjs`/`usage.mjs` 汇总余额与 Token 用量；`risk.mjs` 对高危命令分层分类；`e2e.mjs` 负责与 App 的端到端加密。
- 会话可见性与桌面端一致：只显示 `workspace.json` 中已登记且未归档的会话；桥新建会话会自动登记到最前。
- 桥不开放监听端口，只作为客户端连接 Relay。

### 2.3 Relay（`源码/relay`）

- 单文件 `relay.py`，Python 3 标准库 asyncio，同端口提供 HTTP API 与 WebSocket。
- 多通道路由模型：一次部署 = 一个主 `bridgeToken` + 多个 `channelId` 通道；每个通道独立保存一台电脑的桥连接、一台已配对设备（服务端只存 `deviceToken` 的 SHA-256）、当前配对码与离线队列。不同通道互不驱逐、请求与队列互相隔离，`deviceToken` 哈希全通道查找所属通道。
- 接口：
  - `GET /api/dsh-relay/v1/health`：只返回 `{"ok": true}`；
  - `GET /api/dsh-relay/v1/status[?channel=<id>]`：需 `bridgeToken`，返回指定通道（默认旧版通道）的桥/设备在线状态与队列长度；
  - `POST /pair`：校验 8 位一次性配对码（在所有通道的活跃配对码中按哈希定位），颁发 `deviceToken` 并返回 `channelId`、`bridgeName`、`bridgePublicKey`；
  - `POST /unpair[?channel=<id>]`（或 `X-DSH-Channel` 头）：需 `bridgeToken`，只吊销指定通道设备并断开其连接；
  - `GET /api/dsh-relay/v1/ws`：WebSocket，首帧按 `role: bridge | bridge-ctl | device` 鉴权；桥与 `bridge-ctl` 携带 `channel`，设备凭 `deviceToken` 自动定位通道。
- 安全：配对按真实 IP + 全局双桶限速，连续失败锁定；WS 单 IP 与全局连接数上限；默认拒绝浏览器 Origin；离线队列不保存消息标题与正文；0.4.0 起只转发与排队 E2E 密文，配对与鉴权时交换双方公钥；非法 `channelId` 拒绝（仅允许 1–64 位字母数字与 `._-`）。
- 反向代理：`DSH_RELAY_TRUSTED_PROXIES`（CIDR 白名单）控制是否采信 `X-Real-IP` / `X-Forwarded-For`，防止直连伪造头绕过限速。
- 部署：Docker Compose + Caddy 模板，或 systemd + Nginx 模板。数据目录保存 `state.json`（`version: 2` 的 `channels` 映射，旧单通道文件启动时自动迁移到默认通道；含 token 哈希、配对码哈希、离线队列）与日志，不保存会话正文。

### 2.4 DSH 无头运行时

- 由 PC 桥按 `dsh --profile sdk` 启动并复用电脑端已登录的 DeepSeek 账号，不需要另配 API key。
- 关闭 DSH 桌面端窗口或托盘不会停止手机遥控：桥由看门狗常驻并托管独立运行时（这是预期设计）。
- 若桌面端主动切换了权限模式（如自动批准/完全访问），运行时沿用桌面端设置，手机端不再弹审批；这意味着**桌面端放宽权限会同步影响手机遥控会话**。

## 3. 通信协议

- 信封：JSON over WebSocket；每条消息含 `type` 与 `requestId`（需要应答时）。
- 设备 → 桥：`listSessions`、`getTranscript`、`sendMessage`、`answerApproval`、`answerQuestion`、`createSession`、`stopTurn`、`renameSession`、`pinSession`、`deleteSession`、`muteSession`、`getUsage`、`getAccount`、`getApprovalAudit`、`getPermissionState`、`setPermissionPreset` 等。
- 桥 → 设备：事件推送（新消息、运行状态、审批/提问、权限变化、会话列表变化、余额不足等）与请求应答。
- 审批：默认 120 秒超时自动拒绝；提问默认 180 秒超时自动取消。高危命令由 `risk.mjs` 分层分类，命中返回 `HIGH_RISK_CONFIRM` 且禁止会话放行；非只读工具不允许「本会话同类允许」。
- 权限：枚举只允许收紧到 `read-only`；`workspace-write` / `danger-full-access` 与未知状态走拒绝或只收紧策略，服务端校验枚举，禁止 App 拼 `/permission` 原始文本。
- E2E：外层 `{type:"enc", id, box}`，`box = nonce(12) || ciphertext || tag(16)`；密钥由 ECDH P-256 + HKDF-SHA256 派生。

## 4. 配对与凭据

1. 电脑执行 `node cli.mjs pair --ttl 300`，桥生成 8 位一次性配对码并注册到 Relay。
2. 手机输入 Relay 地址、配对码与设备名；Relay 校验后颁 `deviceToken`，桥持久化设备记录。
3. 手机用 AndroidKeyStore 加密保存 `deviceToken`；Relay 只存其 SHA-256；桥使用 `bridgeToken` 鉴权。
4. 丢失手机时在电脑执行 `node cli.mjs unpair` 吊销设备。

## 5. 安全边界

- 仅 HTTPS/WSS；App 禁用明文流量；PC 无入站端口；0.4.0+ 再叠加 App↔PC 端到端加密，Relay 只承载密文。
- 工具调用默认逐次人工确认；高危命令分层识别异常时 fail-closed；审批与高危提示写审计日志（`~/.dsh-mobile/audit.jsonl`，仅当前用户可读写）。
- App 不读取或保存 DeepSeek 平台账号密码；余额查询由桥在电脑端完成，平台 token 只在桥进程内存中使用，不返回手机。
- 详见 [SECURITY.md](../SECURITY.md) 与 [安全与性能审计](security-audit.md)。