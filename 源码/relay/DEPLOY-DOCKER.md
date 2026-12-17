# Relay 一键部署模板（Docker Compose + Caddy 自动 HTTPS）

> 适合有自己的 VPS 和域名、想一条命令起 Relay 的用户。不依赖本项目作者的服务器。

## 1. 准备

1. 一台有公网 IP 的 Linux VPS（1 核 512MB 即可），安全组放行 TCP 80/443。
2. 一个域名，A 记录指向 VPS 公网 IP（Caddy 会自动申请 Let's Encrypt 证书）。
3. 已安装 Docker 与 Docker Compose v2。

## 2. 启动

```bash
cd relay
cp .env.example .env
# 编辑 .env：填入自己的域名和随机 bridgeToken（可用 `openssl rand -hex 32` 生成）
docker compose up -d
```

`Caddyfile` 里 `handle_path` 已把 `/api/dsh-relay/v1/*` 剥掉前缀再反代给 relay；若你的 relay.py 只接受带前缀路径，请改用下面的 `route` 写法或直接在后面加 `rewrite`：

```caddyfile
{$RELAY_DOMAIN} {
	reverse_proxy /api/dsh-relay/v1/* relay:8100 {
		header_up X-Real-IP {remote_host}
		header_up X-Forwarded-For {remote_host}
		header_up X-Forwarded-Proto {scheme}
		flush_interval -1
	}
}
```

（Caddy 的 `reverse_proxy /api/dsh-relay/v1/*` 默认保留原始 URI 前缀，和 nginx 的 `location ^~` 行为一致，推荐用这一版。）

## 3. 验证

```bash
curl https://<你的域名>/api/dsh-relay/v1/health
# 期望：{"ok": true}
```

然后电脑端 `node cli.mjs pair`，手机端填 `https://<你的域名>/api/dsh-relay/v1` 和 8 位配对码。

## 4. 环境变量

| 变量 | 说明 |
|---|---|
| `DSH_RELAY_BRIDGE_TOKEN` | 必填，桥连接 relay 的共享令牌，同时作为 `config.json` 的 `bridgeToken` |
| `RELAY_DOMAIN` | 必填，你的域名（Caddy 用） |
| `DSH_RELAY_ALLOWED_ORIGINS` | 可选，逗号分隔的浏览器 Origin 白名单；原生 App 不带 Origin，默认留空即拒绝所有浏览器跨站 WS |
| `DSH_RELAY_TRUSTED_PROXIES` | 可选，逗号分隔的受信任代理 CIDR；仅当连接来自这些地址时才采信 `X-Real-IP`/`X-Forwarded-For`。默认 `127.0.0.0/8,::1/128`；Docker Compose 模板显式设为 `172.16.0.0/12`（若你的 Docker 网络用了别的网段请改成实际网段） |

## 5. 回滚 / 停止

```bash
docker compose down        # 停止并保留数据卷
docker compose down -v     # 同时删除数据卷（配对信息、离线队列全部清空）
```

## 6. 安全说明

- relay 不保存消息正文；离线通知队列只保存事件类别、时间与会话 id，不含标题/正文明文。
- 配对限速按真实 IP 与全局双桶执行，8 位一次性配对码，TTL 最长 300 秒，失败 20 次锁定 10 分钟。
- `/health` 只返回 `{"ok": true}`；详细状态在需 bridgeToken 的 `/status`。