# 默认以项目自身目录作为工作目录（可选切聚合根）

---
status: accepted
---

普通项目与 Maven 多模块子模块默认一律以项目/模块自身目录作为子进程 `cwd`（`mise env` 解析同样基于该 `cwd`），并在检测到聚合根存在 `mvnw` 或 `bootstrap.yaml` 时提供一键切换「从聚合根启动」（`-pl <模块> -Dspring-boot.run.workingDirectory=<聚合根>`）与自定义 `workingDirectory` 覆盖。

## Considered Options

- **沿用原版策略（Maven 子模块一律强制从聚合根启动）**：适配根目录下放 `bootstrap.yaml` 的特定 Nacos 仓库，但会破坏依赖模块本地相对路径配置文件、模块级 `mise.toml` 或独立日志目录的通用 Maven 多模块项目。
- **彻底不支持从聚合根启动**：无法兼容原版面向的聚合根集中配置（如 `file:./bootstrap.yaml`）微服务仓库。

## Consequences

- 通用仓库开箱即用，且默认在模块目录下若无 `mvnw` 会向上复用聚合根的 `mvnw` 脚本以锁定仓库 Maven 版本（同时保持 `cwd` 在模块目录）。
- 依赖聚合根 `bootstrap.yaml` 的仓库只需在项目设置中一键切换「从聚合根启动」即可恢复原版行为。

> **演进记录**：在 [ADR-0006](0006-workspace-defaults-and-runtime-version-overrides.md) 中，Maven 多模块引入了 `auto` 智能默认策略：当聚合根存在 `bootstrap.yaml` / `bootstrap.yml` 且子模块自身根目录与 `src/main/resources/` 均无 `bootstrap.*` 时自动推断从聚合根启动；其余多模块场景仍严格遵循本 ADR 以模块目录为 `cwd`，且支持在工作区级与单项目级显式覆盖。
