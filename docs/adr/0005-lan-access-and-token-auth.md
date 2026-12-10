# 局域网访问模式与强制持久化访问令牌

---
status: accepted
---

为支持手机、平板或同局域网其他设备远程查看日志与控制本地开发服务，在保持 [ADR-0001](./0001-global-daemon-and-local-security.md) 默认仅绑定 `127.0.0.1` 零配置安全边界不变的前提下，引入显式局域网模式（`--lan` / `PRUN_LAN=1` / `--host 0.0.0.0`）：动态放行本机私网网卡 IP、RFC1918/Link-Local/CGNAT 私网段与 `*.local` 主机名的 `Host` 与同源 `Origin`，并**默认强制启用访问令牌**（未显式传 `PRUN_TOKEN` 时自动生成高强度随机口令并按 `0o600` 持久化至 `~/.prun/lan-token`），本机 CLI 与 `prun mcp` 自动读取零配置直连，局域网浏览器通过锁屏输入或 `?token=...` 一次性参数解锁（解锁后立即从地址栏剥离参数）。

## Considered Options

- **局域网模式默认免密，由用户自行决定是否配 `PRUN_TOKEN`**：省去一次口令输入，但 `prun` 的 REST API 支持配置并执行任意 `customCommand`，在办公/咖啡馆等共享 Wi-Fi 下会直接暴露本机任意命令执行（RCE）漏洞。
- **局域网下开放所有 `Host` 与 `*` CORS**：会重新引入 DNS Rebinding 与跨站 CSRF 风险，即便有局域网隔离也不安全。
- **每次启动局域网模式重新随机生成不落盘的临时口令**：安全性略高，但会导致每次重启 Daemon 后手机/平板浏览器与本机工具全部失效，破坏日常使用体验。

## Consequences

- `daemon.json` 在 `0.0.0.0` 监听时仍把本机连接地址记为 `http://127.0.0.1:<port>`（避免 Windows 回环无法访问 `0.0.0.0`），同时单独输出 `lanUrls` 供 CLI 与 Web UI 展示复制。
- 新增免鉴权只读端点 `GET /api/auth/status` 仅返回是否需口令及局域网元数据，绝不返回令牌本身；Web UI 检测到非回环访问时自动把运行中服务的 `localhost`/`127.0.0.1` 链接重写为当前局域网主机 IP。
- 保留显式逃生舱 `--lan-no-auth`（`PRUN_LAN_NO_AUTH=1`）供隔离内网按需关闭鉴权，并在启动时输出安全提示。
