# 全局单实例 Daemon 与本地防跨站安全边界

---
status: accepted
---

`prun` 需要同时服务浏览器 Web UI、多 Agent 的 Streamable HTTP MCP 接入、CLI 与 stdio MCP 桥接，因此采用全局单实例本地守护进程（默认监听 `127.0.0.1:4567`，冲突时直接报错并允许 `--port` / `PRUN_PORT` 覆盖，同时持久化运行态元数据供客户端发现），而非每次调用临时起进程或仅用 Unix Domain Socket。

## Considered Options

- **仅使用 Unix Domain Socket / Named Pipe**：隔离性好，但浏览器无法直接访问 Web UI，主流 Agent 的 HTTP MCP 配置也普遍要求 `http://127.0.0.1:<port>/mcp`。
- **端口冲突时自动换随机端口**：虽可避免启动报错，但会导致 Agent 静态配置的 HTTP MCP URL 失效。
- **每次调用强制携带随机 Token**：安全但会显著破坏零配置 CLI / MCP 接入体验。

## Consequences

- Daemon 暴露了可执行任意 `customCommand` 的 HTTP 接口，为防范恶意网页通过浏览器发起 CSRF 或 DNS Rebinding 攻击，必须默认强制校验 `Host` 白名单（仅本机回环地址）与 `Origin` 同源策略（带非同源 `Origin` 一律拒绝），同时保留可选的 `PRUN_TOKEN` 鉴权。
- 客户端（CLI、`prun mcp`）无 `Origin` 头可零配置直连，而跨站浏览器页面无法调用写接口。
- 后续针对显式局域网访问模式（`--lan`）的私网白名单扩展与强制持久化访问令牌策略，详见 [ADR-0005](./0005-lan-access-and-token-auth.md)。
