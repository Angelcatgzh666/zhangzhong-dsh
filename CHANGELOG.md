# Changelog

本项目的显著变更记录于此，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [0.6.3] - 2026-12-20

### Fixed

- PC 桥首次连接 Relay 超时后不再卡死：Node 内置 WebSocket 在 `CONNECTING` 阶段调用 `close()` 后可能不触发 `close` 事件，旧逻辑只在 `close` 事件里调度重连，导致桥进程虽在运行却永久离线（此时双击桌面“连接助手”也会因看门狗认为桥进程仍存活而不重启）。现于连接 Promise 失败时统一兜底调度自动重连，并忽略已被替换的旧 WebSocket 迟到事件，避免打断恢复后的新连接。
- 新增 `reconnect.test.mjs` 回归测试覆盖“连接超时且无 close 事件仍自动重连、旧连接事件不影响新连接”。

### Changed

- 客户端包版本升至 `0.6.3`：App `versionCode 13` / `versionName 0.6.3`（代码与 0.6.2 一致）、PC bridge `0.6.3`；Relay 保持 `0.6.0`（多通道协议无变化）。

## [0.6.2] - 2026-12-19

### Added

- Android 配对页实时扫码：点击“扫描电脑上的二维码”后在应用内打开后置摄像头实时预览，将二维码放入取景框即可自动识别并填入 Relay 地址与 8 位配对码，不再需要调用系统相机拍照定格；底部提供手电筒开关与取消扫描。
- 实时扫码使用 CameraX（预览 + 图像分析）与 ML Kit 二维码识别（模型随包内置、仅本机处理），首次使用时申请相机权限；仍保留“从相册选择二维码”和手动填写作为备用方式。

### Changed

- 仅客户端包版本升至 `0.6.2`：App `versionCode 12` / `versionName 0.6.2`、PC bridge `0.6.2`（桥逻辑无变化，仅版本对齐）；Relay 保持 `0.6.0`（多通道协议无变化）。

## [0.6.1] - 2026-12-19

### Fixed

- Windows 安装器升级覆盖旧安装时的目录嵌套问题：此前对已存在的 `src` 目录执行 `Copy-Item -Recurse` 会把新版文件复制到 `src\src`，导致根目录 `src` 仍是旧版代码（表现为升级后仍不携带 `channelId`、手机看到“旧版默认”）。现改为逐文件递归合并覆盖，并自动清理旧版误生成的嵌套目录。
- CI 与发布流程新增“覆盖升级”冒烟断言：在已有安装上二次安装后校验根目录 `src\config.mjs` 已更新含 `channelId`，且不存在 `src\src`。

### Changed

- 仅客户端包版本升至 `0.6.1`：App `versionCode 11` / `versionName 0.6.1`、PC bridge `0.6.1`；Relay 保持 `0.6.0`（多通道协议无变化）。

## [0.6.0] - 2026-12-19

### Added

- Relay 多通道隔离：`state.json` 升级为按 `channelId` 分区的多通道结构（每通道独立保存桥/设备绑定、配对码与离线队列），桥与 `bridge-ctl` 鉴权帧携带 `channel`；不同通道的桥/设备可同时在线、互不驱逐，请求、离线队列、`/status` 与 `/unpair` 均按通道隔离。旧版单通道 `state.json` 自动迁移到默认通道（空 channelId），已配对手机无需重新配对。
- PC 桥与安装器：`config.json` 新增 `channelId`；新装自动生成 `pc-xxxxxxxxxxxx`，升级保留原值（旧配置无该字段时保持默认通道）；桥、配对控制连接与 `/unpair` 全部携带本机通道；配对助手下发的 `bridgeName` 使用电脑主机名，配对后手机档案能直接显示是哪台电脑。
- Android 多电脑档案完善：配对响应保存 `channelId`；同一电脑（同 Relay + 同通道）重新配对时覆盖旧档案而不是新增重复项；新增电脑配对完成后自动断开旧连接并重连到新电脑；设置页中非当前电脑也可直接移除。
- 测试：Relay 审计新增双通道配对、请求隔离、状态隔离、队列隔离、按通道解绑、非法通道拒绝与旧状态迁移用例；桥新增 `channel.test.mjs` 与配对助手通道字段断言。

### Changed

- App `versionCode 10` / `versionName 0.6.0`；bridge 与 relay 版本升至 `0.6.0`。
- 多电脑从“仅保存档案并切换、同一时间单台在线”升级为“两台电脑可同时在线、手机端随时切换当前电脑”。

## [0.5.4] - 2026-12-19

### Changed

- 合并桌面入口：`ZhongDsh Pair Helper` 快捷方式现在会先启动本机桥（看门狗，已运行则单实例跳过）再打开配对助手，桌面不再需要额外的“启动掌中DSH桥”快捷方式；在哪台电脑双击该快捷方式，哪台电脑就接管手机连接，另一台自动退出。安装器会顺带清理旧的多余快捷方式。

## [0.5.3] - 2026-12-19

### Fixed

- PC 桥新增同通道冲突防护：收到 Relay 的 `close 4002`（被另一台桥替换）后停止自动重连并以退出码 `42` 退出；看门狗识别退出码 `42` 后不再重启，避免两台电脑复制同一份 `bridgeToken` 时形成 1–2 秒一次的互踢重连风暴。两台电脑要同时在线仍需分别配置不同的 Relay 通道与 `bridgeToken`。

## [0.5.2] - 2026-12-18

### Fixed

- 修复二维码配对 HTTP 404：PC 配对助手二维码里放的是完整 WebSocket 地址（`wss://<域名>/api/dsh-relay/v1/ws`），手机端直接把它拼成 `/pair` 请求，实际请求成了 `/api/dsh-relay/v1/ws/pair`。Android 端新增 `Prefs.normalizeHttpBase`，统一把 `wss://`/`ws://` 转为 `https://`/`http://` 并去掉末尾 `/ws`，在扫码填入、手动输入、配对请求、保存档案和读取旧档案时全部归一；PC 配对助手新增 `pairBase` 字段并在二维码里编码 HTTP 基础地址，防止新版本继续生成旧格式二维码。
- App `versionCode 9` / `versionName 0.5.2`；bridge 与 relay 版本升至 `0.5.2`。

## [0.5.1] - 2026-12-18

### Added

- Android 配对页新增“从相册选择二维码”按钮：可通过系统相册/文件选择器导入二维码照片或电脑配对页截图，本地使用 ZXing 识别并自动填入中转地址与 8 位配对码；无需新增存储或相册权限。二维码解码同时兼容 ColorOS 等厂商相册 URI、EXIF 旋转和多档分辨率重试。

### Fixed

- Windows 安装器改用无 BOM 的 UTF-8 写入 `config.json`。此前在 Windows PowerShell 5.1 下 `Set-Content -Encoding UTF8` 会带 BOM，Node 端 `JSON.parse` 读取失败后表现为 `relayUrl` 为空、`doctor` 的配置检查不通过、桥日志不显示中转地址。
- App `versionCode 8` / `versionName 0.5.1`；bridge 与 relay 版本升至 `0.5.1`。

## [0.5.0] - 2026-12-18

### Added

- PC 免依赖发布包：`build-pc-release.ps1` 生成 `zhangzhong-dsh-pc-<version>-win-x64.zip`，内置便携 `runtime/node.exe`、桥、看门狗、配对助手与离线引导页；目标电脑无需安装 Node.js / Python / VC 运行库，无需管理员权限。
- PC 安装器支持自定义 DSH 安装目录（写入 `config.json` 的 `dshInstallDir`）、静默 smoke 参数（`-InstallDir` / `-ConfigDir` / `-NoStartup` / `-NoStart` / `-NoBrowser` / `-NoShortcut` / `-SkipDshCheck`），使用 `wscript` 隐藏启动看门狗和配对助手，并创建桌面 “ZhongDsh Pair Helper” 快捷方式。
- 新增 `cli.mjs doctor [--json]` 环境自检与 `cli.mjs pair-ui` 一键配对助手：仅监听 `127.0.0.1` 随机端口、随机访问令牌、30 分钟空闲自动退出；本地页面展示运行时/配置/DSH/登录检查、8 位配对码、倒计时、二维码与配对状态。
- Android 配对页新增“扫描电脑上的二维码”：系统相机拍照后使用 ZXing 本地解码 `dshremote://pair?relay=...&code=...`，自动填入 Relay 地址与配对码；不新增相机权限。
- CI 新增 Windows PC 打包与临时目录安装 smoke；Release 工作流新增 `windows-pc-release` 作业，将 PC zip 与 `.sha256` 上传到同一 Release。
- 桥测试新增 `pair-ui.test.mjs`（本地页面/二维码脚本/鉴权/配对码/配对完成流程）。

### Changed

- `paths.mjs` 支持在未设置 `DSH_INSTALL_DIR` 时读取 `~/.dsh-mobile/config.json` 的 `dshInstallDir`，兼容自定义 DSH 安装目录。
- README、使用说明与安全策略补充 PC 免依赖安装、配对助手与扫码配对流程；明确开源版不内置公共中转。
- App `versionCode 7` / `versionName 0.5.0`；bridge 与 relay 版本升至 `0.5.0`。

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