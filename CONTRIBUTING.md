# 参与贡献

感谢愿意改进掌中DSH。提交前请先读本指南与 [SECURITY.md](SECURITY.md)。

## 开发环境

- **PC 桥**：Node.js 20+（在 Node 24 验证），零第三方依赖，ESM。
- **Relay**：Python 3.9+（单文件、零第三方依赖）。
- **Android App**：JDK 17、Android SDK 35、Gradle 8.9（仓库自带 wrapper）。

## 本地测试

```powershell
# 桥端：单元 / 安全 / 并发回归（应全部通过）
node --test 源码\bridge\test\orchestrator.test.mjs 源码\bridge\test\store-registry.test.mjs 源码\bridge\test\features.test.mjs 源码\bridge\test\security.test.mjs

# Relay：本地安全与性能压测（使用临时端口与临时数据目录）
python 源码\relay\audit_relay.py

# Android：构建 debug APK
cd 源码\app
.\gradlew.bat assembleDebug
```

改动涉及协议、存储、审批或鉴权时，请同时补充对应测试。CI 会运行桥端与 Relay 的上述测试。

## 提交 Pull Request

1. 从 `main` 开分支，一个 PR 只解决一件事，说明「改了什么 / 为什么 / 怎么验证」。
2. 保持代码风格与现有模块一致；新增依赖前先讨论，当前方向是桥零第三方依赖、Relay 单文件零依赖。
3. 不要提交：构建产物（APK、`build/`、`.gradle/`）、`local.properties`、token、真实域名/IP、个人路径或截图中的隐私信息。
4. 安全相关改动请在 PR 描述里写明威胁模型与失败时是否 fail-closed。
5. 提交信息建议使用 Conventional Commits（如 `fix(relay): ...`、`feat(bridge): ...`、`docs: ...`）。

## 报告 Bug / 功能建议

- 使用 Issue 模板，附上组件、版本、复现步骤、期望与实际结果。
- 日志请脱敏：去掉 token、域名、IP、用户名与本地绝对路径。
- 安全问题不要开公开 Issue，走 [SECURITY.md](SECURITY.md) 的私密渠道。

## 许可

提交贡献即表示同意以 MIT License 授权你的贡献。