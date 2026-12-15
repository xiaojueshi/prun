/**
 * Maven IDEA 直起核心引擎与端到端运行测试：
 * 1. POM 坐标继承解析与 Spring Boot 插件配置提取；
 * 2. 主类 BFS 自动发现（优先 pom.xml > @SpringBootApplication > main，忽略注释）；
 * 3. Workspace Resolution（将 ~/.m2 同坐标 SNAPSHOT / 时间戳快照 jar 替换为兄弟模块 target/classes，跳过 classifier）；
 * 4. Java 8 Manifest-only JAR（72 字节 UTF-8 折行、目录尾斜杠、合法 ZIP）与 Java 9+ @argfile；
 * 5. ServiceRunner 两阶段直起流水线与 Orchestrator 同聚合根合并预编译。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import { join, resolve } from 'node:path'
import {
  PrunCore,
  buildMavenDirectPrebuildArgv,
  buildMavenDirectProvidedClasspathArgv,
  collectMavenReactorModules,
  createManifestClasspathJar,
  discoverSpringBootMainClasses,
  formatManifestHeader,
  parseJavaMajorVersion,
  parsePomCoordinates,
  parseSpringBootPluginConfig,
  prepareClasspathLaunchArgs,
  resolveDirectClasspath,
  splitJvmArgs,
} from '../../src/core/index.ts'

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

describe('Maven IDEA 直起引擎（maven-direct）', () => {
  test('POM 坐标解析：子模块省略 groupId/version 时正确回退 parent 且不误读 dependencies', () => {
    const childPom = `
      <project>
        <!-- <groupId>com.comment.ignored</groupId> -->
        <parent>
          <groupId>com.github</groupId>
          <artifactId>gift-parent</artifactId>
          <version>0.0.1-SNAPSHOT</version>
        </parent>
        <artifactId>gift-commons</artifactId>
        <dependencies>
          <dependency>
            <groupId>org.springframework.boot</groupId>
            <artifactId>spring-boot-starter</artifactId>
            <version>2.7.18</version>
          </dependency>
        </dependencies>
      </project>
    `
    const coords = parsePomCoordinates(childPom)
    expect(coords.groupId).toBe('com.github')
    expect(coords.artifactId).toBe('gift-commons')
    expect(coords.version).toBe('0.0.1-SNAPSHOT')
    expect(coords.packaging).toBe('jar')

    const pluginPom = `
      <project>
        <properties><start-class>com.demo.FallbackApp</start-class></properties>
        <build>
          <plugins>
            <plugin>
              <groupId>org.springframework.boot</groupId>
              <artifactId>spring-boot-maven-plugin</artifactId>
              <configuration>
                <mainClass>com.demo.AdminApplication</mainClass>
                <jvmArguments>-Xmx512m -Dfoo="bar baz"</jvmArguments>
                <arguments>--server.port=8081</arguments>
                <profiles><profile>dev</profile><profile>dm</profile></profiles>
              </configuration>
            </plugin>
          </plugins>
        </build>
      </project>
    `
    const cfg = parseSpringBootPluginConfig(pluginPom)
    expect(cfg.mainClass).toBe('com.demo.AdminApplication')
    expect(cfg.jvmArgs).toBe('-Xmx512m -Dfoo="bar baz"')
    expect(cfg.programArgs).toBe('--server.port=8081')
    expect(cfg.profiles).toEqual(['dev', 'dm'])
    expect(splitJvmArgs(cfg.jvmArgs)).toEqual(['-Xmx512m', '-Dfoo=bar baz'])
  })

  test('主类自动发现：按 pom > @SpringBootApplication > 普通 main 排序，忽略注释中的假注解', async () => {
    const modDir = await createTempDir('prun-main-')
    const pkgDir = join(modDir, 'src', 'main', 'java', 'com', 'github', 'admin')
    await mkdir(join(pkgDir, 'util'), { recursive: true })

    await writeFile(
      join(pkgDir, 'util', 'FakeComment.java'),
      `package com.github.admin.util;
      // @SpringBootApplication
      /* @SpringBootApplication */
      public class FakeComment {}
      `,
      'utf8',
    )
    await writeFile(
      join(pkgDir, 'util', 'ToolRunner.java'),
      `package com.github.admin.util;
      public class ToolRunner {
        public static void main(String[] args) {}
      }
      `,
      'utf8',
    )
    await writeFile(
      join(pkgDir, 'AdminApplication.java'),
      `package com.github.admin;
      import org.springframework.boot.autoconfigure.SpringBootApplication;
      @SpringBootApplication
      public class AdminApplication {
        public static void main(String[] args) {}
      }
      `,
      'utf8',
    )

    const discovered = await discoverSpringBootMainClasses(modDir)
    expect(discovered[0]).toBe('com.github.admin.AdminApplication')
    expect(discovered).toContain('com.github.admin.util.ToolRunner')
    expect(discovered).not.toContain('com.github.admin.util.FakeComment')
  })

  test('Workspace Resolution：精确替换 ~/.m2 兄弟模块 SNAPSHOT 与时间戳快照 jar，跳过 classifier 包', async () => {
    const repo = await createTempDir('prun-reactor-')
    const m2 = await createTempDir('prun-m2-')

    await writeFile(
      join(repo, 'pom.xml'),
      `<project>
        <groupId>com.github</groupId>
        <artifactId>gift-root</artifactId>
        <version>0.0.1-SNAPSHOT</version>
        <packaging>pom</packaging>
        <modules>
          <module>gift-commons</module>
          <module>gift-api</module>
          <module>gift-admin</module>
        </modules>
      </project>`,
      'utf8',
    )

    for (const mod of ['gift-commons', 'gift-api', 'gift-admin']) {
      await mkdir(join(repo, mod, 'target', 'classes'), { recursive: true })
      await writeFile(
        join(repo, mod, 'pom.xml'),
        `<project>
          <parent>
            <groupId>com.github</groupId>
            <artifactId>gift-root</artifactId>
            <version>0.0.1-SNAPSHOT</version>
          </parent>
          <artifactId>${mod}</artifactId>
        </project>`,
        'utf8',
      )
    }

    const reactorModules = await collectMavenReactorModules(repo)
    expect(reactorModules.length).toBe(4)

    const pollutedCommonsJar = join(m2, 'com', 'github', 'gift-commons', '0.0.1-SNAPSHOT', 'gift-commons-0.0.1-SNAPSHOT.jar')
    const tsApiJar = join(m2, 'com', 'github', 'gift-api', '0.0.1-SNAPSHOT', 'gift-api-0.0.1-20261214.200100-3.jar')
    const testsClassifierJar = join(m2, 'com', 'github', 'gift-commons', '0.0.1-SNAPSHOT', 'gift-commons-0.0.1-SNAPSHOT-tests.jar')
    const thirdPartyJar = join(m2, 'org', 'springframework', 'spring-core', '5.3.30', 'spring-core-5.3.30.jar')

    const rawCp = [pollutedCommonsJar, tsApiJar, testsClassifierJar, thirdPartyJar].join(':')
    const resolved = resolveDirectClasspath({
      targetModuleDir: join(repo, 'gift-admin'),
      rawClasspathText: rawCp,
      reactorModules,
      pathDelimiter: ':',
    })

    expect(resolved.entries[0]).toBe(resolve(join(repo, 'gift-admin', 'target', 'classes')))
    expect(resolved.entries).toContain(resolve(join(repo, 'gift-commons', 'target', 'classes')))
    expect(resolved.entries).toContain(resolve(join(repo, 'gift-api', 'target', 'classes')))
    expect(resolved.entries).not.toContain(resolve(pollutedCommonsJar))
    expect(resolved.entries).not.toContain(resolve(tsApiJar))
    // 带 classifier 的附属包与第三方依赖原样保留。
    expect(resolved.entries).toContain(resolve(testsClassifierJar))
    expect(resolved.entries).toContain(resolve(thirdPartyJar))
    expect(resolved.replacedModules.map((m) => m.artifactId).sort()).toEqual(['gift-api', 'gift-commons'])
  })

  test('Java 8 Manifest-only JAR（目录尾斜杠 + 72 字节 UTF-8 折行）与 Java 9+ @argfile', async () => {
    const tmp = await createTempDir('prun-cp-')
    const classesDir = join(tmp, '中文目录', 'target', 'classes')
    const jarFile = join(tmp, 'dep.jar')
    await mkdir(classesDir, { recursive: true })
    await writeFile(jarFile, 'dummy', 'utf8')

    // 校验 72 字节折行规范
    const folded = formatManifestHeader('Class-Path', 'a'.repeat(160))
    for (const line of folded.trimEnd().split('\r\n')) {
      expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(72)
    }

    // Java 8：生成 Manifest-only JAR
    const j8 = await prepareClasspathLaunchArgs({
      runId: 'run-j8',
      tmpDir: tmp,
      entries: [classesDir, jarFile],
      javaMajorVersion: 8,
    })
    expect(j8.mode).toBe('manifest-jar')
    expect(j8.cpArgs[0]).toBe('-cp')
    expect(j8.tempFiles.length).toBe(1)

    const zipBytes = await readFile(j8.tempFiles[0]!)
    // 验证 ZIP 魔数与未压缩的 MANIFEST.MF 内容包含目录尾斜杠
    expect(zipBytes.readUInt32LE(0)).toBe(0x04034b50)
    const manifestRaw = zipBytes.toString('utf8')
    expect(manifestRaw).toContain('META-INF/MANIFEST.MF')
    expect(manifestRaw).toContain('Manifest-Version: 1.0\r\n')
    const unfolded = manifestRaw.replace(/\r\n /g, '')
    expect(unfolded).toContain('/target/classes/ ')
    expect(unfolded).toContain('/dep.jar')

    // Java 9+：生成 @argfile
    const j17 = await prepareClasspathLaunchArgs({
      runId: 'run-j17',
      tmpDir: tmp,
      entries: [classesDir, jarFile],
      javaMajorVersion: 17,
      pathDelimiter: ':',
    })
    expect(j17.mode).toBe('argfile')
    expect(j17.cpArgs[0]?.startsWith('@')).toBe(true)
    const argText = await readFile(j17.tempFiles[0]!, 'utf8')
    expect(argText).toContain('-cp\n"')
    expect(argText).toContain(classesDir)

    // Java 版本号解析
    expect(parseJavaMajorVersion('java version "1.8.0_392"')).toBe(8)
    expect(parseJavaMajorVersion('openjdk version "17.0.10" 2024-01-16')).toBe(17)
    expect(parseJavaMajorVersion('openjdk version "21.0.2"')).toBe(21)

    // Prebuild 命令始终使用 -DincludeScope=runtime（绝不传非法的 -DexcludeScope=test）
    const mainArgv = buildMavenDirectPrebuildArgv({ mvn: ['mvn'], modulePaths: ['a', 'b'], includeProvidedScope: true })
    expect(mainArgv).toContain('-DincludeScope=runtime')
    expect(mainArgv).not.toContain('-DexcludeScope=test')
    const providedArgv = buildMavenDirectProvidedClasspathArgv({ mvn: ['mvn'], modulePaths: ['a', 'b'] })
    expect(providedArgv).toContain('-DincludeScope=compile')
    expect(providedArgv).toContain('-Dmdep.outputFile=target/prun.provided.classpath')
    expect(providedArgv).not.toContain('compile')
  })

  test('端到端：ServiceRunner IDEA 直起 Workspace Resolution 生效且 Orchestrator 合并预编译仅执行 1 次', async () => {
    if (process.platform === 'win32') return

    const home = await createTempDir('prun-home-direct-')
    const ws = await createTempDir('prun-ws-direct-')
    const fakeBin = await createTempDir('prun-bin-direct-')
    const m2 = await createTempDir('prun-m2-direct-')
    const mvnLog = join(tmpLogDir(home), 'mvn-invocations.log')
    const javaArgsLog = join(tmpLogDir(home), 'java-invocations.log')
    await mkdir(tmpLogDir(home), { recursive: true })

    // 构造模拟 java 可执行文件：响应 -version，启动时打印就绪提示并把参数/argfile 落盘。
    const fakeJava = join(fakeBin, 'java')
    await writeFile(
      fakeJava,
      `#!/bin/sh
if [ "$1" = "-version" ]; then
  echo 'openjdk version "17.0.10" 2024-01-16' >&2
  exit 0
fi
echo "ARGS:$*" >> "${javaArgsLog}"
for arg in "$@"; do
  case "$arg" in
    @*)
      f=\${arg#@}
      echo "ARGFILE:$(cat "$f")" >> "${javaArgsLog}"
      ;;
  esac
done
echo "Started MockApplication in 0.2 seconds"
sleep 10
`,
      'utf8',
    )
    await chmod(fakeJava, 0o755)

    // 构造模拟聚合根与两个微服务 + 一个公共库
    await writeFile(
      join(ws, 'pom.xml'),
      `<project>
        <groupId>com.github</groupId>
        <artifactId>gift-parent</artifactId>
        <version>0.0.1-SNAPSHOT</version>
        <packaging>pom</packaging>
        <modules>
          <module>gift-commons</module>
          <module>gift-admin</module>
          <module>gift-base</module>
        </modules>
      </project>`,
      'utf8',
    )
    await writeFile(join(ws, 'bootstrap.yaml'), 'spring:\n  application:\n    name: gift\n', 'utf8')

    await mkdir(join(ws, 'gift-commons', 'target', 'classes'), { recursive: true })
    await writeFile(
      join(ws, 'gift-commons', 'pom.xml'),
      `<project>
        <parent><groupId>com.github</groupId><artifactId>gift-parent</artifactId><version>0.0.1-SNAPSHOT</version></parent>
        <artifactId>gift-commons</artifactId>
      </project>`,
      'utf8',
    )

    for (const [mod, cls] of [['gift-admin', 'AdminApplication'], ['gift-base', 'BaseApplication']] as const) {
      await mkdir(join(ws, mod, 'src', 'main', 'java', 'com', 'github'), { recursive: true })
      await mkdir(join(ws, mod, 'target', 'classes'), { recursive: true })
      await writeFile(
        join(ws, mod, 'pom.xml'),
        `<project>
          <parent><groupId>com.github</groupId><artifactId>gift-parent</artifactId><version>0.0.1-SNAPSHOT</version></parent>
          <artifactId>${mod}</artifactId>
          <build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build>
        </project>`,
        'utf8',
      )
      await writeFile(
        join(ws, mod, 'src', 'main', 'java', 'com', 'github', `${cls}.java`),
        `package com.github;\n@SpringBootApplication\npublic class ${cls} { public static void main(String[] args) {} }\n`,
        'utf8',
      )
    }

    // 模拟子模块 gift-admin 自己也带了一份 mvnw，验证编排不会因此拆组或调用子模块 mvnw
    const subMvnw = join(ws, 'gift-admin', 'mvnw')
    await writeFile(subMvnw, `#!/bin/sh\necho "SUB_MVNW_CALLED" >> "${mvnLog}"\nexit 1\n`, 'utf8')
    await chmod(subMvnw, 0o755)

    const pollutedCommons = join(m2, 'com', 'github', 'gift-commons', '0.0.1-SNAPSHOT', 'gift-commons-0.0.1-SNAPSHOT.jar')
    const thirdParty = join(m2, 'org', 'demo', 'third', '1.0.0', 'third-1.0.0.jar')
    const providedJar = join(m2, 'org', 'demo', 'provided-only', '1.0.0', 'provided-only-1.0.0.jar')

    // 模拟聚合根 mvnw：记录调用参数，按 -Dmdep.outputFile 写出对应 classpath（拒绝非法 -DexcludeScope=test）
    const fakeMvnw = join(ws, 'mvnw')
    await writeFile(
      fakeMvnw,
      `#!/bin/sh
echo "MVN:$*" >> "${mvnLog}"
PL=""
OUT_FILE="target/prun.classpath"
SCOPE=""
while [ $# -gt 0 ]; do
  case "$1" in
    -pl)
      shift
      PL="$1"
      ;;
    -Dmdep.outputFile=*)
      OUT_FILE="\${1#-Dmdep.outputFile=}"
      ;;
    -DincludeScope=*)
      SCOPE="\${1#-DincludeScope=}"
      ;;
    -DexcludeScope=test)
      echo "ERROR: Excluding every artifact inside test resolution scope" >&2
      exit 1
      ;;
  esac
  shift
done
OLDIFS=$IFS
IFS=,
for m in $PL; do
  mkdir -p "$m/target/classes"
  if [ "$SCOPE" = "compile" ]; then
    printf '%s:%s' "${pollutedCommons}" "${providedJar}" > "$m/$OUT_FILE"
  else
    printf '%s:%s' "${pollutedCommons}" "${thirdParty}" > "$m/$OUT_FILE"
  fi
done
IFS=$OLDIFS
exit 0
`,
      'utf8',
    )
    await chmod(fakeMvnw, 0o755)

    const core = new PrunCore({ prunHome: home, readyGraceMs: 200 })
    coresToShutdown.push(core)
    await core.store.registerWorkspace(ws)
    await core.store.updateWorkspace(ws, {
      defaults: {
        includeProvidedScope: true,
        env: { PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}` },
      },
    })

    const scan = await core.scanner.scan(ws, { refresh: true })
    const admin = scan.projects.find((p) => p.name === 'gift-admin')!
    const base = scan.projects.find((p) => p.name === 'gift-base')!
    expect(admin.primaryTask).toBe('direct')
    expect(base.primaryTask).toBe('direct')

    // 保存包含两个同聚合根服务的编排并启动：
    // 1. 即使 gift-admin 自带 mvnw，也统一复用聚合根 mvnw 合并为同一批次（不拆组、不调用 subMvnw）；
    // 2. 开启 includeProvidedScope 时依次执行 runtime 编译与 compile(provided) 补充解析，共 2 次聚合根 mvnw 调用。
    const { record } = await core.orchestrator.save(ws, {
      name: 'all-services',
      items: [
        { projectId: admin.id, taskId: null, waitReady: true },
        { projectId: base.id, taskId: null, waitReady: true },
      ],
    })
    const res = await core.orchestrator.start(ws, record.id)
    expect(res.failed).toEqual([])
    expect(res.started.length).toBe(2)

    const mvnInvocations = (await readFile(mvnLog, 'utf8')).trim().split('\n')
    expect(mvnInvocations.length).toBe(2)
    expect(mvnInvocations.some((line) => line.includes('SUB_MVNW_CALLED'))).toBe(false)
    expect(mvnInvocations[0]).toContain('-pl gift-admin,gift-base -am')
    expect(mvnInvocations[0]).toContain('-DincludeScope=runtime')
    expect(mvnInvocations[0]).not.toContain('install')
    expect(mvnInvocations[1]).toContain('-pl gift-admin,gift-base -am')
    expect(mvnInvocations[1]).toContain('-DincludeScope=compile')
    expect(mvnInvocations[1]).toContain('-Dmdep.outputFile=target/prun.provided.classpath')

    // 验证直起 JVM 拿到的 argfile 同时包含兄弟模块 target/classes、runtime 依赖与 provided 依赖，且无污染 jar
    const javaInvocations = await readFile(javaArgsLog, 'utf8')
    expect(javaInvocations).toContain('com.github.AdminApplication')
    expect(javaInvocations).toContain('com.github.BaseApplication')
    expect(javaInvocations).toContain(resolve(join(ws, 'gift-commons', 'target', 'classes')))
    expect(javaInvocations).toContain(resolve(thirdParty))
    expect(javaInvocations).toContain(resolve(providedJar))
    expect(javaInvocations).not.toContain(pollutedCommons)

    await core.orchestrator.stop(ws, record.id)
  })
})

function tmpLogDir(home: string): string {
  return join(home, 'test-logs')
}
