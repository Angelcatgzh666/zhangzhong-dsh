# 使用说明

把手机当「远程控制端」操作长期在线电脑上的 DeepSeek Harness（DSH）：查看同一条历史会话并续聊、中途审批工具调用、回答模型提问、拍照/相册上传、接收主动通知。

## 组成

| 部件 | 说明 |
|---|---|
| Android App（`源码/app`） | 显示名「掌中DSH」，包名 `com.dshremote.app` 0.6.3（versionCode 13），minSdk 26 / targetSdk 35，仅安卓；不内置任何服务器地址；支持应用内实时摄像头扫码（CameraX + ML Kit，对准二维码自动识别填入配对信息）或从相册选择二维码图片自动填入；最多保存 8 台电脑档案并切换 |
| PC 桥（`源码/bridge`） | 推荐使用 PC 免依赖发布包（内置便携 Node 运行时，无系统运行库依赖）；源码运行需 Node.js 20+（在 24 验证），`node cli.mjs serve`；托管 `dsh --profile sdk` 无头运行时，读写 `~/.dsh` 会话与投影缓存 |
| PC 配对助手 | `cli.mjs pair-ui` 或桌面 “ZhongDsh Pair Helper”：仅监听 `127.0.0.1` 随机端口、带随机访问令牌的离线引导页，负责环境自检、生成 8 位配对码与二维码 |
| Relay（`源码/relay`） | 单文件零依赖 Python asyncio；默认监听 `127.0.0.1:8100`，由 Nginx/Caddy 以 443 暴露 `/api/dsh-relay/v1` |
| 地址 | 配对地址 `https://<relay-domain>/api/dsh-relay/v1`；健康检查 `GET .../health` 只返回 `{"ok": true}` |

## 安全底线

- **逐次审批**：审批卡默认为「允许一次 / 拒绝」，超时（默认 120 秒）自动拒绝；提问超时（默认 180 秒）自动取消。
- **高危单独确认**：高危操作在审批卡上有明显警告，不能使用「本会话同类允许」。
- **会话级允许仅限只读**：只有只读类工具出现「本会话同类只读允许」；写文件、执行命令等仍需逐次确认。
- **高危分层识别**：`risk.mjs` 对命令做归一化、最多 3 层编码/嵌套解码与规则族判断；高危操作禁止会话放行并记录审计规则与命令哈希，解析异常按拒绝处理。
- **权限只收紧**：聊天页顶栏可查看当前权限并收紧到「只读」；`workspace-write` / `danger-full-access` 远程不开放，未知状态只允许先收紧到 `read-only`。
- **端到端加密**：0.4.0+ 三端使用 ECDH P-256 + HKDF + AES-256-GCM，Relay 只转发/排队密文；若仍与旧版 Relay 配对则走 TLS 保护的兼容路径，建议三端同步升级。
- **默认沿用桌面权限**：新建会话沿用 DSH 默认 `workspace-write` + `approvalState.policy=ask`；若桌面端手动切到 auto/完全访问，手机端会沿用桌面设置并不再弹审批。请保持桌面端为逐次询问模式。
- **通知不回显正文**：通知栏只显示会话标题与事件类型，不显示模型回复内容；锁屏默认隐藏敏感内容。
- **仅 HTTPS/WSS**：PC 桥只出站连接 Relay；App 禁用明文 HTTP。
- **凭据**：`bridgeToken` 存电脑 `~/.dsh-mobile/config.json`（仅当前用户可读写）；`deviceToken` 只存 SHA-256 于 Relay，手机侧存 AndroidKeyStore（AES-GCM）；配对码 8 位、一次性、默认 300 秒过期。
- **会话可见性与桌面一致**：手机列表只显示 `~/.dsh/storages/workspace.json` 中登记且未归档的会话；桥新建会话会自动登记到最前。

## 日常使用

1. 安装 PC 端：解压 PC 发布包双击 `install.cmd`（或源码方式执行 `install-windows.ps1`）。安装器会把桥复制到 `%LOCALAPPDATA%\zhongdsh-bridge`、写入 `config.json`（新装自动生成独立 `channelId`，升级保留原值）、注册当前用户启动项并创建 “ZhongDsh Pair Helper” 桌面快捷方式；不需要管理员权限。看门狗由包内 `runtime\node.exe` 运行 `watchdog.mjs`，每 30 秒巡检并拉起 `cli.mjs serve`（日志 `~/.dsh-mobile/bridge.out.log`、`bridge.err.log`）。手动启动：在安装目录或 `源码/bridge` 执行 `runtime\node.exe cli.mjs serve` / `node cli.mjs serve`。
2. 生成配对码：双击桌面 “ZhongDsh Pair Helper”，在本地引导页点“生成配对码”；页面会显示环境检查、Relay 地址、8 位配对码、倒计时和二维码。也可执行 `node cli.mjs pair-ui` 或 `node cli.mjs pair --ttl 300`。桌面快捷方式会先启动本机桥（已运行则跳过）再打开配对助手。
3. 手机打开 App 配对页，点“扫描电脑上的二维码”，首次使用按提示允许相机权限；把电脑屏幕上的二维码对准取景框，识别成功后会自动退回表单并填入 Relay 地址与配对码，再点“连接并配对”（无需按快门拍照；光线暗可点“打开手电筒”，也可直接手动填写 `https://<relay-domain>/api/dsh-relay/v1`、8 位配对码和设备名，或从相册选择二维码截图）。配对成功后手机档案名取电脑主机名；要添加第二台电脑，在第二台电脑上同样双击配对助手下发二维码，用手机扫描后会自动新增档案并切换过去。
4. 列表页可搜索、切换工作区、新建会话；点进会话查看历史并续聊（文字、相册多选最多 4 张、拍照）。
5. 运行中遇到审批卡/提问卡直接作答，审批或回答会写回同一条会话，桌面端可见。
6. 离开 App 后由前台服务保持连接；回复完成、待审批、待回答、余额不足时推送通知，点击可回到对应会话。
7. 电脑端长期开机不睡眠（Windows：`powercfg /change standby-timeout-ac 0` 与 `powercfg /change hibernate-timeout-ac 0`）。

## 常用命令

| 操作 | 命令 |
|---|---|
| 打开配对助手（含引导/二维码） | `node cli.mjs pair-ui`（安装版用桌面 “ZhongDsh Pair Helper”） |
| 环境自检 | `node cli.mjs doctor` 或 `node cli.mjs doctor --json`（安装版用 `runtime\node.exe cli.mjs doctor`） |
| 配对 | 在 `源码/bridge` 或安装目录执行 `node cli.mjs pair --ttl 300` |
| 吊销当前电脑的手机绑定 | `node cli.mjs unpair`，Relay 会按本机 `channelId` 清空该通道设备令牌并断开连接，不影响其他电脑 |
| 切换/管理多台电脑 | 手机 App → 设置 → 已绑定电脑，点“切换”或“移除”；切换后自动重连所选电脑 |
| 查看桥日志 | `Get-Content $env:USERPROFILE\.dsh-mobile\bridge.log -Tail 30` |
| 重启桥 | 结束桥进程即可，看门狗会在 30 秒内自动拉起 |
| 查看 Relay 健康 | `curl https://<relay-domain>/api/dsh-relay/v1/health` |
| 查看桥/设备状态 | 带 `Authorization: Bearer <bridgeToken>` 请求 `/api/dsh-relay/v1/status`；多通道可加 `?channel=<channelId>` |
| 运行桥测试 | `node --test --test-concurrency=1 源码/bridge/test/*.test.mjs` |

## 常见问题

- **手机列表某个会话没了**：桌面端已删除（从 `workspace.json` 移除），手机按同一口径隐藏；磁盘上未登记的会话目录两端都不显示。
- **手机新建会话电脑端看不到**：桥创建后会写入 `workspace.json`；若桌面端内存缓存覆盖了登记，重启桌面端或刷新后检查 `sessionIds`。
- **新会话被展开成工作流**：桌面工作区 `AGENTS` 指令自动生效，属模型行为，非桥缺陷。
- **审批卡不出现**：检查桌面端该会话的权限模式；若已切到 auto/完全访问就不会询问。
- **App 重装/换机**：电脑重新 `node cli.mjs pair --ttl 300` 配对；旧设备令牌可用 `unpair` 作废。
- **实时扫码没反应或提示不是配对码**：确认对准的是电脑端 “ZhongDsh Pair Helper” 页面上完整二维码（不要扫旧截图）；保持手机稳定、让二维码尽量占满取景框，光线不足时点“打开手电筒”；若此前拒绝过相机权限，可在系统设置中为“掌中DSH”开启相机权限，或改用“从相册选择二维码”/手动填写。
- **关闭 DSH 桌面端窗口后手机仍显示在线**：状态条中的「电脑桥在线」指 PC 桥进程在线。桥由看门狗常驻并托管独立的 `dsh --profile sdk` 无头运行时，关闭桌面端不会停止手机遥控（预期设计）。

## 已知限制（开发中）

- 多台电脑可同时在线（三端 0.6.0+，每台电脑 `config.json` 的 `channelId` 必须不同）。旧版配置升级后默认保留“旧版默认通道”，第二台旧电脑需在该 `config.json` 手动添加独立 `channelId` 后重新用手机配对；同一 `channelId` 仍只允许一台桥在线。文件类上传（非图片）暂不支持；最多 4 张图片。
- PC 免依赖发布包面向 Windows 10/11 x64；macOS/Linux 暂未提供安装包。仍需电脑已安装并登录 DeepSeek Harness，且自备可达的 Relay 或组网方案；开源版不内置公共中转。
- 实时扫码通过应用内相机预览（CameraX + 随包内置的 ML Kit 二维码模型）在本机离线识别，拒绝相机权限或环境无法扫码时仍可手动填写或从相册选择二维码截图；局域网直连、P2P 打洞、FCM/厂商推送尚未实现；多分辨率自适应已做响应式布局，但尚未在全部真机分辨率/字体缩放下逐页回归。
- 权限面板只收紧不放宽；E2E 需要三端 0.4.0+；旧版兼容路径见 [roadmap.md](roadmap.md)。