# Changelog

本项目的显著变更记录于此，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [0.4.0] - 2026-12-18

### Security

- 新增高危命令分层识别 `risk.mjs`：只读白名单、NFKC/注释/引号归一化、`-EncodedCommand`/`powershell -c`/`cmd /c`/`bash -c` 等最多 3 层解码递归、文件破坏/系统配置/提权凭证/网络执行/外泄/持久化规则族；高危命中禁止会话级放行，解析异常 fail-closed，审计记录规则 ID 与命令 SHA-256。
- 新增权限协议方法，权限折叠为 `read-only` / `workspace-write` / `danger-full-access` / 未知；App 权限面板只允许收紧，`workspace-write` / `danger-full-access` 远程不可开启，未知状态先收紧到只读。
- 新增端到端加密：App 与 PC 桥使用 ECDH P-256 + HKDF-SHA256 + AES-256-GCM；Relay 仅转发与排队密文，新增 `bridgePublicKey`/`devicePublicKey` 配对与轮换；旧版无公钥兼容路径保留并记录限制。
- Android App 将 E2E 私钥经 `TokenVault` 加密存储，配对前自动生成身份；传输层 `auth.ok` 更新对端公钥，`enc` 帧自动解密。
- CI 新增隐私与密钥扫描；发布签名密钥与 `签名/` 目录继续被 `.gitignore` 排除。

### Added

- Android：权限面板（展示当前权限、确认收紧、运行中禁用、未知状态提示）、多电脑档案（保存/切换/移除已绑定电脑）、自适应布局（窄屏/宽屏/横屏、顶栏省略、底部输入栏窄屏拆行、宽屏限宽居中）。
- PC Bridge：高危命令分类器、`getSessionPermissions` / `setPermissionPreset` 受控权限接口、E2E 身份持久化与传输层加解密。
- Relay 0.4.0：公钥校验、密文信封、离线密文队列、桥名下发。
- 发布工程：`signingConfigs.release` 读取 `DSH_RELEASE_*` 环境变量（缺失即失败）、`assembleRelease` 正式签名 APK、`.github/workflows/release.yml` 按 `v*` 标签自动构建并上传 Release、README CI 徽章与下载校验值。
- 测试：`risk.test.mjs`（34 项）、`permission.test.mjs`、`e2e.test.mjs`；Relay 审计新增 P9-3 E2E 用例；CI 补齐桥全量测试、Android debug 构建与隐私扫描。

### Changed

- App `versionCode 6` / `versionName 0.4.0`；bridge 与 relay 版本升至 `0.4.0`。
- 多电脑支持范围为“一台手机保存多台电脑档案并切换”，Relay 仍为单桥单设备通道。
- 文档更新：README、路线图、变更记录，补充 E2E、权限收紧、发布签名与已知限制。

## [0.3.0] - 2026-12-18

### Security

- 配对码升级为 8 位一次性码，Relay 将 TTL 限制在 30–300 秒；失败限速改为真实 IP + 全局双桶，连续失败锁定。
- App `TokenVault` 加密失败不再回退明文 `p:` 格式；`Prefs.save` 返回结果；通知通道与构建器使用 `VISIBILITY_PRIVATE`。
- 审批会话级放行仅允许只读工具；写文件/执行命令/高危操作仍需逐次确认并返回明确错误码。
- 高危审批卡增加警告并禁止会话放行；新增审批审计日志与 App 内最近 50 条查看入口。
- Relay `/health` 只返回 `{"ok": true}`，详细状态移至需 `bridgeToken` 的 `/status`；离线队列不再保存标题与正文；增加 Origin 校验与连接数上限。
- 新增 `DSH_RELAY_TRUSTED_PROXIES`，仅在受信任代理后可采信 `X-Real-IP`/`X-Forwarded-For`，修复反代链路按 IP 限速退化。
- `store.mjs` 对 `workspace.json` 的读改写增加跨进程 `O_EXCL` 文件锁。

### Added

- Android App：额度与用量页（DeepSeek 余额、Token 用量统计、审批审计日志）、停止当前轮次、多工作区、会话搜索/重命名/置顶/静音/删除、多图上传与草稿恢复、免打扰与按会话静音、余额不足提醒。
- PC Bridge：Windows 一键安装脚本、看门狗、`account.mjs`/`usage.mjs`/`audit.mjs`、`getApprovalAudit`、`security.test.mjs`。
- Relay：Docker Compose + Caddy 部署模板、systemd/Nginx 模板、Caddyfile、`.env.example`、本地安全与性能压测脚本 `audit_relay.py`。
- 文档：架构设计、使用说明、连接方式备选指南、安全与性能审计、路线图。

### Changed

- 应用显示名改为「掌中DSH」；状态文案「电脑端在线」改为「电脑桥在线」，明确关闭 DSH 桌面端不影响桥与无头运行时。
- 连接方式文档要求 HTTPS/WSS（App 已禁用明文流量）。
- 隐私清理：APK 与仓库不包含真实域名、服务器 IP、用户名路径或 token。

## [0.2.2] - 2026-12-18

### Changed

- 状态条与通知文案改为「电脑桥在线/离线」，修正关闭桌面端后仍显示在线的误导。

## [0.2.1] - 2026-12-18

### Added

- 应用定位为不商业化、自托管开源工具；App 不内置任何服务器地址，首次配对由用户填写自己的 Relay 地址。
- 说明无需给 DSH 安装插件：PC 桥直接托管 `dsh --profile sdk`。

### Removed

- 移除内置开发期服务器地址的旧 APK。

## [0.2.0] - 2026-12-18

### Added

- 额度与用量页；停止当前轮次；会话管理（搜索/重命名/置顶/静音/删除）；多工作区；锁屏确认审批；多图上传与草稿；免打扰；余额不足提醒。

## [0.1.0] - 2026-12-18

### Added

- 首个可用版本：Android App + PC Bridge + 自建 Relay，支持同一条会话历史、审批、提问回答、图片上传、主动通知。