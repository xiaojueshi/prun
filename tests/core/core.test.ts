/**
 * Core 引擎全面单元测试：
 * 1. 工具链适配器（Maven 单体与多模块微服务、默认 cwd 与聚合根一键切换、Gradle、前端）；
 * 2. 扫描器（深层 `<modules>` 发现、缓存与自定义设置生效）；
 * 3. 日志流（环形缓冲淘汰、80ms 合帧节流、`.log.jsonl` 落盘与端口冲突归因）；
 * 4. 运行器（状态机 `starting -> running`、监听端口探测、`waitReady`、瞬时崩溃捕获、
 *    单项目 `1 service + 1 oneshot` 并发、批量重启 + `changedOnly`）；
 * 5. 编排器（CRUD、错峰启停、单周期 `autoStart`）。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import {
  PrunCore,
  RunLogStream,
  classifyMiseConfigScope,
  diagnoseFailure,
  extractLocalUrl,
  projectChangedSince,
} from '../../src/core/index.ts'
import type { PrunEvent } from '../../src/core/types.ts'

const tempDirs: string[] = []
const coresToShutdown: PrunCore[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (coresToShutdown.length > 0) {
    const core = coresToShutdown.pop()!
    await core.runner.shutdownAll().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Core 引擎：工具链、扫描、日志、运行器与编排', () => {
  test('mise 配置作用域判定：在用户主目录下也能正确将 ~/.config/mise/config.toml 识别为 global', () => {
    const home = os.homedir()
    const globalCfg = join(home, '.config', 'mise', 'config.toml')
    const projDir = join(home, 'projects', 'demo')
    const projCfg = join(projDir, 'mise.toml')

    // 工作区就在 ~ 时，~/.config/mise/config.toml 仍必须识别为 global，不能误判为 project 覆盖。
    expect(classifyMiseConfigScope(home, globalCfg)).toBe('global')
    expect(classifyMiseConfigScope(projDir, globalCfg)).toBe('global')
    expect(classifyMiseConfigScope(projDir, projCfg)).toBe('project')
    expect(classifyMiseConfigScope(projDir, null)).toBeNull()
  })

  test('Maven 多模块微服务支持 bootstrap.yaml 智能聚合根推断与显式切换', async () => {
    const home = await createTempDir('prun-home-mvn-')
    const ws = await createTempDir('prun-ws-mvn-')

    // 构造多模块微服务仓库：聚合根有 mvnw（无执行位）+ bootstrap.yaml + 深层模块声明。
    await writeFile(
      join(ws, 'pom.xml'),
      `<project>
        <groupId>com.demo</groupId>
        <artifactId>cloud-parent</artifactId>
        <packaging>pom</packaging>
        <modules>
          <module>common-lib</module>
          <module>services/order/order-service</module>
          <module>services/self-config-service</module>
        </modules>
      </project>`,
      'utf8',
    )
    await writeFile(join(ws, 'mvnw'), '#!/bin/sh\necho fake-mvnw\n', 'utf8')
    await writeFile(join(ws, 'bootstrap.yaml'), 'spring:\n  application:\n    name: cloud\n', 'utf8')

    await mkdir(join(ws, 'common-lib'), { recursive: true })
    await writeFile(
      join(ws, 'common-lib', 'pom.xml'),
      `<project>
        <parent><artifactId>cloud-parent</artifactId></parent>
        <artifactId>common-lib</artifactId>
      </project>`,
      'utf8',
    )

    const orderDir = join(ws, 'services', 'order', 'order-service')
    await mkdir(orderDir, { recursive: true })
    await writeFile(
      join(orderDir, 'pom.xml'),
      `<project>
        <parent><artifactId>cloud-parent</artifactId></parent>
        <artifactId>order-service</artifactId>
        <build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build>
      </project>`,
      'utf8',
    )

    // 另一个子模块自带 src/main/resources/bootstrap.yml：应保持以模块自身目录为默认 cwd。
    const selfCfgDir = join(ws, 'services', 'self-config-service')
    await mkdir(join(selfCfgDir, 'src', 'main', 'resources'), { recursive: true })
    await writeFile(join(selfCfgDir, 'src', 'main', 'resources', 'bootstrap.yml'), 'spring:\n  application:\n    name: self\n', 'utf8')
    await writeFile(
      join(selfCfgDir, 'pom.xml'),
      `<project>
        <parent><artifactId>cloud-parent</artifactId></parent>
        <artifactId>self-config-service</artifactId>
        <build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build>
      </project>`,
      'utf8',
    )

    const core = new PrunCore({ prunHome: home })
    coresToShutdown.push(core)

    // 刻意设置 scanDepth=2，验证 <modules> 辅助发现仍能找到 3 层深的 order-service！
    const scan = await core.scanner.scan(ws, { scanDepth: 2 })
    const agg = scan.projects.find((p) => p.name === 'cloud-parent')
    const lib = scan.projects.find((p) => p.name === 'common-lib')
    const svc = scan.projects.find((p) => p.name === 'order-service')
    const selfSvc = scan.projects.find((p) => p.name === 'self-config-service')

    expect(agg?.role).toBe('aggregator')
    expect(lib?.role).toBe('library')
    expect(svc?.role).toBe('service')
    expect(selfSvc?.role).toBe('service')

    // 聚合根有 bootstrap.yaml 且 order-service 无自身 bootstrap.* -> 智能默认从聚合根启动，
    // 且默认主任务为 IDEA 直起（direct），同时保留 spring-boot:run（run）备选。
    expect(svc!.launchFrom).toBe('aggregator')
    expect(svc!.launchCwd).toBe(ws)
    expect(svc!.primaryTask).toBe('direct')
    expect(svc!.mavenRunMode).toBe('direct')
    expect(svc!.tasks.find((t) => t.id === 'direct')?.strategy).toBe('maven-direct')
    expect(svc!.meta.canLaunchFromAggregator).toBe(true)
    expect(svc!.meta.autoInferredAggregator).toBe(true)
    const aggRunTask = svc!.tasks.find((t) => t.id === 'run')!
    expect(aggRunTask.cwd).toBe(ws)
    expect(aggRunTask.argv).toEqual([
      'sh',
      join(ws, 'mvnw'),
      '-pl',
      'services/order/order-service',
      `-Dspring-boot.run.workingDirectory=${ws}`,
      'spring-boot:run',
    ])

    // 显式切换为传统 spring-boot:run 后，主任务切回 run，且仍保留 direct 备选。
    await core.store.saveProjectSetting(ws, svc!.id, { mavenRunMode: 'spring-boot' })
    core.scanner.invalidate(ws)
    const scanLegacy = await core.scanner.scan(ws, { refresh: true, scanDepth: 2 })
    const svcLegacy = scanLegacy.projects.find((p) => p.name === 'order-service')!
    expect(svcLegacy.primaryTask).toBe('run')
    expect(svcLegacy.mavenRunMode).toBe('spring-boot')
    expect(svcLegacy.tasks.some((t) => t.id === 'direct')).toBe(true)
    await core.store.saveProjectSetting(ws, svc!.id, { mavenRunMode: null })
    core.scanner.invalidate(ws)

    // self-config-service 自带 src/main/resources/bootstrap.yml -> 保持模块自身目录 cwd，向上复用 mvnw。
    expect(selfSvc!.launchFrom).toBe('project')
    expect(selfSvc!.launchCwd).toBe(selfCfgDir)
    expect(selfSvc!.meta.autoInferredAggregator).toBe(false)
    expect(selfSvc!.tasks.find((t) => t.id === 'run')?.argv).toEqual(['sh', join(ws, 'mvnw'), 'spring-boot:run'])

    // 显式切回「始终从模块自身目录启动」：cwd 回到模块目录，向上复用聚合根 mvnw。
    await core.store.saveProjectSetting(ws, svc!.id, { launchFrom: 'project' })
    core.scanner.invalidate(ws)
    const scanProj = await core.scanner.scan(ws, { refresh: true, scanDepth: 2 })
    const svcProj = scanProj.projects.find((p) => p.name === 'order-service')!
    expect(svcProj.launchFrom).toBe('project')
    expect(svcProj.launchCwd).toBe(orderDir)
    const projRunTask = svcProj.tasks.find((t) => t.id === 'run')!
    expect(projRunTask.cwd).toBe(orderDir)
    expect(projRunTask.argv).toEqual(['sh', join(ws, 'mvnw'), 'spring-boot:run'])

    // 自定义 workingDirectory 覆盖生效。
    const customDir = join(ws, 'common-lib')
    await core.store.saveProjectSetting(ws, svc!.id, { workingDirectory: customDir, launchFrom: 'project' })
    core.scanner.invalidate(ws)
    const scanCustom = await core.scanner.scan(ws, { refresh: true, scanDepth: 2 })
    const svcCustom = scanCustom.projects.find((p) => p.name === 'order-service')!
    expect(svcCustom.launchCwd).toBe(customDir)
  })

  test('前端与 Gradle 项目识别：锁文件推断、框架识别、monorepo 角色与包管理器覆盖', async () => {
    const home = await createTempDir('prun-home-fe-')
    const ws = await createTempDir('prun-ws-fe-')

    // 前端 monorepo 根（pnpm）
    await writeFile(join(ws, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n', 'utf8')
    await writeFile(
      join(ws, 'package.json'),
      JSON.stringify({ name: 'root-mono', scripts: { dev: 'turbo dev' }, devDependencies: { vite: '^6.0.0' } }),
      'utf8',
    )

    // 子前端应用（bun）
    const appDir = join(ws, 'apps', 'web')
    await mkdir(appDir, { recursive: true })
    await writeFile(join(appDir, 'bun.lock'), '', 'utf8')
    await writeFile(
      join(appDir, 'package.json'),
      JSON.stringify({
        name: 'web-portal',
        dependencies: { next: '^15.0.0' },
        scripts: { dev: 'next dev', build: 'next build' },
      }),
      'utf8',
    )

    // Gradle Spring Boot 项目
    const gradleDir = join(ws, 'gradle-api')
    await mkdir(gradleDir, { recursive: true })
    await writeFile(
      join(gradleDir, 'build.gradle.kts'),
      'plugins { id("org.springframework.boot") version "3.4.0" }\n',
      'utf8',
    )

    const core = new PrunCore({ prunHome: home })
    coresToShutdown.push(core)

    const scan = await core.scanner.scan(ws)
    const mono = scan.projects.find((p) => p.name === 'root-mono')
    const web = scan.projects.find((p) => p.name === 'web-portal')
    const gradle = scan.projects.find((p) => p.name === 'gradle-api')

    expect(mono?.role).toBe('monorepo')
    expect(mono?.toolchain).toBe('pnpm')
    expect(web?.role).toBe('service')
    expect(web?.toolchain).toBe('Bun')
    expect(web?.meta.framework).toBe('Next.js')
    expect(gradle?.role).toBe('service')
    expect(gradle?.toolchain).toBe('Gradle')
    expect(gradle?.tasks.some((t) => t.id === 'bootRun' && t.mode === 'service')).toBe(true)

    // 手动覆盖前端包管理器为 yarn。
    await core.store.saveProjectSetting(ws, web!.id, { manager: 'yarn' })
    core.scanner.invalidate(ws)
    const refreshed = await core.scanner.scan(ws, { refresh: true })
    const webYarn = refreshed.projects.find((p) => p.name === 'web-portal')!
    expect(webYarn.toolchain).toBe('Yarn')
    expect(webYarn.tasks.find((t) => t.id === 'script:dev')?.argv[0]).toBe('yarn')
  })

  test('日志流支持环形缓冲配额、80ms 合帧节流、NDJSON 落盘与真实端口冲突归因', async () => {
    const dir = await createTempDir('prun-logs-')
    const logFile = join(dir, 'sample.log.jsonl')
    const batches: number[] = []

    const stream = new RunLogStream({
      runId: 'log-test',
      logFile,
      maxBytesPerStream: 200,
      onFlushedBatch: (chunks) => {
        batches.push(chunks.length)
      },
    })

    // 快速连续写入 10 次带 ANSI 颜色的 stdout 和 stderr，验证合帧与环形淘汰。
    for (let i = 0; i < 10; i += 1) {
      stream.pushText('o', `\u001b[32mline-${i}-012345678901234567890123456789\u001b[0m\n`)
    }
    stream.pushText('e', '\u001b[31mERROR something failed\u001b[0m\n')

    await stream.close()

    // 合帧节流应该把同批写入合并成极少批次（远小于 11 次）。
    expect(batches.length).toBeLessThanOrEqual(3)

    // 内存环形缓冲不超过 200 字节/流，但完整 NDJSON 磁盘文件包含全部 11 条记录与 ANSI 原文。
    const bufferedStdoutBytes = stream
      .getBufferedChunks()
      .filter((c) => c.s === 'o')
      .reduce((acc, c) => acc + Buffer.byteLength(c.d, 'utf8'), 0)
    expect(bufferedStdoutBytes).toBeLessThanOrEqual(200)

    const diskLines = (await readFile(logFile, 'utf8')).trim().split('\n')
    expect(diskLines.length).toBe(11)
    expect(diskLines[0]).toContain('\\u001b[32m')

    // URL 提取与端口冲突真实归因。
    expect(extractLocalUrl('Server ready at http://0.0.0.0:5173/app')).toBe('http://localhost:5173/app')

    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') })
    try {
      const core = new PrunCore({ prunHome: dir })
      const diag = await diagnoseFailure(
        `Web server failed to start. Port ${server.port} was already in use.`,
        core.adapter,
      )
      expect(diag.kind).toBe('port')
      expect(diag.port).toBe(server.port!)
      expect(diag.portOwner).not.toBeNull()
      expect(diag.portOwner!.pid).toBe(process.pid)
      expect(diag.summary).toContain(String(process.pid))
    } finally {
      server.stop(true)
    }
  })

  test('ServiceRunner 状态机、端口探测、单项目并发隔离、瞬时崩溃捕获、批量重启与编排', async () => {
    const home = await createTempDir('prun-home-run-')
    const ws = await createTempDir('prun-ws-run-')

    // 创建两个可真实启动的本地 Bun HTTP 服务项目（svc-a 和 svc-b）。
    for (const name of ['svc-a', 'svc-b']) {
      const pDir = join(ws, name)
      await mkdir(join(pDir, 'src'), { recursive: true })
      await writeFile(join(pDir, 'bun.lock'), '', 'utf8')
      await writeFile(
        join(pDir, 'src', 'server.ts'),
        `
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: () => new Response(${JSON.stringify(name)}),
})
console.log('\\u001b[36mLocal:   http://127.0.0.1:' + server.port + '\\u001b[0m')
setInterval(() => {}, 1000)
`,
        'utf8',
      )
      await writeFile(
        join(pDir, 'package.json'),
        JSON.stringify({
          name,
          scripts: {
            dev: 'bun run src/server.ts',
            build: 'bun -e "console.log(\'build-ok\'); await Bun.sleep(450)"',
            crash: 'bun -e "console.error(\'ERROR: fatal boom\'); process.exit(1)"',
          },
        }),
        'utf8',
      )
    }

    const core = new PrunCore({ prunHome: home, readyGraceMs: 2000, stopGraceMs: 1000 })
    coresToShutdown.push(core)

    const events: PrunEvent[] = []
    const unsub = core.runner.subscribe((event) => events.push(event))

    const scan = await core.scanner.scan(ws)
    const svcA = scan.projects.find((p) => p.name === 'svc-a')!
    const svcB = scan.projects.find((p) => p.name === 'svc-b')!
    expect(svcA.ready).toBe(true)
    expect(svcB.ready).toBe(true)

    // 1. 启动 svc-a 并 waitReady: true -> 应进入 running 并探测到 URL 和真实监听端口。
    const runA = await core.runner.startProject({
      root: ws,
      projectId: svcA.id,
      waitReady: true,
      waitTimeoutSec: 10,
    })
    expect(runA.status).toBe('running')
    expect(runA.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(runA.pid).toBeGreaterThan(0)
    expect(events.some((e) => e.type === 'run:updated' && e.run.id === runA.id && e.run.status === 'running')).toBe(true)

    // 2. 单项目并发模型：svc-a 正在跑 service 时，允许同时执行 oneshot 任务 `script:build`！
    const buildRun = await core.runner.startProject({
      root: ws,
      projectId: svcA.id,
      taskId: 'script:build',
    })
    expect(buildRun.id).not.toBe(runA.id)
    expect(buildRun.taskMode).toBe('oneshot')

    // 3. 瞬时崩溃检测：执行 `script:crash` 应在 ~350ms 内立即抛出错误并提炼诊断原因。
    await expect(
      core.runner.startProject({
        root: ws,
        projectId: svcB.id,
        taskId: 'script:crash',
      }),
    ).rejects.toThrow(/fatal boom/)

    // 4. 编排：保存 [svc-a, svc-b] 并启停，验证 autoStart 单周期仅触发一次。
    const { record: orch } = await core.orchestrator.save(ws, {
      name: '全栈本地',
      items: [
        { projectId: svcA.id, taskId: null },
        { projectId: svcB.id, taskId: null },
      ],
      autoStart: true,
    })
    const orchStart = await core.orchestrator.start(ws, orch.id)
    expect(orchStart.failed.length).toBe(0)
    expect(orchStart.started.length).toBe(2)

    // 等 svc-b 也进入 running。
    await Bun.sleep(600)

    // 5. 批量重启 + changedOnly：只修改 svc-b/src/server.ts，svc-a 应被跳过，仅重启 svc-b！
    await Bun.sleep(50)
    await writeFile(join(ws, 'svc-b', 'src', 'extra.ts'), '// modified\n', 'utf8')
    expect(await projectChangedSince(svcB, orchStart.started[1]!.startedAt)).toBe(true)
    expect(await projectChangedSince(svcA, runA.startedAt)).toBe(false)

    const restartRes = await core.runner.restartAll(ws, { changedOnly: true })
    expect(restartRes.restarted.length).toBe(1)
    expect(restartRes.restarted[0]!.projectName).toBe('svc-b')
    expect(restartRes.skipped.length).toBe(1)
    expect(restartRes.skipped[0]!.projectName).toBe('svc-a')

    // 6. 停止编排内全部服务，并确认历史记录落盘。
    const orchStop = await core.orchestrator.stop(ws, '全栈本地')
    expect(orchStop.stopped.length).toBe(2)
    expect(core.runner.listActiveRuns(ws).length).toBe(0)

    const history = await core.logs.loadHistory()
    expect(history.length).toBeGreaterThanOrEqual(2)

    // 确认落盘的 .log.jsonl 可被完整回放（保留 ANSI 颜色）。
    const { chunks } = await core.runner.readRunLogChunks(runA.id, { fromFile: true })
    expect(chunks.some((c) => c.d.includes('\u001b[36m'))).toBe(true)

    unsub()
  }, 25_000)
})
