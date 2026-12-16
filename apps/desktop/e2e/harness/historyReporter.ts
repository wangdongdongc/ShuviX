/**
 * e2e 运行记录 —— 每跑一次 e2e，在一份 JSONL 里追加几行，留着以后评估「e2e 在哪个阶段有用」。
 *
 * 记在仓库之外（缺省 `~/.shuvix-e2e/history.jsonl`，`SHUVIX_E2E_HISTORY` 改路径，设成空串就不记）：所有
 * worktree 与会话共用一份，换分支、删 worktree 都不丢。不是 `~/.shuvix` —— 那是应用自己的数据目录。
 *
 * 一次运行写成几行，同一个 `run`（开始时刻）串起来，**边跑边写**：中途被停掉的那一轮也留下跑完的那些文件。
 *   - `start`：为什么跑（`SHUVIX_E2E_PURPOSE`：release / change / bisect，缺省 adhoc）、提交、分支、工作区脏不脏、
 *     要跑几个文件；
 *   - `file`：每个 spec 文件跑完一行 —— 区域、结局、用时、用例数、失败的用例（全名 + 首行错误）、实例进程树的
 *     内存峰值与起了几个实例（harness 的 processTree 记下、这里读走）；
 *   - `end`：整轮的结局与用时（被停掉的那一轮没有这一行）。
 * 失败是什么性质（真回归 / 期望过时 / 不稳定 / 环境问题）跑的时候不知道，由修它的人事后补一行 `triage`
 * （`node e2e/history.mjs triage …`，见那个脚本）。
 *
 * 记录失败从不影响测试本身：写不进去只打一行警告。
 */
import { execFileSync } from 'child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join, relative } from 'path'
import { fileURLToPath } from 'url'
import type {
  Reporter,
  SerializedError,
  TestModule,
  TestRunEndReason,
  TestSpecification
} from 'vitest/node'
import { readMemRecord } from './processTree'

const ERROR_MAX = 300
/** 单条用例记录进 slowTests 的门槛（ms） */
const SLOW_TEST_THRESHOLD_MS = 5_000
/** 每个 spec 文件最多保留几条最慢用例 */
const SLOW_TEST_LIMIT = 5
/** 终端轻量提示的软参考线（仅打印提示，绝不作为硬门槛阻断） */
const SOFT_FILE_WARN_MS = 45_000
const SOFT_FULL_RUN_WARN_MS = 35 * 60_000
const FULL_RUN_MIN_FILES = 100
/** 锚定到仓库 e2e/specs，避免不同 cwd 跑出 `../../apps/desktop/e2e/specs/...` 重复键 */
const SPECS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'specs')

function normalizeSpecFile(moduleId: string): string {
  return relative(SPECS_DIR, moduleId).replace(/\\/g, '/')
}

function fmtDuration(ms: number): string {
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`
  return `${(ms / 1000).toFixed(1)}s`
}

/** 读取最近一次已完结的全量 E2E 耗时（ms），用于对比本次 Δ；读不到返回 null */
function previousFullRunMs(filePath: string | null, currentRun: string): number | null {
  if (!filePath || !existsSync(filePath)) return null
  try {
    const starts = new Map<string, number>()
    let lastMs: number | null = null
    for (const line of readFileSync(filePath, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let rec: { type?: string; run?: string; planned?: number; durationMs?: number }
      try {
        rec = JSON.parse(line)
      } catch {
        continue
      }
      if (!rec.run || rec.run === currentRun) continue
      if (rec.type === 'start' && typeof rec.planned === 'number') {
        starts.set(rec.run, rec.planned)
      } else if (
        rec.type === 'end' &&
        typeof rec.durationMs === 'number' &&
        (starts.get(rec.run) ?? 0) >= FULL_RUN_MIN_FILES
      ) {
        lastMs = rec.durationMs
      }
    }
    return lastMs
  } catch {
    return null
  }
}

/** 记录写到哪：环境变量优先（空串 = 不记） */
export function historyPath(): string | null {
  const configured = process.env.SHUVIX_E2E_HISTORY
  if (configured !== undefined) return configured.trim() || null
  return join(homedir(), '.shuvix-e2e', 'history.jsonl')
}

function git(args: string[]): string {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    return ''
  }
}

function firstLine(text: string | undefined): string {
  const line = (text ?? '').split('\n').find((l) => l.trim()) ?? ''
  return line.length > ERROR_MAX ? `${line.slice(0, ERROR_MAX)}…` : line
}

export default class HistoryReporter implements Reporter {
  private run = ''
  private startedAt = 0
  private planned = 0
  private completedFiles: Array<{ file: string; durationMs: number; tests: number }> = []
  private readonly path = historyPath()

  private write(record: Record<string, unknown>): void {
    if (!this.path) return
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      appendFileSync(this.path, `${JSON.stringify({ v: 1, run: this.run, ...record })}\n`)
    } catch (err) {
      console.warn(`[e2e history] could not write ${this.path}: ${(err as Error).message}`)
    }
  }

  onTestRunStart(specifications: ReadonlyArray<TestSpecification>): void {
    this.startedAt = Date.now()
    this.run = new Date(this.startedAt).toISOString()
    this.planned = specifications.length
    this.completedFiles = []
    this.write({
      type: 'start',
      purpose: process.env.SHUVIX_E2E_PURPOSE?.trim() || 'adhoc',
      sha: git(['rev-parse', 'HEAD']),
      branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
      dirty: git(['status', '--porcelain']) !== '',
      planned: specifications.length
    })
  }

  onTestModuleEnd(module: TestModule): void {
    const file = normalizeSpecFile(module.moduleId)
    const tests = [...module.children.allTests()]
    const mem = readMemRecord(module.moduleId)
    const durationMs = Math.round(module.diagnostic().duration)
    let testsDurationMs = 0
    const slowTests: Array<{ name: string; durationMs: number }> = []
    for (const test of tests) {
      const d = Math.round(test.diagnostic()?.duration ?? 0)
      testsDurationMs += d
      if (d >= SLOW_TEST_THRESHOLD_MS) {
        slowTests.push({ name: test.fullName, durationMs: d })
      }
    }
    slowTests.sort((a, b) => b.durationMs - a.durationMs)
    const topSlowTests = slowTests.slice(0, SLOW_TEST_LIMIT)
    this.completedFiles.push({ file, durationMs, tests: tests.length })
    this.write({
      type: 'file',
      file,
      area: file.split('/')[0] ?? '',
      state: module.state(),
      durationMs,
      testsDurationMs,
      tests: tests.length,
      failed: tests.filter((t) => t.result().state === 'failed').length,
      skipped: tests.filter((t) => t.result().state === 'skipped').length,
      failures: [...module.children.allTests('failed')].map((test) => ({
        name: test.fullName,
        error: firstLine(test.result().errors?.[0]?.message)
      })),
      ...(topSlowTests.length > 0 ? { slowTests: topSlowTests } : {}),
      ...(mem
        ? {
            peakRssMb: mem.peakRssMb,
            instances: mem.instances,
            killedStragglers: mem.killedStragglers,
            teardownMs: mem.teardownMs
          }
        : {})
    })
  }

  onTestRunEnd(
    _testModules: ReadonlyArray<TestModule>,
    unhandledErrors: ReadonlyArray<SerializedError>,
    reason: TestRunEndReason
  ): void {
    const totalMs = Date.now() - this.startedAt
    const prevFullMs =
      this.planned >= FULL_RUN_MIN_FILES ? previousFullRunMs(this.path, this.run) : null
    this.write({
      type: 'end',
      reason,
      durationMs: totalMs,
      unhandledErrors: unhandledErrors.map((e) => firstLine(e.message))
    })
    if (this.completedFiles.length === 0) return
    const delta =
      prevFullMs !== null
        ? ` (${totalMs >= prevFullMs ? '+' : '-'}${fmtDuration(Math.abs(totalMs - prevFullMs))} vs prev full)`
        : ''
    const overFull =
      this.planned >= FULL_RUN_MIN_FILES && totalMs > SOFT_FULL_RUN_WARN_MS
        ? ` [note: >${Math.round(SOFT_FULL_RUN_WARN_MS / 60_000)}m]`
        : ''
    console.log(
      `\n[e2e timing] ${this.completedFiles.length}/${this.planned} files in ${fmtDuration(totalMs)}${delta}${overFull}`
    )
    if (this.completedFiles.length > 1) {
      const slowest = [...this.completedFiles]
        .sort((a, b) => b.durationMs - a.durationMs)
        .slice(0, 5)
      for (const f of slowest) {
        const mark = f.durationMs >= SOFT_FILE_WARN_MS ? '  [slow]' : ''
        console.log(
          `  ${fmtDuration(f.durationMs).padStart(6)}  (${String(f.tests).padStart(2)} tests)  ${f.file}${mark}`
        )
      }
      console.log('  (run `npm run test:e2e:timing` for trend, area breakdown, and diffs)')
    }
  }
}
