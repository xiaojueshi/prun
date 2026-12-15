# Maven Spring Boot 默认采用 IDEA 风格直起（零 install）

---
status: accepted
---

为解决多模块 Maven Spring Boot 微服务仓库在本地开发时的两类高频痛点：
1. 多个同源/二开仓库共享相同的内部模块坐标（如 `com.github:gift-commons:0.0.1-SNAPSHOT`）与全局 `~/.m2/repository`，执行 `mvn install` 后互相覆盖导致静默串包；
2. 单仓库修改 `commons` 等兄弟库源码后，直接执行 `mvnw -pl <service> spring-boot:run` 因单模块 Reactor 仍从 `~/.m2` 读取旧快照而不生效。

决定为 Maven Spring Boot 项目默认启用「IDEA 直起（`direct`）」策略，同时保留原有 `spring-boot:run`（`run`）作为随时可切换的备选任务。

## 决策内容

1. **两阶段执行链路（零 `mvn install`，不写 `~/.m2`）**：
   - **阶段一（Reactor 预编译）**：在聚合根（或单体项目目录）执行 `mvnw -pl <module> -am -DskipTests compile dependency:build-classpath -DincludeScope=runtime -Dmdep.outputFile=target/prun.classpath`（开启 `includeProvidedScope` 时改用 `-DexcludeScope=test`）。带 `-am` 确保基于本仓库源码与 `pom.xml` 编译并解析传递依赖，完全不写入 `~/.m2`。
   - **阶段二（Workspace Resolution + 直起 JVM）**：读取 `target/prun.classpath` 后，按聚合根兄弟模块坐标表做双重保险替换，将命中兄弟模块主构件的 `~/.m2/.../*.jar`（含时间戳快照）一律强制替换为 `<siblingDir>/target/classes`，前置目标模块 `target/classes` 后直接拉起 `java` 进程。
2. **还原 IDEA 细节**：
   - 主类自动发现按 `项目设置 mainClass > pom.xml (<mainClass>/<start-class>) > 源码 BFS 扫描 @SpringBootApplication` 解析；
   - 超长 Classpath 按 JDK 版本自适应缩短：Java 9+ 生成 `@argfile`，Java 8 动态生成符合 72 字节 UTF-8 折行与目录尾斜杠规范的 Manifest-only JAR；
   - 支持工作区级与单项目级配置 `mavenRunMode`（`direct` / `spring-boot`）、`mainClass`、`jvmArgs`、`includeProvidedScope`。
3. **并发防冲突与编排加速**：
   - 按聚合根目录维护进程内编译互斥锁，防止多服务并发写坏公共模块 `target/classes`；
   - 编排启动同一聚合根的多个 `direct` 微服务时，自动前置合并为单次 `-pl m1,m2,... -am` Reactor 批量预编译，随后跳过重复编译直接拉起各 JVM。

## Considered Options

- **给 `spring-boot:run` 直接追加 `-am`**：不可行。Maven 会对 `-am` 拉入的父 POM 与非 Spring Boot 兄弟库同样执行 `spring-boot:run` 导致直接报错。
- **继续使用 `spring-boot:run` + 隔离本地仓（`-Dmaven.repo.local` / Split Local Repo）**：Maven < 3.9 无法共享第三方依赖缓存导致磁盘翻倍，且本质仍需反复执行 `install` 打包写入。

## Consequences

- 彻底消除本地多模块开发对 `mvn install` 的依赖与跨仓库 SNAPSHOT 串包风险，修改兄弟库源码后重启服务立即生效；
- 省去常驻的 `mvn` 包装父进程，内存更低、停止时进程树更干净；
- 极少数深度依赖自定义 `spring-boot-maven-plugin` 生命周期的项目可在工作区或单项目设置中一键切回 `spring-boot:run`。
