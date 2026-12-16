#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * e2e 运行记录的两个动作（记录由 e2e/harness/historyReporter.ts 边跑边写：一次运行 = 一行 `start`、每个跑完的
 * spec 文件一行 `file`、一行 `end`，同一个 `run` 串起来；中途被停掉的没有 `end`）：
 *
 *   node e2e/history.mjs triage <用例名或文件名的一段> <verdict> [说明] [--run <run>]
 *       给最近一次（或 `--run` 指定的那次）运行里名字含这段文字的失败用例补一条定性（`type: 'triage'`）。
 *       verdict 只认四种：
 *         regression  抓到了真问题（产品代码错了）
 *         stale       期望过时（产品是有意改的，测试没跟上）
 *         flaky       不稳定（重跑就过，或与时序有关）
 *         env         环境 / 测试设施的问题（内存、端口、构建产物、机器负载……）
 *
 *   node e2e/history.mjs summary
 *       按跑的目的（release / change / bisect / adhoc）汇总：跑了几次（几次被中途停掉）、花了多少分钟、几次有失败、
 *       失败按定性分别多少（还没定性的单列）；再列出内存峰值最高的几个 spec 文件。
 *
 *   node e2e/history.mjs timing [--runs 10] [--top 12]
 *       耗时可观测视图：最近全量 E2E 趋势（含环比 Δ）、最新全量按区域分布、Top N 最慢 spec 文件
 *       （含已记录的慢用例明细）以及对比上次全量涨幅最大的文件。
 *
 * 路径与 reporter 同一个：`SHUVIX_E2E_HISTORY`，缺省 `~/.shuvix-e2e/history.jsonl`。
 */
import { appendFileSync, existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

const VERDICTS = ['regression', 'stale', 'flaky', 'env']
const HEAVIEST = 8
const FULL_RUN_MIN_FILES = 100

/** 归一化历史记录里的 file 路径（兼容旧记录里不同 cwd 写出的 `../../apps/desktop/e2e/specs/...`） */
function normalizeFile(file) {
  if (typeof file !== 'string') return ''
  const norm = file.replace(/\\/g, '/')
  const marker = 'e2e/specs/'
  const idx = norm.lastIndexOf(marker)
  return idx >= 0 ? norm.slice(idx + marker.length) : norm
}

function fmtSec(ms) {
  return `${(ms / 1000).toFixed(1)}s`
}

function fmtMin(ms) {
  return `${(ms / 60000).toFixed(1)}m`
}

function fmtSignedSec(deltaMs) {
  const sign = deltaMs >= 0 ? '+' : '-'
  return `${sign}${(Math.abs(deltaMs) / 1000).toFixed(1)}s`
}

function parseIntFlag(args, flag, fallback) {
  const idx = args.indexOf(flag)
  if (idx < 0) return fallback
  const n = Number(args[idx + 1])
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function historyPath() {
  const configured = process.env.SHUVIX_E2E_HISTORY
  if (configured !== undefined) return configured.trim() || null
  return join(homedir(), '.shuvix-e2e', 'history.jsonl')
}

function readRecords(path) {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
}

/** 按 `run` 归拢：start / files / end（按开始时刻排序） */
function runsOf(records) {
  const runs = new Map()
  const runOf = (id) => {
    if (!runs.has(id)) runs.set(id, { id, start: undefined, files: [], end: undefined })
    return runs.get(id)
  }
  for (const r of records) {
    if (!r.run) continue
    if (r.type === 'start') runOf(r.run).start = r
    else if (r.type === 'file') runOf(r.run).files.push(r)
    else if (r.type === 'end') runOf(r.run).end = r
  }
  return [...runs.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
}

const failuresOf = (run) =>
  run.files.flatMap((f) => f.failures.map((x) => ({ file: f.file, ...x })))

function triage(path, records, args) {
  const runFlag = args.indexOf('--run')
  const runId = runFlag >= 0 ? args[runFlag + 1] : undefined
  const rest = runFlag >= 0 ? args.filter((_, i) => i !== runFlag && i !== runFlag + 1) : args
  const [needle, verdict, ...note] = rest
  if (!needle || !VERDICTS.includes(verdict)) {
    console.error(
      `usage: triage <test or file name part> <${VERDICTS.join('|')}> [note] [--run <run>]`
    )
    process.exit(2)
  }
  const runs = runsOf(records)
  const run = runId ? runs.find((r) => r.id === runId) : runs.at(-1)
  if (!run) {
    console.error(runId ? `no run ${runId}` : 'no runs recorded yet')
    process.exit(1)
  }
  const hits = failuresOf(run).filter((f) => f.name.includes(needle) || f.file.includes(needle))
  if (hits.length === 0) {
    console.error(`no failure in run ${run.id} matches "${needle}"`)
    process.exit(1)
  }
  for (const hit of hits) {
    const line = {
      v: 1,
      type: 'triage',
      at: new Date().toISOString(),
      run: run.id,
      file: hit.file,
      test: hit.name,
      verdict,
      ...(note.length ? { note: note.join(' ') } : {})
    }
    appendFileSync(path, `${JSON.stringify(line)}\n`)
    console.log(`${verdict}: ${hit.file} > ${hit.name}`)
  }
}

function summary(records) {
  const runs = runsOf(records)
  if (runs.length === 0) {
    console.log('no runs recorded yet')
    return
  }
  const verdictOf = new Map()
  for (const t of records.filter((r) => r.type === 'triage')) {
    verdictOf.set(`${t.run}\u0000${t.file}\u0000${t.test}`, t.verdict)
  }
  const byPurpose = new Map()
  for (const run of runs) {
    const purpose = run.start?.purpose ?? 'adhoc'
    const row = byPurpose.get(purpose) ?? {
      runs: 0,
      interrupted: 0,
      minutes: 0,
      failingRuns: 0,
      failures: 0,
      verdicts: Object.fromEntries([...VERDICTS, 'untriaged'].map((v) => [v, 0]))
    }
    row.runs += 1
    if (!run.end) row.interrupted += 1
    const ms = run.end?.durationMs ?? run.files.reduce((sum, f) => sum + (f.durationMs ?? 0), 0)
    row.minutes += ms / 60000
    const failures = failuresOf(run)
    if (failures.length > 0) row.failingRuns += 1
    row.failures += failures.length
    for (const f of failures) {
      row.verdicts[verdictOf.get(`${run.id}\u0000${f.file}\u0000${f.name}`) ?? 'untriaged'] += 1
    }
    byPurpose.set(purpose, row)
  }
  for (const [purpose, row] of byPurpose) {
    const verdicts = Object.entries(row.verdicts)
      .filter(([, n]) => n > 0)
      .map(([v, n]) => `${v} ${n}`)
      .join(', ')
    console.log(
      `${purpose}: ${row.runs} runs${row.interrupted ? ` (${row.interrupted} interrupted)` : ''}, ` +
        `${row.minutes.toFixed(1)} min, ${row.failingRuns} with failures, ${row.failures} failures` +
        (verdicts ? ` (${verdicts})` : '')
    )
  }
  const peaks = new Map()
  for (const run of runs) {
    for (const f of run.files) {
      if (typeof f.peakRssMb === 'number') {
        const key = normalizeFile(f.file)
        peaks.set(key, Math.max(peaks.get(key) ?? 0, f.peakRssMb))
      }
    }
  }
  if (peaks.size > 0) {
    console.log(`heaviest spec files (peak MB of the app's process tree):`)
    for (const [file, mb] of [...peaks].sort((a, b) => b[1] - a[1]).slice(0, HEAVIEST)) {
      console.log(`  ${String(mb).padStart(5)}  ${file}`)
    }
  }
}

function timing(records, args) {
  const maxRuns = parseIntFlag(args, '--runs', 10)
  const topN = parseIntFlag(args, '--top', 12)
  const runs = runsOf(records)
  const fullRuns = runs.filter(
    (r) => r.end && (r.start?.planned ?? 0) >= FULL_RUN_MIN_FILES && r.files.length > 0
  )
  if (fullRuns.length === 0) {
    console.log('no completed full e2e runs recorded yet')
    return
  }

  console.log(
    `Full E2E trend (last ${Math.min(maxRuns, fullRuns.length)} of ${fullRuns.length} completed runs):`
  )
  const recent = fullRuns.slice(-maxRuns)
  for (let i = 0; i < recent.length; i++) {
    const run = recent[i]
    const prev = i > 0 ? recent[i - 1] : fullRuns[fullRuns.length - recent.length - 1]
    const ms = run.end.durationMs
    const delta =
      prev && typeof prev.end?.durationMs === 'number'
        ? ` (${fmtSignedSec(ms - prev.end.durationMs).padStart(7)})`
        : '          '
    const date = run.id.slice(0, 16).replace('T', ' ')
    const sha = (run.start?.sha ?? '').slice(0, 8) || '--------'
    const purpose = run.start?.purpose ?? 'adhoc'
    const fails = failuresOf(run).length
    const failNote = fails > 0 ? `  [${fails} failed]` : ''
    console.log(
      `  ${date}  ${String(run.files.length).padStart(3)} files  ${fmtMin(ms).padStart(6)}${delta}  ${sha}  ${purpose}${failNote}`
    )
  }

  const latest = fullRuns.at(-1)
  const totalFileMs = latest.files.reduce((sum, f) => sum + (f.durationMs ?? 0), 0) || 1
  const byArea = new Map()
  for (const f of latest.files) {
    const file = normalizeFile(f.file)
    const area = file.split('/')[0] || f.area || 'unknown'
    const row = byArea.get(area) ?? { ms: 0, count: 0 }
    row.ms += f.durationMs ?? 0
    row.count += 1
    byArea.set(area, row)
  }
  console.log(
    `\nLatest full run by area (${latest.id.slice(0, 16).replace('T', ' ')}, total ${fmtMin(latest.end.durationMs)}):`
  )
  for (const [area, row] of [...byArea.entries()].sort((a, b) => b[1].ms - a[1].ms)) {
    const pct = ((row.ms / totalFileMs) * 100).toFixed(1).padStart(4)
    const avg = fmtSec(row.ms / row.count).padStart(5)
    console.log(
      `  ${area.padEnd(14)} ${fmtSec(row.ms).padStart(6)}  (${pct}%)  ${String(row.count).padStart(2)} files  avg ${avg}`
    )
  }

  console.log(`\nTop ${topN} slowest spec files (latest full run):`)
  const slowest = [...latest.files]
    .sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))
    .slice(0, topN)
  for (const f of slowest) {
    const file = normalizeFile(f.file)
    const inst = typeof f.instances === 'number' ? ` inst=${f.instances}` : ''
    const overhead =
      typeof f.testsDurationMs === 'number' && typeof f.durationMs === 'number'
        ? ` setup/hook=${fmtSec(Math.max(0, f.durationMs - f.testsDurationMs))}`
        : ''
    console.log(
      `  ${fmtSec(f.durationMs ?? 0).padStart(6)}  tests=${String(f.tests ?? 0).padStart(2)}${inst}${overhead}  ${file}`
    )
    if (Array.isArray(f.slowTests) && f.slowTests.length > 0) {
      for (const t of f.slowTests.slice(0, 3)) {
        console.log(`           └ ${fmtSec(t.durationMs).padStart(5)}  ${t.name}`)
      }
    }
  }

  const prev = fullRuns.length >= 2 ? fullRuns.at(-2) : null
  if (prev) {
    const prevMap = new Map(prev.files.map((f) => [normalizeFile(f.file), f.durationMs ?? 0]))
    const diffs = []
    for (const f of latest.files) {
      const file = normalizeFile(f.file)
      if (!prevMap.has(file)) continue
      const deltaMs = (f.durationMs ?? 0) - prevMap.get(file)
      if (Math.abs(deltaMs) >= 3000) diffs.push({ file, deltaMs, cur: f.durationMs ?? 0 })
    }
    const slower = diffs
      .filter((d) => d.deltaMs > 0)
      .sort((a, b) => b.deltaMs - a.deltaMs)
      .slice(0, 5)
    if (slower.length > 0) {
      console.log(
        `\nBiggest slowdowns vs previous full run (${prev.id.slice(0, 16).replace('T', ' ')}):`
      )
      for (const d of slower) {
        console.log(
          `  ${fmtSignedSec(d.deltaMs).padStart(7)}  (now ${fmtSec(d.cur).padStart(6)})  ${d.file}`
        )
      }
    }
  }
}

const path = historyPath()
if (!path) {
  console.error('SHUVIX_E2E_HISTORY is empty: history is off')
  process.exit(1)
}
const [command, ...args] = process.argv.slice(2)
const records = readRecords(path)
if (command === 'triage') triage(path, records, args)
else if (command === 'summary') summary(records)
else if (command === 'timing') timing(records, args)
else {
  console.error('usage: node e2e/history.mjs triage|summary|timing …')
  process.exit(2)
}
