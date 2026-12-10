# CLI 自动更新采用 Release 静态清单与多镜像源回退分发

---
status: accepted
---

`prun` 的 CLI 自动更新（`prun update` 与 24 小时交互式检查提示）与一键安装脚本不优先调用 GitHub REST API（`api.github.com`），而是由 GitHub Actions 在每次发布时随 5 个平台压缩包一并生成静态 `manifest.json` 与 `SHA256SUMS.txt` 上传至 GitHub Release；客户端默认优先直连 `github.com` 拉取 `releases/latest/download/manifest.json`，当官方直连不可达时自动回退至内置可用加速镜像（`gh-proxy.org`、`gh-proxy.com`、`hk.gh-proxy.com`），次选 `releases/latest` 的 `302 Location` 重定向，仅最后兜底访问带 `ETag` 与限流冷却退避的 GitHub API，并对全部下载包强制执行 SHA-256 校验与原子替换。

## Considered Options

- **直接调用 `api.github.com/repos/xiaojueshi/prun/releases/latest`**：实现最简单，但 GitHub 未认证 REST API 限流严格（60 次/小时/IP），在共享出口或高频检查下极易触发 `403 Rate Limit`，且中国大陆直连不稳定。
- **自建中转更新服务器**：能完全规避 GitHub 限流与直连问题，但引入额外的长期运维与可用性单点成本。
- **更新完成后无条件重启运行中的 Daemon**：能立即让后台进程切换到新版本，但会直接中断用户正在本地联调的全部微服务进程。

## Consequences

- Release 流水线必须始终维护固定的资产命名契约（`prun-<platform>.tar.gz` / `prun-windows-x64.zip`、`SHA256SUMS.txt`、`manifest.json`），后续已分发的旧版客户端将长期依赖该静态契约。
- 静态清单与压缩包均通过第三方镜像源自动故障切换下载，但镜像源仅作为传输通道不被盲信：任一镜像返回的非合法 JSON 或 SHA-256 不匹配的压缩包都会立即丢弃并切换下一个源，用户亦可通过 `--direct` 或 `--mirror` 精确控制来源。
- 二进制原子替换后，仅当旧 Daemon 当前无活跃托管服务（或显式传入 `--restart-daemon`）时自动重启 Daemon；存在运行中服务时保持不断线并提示手动执行 `prun daemon restart`。
