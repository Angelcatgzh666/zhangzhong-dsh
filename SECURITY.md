# 安全策略

## 报告漏洞

请不要在公开 Issue 中披露安全问题、利用细节、真实域名、服务器 IP、token 或会话内容。

- 优先使用 GitHub 仓库的 **Security → Report a vulnerability**（Private vulnerability advisory）私密提交；如仓库尚未启用私密报告，请通过仓库所有者的 GitHub 主页联系方式私下联系。
- 报告尽量包含：受影响版本/组件（App / PC Bridge / Relay）、最小复现步骤、预期行为与实际行为、影响评估。不要附带真实凭据或生产环境数据，必要时用测试 token 与脱敏日志。
- 收到报告后会尽快确认并评估；修复发布前请保持私密，不要在公开渠道讨论未修复漏洞。

## 支持范围

当前维护版本为 `0.6.0`（App versionCode 10、bridge、relay 0.6.0）。更早版本不再接收安全修复，请升级到最新版本。（注：0.4.0 的 E2E 公钥协商与高危命令分层实现已通过本地单测/审计，但尚未经过第三方完整安全审计。）

## 安全模型摘要

- **传输**：App 与 Relay、PC 桥与 Relay 均使用 HTTPS/WSS；PC 不开放入站端口。v0.4.0 起 App 与 PC 桥在 TLS 之上再做端到端加密（ECDH P-256 + HKDF-SHA256 + AES-256-GCM），Relay 只转发与排队密文；旧版无公钥兼容路径存在时由 TLS 保护，建议三端同步升级到 0.4.0+。
- **身份**：Relay 侧 `bridgeToken` 用于桥鉴权（同一部署下各通道共用主令牌），`channelId` 用于隔离每台电脑的状态与路由；`deviceToken` 只在服务端保存 SHA-256，且全通道唯一；App 侧设备令牌与 E2E 私钥存 AndroidKeyStore（AES-GCM），Keystore 失败时拒绝保存而不回退明文。
- **配对**：8 位一次性配对码，默认 300 秒有效（由 relay clamp 到 30–300 秒）；按真实客户端 IP 与全局双桶限速，连续失败会锁定；配对交换设备/桥 E2E 公钥。
- **审批**：默认逐次确认；超时自动拒绝；「本会话同类只读允许」仅对只读类工具开放；高危命令由 `risk.mjs` 分层识别（归一化与编码递归、规则族、解析异常 fail-closed），高危操作单独提示、禁止会话放行并审计规则 ID 与命令 SHA-256。
- **权限**：手机端权限面板只收紧不放宽，可收紧到 `read-only`；`workspace-write` / `danger-full-access` 不开放给远程，未知状态只允许先收紧到 `read-only`。
- **通知**：通知栏默认隐藏回复正文；Relay 离线队列不保存消息标题与正文；E2E 启用后队列只保存密文。
- **本地文件**：桥配置、设备列表与审计日志限制为当前用户可读写；写入 `workspace.json` 使用跨进程文件锁。
- **配对助手与扫码**：`pair-ui` 只绑定 `127.0.0.1` 随机端口，页面与 API 需要 URL 中的随机访问令牌（API 通过 `X-Pair-Token` 校验），30 分钟无操作自动退出；不会上传配置或配对码。手机扫码使用系统相机拍照后在本地用 ZXing 解码，只接受 `dshremote://pair` 且 `https/wss` 地址与 8 位数字配对码，不新增相机权限。PC 发布包不内置任何公共中转地址、域名或 bridgeToken，便携 Node 运行时随包分发（MIT）。

## 已知残余风险（截至 0.6.0）

- 高危命令分层识别仍是基于规则与归一化的启发式分类，无法保证覆盖所有未知混淆或新工具链；解析异常按 fail-closed 处理，但默认每次人工确认仍是最后一道防线。
- 手机端权限只收紧不放宽：`workspace-write` / `danger-full-access` 仍需在桌面端切换；若桌面端手动切到 auto/完全访问，手机端会沿用桌面设置。
- E2E 需要 App / PC 桥 / Relay 三端均为 0.4.0+；与旧版 Relay 配对时保留无公钥兼容路径（仅 TLS），旧 Relay 的消息队列/元数据仍可被 Relay 运维者看到。
- 多电脑同时在线依赖每台电脑独立的 `channelId`（新装自动生成）；若两台电脑复制同一份配置导致 `channelId` 相同，仍会触发单通道互踢防护并退出其中一台，需要给其中一台改独立 `channelId` 后重新配对。手机端同一时间只连接并展示当前选中的一台电脑，历史通知队列按所选通道各自保存。
- FCM/厂商推送、局域网直连、P2P 打洞尚未实现；扫码配对为拍摄二维码照片后本地解码，不是实时取景；自适应布局尚未在全部真机分辨率与字体缩放下逐一截图回归。
- PC 免依赖发布包面向 Windows 10/11 x64；仍需用户已安装并登录 DeepSeek Harness，并自备可达 Relay 或组网方案；未签名 zip 可能触发 SmartScreen 提示。
- 正式签名 APK 的密钥由维护者离线保存；如密钥泄露请立即更换并在 Release 说明中公告。

基线审计记录见 [docs/security-audit.md](docs/security-audit.md)，最新路线图与残余风险见 [docs/roadmap.md](docs/roadmap.md)。