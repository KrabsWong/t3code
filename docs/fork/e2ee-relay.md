# 自建零知识端到端加密通道（Zero-Knowledge E2EE Relay）使用指南

本 fork 在零遥测的基础上，新增了**应用层端到端加密（E2EE）+ 自建零知识中继**能力，无需官方 T3 Connect、无需 Clerk、无需 Cloudflare Tunnel，且 **Desktop / Web / Mobile（iOS/Android）全端共享同一套加密传输层**。

## 1. 安全设计

- **密钥交换与主机认证**：基于 X25519（`@noble/curves/ed25519`）的 1-RTT 双向认证握手（Static-Ephemeral + Ephemeral-Ephemeral DH），通过 HKDF-SHA256 绑定完整握手 transcript 派生双向独立密钥，并通过 HMAC-SHA256 确认标签验证主机公钥。
- **对称加密**：RFC 8439 **ChaCha20-Poly1305** AEAD（纯 TypeScript 实现，Node / Browser / Electron / React Native Hermes 全端一致，无需额外原生 iOS/Android 模块），每条消息使用单调递增 64 位序列号作为 nonce，防止重放与乱序篡改。
- **零知识中继**：中继（`apps/e2ee-relay`）仅根据 `tunnelId` 盲转发密文帧，**永远无法看到**主机私钥、客户端会话 token、HTTP 路径/Header/Body、WebSocket RPC 消息、代码、prompt 或终端输出。
- **防中间人攻击（MITM）**：Host 公钥（32 字节 X25519）直接固定在配对 URL 中（`/__t3_e2ee/<tunnelId>__<hostPub>`）；即使中继被攻破并尝试篡改握手，客户端也会立刻拒绝连接。

## 2. 部署自建零知识中继

### 方式 A：Cloudflare Workers 免费版（零服务器成本，推荐）

`apps/e2ee-relay/cloudflare/` 使用 Cloudflare Workers + SQLite-backed Durable Objects（WebSocket Hibernation API），**完全支持 Cloudflare 免费版**（每天 100,000 次请求，无需 VPS、无需绑卡）：

```sh
cd apps/e2ee-relay/cloudflare
wrangler deploy
# 强烈建议设置访问密钥，限制仅你自己的 Host 可注册隧道
wrangler secret put E2EE_RELAY_TOKEN
```

部署后会获得 `https://<worker-name>.<subdomain>.workers.dev`（也可绑定自定义域名），健康检查：

```sh
curl https://<worker-name>.<subdomain>.workers.dev/health
# {"ok":true,"mode":"zero-knowledge-e2ee-relay-cf"}
```

### 方式 B：自有 VPS + Docker Compose

在任意一台有公网 IP / 域名（建议配 Caddy 或 Nginx 反代提供 HTTPS/WSS）的 VPS 上部署 `apps/e2ee-relay`：

```sh
cd apps/e2ee-relay
# 编辑 docker-compose.yml，设置 E2EE_RELAY_TOKEN（强烈建议设置，限制仅你的 Host 能注册）
docker compose up -d --build
```

### 方式 C：直接用 Node 24+ 运行

```sh
cd apps/e2ee-relay
E2EE_RELAY_TOKEN="your-strong-random-token" PORT=8787 node src/index.ts
```

健康检查：

```sh
curl http://127.0.0.1:8787/health
# {"ok":true,"mode":"zero-knowledge-e2ee-relay","activeTunnels":0}
```

## 3. 启动 Host 并连入自建中继（无需公网 IP）

在运行 T3 Code Server / Desktop 的电脑上设置环境变量：

```sh
export T3CODE_E2EE_RELAY_URL="https://relay.your-domain.com"
export T3CODE_E2EE_RELAY_TOKEN="your-strong-random-token" # 若中继启用了 token
```

然后正常启动：

```sh
vp run dev
# 或桌面端：
vp run dev:desktop
```

Host 启动后会在 `<stateDir>/e2ee-identity.json`（权限 `0600`）持久化 X25519 密钥对，并主动外连你的中继，终端输出：

```text
  e2eeEndpoint: https://relay.your-domain.com/__t3_e2ee/<tunnelId>__<hostPub>
  e2eePairingUrl: https://relay.your-domain.com/__t3_e2ee/<tunnelId>__<hostPub>?...
```

## 4. Desktop / Web / Mobile 连接

- **Mobile（iOS / Android）**：直接用移动端配对界面输入或扫码 `e2eePairingUrl`（iOS 可使用 Personal Team 每 7 天重签，详见 `docs/fork/zero-telemetry-plan.md` 第 8 节）。
- **Desktop / Web**：添加远程环境时填入 `e2eePairingUrl` 或 `e2eeEndpoint`。
- 客户端（`packages/client-runtime/src/e2ee/transport.ts`）会自动识别 `/__t3_e2ee/` 前缀，对所有 HTTP API 请求和 WebSocket RPC 流透明进行端到端加解密。
