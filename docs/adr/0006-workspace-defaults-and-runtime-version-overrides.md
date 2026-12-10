# 工作区默认继承、Maven 智能聚合根推断与多来源运行环境管理

---
status: accepted
---

为解决多模块 Spring Boot 微服务仓库（如聚合根集中放置 `bootstrap.yaml`）的开箱即用问题、批量统一工作区启动配置的需求，以及同一工作区内不同微服务需要混用不同语言/运行时版本（例如部分服务用 Java 8、部分用 Java 21）且宿主机器未必安装 `mise` 的场景，做出三项协同决策：

1. **Maven 子模块智能默认（演进 [ADR-0002](0002-project-dir-as-default-cwd.md)）**：启动位置采用三层优先级 `单项目 launchFrom > 工作区 defaults.launchFrom > auto`；在 `auto` 模式下，当聚合根存在 `bootstrap.yaml` / `bootstrap.yml` 且子模块根目录与 `src/main/resources/` 均无自身 `bootstrap.*` 时，自动推断为从聚合根启动（`-pl <模块> -Dspring-boot.run.workingDirectory=<聚合根>`），其余通用 Maven 多模块保持以子模块自身目录为 `cwd`。
2. **工作区级默认配置继承模型**：每个工作区在 `~/.prun/workspaces.json`（`0o600`）下持久化 `defaults`（含 `launchFrom`、`manager`、`envFile`、`env`、`toolVersions`），默认向下继承到工作区内全部项目；单项目设置可局部覆盖，并提供一键清空全部单项目覆盖。环境变量合并顺序为：`运行时环境 < 工作区 envFile < 工作区 env < 单项目 envFile < 单项目 env`。
3. **与 `mise` 解耦的多来源运行环境管理（`RuntimeManager`）**：统一在 `~/.prun/runtimes.json` 中管理自定义本地路径与 `prun` 全局默认版本，**绝不向用户 Git 仓库写入 `mise.toml`**。生效优先级为 `系统 / mise.toml < prun 全局默认 < 工作区 toolVersions < 单项目 toolVersions`；解析来源优先级为 `显式本地路径 / 用户登记路径 > 本地自动扫描（macOS JavaVirtualMachines/java_home、Linux /usr/lib/jvm、Windows Program Files JDK、~/.jdks、SDKMAN、jenv、asdf、nvm、fnm、Volta） > 可选 mise`。

## Considered Options

- **继续完全依赖 `mise` 并向项目目录写 `mise.toml`**：在未安装 `mise` 的开发机或受限内网环境无法工作，且会污染用户 Git 仓库工作树；在用户自定义路径与 `mise` 混用时容易出现环境变量互相覆盖冲突。
- **所有 Maven 子模块一律强制切聚合根**：回退了 ADR-0002 的收益，会破坏自带模块级配置或相对路径的普通 Maven 多模块工程。
- **只支持单项目逐个修改配置，不做工作区继承**：包含 10+ 微服务的仓库需要重复配置相同 `envFile`、JDK 版本或启动策略，维护成本高。

## Consequences

- **防冲突环境注入**：当用户为某工具（如 `java`）指定自定义路径或本地自动发现版本、同时其他工具（如 `maven`）仍由 `mise` 提供时，先加载 `mise` 基础环境（仅透传属于 `mise` 的版本规格），再将非 `mise` 工具的 `binDir` **前置**注入 `PATH` 并显式覆写对应 `JAVA_HOME` / `JDK_HOME` / `MAVEN_HOME` / `GRADLE_HOME`（必要时清理 `MISE_JAVA_VERSION`），保证自定义 JDK 与 `mise` Maven 和平共存、零冲突。
- **无 `mise` 环境友好降级**：目标版本本地缺失时，若宿主存在 `mise` 可流式执行 `mise install <tool>@<version>` 自动补齐（也可在 UI 提前安装）；若无 `mise`，则直接给出清晰报错并列出已发现的本机版本，引导用户在「运行环境管理」中登记本地目录路径或改选已有版本。
- **开箱即用兼顾可控性**：聚合根集中管理 `bootstrap.yaml` 的 Spring Cloud / Nacos 仓库无需逐个项目手工切换即可正常加载配置启动；用户仍可在工作区或单项目级别显式锁定为「始终从模块目录」或「始终从聚合根」。
