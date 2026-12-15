/**
 * Maven 工具链适配器（`pom.xml`）。
 *
 * 工作目录策略（见 ADR-0002）：
 * - 普通项目与多模块子模块**默认一律以项目/模块自身目录为 `cwd`**；
 * - 若模块自身目录无 `mvnw` 而聚合根有 `mvnw`，自动向上复用聚合根的 `mvnw` 锁定仓库 Maven 版本；
 * - 检测到聚合根存在 `mvnw` 或 `bootstrap.yaml`/`bootstrap.yml` 时，在 `meta` 中暴露
 *   `canLaunchFromAggregator: true`，用户切换 `launchFrom: 'aggregator'` 后即以聚合根为 `cwd`
 *   并附加 `-pl <modulePath> -Dspring-boot.run.workingDirectory=<聚合根>` 启动；
 * - 解析 `<modules><module>...</module></modules>` 供扫描器辅助发现深层微服务子模块。
 *
 * @module core/toolchains/maven
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import type { LaunchFrom, MavenRunMode } from '../types.ts'
import {
  discoverSpringBootMainClasses,
  parsePomCoordinates,
  parsePomModules,
  parseSpringBootPluginConfig,
} from './maven-direct.ts'
import type { ProjectDraft, TaskDraft, ToolchainAdapter } from './types.ts'

/**
 * 查找目录内的 Maven 包装器文件（Windows 优先 `mvnw.cmd`，POSIX 优先 `mvnw`）。
 *
 * @param dir 目录绝对路径
 * @param names 目录内文件名集合
 * @param isWindows 是否 Windows 平台
 * @returns 包装器绝对路径或 `null`
 */
function findMavenWrapper(dir: string, names: ReadonlySet<string>, isWindows: boolean): string | null {
  if (isWindows) {
    if (names.has('mvnw.cmd')) return join(dir, 'mvnw.cmd')
    if (names.has('mvnw.bat')) return join(dir, 'mvnw.bat')
  }
  if (names.has('mvnw')) return join(dir, 'mvnw')
  return null
}

/** 检测目录（含 Maven 子模块 `src/main/resources`）是否存在 `bootstrap.yaml` 或 `bootstrap.yml`。 */
function hasBootstrapConfig(dir: string, names?: ReadonlySet<string>, includeResources = false): boolean {
  const inDir = names !== undefined
    ? names.has('bootstrap.yaml') || names.has('bootstrap.yml')
    : existsSync(join(dir, 'bootstrap.yaml')) || existsSync(join(dir, 'bootstrap.yml'))
  if (inDir) return true
  if (!includeResources) return false
  const resDir = join(dir, 'src', 'main', 'resources')
  return existsSync(join(resDir, 'bootstrap.yaml')) || existsSync(join(resDir, 'bootstrap.yml'))
}

/**
 * Maven 适配器实例。
 */
export const mavenToolchain: ToolchainAdapter = {
  id: 'maven',
  label: 'Maven',
  kind: 'java',

  detect(names: ReadonlySet<string>): boolean {
    return names.has('pom.xml')
  },

  async describe({ dir, names, aggregator, setting, workspaceDefaults, platform }): Promise<ProjectDraft | null> {
    let text: string
    try {
      text = await readFile(join(dir, 'pom.xml'), 'utf8')
    } catch {
      return null
    }

    const coords = parsePomCoordinates(text)
    const packaging = coords.packaging
    const artifactId = coords.artifactId
    const groupId = coords.groupId
    const version = coords.version
    const isAggregator = packaging === 'pom'
    const boot = !isAggregator && /spring-boot-maven-plugin/.test(text)
    const isWindows = platform.platform === 'win32'

    const ownWrapper = findMavenWrapper(dir, names, isWindows)
    const inside = aggregator !== null
      && aggregator.toolchainId === 'maven'
      && !isAggregator
      ? aggregator
      : null

    const canLaunchFromAggregator = inside !== null
      && (inside.wrapper !== null || inside.hasBootstrapYaml)

    // 遵循 ADR-0002 & ADR-0006 三层优先级判定：
    // 1. 单项目显式设置（setting.launchFrom）
    // 2. 工作区级策略（workspaceDefaults.launchFrom: 'project' | 'aggregator'）
    // 3. auto 智能推断：聚合根存在 bootstrap.yaml/yml 且子模块自身及 src/main/resources 均无 bootstrap.* 时自动 aggregator，否则 project。
    const moduleHasOwnBootstrap = hasBootstrapConfig(dir, names, true)
    const autoInferredAggregator = inside !== null && inside.hasBootstrapYaml && !moduleHasOwnBootstrap
    const workspaceLaunch = workspaceDefaults?.launchFrom
    const effectiveLaunchFrom: LaunchFrom = inside === null
      ? 'project'
      : setting?.launchFrom !== undefined
        ? setting.launchFrom
        : workspaceLaunch === 'aggregator' || workspaceLaunch === 'project'
          ? workspaceLaunch
          : autoInferredAggregator
            ? 'aggregator'
            : 'project'

    // 即使在默认的 project 模式下，若模块目录无 mvnw，仍向上复用聚合根的 mvnw 以锁定 Maven 版本。
    const wrapper = ownWrapper ?? inside?.wrapper ?? null
    const mvn = wrapper !== null ? platform.prepareWrapperCommand(wrapper) : ['mvn']
    // IDEA 直起在聚合根执行 Reactor 预编译时，统一优先使用聚合根 mvnw，避免个别子模块自带 mvnw 导致编排拆组与重复编译。
    const prebuildWrapper = inside?.wrapper ?? ownWrapper ?? null
    const prebuildMvn = prebuildWrapper !== null ? platform.prepareWrapperCommand(prebuildWrapper) : ['mvn']

    // 自定义 workingDirectory 覆盖（相对路径按项目目录解析）。
    const customCwd = typeof setting?.workingDirectory === 'string' && setting.workingDirectory.trim().length > 0
      ? resolve(dir, setting.workingDirectory.trim())
      : null

    const defaultCwd = effectiveLaunchFrom === 'aggregator' && inside !== null ? inside.dir : dir
    const runCwd = customCwd ?? defaultCwd

    const tasks: TaskDraft[] = []
    const effectiveMavenRunMode: MavenRunMode = setting?.mavenRunMode ?? workspaceDefaults?.mavenRunMode ?? 'direct'
    let discoveredMainClasses: string[] = []
    let pluginCfg: ReturnType<typeof parseSpringBootPluginConfig> = { profiles: [] }

    if (boot) {
      pluginCfg = parseSpringBootPluginConfig(text)
      discoveredMainClasses = await discoverSpringBootMainClasses(dir, text)
      const resolvedMainClass = setting?.mainClass ?? discoveredMainClasses[0] ?? null

      const directTask: TaskDraft = {
        id: 'direct',
        label: 'IDEA 直起',
        argv: inside !== null
          ? [...prebuildMvn, '-pl', inside.modulePath, '-am', '-DskipTests', 'compile']
          : [...prebuildMvn, '-DskipTests', 'compile'],
        cwd: runCwd,
        mode: 'service',
        strategy: 'maven-direct',
        displayCommand: resolvedMainClass !== null
          ? `IDEA 直起 (${resolvedMainClass})`
          : 'IDEA 直起 (自动探测主类)',
      }

      const springBootTask: TaskDraft = effectiveLaunchFrom === 'aggregator' && inside !== null
        ? {
            id: 'run',
            label: 'spring-boot:run',
            argv: [
              ...mvn,
              '-pl',
              inside.modulePath,
              `-Dspring-boot.run.workingDirectory=${runCwd}`,
              'spring-boot:run',
            ],
            cwd: runCwd,
            mode: 'service',
          }
        : {
            id: 'run',
            label: 'spring-boot:run',
            argv: [...mvn, 'spring-boot:run'],
            cwd: runCwd,
            mode: 'service',
          }

      if (effectiveMavenRunMode === 'spring-boot') {
        tasks.push(springBootTask, directTask)
      } else {
        tasks.push(directTask, springBootTask)
      }
    }

    if (isAggregator) {
      tasks.push({
        id: 'install',
        label: '构建全部模块',
        argv: [...mvn, '-DskipTests', 'install'],
        cwd: runCwd,
        mode: 'oneshot',
      })
      tasks.push({
        id: 'clean',
        label: 'clean',
        argv: [...mvn, 'clean'],
        cwd: runCwd,
        mode: 'oneshot',
      })
    } else if (effectiveLaunchFrom === 'aggregator' && inside !== null) {
      tasks.push({
        id: 'package',
        label: 'package',
        argv: [...mvn, '-pl', inside.modulePath, '-DskipTests', 'package'],
        cwd: runCwd,
        mode: 'oneshot',
      })
      tasks.push({
        id: 'install-deps',
        label: '安装依赖模块',
        argv: [...mvn, '-pl', inside.modulePath, '-am', '-DskipTests', 'install'],
        cwd: inside.dir,
        mode: 'oneshot',
      })
      tasks.push({
        id: 'clean',
        label: 'clean',
        argv: [...mvn, '-pl', inside.modulePath, 'clean'],
        cwd: runCwd,
        mode: 'oneshot',
      })
    } else {
      tasks.push({
        id: 'package',
        label: 'package',
        argv: [...mvn, '-DskipTests', 'package'],
        cwd: runCwd,
        mode: 'oneshot',
      })
      if (inside !== null) {
        // 兄弟模块依赖安装仍需在聚合根使用 `-pl <module> -am` 才能一并构建兄弟库。
        tasks.push({
          id: 'install-deps',
          label: '安装依赖模块',
          argv: [...mvn, '-pl', inside.modulePath, '-am', '-DskipTests', 'install'],
          cwd: inside.dir,
          mode: 'oneshot',
        })
      }
      tasks.push({
        id: 'clean',
        label: 'clean',
        argv: [...mvn, 'clean'],
        cwd: runCwd,
        mode: 'oneshot',
      })
    }

    const childModulePaths = isAggregator ? parsePomModules(text) : undefined

    return {
      kind: 'java',
      toolchainId: 'maven',
      toolchain: 'Maven',
      name: artifactId ?? basename(dir),
      role: isAggregator ? 'aggregator' : boot ? 'service' : 'library',
      tasks,
      launchFrom: effectiveLaunchFrom,
      mavenRunMode: boot ? effectiveMavenRunMode : undefined,
      childModulePaths,
      aggregatorMeta: isAggregator
        ? {
            wrapper: ownWrapper,
            hasBootstrapYaml: hasBootstrapConfig(dir, names),
          }
        : undefined,
      meta: {
        packaging,
        groupId: groupId ?? null,
        artifactId: artifactId ?? null,
        version: version ?? null,
        springBoot: boot,
        wrapper: wrapper !== null,
        launchFrom: effectiveLaunchFrom,
        mavenRunMode: boot ? effectiveMavenRunMode : null,
        discoveredMainClasses,
        pomMainClass: pluginCfg.mainClass ?? null,
        pomJvmArgs: pluginCfg.jvmArgs ?? null,
        pomProgramArgs: pluginCfg.programArgs ?? null,
        pomProfiles: pluginCfg.profiles,
        mvnCommand: prebuildMvn,
        autoInferredAggregator,
        canLaunchFromAggregator,
        aggregatorDir: inside?.dir ?? null,
        aggregatorHasBootstrapYaml: inside?.hasBootstrapYaml ?? false,
        aggregatorHasWrapper: inside?.wrapper !== null && inside?.wrapper !== undefined,
        modulePath: inside?.modulePath ?? null,
        directory: basename(dir),
      },
    }
  },
}
