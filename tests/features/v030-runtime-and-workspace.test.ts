/**
 * v0.3.0 新特性综合测试：
 * 1. 与 mise 解耦的 RuntimeManager：版本匹配（含 Java 8 <-> 1.8.0_xxx）、自定义本地目录登记与探测、
 *    prun 全局默认、防冲突 PATH 前置与 JAVA_HOME/JDK_HOME 覆写、无 mise 缺失版本清晰报错；
 * 2. 工作区级默认配置继承：launchFrom / manager / envFile / env / toolVersions 继承与单项目覆盖、
 *    一键清空单项目覆盖、5 层环境变量真实子进程注入；
 * 3. Maven 多模块 3 层 launchFrom 优先级（单项目 > 工作区 > auto 智能推断）；
 * 4. Daemon REST API：`/api/runtimes*`、`/api/workspaces` defaults 与 `/api/workspaces/reset-projects`。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { delimiter, join } from 'node:path'
import {
  MiseManager,
  PrunCore,
  RuntimeManager,
  isPathRuntimeSpec,
  matchRuntimeVersionSpec,
  sanitizeToolVersions,
} from '../../src/core/index.ts'
import { startDaemon, type RunningDaemon } from '../../src/daemon/server.ts'
import { getPrunPaths } from '../../src/shared/paths.ts'

const tempDirs: string[] = []
const activeDaemons: RunningDaemon[] = []
const activeCores: PrunCore[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/**
 * 在临时目录下构造一个可执行的伪造 JDK 目录（含 `bin/java`），用于零外网依赖测试自定义运行环境探测与注入。
 */
async function createMockJdk(baseDir: string, folderName: string, versionOutput: string): Promise<string> {
  const jdkHome = join(baseDir, folderName)
  const binDir = join(jdkHome, 'bin')
  await mkdir(binDir, { recursive: true })
  const javaBin = join(binDir, 'java')
  await writeFile(
    javaBin,
    `#!/bin/sh\necho '${versionOutput}' >&2\nexit 0\n`,
    'utf8',
  )
  await chmod(javaBin, 0o755)
  return jdkHome
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    await activeDaemons.pop()!.shutdown().catch(() => undefined)
  }
  while (activeCores.length > 0) {
    await activeCores.pop()!.runner.shutdownAll().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('v0.3.0 运行环境解耦管理（RuntimeManager）', () => {
  test('版本匹配与工具白名单清洗准确支持 Java 8/1.8 与前缀边界', () => {
    expect(matchRuntimeVersionSpec('1.8.0_412', '8')).toBe(true)
    expect(matchRuntimeVersionSpec('1.8.0_412', '1.8')).toBe(true)
    expect(matchRuntimeVersionSpec('21.0.13+9.0.LTS', '21')).toBe(true)
    expect(matchRuntimeVersionSpec('21.0.13+9.0.LTS', '21.0')).toBe(true)
    expect(matchRuntimeVersionSpec('21.0.13+9.0.LTS', '2')).toBe(false)
    expect(matchRuntimeVersionSpec('temurin-17.0.11+9', '17')).toBe(true)

    expect(isPathRuntimeSpec('/Library/Java/JavaVirtualMachines/zulu-8.jdk')).toBe(true)
    expect(isPathRuntimeSpec('~/jdks/jdk8')).toBe(true)
    expect(isPathRuntimeSpec('21')).toBe(false)

    expect(
      sanitizeToolVersions({
        java: ' 8 ',
        maven: '3.9',
        unknownTool: '1.0',
        node: '   ',
      }),
    ).toEqual({
      java: '8',
      maven: '3.9',
    })
  })

  test('自定义 JDK 路径登记、prun 全局默认、防冲突 PATH/JAVA_HOME 覆写与无 mise 缺失报错', async () => {
    const home = await createTempDir('prun-rt-home-')
    const fakeRoot = await createTempDir('prun-rt-jdks-')
    const jdk8 = await createMockJdk(fakeRoot, 'zulu-8', 'openjdk version "1.8.0_412"')
    const jdk17 = await createMockJdk(fakeRoot, 'temurin-17', 'openjdk version "17.0.11"')

    // 构造模拟“未安装 mise 的电脑”的 MiseManager。
    const noMise = {
      probeCommand: async () => ({ ok: false, version: null, output: '' }),
      listInstalledEntries: async () => [],
      getRuntimeEnv: async () => undefined,
      invalidateAll: () => undefined,
    } as unknown as MiseManager
    const paths = getPrunPaths(home)
    const runtime = new RuntimeManager({ configFile: paths.runtimes, mise: noMise })

    const added8 = await runtime.addCustomRuntime({ tool: 'java', path: jdk8, label: '公司 JDK 8' })
    expect(added8.record.tool).toBe('java')
    expect(added8.record.version).toBe('1.8.0_412')
    expect(added8.record.homePath).toBe(jdk8)
    expect(added8.record.binDir).toBe(join(jdk8, 'bin'))

    const added17 = await runtime.addCustomRuntime({ tool: 'java', path: jdk17 })
    expect(added17.record.version).toBe('17.0.11')

    // 确认已持久化至 runtimes.json（且未写入任何 mise.toml）。
    const rawSaved = JSON.parse(await readFile(paths.runtimes, 'utf8')) as {
      custom: Array<{ id: string; version: string }>
    }
    expect(rawSaved.custom.length).toBe(2)

    // 设 prun 全局默认 java=17。
    const afterDefault = await runtime.setPrunDefault('java', '17')
    expect(afterDefault.defaults.java).toBe('17')

    const overview = await runtime.getOverview({ refresh: true })
    expect(overview.miseAvailable).toBe(false)
    expect(overview.defaults.java).toBe('17')
    expect(overview.tools.java.some((e) => e.source === 'custom' && e.version === '1.8.0_412')).toBe(true)

    // 优先级：prun 默认 (17) < 工作区 (17) < 单项目 (8) -> 最终选中自定义 JDK 8 并前置 PATH + 覆写 JAVA_HOME/JDK_HOME。
    const resolved8 = await runtime.resolveRuntimeEnv({
      cwd: fakeRoot,
      workspaceToolVersions: { java: '17' },
      projectToolVersions: { java: '8' },
      strict: true,
    })
    expect(resolved8.resolved.java?.source).toBe('custom')
    expect(resolved8.resolved.java?.homePath).toBe(jdk8)
    expect(resolved8.env.JAVA_HOME).toBe(jdk8)
    expect(resolved8.env.JDK_HOME).toBe(jdk8)
    expect((resolved8.env.PATH ?? '').split(delimiter)[0]).toBe(join(jdk8, 'bin'))

    // 显式目录直填路径也可直接解析。
    const resolvedPath = await runtime.resolveRuntimeEnv({
      cwd: fakeRoot,
      projectToolVersions: { java: jdk17 },
      strict: true,
    })
    expect(resolvedPath.resolved.java?.source).toBe('path')
    expect(resolvedPath.env.JAVA_HOME).toBe(jdk17)

    // 无 mise 环境下请求本机不存在的 JDK 99 -> 明确报错并列出已发现版本。
    await expect(
      runtime.resolveRuntimeEnv({
        cwd: fakeRoot,
        projectToolVersions: { java: '99' },
        strict: true,
      }),
    ).rejects.toThrow(/未安装 mise/)

    // 删除自定义条目生效。
    const afterRemove = await runtime.removeCustomRuntime(added17.record.id)
    expect(afterRemove.custom.length).toBe(1)
  }, 15_000)
})

describe('v0.3.0 工作区默认继承与 Maven 三层 launchFrom 优先级', () => {
  test('Maven 聚合根无 bootstrap.yaml 默认 project；有 bootstrap.yaml 时受工作区与单项目覆盖控制', async () => {
    const home = await createTempDir('prun-ws-mvn-home-')
    const wsPlain = await createTempDir('prun-ws-plain-')
    const wsCloud = await createTempDir('prun-ws-cloud-')

    // 场景 A：普通 Maven 多模块（聚合根无 bootstrap.yaml）-> 仍保持默认 project。
    await writeFile(
      join(wsPlain, 'pom.xml'),
      `<project><artifactId>plain-parent</artifactId><packaging>pom</packaging><modules><module>app</module></modules></project>`,
      'utf8',
    )
    await mkdir(join(wsPlain, 'app'), { recursive: true })
    await writeFile(
      join(wsPlain, 'app', 'pom.xml'),
      `<project><parent><artifactId>plain-parent</artifactId></parent><artifactId>app</artifactId><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>`,
      'utf8',
    )

    // 场景 B：Spring Cloud 聚合根有 bootstrap.yaml，子模块无 -> auto 自动推断为 aggregator。
    await writeFile(
      join(wsCloud, 'pom.xml'),
      `<project><artifactId>cloud-parent</artifactId><packaging>pom</packaging><modules><module>svc-a</module></modules></project>`,
      'utf8',
    )
    await writeFile(join(wsCloud, 'bootstrap.yaml'), 'spring:\n  main:\n    allow-bean-definition-overriding: true\n', 'utf8')
    await mkdir(join(wsCloud, 'svc-a'), { recursive: true })
    await writeFile(
      join(wsCloud, 'svc-a', 'pom.xml'),
      `<project><parent><artifactId>cloud-parent</artifactId></parent><artifactId>svc-a</artifactId><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>`,
      'utf8',
    )

    const core = new PrunCore({ prunHome: home })
    activeCores.push(core)

    const plainScan = await core.scanner.scan(wsPlain)
    const plainApp = plainScan.projects.find((p) => p.name === 'app')!
    expect(plainApp.launchFrom).toBe('project')
    expect(plainApp.meta.autoInferredAggregator).toBe(false)

    // 注册工作区并检验默认 auto -> aggregator。
    await core.store.registerWorkspace(wsCloud)
    const cloudAuto = await core.scanner.scan(wsCloud, { refresh: true })
    const svcAuto = cloudAuto.projects.find((p) => p.name === 'svc-a')!
    expect(svcAuto.launchFrom).toBe('aggregator')
    expect(svcAuto.meta.autoInferredAggregator).toBe(true)

    // 工作区显式设为 project -> 覆盖 auto！
    await core.store.updateWorkspace(wsCloud, { defaults: { launchFrom: 'project' } })
    const cloudWsProj = await core.scanner.scan(wsCloud, { refresh: true })
    const svcWsProj = cloudWsProj.projects.find((p) => p.name === 'svc-a')!
    expect(svcWsProj.launchFrom).toBe('project')

    // 单项目显式设为 aggregator -> 覆盖工作区设置！
    await core.store.saveProjectSetting(wsCloud, svcAuto.id, { launchFrom: 'aggregator' })
    const cloudProjAgg = await core.scanner.scan(wsCloud, { refresh: true })
    const svcProjAgg = cloudProjAgg.projects.find((p) => p.name === 'svc-a')!
    expect(svcProjAgg.launchFrom).toBe('aggregator')
    expect(svcProjAgg.launchFromOverride).toBe('aggregator')

    // 一键清空全部单项目覆盖 -> 回退至工作区设置（project）。
    const cleared = await core.store.clearWorkspaceProjectSettings(wsCloud)
    expect(cleared).toBe(1)
    const cloudAfterClear = await core.scanner.scan(wsCloud, { refresh: true })
    expect(cloudAfterClear.projects.find((p) => p.name === 'svc-a')!.launchFrom).toBe('project')
  })

  test('工作区 defaults.envFile / env / toolVersions 真实继承到子进程，单项目局部覆写优先', async () => {
    const home = await createTempDir('prun-ws-env-home-')
    const ws = await createTempDir('prun-ws-env-dir-')
    const fakeRoot = await createTempDir('prun-ws-jdk-')
    const jdk8 = await createMockJdk(fakeRoot, 'jdk8', 'openjdk version "1.8.0_412"')
    const jdk21 = await createMockJdk(fakeRoot, 'jdk21', 'openjdk version "21.0.5"')

    // 写工作区共享 .env 文件与项目级 .env 文件。
    await writeFile(join(ws, '.env.workspace'), 'WS_ONLY=from-ws-file\nSHARED_KEY=ws-file\nOVERRIDE_ME=ws-file\n', 'utf8')

    const appDir = join(ws, 'env-printer')
    await mkdir(appDir, { recursive: true })
    await writeFile(join(appDir, 'bun.lock'), '', 'utf8')
    await writeFile(join(appDir, '.env.project'), 'PROJ_FILE_ONLY=from-proj-file\nOVERRIDE_ME=proj-file\n', 'utf8')
    await writeFile(
      join(appDir, 'package.json'),
      JSON.stringify({
        name: 'env-printer',
        scripts: {
          print: 'bun -e "console.log(\'RESULT_JSON=\' + JSON.stringify({ wsOnly: process.env.WS_ONLY, shared: process.env.SHARED_KEY, overrideMe: process.env.OVERRIDE_ME, projFile: process.env.PROJ_FILE_ONLY, javaHome: process.env.JAVA_HOME }))"',
        },
      }),
      'utf8',
    )

    const core = new PrunCore({ prunHome: home })
    activeCores.push(core)

    // 先把两个伪 JDK 登记为自定义运行环境。
    await core.runtime.addCustomRuntime({ tool: 'java', path: jdk8 })
    await core.runtime.addCustomRuntime({ tool: 'java', path: jdk21 })

    // 配置工作区默认：envFile + env + toolVersions (java=21)。
    await core.store.registerWorkspace(ws)
    await core.store.updateWorkspace(ws, {
      defaults: {
        envFile: '.env.workspace',
        env: { SHARED_KEY: 'ws-inline', OVERRIDE_ME: 'ws-inline' },
        toolVersions: { java: '21' },
      },
    })

    const scan1 = await core.scanner.scan(ws, { refresh: true })
    const proj = scan1.projects.find((p) => p.name === 'env-printer')!
    expect(proj.effectiveToolVersions.java).toBe('21')

    // 配置单项目覆盖：envFile + env + java=8。
    await core.store.saveProjectSetting(ws, proj.id, {
      envFile: '.env.project',
      env: { OVERRIDE_ME: 'proj-inline' },
      toolVersions: { java: '8' },
    })

    const scan2 = await core.scanner.scan(ws, { refresh: true })
    const proj2 = scan2.projects.find((p) => p.name === 'env-printer')!
    expect(proj2.effectiveToolVersions.java).toBe('8')

    // 真实启动 oneshot 脚本并读取输出，校验 5 层环境变量与 JAVA_HOME 精确注入。
    const run = await core.runner.startProject({
      root: ws,
      projectId: proj2.id,
      taskId: 'script:print',
    })
    // 等待 oneshot 结束并落盘日志。
    for (let i = 0; i < 40; i += 1) {
      if (!core.runner.listActiveRuns(ws).some((r) => r.id === run.id)) break
      await Bun.sleep(100)
    }
    const { chunks } = await core.runner.readRunLogChunks(run.id, { fromFile: true })
    const output = chunks.map((c) => c.d).join('')
    const match = output.match(/RESULT_JSON=(\{[^\n]+\})/)
    expect(match).not.toBeNull()
    const parsed = JSON.parse(match![1]!) as Record<string, string>
    expect(parsed.wsOnly).toBe('from-ws-file')
    expect(parsed.shared).toBe('ws-inline')
    expect(parsed.projFile).toBe('from-proj-file')
    expect(parsed.overrideMe).toBe('proj-inline')
    expect(parsed.javaHome).toBe(jdk8)
  }, 15_000)
})

describe('v0.3.0 Daemon HTTP API：运行环境管理与工作区默认配置', () => {
  test('REST API 支持自定义运行环境 CRUD、prun 全局默认、工作区 defaults 与重置单项目覆盖', async () => {
    const home = await createTempDir('prun-api-home-')
    const ws = await createTempDir('prun-api-ws-')
    const jdk8 = await createMockJdk(ws, 'local-jdk8', 'openjdk version "1.8.0_402"')

    await mkdir(join(ws, 'web-app'), { recursive: true })
    await writeFile(join(ws, 'web-app', 'package.json'), JSON.stringify({ name: 'web-app', scripts: { dev: 'echo hi' } }), 'utf8')

    const daemon = await startDaemon({
      prunHome: home,
      port: 0,
      installSignalHandlers: false,
    })
    activeDaemons.push(daemon)
    const base = daemon.meta.url

    // 1. 登记工作区并更新工作区默认配置。
    const regRes = await fetch(`${base}/api/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: ws }),
    })
    expect(regRes.status).toBe(200)

    const patchRes = await fetch(`${base}/api/workspaces`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        root: ws,
        name: '我的微服务工作区',
        scanDepth: 5,
        defaults: {
          launchFrom: 'aggregator',
          manager: 'pnpm',
          env: { APP_ENV: 'dev' },
          toolVersions: { java: '8' },
        },
      }),
    })
    expect(patchRes.status).toBe(200)
    const patchJson = (await patchRes.json()) as {
      workspaces: Array<{
        root: string
        name: string
        scanDepth: number
        defaults?: { manager?: string; toolVersions?: Record<string, string> }
      }>
    }
    const updatedWs = patchJson.workspaces.find((w) => w.root === ws)!
    expect(updatedWs.name).toBe('我的微服务工作区')
    expect(updatedWs.scanDepth).toBe(5)
    expect(updatedWs.defaults?.manager).toBe('pnpm')
    expect(updatedWs.defaults?.toolVersions?.java).toBe('8')

    // 2. 运行环境管理接口：添加自定义 JDK 8、设为 prun 默认、查询、删除。
    const addRtRes = await fetch(`${base}/api/runtimes/custom`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'java', path: jdk8, label: 'Local JDK 8' }),
    })
    expect(addRtRes.status).toBe(200)
    const addRtJson = (await addRtRes.json()) as {
      record: { id: string; version: string }
      overview: { custom: unknown[] }
    }
    expect(addRtJson.record.version).toBe('1.8.0_402')
    expect(addRtJson.overview.custom.length).toBe(1)

    const setDefRes = await fetch(`${base}/api/runtimes/default`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'java', spec: '8' }),
    })
    expect(setDefRes.status).toBe(200)
    const setDefJson = (await setDefRes.json()) as { overview: { defaults: Record<string, string> } }
    expect(setDefJson.overview.defaults.java).toBe('8')

    const getRtRes = await fetch(`${base}/api/runtimes?refresh=1`)
    expect(getRtRes.status).toBe(200)

    const delRtRes = await fetch(`${base}/api/runtimes/custom?id=${encodeURIComponent(addRtJson.record.id)}`, {
      method: 'DELETE',
    })
    expect(delRtRes.status).toBe(200)
    const delRtJson = (await delRtRes.json()) as { overview: { custom: unknown[] } }
    expect(delRtJson.overview.custom.length).toBe(0)

    // 3. 保存单项目覆盖后调用 reset-projects 一键清空。
    const stateRes = await fetch(`${base}/api/state?root=${encodeURIComponent(ws)}&refresh=1`)
    const stateJson = (await stateRes.json()) as { workspace: { projects: Array<{ id: string; toolchain: string }> } }
    const webProj = stateJson.workspace.projects.find((p) => p.id.endsWith('web-app'))!
    // 应继承工作区默认 manager=pnpm。
    expect(webProj.toolchain).toBe('pnpm')

    await fetch(`${base}/api/projects/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: ws, projectId: webProj.id, manager: 'yarn', toolVersions: { node: '20' } }),
    })

    const resetRes = await fetch(`${base}/api/workspaces/reset-projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: ws }),
    })
    expect(resetRes.status).toBe(200)
    const resetJson = (await resetRes.json()) as { cleared: number }
    expect(resetJson.cleared).toBe(1)
  })
})
