/**
 * Maven IDEA 风格直起核心引擎（零 `mvn install`，不污染 `~/.m2`）。
 *
 * 完整还原 IntelliJ IDEA 运行 Spring Boot 多模块微服务的机制：
 * 1. 通过 Maven Reactor（`-pl <module> -am -DskipTests compile dependency:build-classpath`）增量编译并计算依赖；
 * 2. 执行 Workspace Resolution 双重保险替换，将同仓库兄弟模块一律映射为 `<siblingDir>/target/classes`；
 * 3. 自动发现入口主类（`pom.xml` 配置 → 源码 BFS 扫描 `@SpringBootApplication`）；
 * 4. 自适应缩短超长 Classpath（Java 9+ 使用 `@argfile`，Java 8 动态生成 Manifest-only JAR）；
 * 5. 按聚合根维度维护编译互斥锁，防止多服务并发编译写坏公共模块产物。
 *
 * @module core/toolchains/maven-direct
 */

import { existsSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Maven POM 坐标解析结果。 */
export interface MavenPomCoordinates {
  readonly groupId?: string
  readonly artifactId?: string
  readonly version?: string
  readonly packaging: string
  readonly parentGroupId?: string
  readonly parentVersion?: string
}

/** `pom.xml` 中解析出的 Spring Boot 插件运行配置。 */
export interface SpringBootPluginConfig {
  readonly mainClass?: string
  readonly jvmArgs?: string
  readonly programArgs?: string
  readonly profiles: readonly string[]
}

/** 聚合根 Reactor 内的单个 Maven 模块元信息。 */
export interface MavenReactorModule {
  readonly dir: string
  readonly modulePath: string
  readonly groupId: string | null
  readonly artifactId: string | null
  readonly version: string | null
  readonly packaging: string
}

/** Workspace Resolution 替换命中的兄弟模块记录。 */
export interface ReplacedSiblingModule {
  readonly artifactId: string
  readonly modulePath: string
  readonly targetClasses: string
}

/** Classpath 清洗与 Workspace Resolution 结果。 */
export interface ResolvedDirectClasspath {
  readonly entries: readonly string[]
  readonly replacedModules: readonly ReplacedSiblingModule[]
}

/** Classpath 启动参数准备结果（含待清理的临时文件列表）。 */
export interface PreparedClasspathLaunch {
  readonly cpArgs: readonly string[]
  readonly tempFiles: readonly string[]
  readonly mode: 'argfile' | 'manifest-jar' | 'inline'
}

/** 源码 BFS 扫描单模块最大文件数上限，避免超大仓库扫描拖慢响应。 */
const MAX_SOURCE_FILES_TO_SCAN = 300
/** Java 版本探测缓存（按可执行文件绝对路径缓存）。 */
const javaMajorVersionCache = new Map<string, number | null>()
/** 聚合根编译互斥锁队列（key 为规范化后的聚合根/模块目录）。 */
const aggregatorCompileLocks = new Map<string, Promise<void>>()

/** 预计算的 IEEE 802.3 CRC-32 查找表（供 Manifest-only JAR ZIP 打包使用）。 */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[i] = c >>> 0
  }
  return table
})()

/**
 * 去除 XML 注释，防止注释内的旧标签干扰 POM 解析。
 *
 * @param text 原始 XML 文本
 * @returns 去除注释后的文本
 */
function stripXmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '')
}

/** 提取 XML 中首个同名标签内容。 */
function xmlValue(text: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>\\s*([^<]+?)\\s*</${tag}>`).exec(text)
  return match === null ? undefined : match[1]?.trim()
}

/**
 * 提取 `pom.xml` 中 `<modules>` 声明的全部子模块相对路径。
 *
 * @param pomText `pom.xml` 文本内容
 * @returns 子模块相对路径数组
 */
export function parsePomModules(pomText: string): string[] {
  const clean = stripXmlComments(pomText)
  const modulesBlock = /<modules>([\s\S]*?)<\/modules>/.exec(clean)
  if (modulesBlock === null || modulesBlock[1] === undefined) return []
  const result: string[] = []
  const matches = modulesBlock[1].matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)
  for (const match of matches) {
    const rel = match[1]?.trim()
    if (rel !== undefined && rel.length > 0) result.push(rel)
  }
  return result
}

/**
 * 解析 `pom.xml` 的有效坐标（自动回退 `<parent>` 的 `<groupId>` 与 `<version>`，避免误读 `<dependencies>` 内坐标）。
 *
 * @param pomText `pom.xml` 文本内容
 * @returns 解析后的坐标对象
 */
export function parsePomCoordinates(pomText: string): MavenPomCoordinates {
  const clean = stripXmlComments(pomText)
  const parentBlock = /<parent>[\s\S]*?<\/parent>/.exec(clean)?.[0] ?? ''
  const parentGroupId = xmlValue(parentBlock, 'groupId')
  const parentVersion = xmlValue(parentBlock, 'version')

  // 剔除所有非顶层坐标块，确保仅匹配当前工程自身坐标。
  const topLevel = clean
    .replace(/<parent>[\s\S]*?<\/parent>/g, '')
    .replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '')
    .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '')
    .replace(/<build>[\s\S]*?<\/build>/g, '')
    .replace(/<reporting>[\s\S]*?<\/reporting>/g, '')
    .replace(/<profiles>[\s\S]*?<\/profiles>/g, '')
    .replace(/<repositories>[\s\S]*?<\/repositories>/g, '')
    .replace(/<pluginRepositories>[\s\S]*?<\/pluginRepositories>/g, '')
    .replace(/<distributionManagement>[\s\S]*?<\/distributionManagement>/g, '')
    .replace(/<scm>[\s\S]*?<\/scm>/g, '')
    .replace(/<developers>[\s\S]*?<\/developers>/g, '')
    .replace(/<contributors>[\s\S]*?<\/contributors>/g, '')
    .replace(/<licenses>[\s\S]*?<\/licenses>/g, '')

  const ownGroupId = xmlValue(topLevel, 'groupId')
  const ownArtifactId = xmlValue(topLevel, 'artifactId')
  const ownVersion = xmlValue(topLevel, 'version')
  const packaging = xmlValue(topLevel, 'packaging') ?? 'jar'

  return {
    groupId: ownGroupId ?? parentGroupId,
    artifactId: ownArtifactId,
    version: ownVersion ?? parentVersion,
    packaging,
    parentGroupId,
    parentVersion,
  }
}

/**
 * 解析 `pom.xml` 中与 Spring Boot 启动相关的配置（`<start-class>` 及 `spring-boot-maven-plugin` 配置项）。
 *
 * @param pomText `pom.xml` 文本内容
 * @returns 插件运行配置
 */
export function parseSpringBootPluginConfig(pomText: string): SpringBootPluginConfig {
  const clean = stripXmlComments(pomText)
  const propertiesBlock = /<properties>([\s\S]*?)<\/properties>/.exec(clean)?.[1] ?? ''
  const startClass = xmlValue(propertiesBlock, 'start-class')

  let pluginMainClass: string | undefined
  let jvmArgs: string | undefined
  let programArgs: string | undefined
  const profiles: string[] = []

  const pluginMatches = clean.matchAll(/<plugin>([\s\S]*?)<\/plugin>/g)
  for (const match of pluginMatches) {
    const body = match[1] ?? ''
    if (!/<artifactId>\s*spring-boot-maven-plugin\s*<\/artifactId>/.test(body)) continue
    const configBlock = /<configuration>([\s\S]*?)<\/configuration>/.exec(body)?.[1] ?? ''
    if (configBlock.length === 0) continue

    const mc = xmlValue(configBlock, 'mainClass')
    if (mc !== undefined && !mc.includes('${')) pluginMainClass = mc

    const jvm = xmlValue(configBlock, 'jvmArguments')
    if (jvm !== undefined && !jvm.includes('${')) jvmArgs = jvm.replace(/\s+/g, ' ').trim()

    const args = xmlValue(configBlock, 'arguments')
    if (args !== undefined && !args.includes('${')) programArgs = args.replace(/\s+/g, ' ').trim()

    const profilesBlock = /<profiles>([\s\S]*?)<\/profiles>/.exec(configBlock)?.[1]
    if (profilesBlock !== undefined) {
      const profileTags = [...profilesBlock.matchAll(/<profile>\s*([^<]+?)\s*<\/profile>/g)]
      if (profileTags.length > 0) {
        for (const tag of profileTags) {
          const val = tag[1]?.trim()
          if (val !== undefined && val.length > 0 && !val.includes('${')) profiles.push(val)
        }
      } else {
        for (const piece of profilesBlock.split(',')) {
          const val = piece.trim()
          if (val.length > 0 && !val.includes('${')) profiles.push(val)
        }
      }
    }
    break
  }

  const effectiveMain = pluginMainClass ?? (startClass !== undefined && !startClass.includes('${') ? startClass : undefined)
  return {
    mainClass: effectiveMain,
    jvmArgs,
    programArgs,
    profiles,
  }
}

/**
 * 从 Maven 聚合根递归收集整个 Reactor 内的所有模块（不受扫描器深度上限约束）。
 *
 * @param aggregatorDir 聚合根绝对路径
 * @returns Reactor 内全部模块元信息列表
 */
export async function collectMavenReactorModules(aggregatorDir: string): Promise<MavenReactorModule[]> {
  const rootDir = resolve(aggregatorDir)
  const visited = new Set<string>()
  const modules: MavenReactorModule[] = []

  const walk = async (
    currentDir: string,
    inheritedGroupId?: string,
    inheritedVersion?: string,
  ): Promise<void> => {
    const canonical = resolve(currentDir)
    if (visited.has(canonical)) return
    visited.add(canonical)

    let pomText: string
    try {
      pomText = await readFile(join(canonical, 'pom.xml'), 'utf8')
    } catch {
      return
    }

    const coords = parsePomCoordinates(pomText)
    const groupId = coords.groupId ?? inheritedGroupId ?? null
    const version = coords.version ?? inheritedVersion ?? null
    const rel = canonical === rootDir ? '.' : relative(rootDir, canonical).replace(/\\/g, '/')

    modules.push({
      dir: canonical,
      modulePath: rel.length === 0 ? '.' : rel,
      groupId,
      artifactId: coords.artifactId ?? null,
      version,
      packaging: coords.packaging,
    })

    const childPaths = parsePomModules(pomText)
    for (const childRel of childPaths) {
      const childDir = resolve(canonical, childRel)
      await walk(childDir, groupId ?? undefined, version ?? undefined)
    }
  }

  await walk(rootDir)
  return modules
}

/**
 * 自动发现 Maven 模块内的 Spring Boot 入口主类列表（按可信度排序）。
 *
 * 优先级：`pom.xml` 显式声明 > `@SpringBootApplication` > `@EnableAutoConfiguration` + `main` > 含 `main` 方法。
 *
 * @param moduleDir 模块绝对路径
 * @param pomText 可选已读取的 `pom.xml` 内容
 * @returns 去重且按优先级排序的主类全限定名数组
 */
export async function discoverSpringBootMainClasses(
  moduleDir: string,
  pomText?: string,
): Promise<string[]> {
  const tier0: string[] = []
  const tier1: string[] = []
  const tier2: string[] = []
  const tier3: string[] = []

  if (pomText !== undefined) {
    const cfg = parseSpringBootPluginConfig(pomText)
    if (cfg.mainClass !== undefined && cfg.mainClass.length > 0) {
      tier0.push(cfg.mainClass)
    }
  }

  const sourceRoots = [
    join(moduleDir, 'src', 'main', 'java'),
    join(moduleDir, 'src', 'main', 'kotlin'),
  ]

  let scannedFiles = 0
  for (const srcRoot of sourceRoots) {
    if (!existsSync(srcRoot)) continue
    const queue: string[] = [srcRoot]

    while (queue.length > 0 && scannedFiles < MAX_SOURCE_FILES_TO_SCAN) {
      const dir = queue.shift()!
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }

      // 同层先扫文件再入队子目录（BFS），Spring Boot 启动类通常位于根包最浅层。
      const files: string[] = []
      const subDirs: string[] = []
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (!entry.name.startsWith('.')) subDirs.push(join(dir, entry.name))
        } else if (entry.name.endsWith('.java') || entry.name.endsWith('.kt')) {
          files.push(join(dir, entry.name))
        }
      }

      for (const file of files) {
        if (scannedFiles >= MAX_SOURCE_FILES_TO_SCAN) break
        scannedFiles += 1
        let content: string
        try {
          content = await readFile(file, 'utf8')
        } catch {
          continue
        }

        // 快速预筛，避免对普通业务类跑正则去注释。
        const maybeApp = content.includes('SpringBootApplication')
          || content.includes('EnableAutoConfiguration')
          || content.includes('void main')
          || content.includes('fun main')
        if (!maybeApp) continue

        const stripped = stripJavaComments(content)
        const hasBootAnnotation = /@SpringBootApplication\b/.test(stripped)
        const hasAutoConfig = /@EnableAutoConfiguration\b/.test(stripped)
        const hasJavaMain = /\bpublic\s+static\s+void\s+main\s*\(/.test(stripped)
          || /\bstatic\s+public\s+void\s+main\s*\(/.test(stripped)
        const hasKotlinMain = /\bfun\s+main\s*\(/.test(stripped)

        if (!hasBootAnnotation && !hasJavaMain && !hasKotlinMain) continue

        const fqcn = extractFqcn(stripped, file, hasKotlinMain && !hasJavaMain)
        if (fqcn === null) continue

        if (hasBootAnnotation) {
          tier1.push(fqcn)
        } else if (hasAutoConfig && (hasJavaMain || hasKotlinMain)) {
          tier2.push(fqcn)
        } else if (hasJavaMain || hasKotlinMain) {
          tier3.push(fqcn)
        }
      }

      for (const sub of subDirs) {
        queue.push(sub)
      }
    }
  }

  return [...new Set([...tier0, ...tier1, ...tier2, ...tier3])]
}

/** 去除 Java/Kotlin 块注释与行注释（保留字符串字面量不误伤）。 */
function stripJavaComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\r\n]*/g, ' ')
}

/** 从已去注释的 Java/Kotlin 源码中提取全限定类名。 */
function extractFqcn(stripped: string, filePath: string, kotlinTopLevelFallback: boolean): string | null {
  const pkgMatch = /\bpackage\s+([A-Za-z_$][\w$.]*)\s*;?/.exec(stripped)
  const pkg = pkgMatch?.[1]?.trim() ?? ''

  const classMatch = /\b(?:public\s+|final\s+|abstract\s+|open\s+)*(?:class|object)\s+([A-Za-z_$][\w$]*)/.exec(stripped)
  let simpleName = classMatch?.[1]

  if (simpleName === undefined && kotlinTopLevelFallback && filePath.endsWith('.kt')) {
    const base = basename(filePath, '.kt')
    if (base.length > 0) simpleName = `${base}Kt`
  }
  if (simpleName === undefined) return null
  return pkg.length > 0 ? `${pkg}.${simpleName}` : simpleName
}

/**
 * 对 `dependency:build-classpath` 生成的依赖列表执行清洗与 Workspace Resolution 替换。
 *
 * 规则：
 * 1. 始终将 `<targetModuleDir>/target/classes` 置于首位；
 * 2. 任何命中本聚合根兄弟模块主构件坐标的 `~/.m2/.../*.jar`（含时间戳快照）一律强制替换为
 *    `<siblingDir>/target/classes`（前提是目录存在），跳过 `-tests.jar` 等带 classifier 的附属包；
 * 3. 保留原有顺序并去重。
 *
 * @param options 目标模块目录、原始 classpath 文本、聚合根模块表及可选路径分隔符
 * @returns 清洗后的 classpath 条目与命中的兄弟模块列表
 */
export function resolveDirectClasspath(options: {
  readonly targetModuleDir: string
  readonly rawClasspathText: string
  readonly reactorModules: readonly MavenReactorModule[]
  readonly pathDelimiter?: string
}): ResolvedDirectClasspath {
  const sep = options.pathDelimiter ?? delimiter
  const targetClasses = join(resolve(options.targetModuleDir), 'target', 'classes')
  const result: string[] = []
  const seen = new Set<string>()
  const replacedModules: ReplacedSiblingModule[] = []
  const replacedSet = new Set<string>()

  const pushUnique = (entry: string): void => {
    const normalized = resolve(entry)
    if (seen.has(normalized)) return
    seen.add(normalized)
    result.push(normalized)
  }

  pushUnique(targetClasses)

  const siblings = options.reactorModules.filter(
    (mod) => mod.packaging !== 'pom'
      && mod.groupId !== null
      && mod.artifactId !== null
      && resolve(mod.dir) !== resolve(options.targetModuleDir),
  )

  const rawEntries = options.rawClasspathText
    .replace(/\r?\n/g, sep)
    .split(sep)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)

  for (const entry of rawEntries) {
    const normalizedEntry = resolve(entry)
    // 如果本身已经是兄弟模块的 target/classes 目录，记录并保留。
    const directSibling = siblings.find(
      (mod) => resolve(join(mod.dir, 'target', 'classes')) === normalizedEntry,
    )
    if (directSibling !== undefined) {
      pushUnique(normalizedEntry)
      if (!replacedSet.has(directSibling.dir)) {
        replacedSet.add(directSibling.dir)
        replacedModules.push({
          artifactId: directSibling.artifactId!,
          modulePath: directSibling.modulePath,
          targetClasses: normalizedEntry,
        })
      }
      continue
    }

    if (entry.toLowerCase().endsWith('.jar')) {
      const matchedSibling = matchSiblingModuleJar(normalizedEntry, siblings)
      if (matchedSibling !== null) {
        const siblingClasses = join(matchedSibling.dir, 'target', 'classes')
        if (existsSync(siblingClasses)) {
          pushUnique(siblingClasses)
          if (!replacedSet.has(matchedSibling.dir)) {
            replacedSet.add(matchedSibling.dir)
            replacedModules.push({
              artifactId: matchedSibling.artifactId!,
              modulePath: matchedSibling.modulePath,
              targetClasses: siblingClasses,
            })
          }
          continue
        }
      }
    }

    pushUnique(normalizedEntry)
  }

  return {
    entries: result,
    replacedModules,
  }
}

/** 判定某个 `.jar` 路径是否精确匹配聚合根兄弟模块的主构件（排除带 classifier 的附属包）。 */
function matchSiblingModuleJar(
  jarPath: string,
  siblings: readonly MavenReactorModule[],
): MavenReactorModule | null {
  const unixPath = jarPath.replace(/\\/g, '/')
  const fileName = basename(jarPath)
  const versionDir = basename(dirname(jarPath))

  for (const mod of siblings) {
    const groupPath = mod.groupId!.replace(/\./g, '/')
    const artifactId = mod.artifactId!
    const coordSegment = `/${groupPath}/${artifactId}/`
    if (!unixPath.includes(coordSegment)) continue

    // 1. 标准主构件：`<artifactId>-<versionDir>.jar`
    if (fileName === `${artifactId}-${versionDir}.jar`) {
      return mod
    }
    // 2. 时间戳快照主构件：`<artifactId>-<baseVersion>-<YYYYMMDD.HHMMSS>-<build>.jar`
    if (versionDir.endsWith('-SNAPSHOT')) {
      const baseVersion = versionDir.slice(0, -'-SNAPSHOT'.length)
      const tsPattern = new RegExp(
        `^${escapeRegExp(artifactId)}-${escapeRegExp(baseVersion)}-\\d{8}\\.\\d{6}-\\d+\\.jar$`,
      )
      if (tsPattern.test(fileName)) {
        return mod
      }
    }
  }
  return null
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 探测指定 `java` 可执行文件的主版本号（例如 `1.8.0_392` → `8`，`17.0.10` → `17`，`21.0.2` → `21`）。
 *
 * @param javaExecutable `java` 可执行文件绝对路径或命令名
 * @param env 可选执行环境变量
 * @returns 主版本号；探测失败返回 `null`
 */
export async function detectJavaMajorVersion(
  javaExecutable: string,
  env?: Record<string, string>,
): Promise<number | null> {
  const cacheKey = resolve(javaExecutable)
  if (javaMajorVersionCache.has(cacheKey)) {
    return javaMajorVersionCache.get(cacheKey) ?? null
  }

  try {
    const proc = Bun.spawn([javaExecutable, '-version'], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: env ?? process.env,
      windowsHide: true,
    })
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const combined = `${stderr}\n${stdout}`
    const parsed = parseJavaMajorVersion(combined)
    javaMajorVersionCache.set(cacheKey, parsed)
    return parsed
  } catch {
    return null
  }
}

/**
 * 从 `java -version` 输出文本中解析 Java 主版本号。
 *
 * @param versionOutput `java -version` 输出文本
 * @returns 主版本号或 `null`
 */
export function parseJavaMajorVersion(versionOutput: string): number | null {
  const match = /version\s+"(\d+)(?:\.(\d+))?/i.exec(versionOutput)
  if (match === null) return null
  const first = Number(match[1])
  const second = match[2] !== undefined ? Number(match[2]) : null
  if (!Number.isFinite(first)) return null
  if (first === 1 && second !== null && Number.isFinite(second)) {
    return second
  }
  return first
}

/**
 * 按类 shell 规则拆分 JVM 参数字符串（支持单双引号与反斜杠转义）。
 *
 * @param raw 原始参数字符串
 * @returns 拆分后的参数数组
 */
export function splitJvmArgs(raw?: string | null): string[] {
  if (typeof raw !== 'string') return []
  const input = raw.trim()
  if (input.length === 0) return []

  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote !== null) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) args.push(current)
  return args
}

/**
 * 按 JAR Manifest 规范将单个 Header 行按 UTF-8 ≤ 72 字节安全折行（不切断多字节字符）。
 *
 * @param name Header 名称（如 `Class-Path`）
 * @param value Header 值
 * @returns 折行后的字符串（含末尾 `\r\n`）
 */
export function formatManifestHeader(name: string, value: string): string {
  const full = `${name}: ${value}`
  const lines: string[] = []
  let current = ''
  let currentBytes = 0
  let maxBytes = 72

  for (const ch of full) {
    const charBytes = Buffer.byteLength(ch, 'utf8')
    if (currentBytes + charBytes > maxBytes && current.length > 0) {
      lines.push(current)
      current = ` ${ch}`
      currentBytes = 1 + charBytes
      maxBytes = 72
    } else {
      current += ch
      currentBytes += charBytes
    }
  }
  if (current.length > 0) lines.push(current)
  return `${lines.join('\r\n')}\r\n`
}

/**
 * 动态生成仅含 `META-INF/MANIFEST.MF` 的 Manifest-only JAR（供 Java 8 解决超长 classpath 问题）。
 *
 * @param entries Classpath 条目列表（目录或 `.jar` 文件绝对路径）
 * @param jarPath 输出 `.jar` 文件绝对路径
 */
export async function createManifestClasspathJar(
  entries: readonly string[],
  jarPath: string,
): Promise<void> {
  const urls = entries.map((entry) => {
    const abs = resolve(entry)
    let isDir = false
    try {
      isDir = statSync(abs).isDirectory()
    } catch {
      isDir = !abs.toLowerCase().endsWith('.jar') && !abs.toLowerCase().endsWith('.zip')
    }
    let href = pathToFileURL(abs).href
    // JVM URLClassLoader 要求 Manifest Class-Path 中的目录 URL 必须以 `/` 结尾。
    if (isDir && !href.endsWith('/')) {
      href = `${href}/`
    }
    return href
  })

  const manifestText = [
    'Manifest-Version: 1.0\r\n',
    formatManifestHeader('Class-Path', urls.join(' ')),
    '\r\n',
  ].join('')

  const zipBuffer = buildSingleFileStoreZip('META-INF/MANIFEST.MF', Buffer.from(manifestText, 'utf8'))
  await mkdir(dirname(jarPath), { recursive: true })
  await writeFile(jarPath, zipBuffer)
}

/** 计算无符号 32 位 CRC-32 校验值。 */
function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** 纯 TypeScript 构造单文件无压缩（STORE）ZIP 二进制数据（零外部依赖）。 */
function buildSingleFileStoreZip(fileName: string, content: Buffer): Buffer {
  const nameBuf = Buffer.from(fileName, 'utf8')
  const checksum = crc32(content)
  const size = content.length

  // Local File Header (30 bytes + name)
  const lfh = Buffer.alloc(30 + nameBuf.length)
  lfh.writeUInt32LE(0x04034b50, 0) // Local file header signature
  lfh.writeUInt16LE(20, 4) // Version needed to extract (2.0)
  lfh.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
  lfh.writeUInt16LE(0, 8) // Compression method: STORE
  lfh.writeUInt16LE(0, 10) // Mod time
  lfh.writeUInt16LE(0, 12) // Mod date
  lfh.writeUInt32LE(checksum, 14) // CRC-32
  lfh.writeUInt32LE(size, 18) // Compressed size
  lfh.writeUInt32LE(size, 22) // Uncompressed size
  lfh.writeUInt16LE(nameBuf.length, 26) // File name length
  lfh.writeUInt16LE(0, 28) // Extra field length
  nameBuf.copy(lfh, 30)

  const cdOffset = lfh.length + size

  // Central Directory File Header (46 bytes + name)
  const cdfh = Buffer.alloc(46 + nameBuf.length)
  cdfh.writeUInt32LE(0x02014b50, 0) // Central directory header signature
  cdfh.writeUInt16LE(20, 4) // Version made by
  cdfh.writeUInt16LE(20, 6) // Version needed to extract
  cdfh.writeUInt16LE(0x0800, 8) // UTF-8 filename flag
  cdfh.writeUInt16LE(0, 10) // Compression method: STORE
  cdfh.writeUInt16LE(0, 12) // Mod time
  cdfh.writeUInt16LE(0, 14) // Mod date
  cdfh.writeUInt32LE(checksum, 16) // CRC-32
  cdfh.writeUInt32LE(size, 20) // Compressed size
  cdfh.writeUInt32LE(size, 24) // Uncompressed size
  cdfh.writeUInt16LE(nameBuf.length, 28) // File name length
  cdfh.writeUInt16LE(0, 30) // Extra field length
  cdfh.writeUInt16LE(0, 32) // File comment length
  cdfh.writeUInt16LE(0, 34) // Disk number start
  cdfh.writeUInt16LE(0, 36) // Internal file attributes
  cdfh.writeUInt32LE(0, 38) // External file attributes
  cdfh.writeUInt32LE(0, 42) // Relative offset of local header
  nameBuf.copy(cdfh, 46)

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0) // EOCD signature
  eocd.writeUInt16LE(0, 4) // Number of this disk
  eocd.writeUInt16LE(0, 6) // Disk where central directory starts
  eocd.writeUInt16LE(1, 8) // Total entries on this disk
  eocd.writeUInt16LE(1, 10) // Total entries
  eocd.writeUInt32LE(cdfh.length, 12) // Size of central directory
  eocd.writeUInt32LE(cdOffset, 16) // Offset of start of central directory
  eocd.writeUInt16LE(0, 20) // Comment length

  return Buffer.concat([lfh, content, cdfh, eocd])
}

/**
 * 按 Java 主版本与平台自适应准备 JVM Classpath 启动参数。
 *
 * - Java 9+：生成 `@argfile`；
 * - Java 8（或 Windows 超长 / 未知版本超长）：生成 Manifest-only `classpath.jar`；
 * - POSIX 且版本未知且 classpath 短于 16KB：直接内联 `-cp`。
 *
 * @param options 运行 ID、临时目录、classpath 条目、Java 主版本与平台标识
 * @returns 启动参数向量与待清理的临时文件列表
 */
export async function prepareClasspathLaunchArgs(options: {
  readonly runId: string
  readonly tmpDir: string
  readonly entries: readonly string[]
  readonly javaMajorVersion: number | null
  readonly isWindows?: boolean
  readonly pathDelimiter?: string
}): Promise<PreparedClasspathLaunch> {
  const isWindows = options.isWindows ?? process.platform === 'win32'
  const sep = options.pathDelimiter ?? delimiter
  const joined = options.entries.join(sep)

  if (options.javaMajorVersion !== null && options.javaMajorVersion >= 9) {
    await mkdir(options.tmpDir, { recursive: true })
    const argFilePath = join(options.tmpDir, `${options.runId}.argfile`)
    const escaped = joined.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    await writeFile(argFilePath, `-cp\n"${escaped}"\n`, 'utf8')
    return {
      cpArgs: [`@${argFilePath}`],
      tempFiles: [argFilePath],
      mode: 'argfile',
    }
  }

  if (options.javaMajorVersion === 8 || isWindows || joined.length >= 16_384) {
    await mkdir(options.tmpDir, { recursive: true })
    const jarPath = join(options.tmpDir, `${options.runId}-classpath.jar`)
    await createManifestClasspathJar(options.entries, jarPath)
    return {
      cpArgs: ['-cp', jarPath],
      tempFiles: [jarPath],
      mode: 'manifest-jar',
    }
  }

  return {
    cpArgs: ['-cp', joined],
    tempFiles: [],
    mode: 'inline',
  }
}

/**
 * 构造 IDEA 直起前置的 Maven Reactor 编译与 Classpath 导出命令向量（零 `install`）。
 *
 * 主预编译始终使用 `-DincludeScope=runtime`（`compile + runtime`）输出 `target/prun.classpath`；
 * 若需要包含 `provided` 作用域依赖，应紧接着再调用 {@link buildMavenDirectProvidedClasspathArgv}
 * 导出 `target/prun.provided.classpath` 并与主 classpath 合并去重（`maven-dependency-plugin` 不允许 `-DexcludeScope=test`）。
 *
 * @param options Maven 命令前缀、可选模块相对路径列表（多模块时必填）
 * @returns 完整命令向量
 */
export function buildMavenDirectPrebuildArgv(options: {
  readonly mvn: readonly string[]
  readonly modulePaths?: readonly string[]
  readonly includeProvidedScope?: boolean
}): string[] {
  const mods = (options.modulePaths ?? []).filter((m) => m.length > 0 && m !== '.')
  if (mods.length > 0) {
    return [
      ...options.mvn,
      '-pl',
      mods.join(','),
      '-am',
      '-DskipTests',
      'compile',
      'dependency:build-classpath',
      '-DincludeScope=runtime',
      '-Dmdep.outputFile=target/prun.classpath',
    ]
  }
  return [
    ...options.mvn,
    '-DskipTests',
    'compile',
    'dependency:build-classpath',
    '-DincludeScope=runtime',
    '-Dmdep.outputFile=target/prun.classpath',
  ]
}

/**
 * 构造 IDEA 直起补充解析 `provided` 作用域依赖的轻量 Maven 命令向量（不重复执行 `compile` 阶段）。
 *
 * 输出至 `target/prun.provided.classpath`（`compile + provided + system`），
 * 与主预编译输出的 `target/prun.classpath`（`compile + runtime`）取并集后即精确等价于
 * `compile ∪ runtime ∪ provided ∪ system`（彻底排除 `test`）。
 *
 * @param options Maven 命令前缀与可选模块相对路径列表
 * @returns 完整命令向量
 */
export function buildMavenDirectProvidedClasspathArgv(options: {
  readonly mvn: readonly string[]
  readonly modulePaths?: readonly string[]
}): string[] {
  const mods = (options.modulePaths ?? []).filter((m) => m.length > 0 && m !== '.')
  if (mods.length > 0) {
    return [
      ...options.mvn,
      '-pl',
      mods.join(','),
      '-am',
      'dependency:build-classpath',
      '-DincludeScope=compile',
      '-Dmdep.outputFile=target/prun.provided.classpath',
    ]
  }
  return [
    ...options.mvn,
    'dependency:build-classpath',
    '-DincludeScope=compile',
    '-Dmdep.outputFile=target/prun.provided.classpath',
  ]
}

/**
 * 在指定聚合根（或单体模块目录）的互斥锁内串行执行编译操作，避免并发写坏公共模块 `target/classes`。
 *
 * @param lockDir 聚合根或模块绝对路径
 * @param fn 受保护的异步编译任务
 * @returns 任务返回值
 */
export async function withAggregatorCompileLock<T>(
  lockDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = resolve(lockDir)
  const prev = aggregatorCompileLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate
  })
  const tail = prev.then(() => gate, () => gate)
  aggregatorCompileLocks.set(key, tail)

  await prev.catch(() => undefined)
  try {
    return await fn()
  } finally {
    release()
    if (aggregatorCompileLocks.get(key) === tail) {
      aggregatorCompileLocks.delete(key)
    }
  }
}
