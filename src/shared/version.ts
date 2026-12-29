/**
 * `prun` 版本号与官方发布仓库元信息。
 *
 * 版本号默认取自 `package.json`，在 GitHub Actions 打包阶段也可通过
 * `bun build --compile --define __PRUN_BUILD_VERSION__='"x.y.z"'`（本机平台会自动附加 `--aot`）精确注入。
 *
 * @module shared/version
 */

import pkg from '../../package.json'

declare const __PRUN_BUILD_VERSION__: string | undefined

/** `prun` 当前版本号（不含 `v` 前缀）。 */
export const PRUN_VERSION: string =
  typeof __PRUN_BUILD_VERSION__ === 'string' && __PRUN_BUILD_VERSION__.trim().length > 0
    ? __PRUN_BUILD_VERSION__.trim().replace(/^v/i, '')
    : pkg.version

/** 官方 GitHub 仓库标识（`owner/repo`）。 */
export const PRUN_REPO = 'xiaojueshi/prun'

/** 官方 GitHub 仓库首页地址。 */
export const PRUN_GITHUB_URL = `https://github.com/${PRUN_REPO}`
