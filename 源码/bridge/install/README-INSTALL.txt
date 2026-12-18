掌中DSH PC 端安装说明
========================

1. 先决条件
   - Windows 10 / 11 x64
   - 已安装并登录 DeepSeek Harness（DSH）
   - 已准备好可访问的 Relay 地址（https:// 或 wss://）与 bridgeToken
     （开源版不内置公共中转；Relay 可自建，或使用 Tailscale/ZeroTier 等组网）

2. 安装（无需安装 Node.js / Python / VC 运行库，无需管理员权限）
   - 解压本压缩包到任意目录
   - 双击根目录的 install.cmd
   - 按提示确认 DSH 安装目录，填入你的 Relay 地址与 bridgeToken
   - 安装完成后会自动打开“掌中DSH 上手指引”本地页面
   - 桌面会创建 “ZhongDsh Pair Helper” 快捷方式，后续随时双击即可同时启动本机桥并打开配对助手（只保留这一个快捷方式）
   - 多电脑：每台电脑的 config.json 会自动生成独立 channelId，两台电脑可同时在线，不需要手动停掉另一台
   - 旧版配置升级保留原通道；若第二台电脑是从旧配置复制来的，可在其 config.json 增加 "channelId": "pc-第二台" 后用手机重新配对
   - 手机端在 设置 → 已绑定电脑 里保存并切换多台电脑

3. 手机配对
   - 安装同版本的掌中DSH APK
   - 在 PC 上双击 “ZhongDsh Pair Helper”，点击“生成配对码”
   - 手机 App 配对页点击“扫描电脑二维码”，扫描页面上的二维码
     （也可手动填写 Relay 地址和 8 位配对码）
   - 配对成功后页面会显示已绑定的设备名

4. 自检
   打开终端进入本目录，执行：
     runtime\node.exe cli.mjs doctor

5. 卸载
   - 删除桌面快捷方式
   - 删除 %LOCALAPPDATA%\zhongdsh-bridge
   - 删除注册表 HKCU:\Software\Microsoft\Windows\CurrentVersion\Run 下的 ZhongDsh-Bridge
   - 如不再使用，可删除 %USERPROFILE%\.dsh-mobile

6. 说明
   - 本包不会请求管理员权限，不会修改系统目录
   - 配对助手只监听 127.0.0.1 临时端口，页面带随机访问令牌
   - 桥与看门狗均使用包内 runtime\node.exe，不依赖系统 Node.js