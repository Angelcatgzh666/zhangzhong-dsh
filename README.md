# 掌中DSH（DSH Mobile）

[![CI](https://github.com/Angelcatgzh666/zhangzhong-dsh/actions/workflows/ci.yml/badge.svg)](https://github.com/Angelcatgzh666/zhangzhong-dsh/actions/workflows/ci.yml)

把 Android 手机变成长期在线电脑上 **DeepSeek Harness（DSH）** 的远程控制端：离开电脑后，仍然可以在同一条会话里续聊、审批工具调用、回答模型提问、拍照上传图片，并接收完成通知。

> 不修改 DSH 本体，不需要给 DSH 安装插件；PC 桥直接托管 `dsh --profile sdk` 无头运行时，通过 JSON-RPC 驱动原生会话。
>
> 本项目不商业化、不内置任何服务器地址，完全自托管，MIT 开源。

## 下载安装

- 直接下载：前往 [GitHub Releases](https://github.com/Angelcatgzh666/zhangzhong-dsh/releases) 获取对应资产：
  - Android 手机端：`dsh-remote-<version>-release.apk`（v0.4.0 起为正式签名 Release 构建，Android 8.0+；首次安装需允许“安装未知应用”）。
  - Windows 电脑端：`zhangzhong-dsh-pc-<version>-win-x64.zip`（内置便携 Node 运行时，无需安装 Node.js / Python / VC 运行库，不需要管理员权限）。
- 校验：每个 Release 资产旁均提供 `.sha256` 文件，下载后可用 `certutil -hashfile <文件> SHA256` 核对。
- 源码构建：见下方“构建 Android App”和“构建 PC 发布包”；仓库不把 APK/PC zip 提交进 Git 历史，发行包通过 Releases 分发。

## 功能

- **同一条历史会话**：列表与桌面端工作区一致，点进会话看到完整历史并继续对话；手机端新建的会话也会出现在桌面端。
- **中途审批**：工具调用触发审批时，手机端弹出审批卡，可选择「允许一次」「本会话同类只读允许」或「拒绝」；高危操作有单独提示，超时自动拒绝。
- **回答模型提问**：支持选项与自由文本回答，回答写回原会话。
- **图片上传**：聊天输入框支持拍照和相册多选（最多 4 张），自动压缩后由模型读取。
- **扫码配对与离线指引**：PC 安装包内置配对助手本地页面，显示环境自检、8 位配对码与二维码；手机配对页可打开应用内实时摄像头，对准电脑屏幕二维码自动识别并填入 Relay 地址与配对码（无需拍照），也可从相册选二维码截图或手动填写。
- **主动通知**：任务完成、待审批、待回答、余额不足时推送通知；通知栏默认隐藏正文，支持免打扰和按会话静音。
- **会话与工作区管理**：搜索、重命名、置顶、静音、删除、多工作区筛选、停止当前轮次。
- **额度与用量**：展示 DeepSeek 账户余额/累计消费、本机日志聚合的 Token 用量（今日/7 天/30 天/全部、按会话/按模型），以及审批审计日志。
- **高危命令分层识别**：只读白名单 / 归一化与编码解码递归 / 规则族 / 审计与确认四层；高危操作禁止会话级放行，默认逐次人工确认（锁屏设备需通过锁屏确认），审计记录规则 ID 与命令 SHA-256。
- **权限模式面板（只收紧）**：聊天页显示当前权限并可从手机端收紧到只读；`workspace-write` / `danger-full-access` 不放宽，未知状态仅允许先收紧到只读。
- **端到端加密**：v0.4.0 起 App 与 PC 桥使用 ECDH P-256 + HKDF-SHA256 + AES-256-GCM；Relay 只转发密文，离线队列只保存密文。
- **多电脑同时在线**：每台电脑配置独立 `channelId`，多台电脑可同时在线互不驱逐；一台手机可保存多台电脑（最多 8 台）的配对档案并随时切换，重新配对同一台电脑会覆盖旧档案。
- **自适应屏幕**：使用 `BoxWithConstraints` 适配窄屏/宽屏/横屏，窄屏输入栏自动拆行，宽屏限制内容宽度并居中。
- **安全默认值**：8 位一次性配对码、设备令牌存 AndroidKeyStore（AES-GCM）、传输仅 HTTPS/WSS、Token 失败不回退明文、锁屏确认后才允许敏感操作。

## 架构

```text
┌─────────────────┐   HTTPS / WSS 443   ┌──────────────────┐   WSS（仅出站）   ┌────────────────────┐
│  Android App    │ ──────────────────▶ │  Relay（自建 VPS）│ ◀─────────────── │  PC Bridge         │
│  掌中DSH        │                     │  relay.py         │                  │  cli.mjs serve     │
└─────────────────┘                     └──────────────────┘                  └─────────┬──────────┘
                                                                                        │ JSON-RPC
                                                                                        ▼
                                                                              ┌────────────────────┐
                                                                              │ dsh --profile sdk  │
                                                                              │ 无头运行时（PC）   │
                                                                              └────────────────────┘
```

- **PC 不开放任何入站端口**：桥只主动向 Relay 建立出站 WSS 连接。
- **Relay 是单文件、零第三方的 Python asyncio 服务**，健康检查 `GET /api/dsh-relay/v1/health` 只返回 `{"ok": true}`，详细状态在需 `bridgeToken` 的 `/status`。
- **App 不要求 DSH 插件**，也不需要手机安装 DSH 本体。

## 快速开始

### 1. 准备环境

| 组件 | 要求 |
|---|---|
| Android | 8.0+（minSdk 26），targetSdk 35 |
| PC | Windows 10/11 x64，已安装并登录 DeepSeek Harness（DSH） |
| PC 运行时 | 发布包内置便携 Node 运行时，用户无需安装；从源码运行需要 Node.js 20+（桥零第三方依赖） |
| Relay（跨网需要） | 任意有公网 IP 的 Linux VPS + 域名；也可以改用 Tailscale 等隧道 |

### 2. 部署 Relay

```bash
cd 源码/relay
cp .env.example .env
# 编辑 .env：RELAY_DOMAIN=你的域名，DSH_RELAY_BRIDGE_TOKEN=随机长 token（openssl rand -hex 32）
docker compose up -d
curl https://<你的域名>/api/dsh-relay/v1/health
# 期望：{"ok": true}
```

没有 Docker 时，可以直接运行 `python3 relay.py --host 127.0.0.1 --port 8100 --data-dir /var/lib/dsh-relay`，再用 Nginx 反代（模板见 `源码/relay/nginx-dsh-relay.conf`）。反向代理链路请配置 `DSH_RELAY_TRUSTED_PROXIES`，只让受信任代理的 `X-Real-IP` / `X-Forwarded-For` 生效。

其他连接方式见 [docs/connections.md](docs/connections.md)。

### 3. 安装 PC 桥并配对

**推荐：使用 PC 发布包（下一个 Release 起提供，或按下方“构建 PC 发布包”本地生成）**

1. 解压 `zhangzhong-dsh-pc-<version>-win-x64.zip`，双击根目录 `install.cmd`。
2. 安装器确认 DeepSeek Harness 目录后，填入你的自建 Relay 地址和 `bridgeToken`；无需管理员权限、无需预装 Node.js。
3. 安装完成后自动打开「掌中DSH 上手指引」本地页面：检查环境 → 生成 8 位配对码与二维码。
4. 打开手机 App 配对页，点「扫描电脑上的二维码」，将摄像头对准电脑屏幕上的二维码，识别后会自动填入 Relay 地址与配对码并连接（首次使用会申请相机权限，不需要按快门拍照）；也可以从相册选择二维码截图或手动填写。
5. 之后可随时双击桌面 “ZhongDsh Pair Helper”：会同时启动本机桥并打开配对助手，不需要额外的启动桥快捷方式。新装电脑会自动生成独立的 `channelId`，两台电脑可以同时在线；在第二台电脑上双击配对助手，用手机 App 扫码/输入配对码即可在手机里新增并切换到第二台电脑，之后在 App「设置 → 已绑定电脑」里随时切换（切换时 App 自动断开旧连接并重连到所选电脑）。

**从源码安装（开发/自定义环境）**

在仓库根目录执行（PowerShell）：

```powershell
powershell -ExecutionPolicy Bypass -File 源码\bridge\install\install-windows.ps1 `
  -RelayUrl "https://<你的域名>/api/dsh-relay/v1" `
  -BridgeToken "<与 Relay 相同的 bridgeToken>"
```

安装脚本会把桥复制到 `%LOCALAPPDATA%\zhongdsh-bridge`、写入当前用户配置，并注册看门狗。生成一次性配对码：

```powershell
cd 源码\bridge
node cli.mjs pair --ttl 300
# 或打开本地配对助手页面（含二维码与环境自检）：
node cli.mjs pair-ui
# 仅输出环境检查 JSON：
node cli.mjs doctor --json
```

### 4. 构建 Android App

用 Android Studio 打开 `源码/app`，或命令行构建：

```powershell
cd 源码\app
.\gradlew.bat assembleDebug
# 产物：app\build\outputs\apk\debug\app-debug.apk

# 正式签名的 Release 构建（需要先准备自己的 keystore）
$env:DSH_RELEASE_KEYSTORE = "C:\path\to\release.jks"
$env:DSH_RELEASE_KEYSTORE_PASSWORD = "<keystore 密码>"
$env:DSH_RELEASE_KEY_ALIAS = "<alias>"
$env:DSH_RELEASE_KEY_PASSWORD = "<key 密码>"
.\gradlew.bat assembleRelease
# 产物：app\build\outputs\apk\release\app-release.apk
```

需要 JDK 17+ 与 Android SDK 35。仓库不把构建产物提交进 Git 历史，预构建 APK 通过 GitHub Releases 发布；release 签名文件、密码和本地 `签名/` 目录已被 `.gitignore` 排除，请不要提交。推 `v*` 标签会触发 `.github/workflows/release.yml`，从仓库 Secrets 读取 `RELEASE_KEYSTORE_BASE64`、`RELEASE_KEYSTORE_PASSWORD`、`RELEASE_KEY_ALIAS`、`RELEASE_KEY_PASSWORD` 自动构建并上传 Release；同一工作流还会构建 PC 免依赖发布包并上传到同一 Release。

### 4.1 构建 PC 发布包

需要一个 `node.exe`（Node.js 20+，Windows x64）作为被内置的便携运行时；构建出的 zip 用户端不再需要安装 Node：

```powershell
powershell -ExecutionPolicy Bypass -File 源码\bridge\install\build-pc-release.ps1 `
  -Version "0.6.3" `
  -NodeExe "C:\path\to\node.exe"
# 产物：安装包\zhangzhong-dsh-pc-0.6.3-win-x64.zip 与 .sha256
```

发布包内包含桥代码、`runtime\node.exe`、安装器、看门狗、配对助手、离线引导页与 MIT 二维码生成库；目标机器只需 Windows 10/11 x64 + 已安装登录的 DeepSeek Harness + 可达的自建 Relay。

### 5. 开始使用

1. 手机打开「掌中DSH」，在配对页点「扫描电脑上的二维码」，将摄像头对准电脑配对助手页面上的二维码，识别后自动填入中转地址与 8 位配对码；也可以从相册选择二维码截图，或手动填写中转地址 `https://<你的域名>/api/dsh-relay/v1`、配对码和设备名。
2. 在会话列表选择一条桌面端已有会话，或点「+ 新会话」。
3. 运行中出现审批卡或提问卡时直接作答；结果会写回同一条会话。
4. 离开 App 后由前台服务保持连接，任务完成或待审批时推送通知。

## 仓库结构

```text
.
├── 源码/
│   ├── bridge/          # PC 桥：Node ESM，托管 dsh SDK 运行时（零第三方依赖）
│   │   ├── src/         # orchestrator / runtime / store / audit / account / transport
│   │   ├── test/        # node:test 单元与安全回归测试
│   │   ├── install/     # Windows 安装脚本与启动脚本
│   │   └── cli.mjs      # sessions / serve / pair / unpair 等命令
│   ├── relay/           # Relay：Python 单文件 asyncio，Docker Compose + Caddy 模板
│   └── app/             # Android App：Kotlin + Jetpack Compose
├── docs/                # 架构、使用、连接方式、安全审计与路线图
├── SECURITY.md          # 漏洞报告与安全模型
├── CONTRIBUTING.md      # 参与贡献指南
└── LICENSE              # MIT
```

## 测试

```powershell
# PC 桥：单元 / 安全 / 权限 / 高危识别 / E2E / 配对助手 / 多通道 / 重连回归（65 项）
node --test --test-concurrency=1 源码\bridge\test\*.test.mjs

# Relay：本地安全与性能压测（使用临时端口与临时数据目录）
python 源码\relay\audit_relay.py
```

## 文档

- [架构设计](docs/architecture.md)
- [使用说明](docs/usage.md)
- [连接方式备选指南](docs/connections.md)
- [安全与性能审计（v0.3.0）](docs/security-audit.md)
- [CHANGELOG.md](CHANGELOG.md)（当前 v0.6.3）
- [路线图与已知限制](docs/roadmap.md)

## 安全与已知限制

本项目面向个人自托管，默认按「最小权限、逐次确认、失败即拒绝」设计，但**尚未做完整第三方安全审计，不建议直接暴露到不受信任的公网环境**。报告安全问题请走 [SECURITY.md](SECURITY.md) 的私密渠道，不要在公开 Issue 贴 token、域名或服务器信息。

当前已知限制（详见 [docs/roadmap.md](docs/roadmap.md)）：

- 手机端权限面板只收紧不放宽：`workspace-write` / `danger-full-access` 仍需在桌面端切换；未知权限状态只允许先收紧到 `read-only`。
- 多台电脑同时在线需要三端均为 0.6.0+ 并且每台电脑的 `channelId` 不同（新装安装器会自动生成；旧配置升级后保持“旧版默认通道”，需要第二台旧电脑手动在其 `config.json` 设置独立 `channelId` 并重新用手机配对）；同一 `channelId` 仍只允许一台桥在线，重复时会触发 4002 冲突退出防护。
- 仅支持图片上传（最多 4 张）；文件类上传、局域网直连、P2P 打洞、系统级推送尚未实现。
- E2E 加密需要 App、PC 桥、Relay 均为 0.4.0+；与旧版 Relay 配对时保留无公钥兼容路径（明文由 TLS 保护），建议三端同步升级。
- 自适应布局已覆盖窄屏/宽屏/横屏的响应式约束，但尚未在全部真机分辨率与 1.3–1.5 倍字体下逐一截图回归。
- 关闭 DSH 桌面端窗口/托盘不会停止遥控（桥托管独立无头运行时，属预期行为）；完整关闭需同时结束桥进程并停用看门狗。

## 贡献

欢迎提交 Issue 与 Pull Request，具体见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

[MIT](LICENSE) © 2026 掌中DSH contributors

DeepSeek Harness 是其各自权利人的产品；本项目为独立第三方工具，与 DeepSeek 官方无隶属或背书关系。