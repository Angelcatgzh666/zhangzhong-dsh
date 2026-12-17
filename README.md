# 掌中DSH（DSH Mobile）

把 Android 手机变成长期在线电脑上 **DeepSeek Harness（DSH）** 的远程控制端：离开电脑后，仍然可以在同一条会话里续聊、审批工具调用、回答模型提问、拍照上传图片，并接收完成通知。

> 不修改 DSH 本体，不需要给 DSH 安装插件；PC 桥直接托管 `dsh --profile sdk` 无头运行时，通过 JSON-RPC 驱动原生会话。
>
> 本项目不商业化、不内置任何服务器地址，完全自托管，MIT 开源。

## 下载安装

- 直接下载：前往 [GitHub Releases](https://github.com/Angelcatgzh666/zhangzhong-dsh/releases) 下载 `dsh-remote-0.3.0-debug.apk`（当前为 debug 签名测试构建，Android 8.0+；首次安装需允许“安装未知应用”）。
- 校验：`SHA-256 = 234109BADB0C145BF98BEA5A2842F12B666815DB4F279F87D238F82F23B9D165`
- 源码构建：见下方“构建 Android App”；仓库不把 APK 提交进 Git 历史，发行包通过 Releases 分发。

## 功能

- **同一条历史会话**：列表与桌面端工作区一致，点进会话看到完整历史并继续对话；手机端新建的会话也会出现在桌面端。
- **中途审批**：工具调用触发审批时，手机端弹出审批卡，可选择「允许一次」「本会话同类只读允许」或「拒绝」；高危操作有单独提示，超时自动拒绝。
- **回答模型提问**：支持选项与自由文本回答，回答写回原会话。
- **图片上传**：聊天输入框支持拍照和相册多选（最多 4 张），自动压缩后由模型读取。
- **主动通知**：任务完成、待审批、待回答、余额不足时推送通知；通知栏默认隐藏正文，支持免打扰和按会话静音。
- **会话与工作区管理**：搜索、重命名、置顶、静音、删除、多工作区筛选、停止当前轮次。
- **额度与用量**：展示 DeepSeek 账户余额/累计消费、本机日志聚合的 Token 用量（今日/7 天/30 天/全部、按会话/按模型），以及审批审计日志。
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
| PC | Windows，已安装并登录 DeepSeek Harness（`dsh` 可用） |
| Node.js | 20+（本项目在 Node 24 验证；桥零第三方依赖） |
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

在仓库根目录执行（PowerShell）：

```powershell
powershell -ExecutionPolicy Bypass -File 源码\bridge\install\install-windows.ps1 `
  -RelayUrl "https://<你的域名>/api/dsh-relay/v1" `
  -BridgeToken "<与 Relay 相同的 bridgeToken>"
```

安装脚本会把桥复制到 `%LOCALAPPDATA%\zhongdsh-bridge`、写入当前用户配置，并注册看门狗定时巡检。之后生成一次性配对码：

```powershell
cd 源码\bridge
node cli.mjs pair --ttl 300
```

### 4. 构建 Android App

用 Android Studio 打开 `源码/app`，或命令行构建：

```powershell
cd 源码\app
.\gradlew.bat assembleDebug
# 产物：app\build\outputs\apk\debug\app-debug.apk
```

需要 JDK 17 与 Android SDK 35。仓库不把构建产物提交进 Git 历史，预构建 APK 通过 GitHub Releases 发布；如需正式分发，请使用自己的签名密钥。

### 5. 开始使用

1. 手机打开「掌中DSH」，填写中转地址 `https://<你的域名>/api/dsh-relay/v1`、8 位配对码和设备名。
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
# PC 桥：17 项单元 / 安全 / 并发回归
node --test 源码\bridge\test\orchestrator.test.mjs 源码\bridge\test\store-registry.test.mjs 源码\bridge\test\features.test.mjs 源码\bridge\test\security.test.mjs

# Relay：本地安全与性能压测（14 项，使用临时端口与临时数据目录）
python 源码\relay\audit_relay.py
```

## 文档

- [架构设计](docs/architecture.md)
- [使用说明](docs/usage.md)
- [连接方式备选指南](docs/connections.md)
- [安全与性能审计（v0.3.0）](docs/security-audit.md)
- [路线图与已知限制](docs/roadmap.md)

## 安全与已知限制

本项目面向个人自托管，默认按「最小权限、逐次确认、失败即拒绝」设计，但**尚未做完整第三方安全审计，不建议直接暴露到不受信任的公网环境**。报告安全问题请走 [SECURITY.md](SECURITY.md) 的私密渠道，不要在公开 Issue 贴 token、域名或服务器信息。

当前已知限制（详见 [docs/roadmap.md](docs/roadmap.md)）：

- 高危命令识别仍以规则匹配为主，P10-4 计划升级为归一化 + 编码解码递归 + 规则族 + 二次确认词的分层判定。
- 权限模式以桌面端设置为准；P10-5 计划在 App 内只做「展示 + 收紧」，不提供一键完全权限。
- 多分辨率适配仅做了基础响应式，P10-6 计划补齐 `WindowSizeClass`、双栏、字体缩放与横竖屏系统化回归。
- 仅支持单设备同时在线、仅支持图片上传；端到端加密、扫码配对、局域网直连、P2P 打洞尚未实现。
- 传输由 Relay 终止 TLS，Relay 运维者理论上可见消息元数据与部分内容，请使用自己信任的 Relay。

## 贡献

欢迎提交 Issue 与 Pull Request，具体见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可证

[MIT](LICENSE) © 2026 掌中DSH contributors

DeepSeek Harness 是其各自权利人的产品；本项目为独立第三方工具，与 DeepSeek 官方无隶属或背书关系。