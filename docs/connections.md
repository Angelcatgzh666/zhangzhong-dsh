# 连接方式备选指南（不依赖项目作者的服务器）

掌中DSH 的 Relay 是「标准 WebSocket + 三个 HTTP 接口」的单文件服务，任何能把手机 App 的 HTTPS + WSS 流量送到 Relay（VPS 或 PC）的链路都可以复用。App 已禁用明文 HTTP（`usesCleartextTraffic=false`），**所有方案都必须提供 HTTPS/WSS**。

## 方案 A：自建 Relay（推荐，最稳定）

按 [源码/relay/DEPLOY-DOCKER.md](../源码/relay/DEPLOY-DOCKER.md)，一台 1 核 512MB VPS + 域名即可；也可直接运行：

```bash
python3 relay.py --host 127.0.0.1 --port 8100 --data-dir /var/lib/dsh-relay
```

再用 Nginx 反代（参考 [nginx-dsh-relay.conf](../源码/relay/nginx-dsh-relay.conf)），并设置 `DSH_RELAY_TRUSTED_PROXIES` 只信任你的反代地址。手机配对地址填 `https://<你的域名>/api/dsh-relay/v1`。

## 方案 B：Tailscale（个人/小团队最省事）

1. PC 与手机都安装 Tailscale 并登录同一 tailnet。
2. 在 PC 上运行 Relay，只监听本机：`python3 relay.py --host 127.0.0.1 --port 8100 --data-dir <数据目录>`。
3. 在 PC 上执行：`tailscale serve --bg https / http://127.0.0.1:8100`（Tailscale 会签发 `<machine>.<tailnet>.ts.net` 证书并反代）。
4. 手机配对地址填 `https://<machine>.<tailnet>.ts.net/api/dsh-relay/v1`。
5. 无需公网 IP 与自购域名，流量不出 tailnet。Tailscale serve 从本机回环反代并透传转发头，Relay 默认信任回环代理，按真实客户端 IP 限速可正常工作。

## 方案 C：ZeroTier

与 Tailscale 同理：手机与 PC 加入同一 ZeroTier 网络，但 App 不接受明文 HTTP，仍需在 PC 上用 Caddy/Nginx 配受信任证书反代 Relay，或使用方案 D/E 的 HTTPS 入口。不要直接填 `http://<zt-ip>:8100`。

## 方案 D：frp 内网穿透

1. 有公网 VPS 运行 frps（开启 TLS）。
2. PC 上运行 frpc，把本地 `127.0.0.1:8100` 映射到 VPS 的 HTTPS 域名/端口。
3. 手机配对地址填映射后的 `https://<frp-domain>/api/dsh-relay/v1`。
4. 注意：frp 服务端转发到 Relay 时应带 `X-Real-IP` / `X-Forwarded-For`，并把 frp 所在网段加入 `DSH_RELAY_TRUSTED_PROXIES`；否则配对限速会退化为按 `127.0.0.1` 统计。

## 方案 E：Cloudflare Tunnel（cloudflared）

1. PC 上运行 `cloudflared tunnel --url http://127.0.0.1:8100` 获得临时 `https://<random>.trycloudflare.com`，或绑定自有域名长期使用。
2. 手机配对地址填 `https://<tunnel-host>/api/dsh-relay/v1`。
3. 注意：Cloudflare 默认空闲约 100 秒断开，Relay 40 秒心跳可保活；若仍断线请调低心跳间隔或改用方案 A/B。Cloudflare 终止 TLS，请信任该服务商。

## 通用注意

- 手机 App 配对页只接受 `https://` 开头的地址（会转换为 `wss://`）；`http://` 会被系统网络安全策略拒绝。
- Relay 的 `bridgeToken` 必须与 PC 桥 `config.json` 中的一致；公网部署务必使用强随机值（如 `openssl rand -hex 32`）。
- 以上第三方链路只负责传输，Relay 的配对限速、8 位配对码、队列脱敏等安全机制仍生效。
- 局域网直连与 P2P 打洞尚未实现；当前可用 Tailscale/ZeroTier 作为等价替代。