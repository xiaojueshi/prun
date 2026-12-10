#!/usr/bin/env bun
/**
 * `prun` 单文件可执行二进制主入口。
 *
 * @module index
 */

import { runCli } from './cli/index.ts'

const exitCode = await runCli(process.argv.slice(2))
process.exit(exitCode)
