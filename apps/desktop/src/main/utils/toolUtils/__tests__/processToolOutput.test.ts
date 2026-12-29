/**
 * DPO / TR-SPILL —— 桌面落盘口（`desktopSpillSink`）：经执行面 `ExecClient` 写入
 * `shuvix://tool-result/<sessionId>/<fileName>.txt`，返回模型可用的逻辑资源定位符
 * `shuvix://tool-result/<fileName>.txt`，不在控制面本地目录沉淀文件。
 */
import { describe, it, expect, afterAll, vi } from 'vitest'
import { existsSync, rmSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import type { ExecClient } from '@shuvix/exec-client'

const USER_DATA_DIR = join(tmpdir(), `shuvix-dpo-test-${Date.now()}`)

vi.mock('electron', () => ({
  app: { getPath: () => USER_DATA_DIR, getVersion: () => '9.9.9' }
}))

import {
  truncateMiddle,
  truncateKeepStart,
  truncateKeepEnd,
  formatSize,
  processToolOutput as sharedProcessToolOutput,
  DEFAULT_MAX_LINES,
  DEFAULT_MAX_BYTES,
  type ProcessToolOutputResult,
  type TruncateStrategy
} from '@shuvix/agent-runtime'
import { desktopSpillSink, spillFileName, taskLogFileName } from '../processToolOutput'

interface FakeExecStore {
  files: Map<string, Uint8Array>
  writeBytes: ReturnType<typeof vi.fn>
  getExecClient: () => Promise<ExecClient>
}

function createFakeExecStore(opts: { failWrite?: Error } = {}): FakeExecStore {
  const files = new Map<string, Uint8Array>()
  const writeBytes = vi.fn(async (path: string, data: Uint8Array) => {
    if (opts.failWrite) throw opts.failWrite
    files.set(path, new Uint8Array(data))
    return { bytes_written: data.byteLength, mtime_ms: Date.now() }
  })
  const client = { writeBytes } as unknown as ExecClient
  return {
    files,
    writeBytes,
    getExecClient: vi.fn(async () => client)
  }
}

function processToolOutput(opts: {
  sessionId: string
  toolCallId: string
  fullText: string
  strategy: TruncateStrategy
  maxLines?: number
  maxBytes?: number
  spill?: boolean
  getExecClient?: () => Promise<ExecClient>
}): Promise<ProcessToolOutputResult> {
  return sharedProcessToolOutput({
    toolCallId: opts.toolCallId,
    fullText: opts.fullText,
    strategy: opts.strategy,
    maxLines: opts.maxLines,
    maxBytes: opts.maxBytes,
    sink: opts.spill === false ? undefined : desktopSpillSink(opts.sessionId, opts.getExecClient)
  })
}

const byteLen = (s: string): number => new TextEncoder().encode(s).length
const decoder = new TextDecoder('utf-8')
const resultsDir = (sessionId: string): string => join(USER_DATA_DIR, 'tool_results', sessionId)

const EMOJI = String.fromCodePoint(0x1f600)
const BIG = Array.from(
  { length: 3000 },
  (_, i) => `行${String(i).padStart(4, '0')} ${EMOJI} payload-${i}`
).join('\n')
const MID = Array.from({ length: 150 }, (_, i) =>
  `m${String(i).padStart(3, '0')}`.padEnd(100, 'w')
).join('\n')

const header = (full: string): string =>
  `[Output truncated: ${full.split('\n').length} lines / ${formatSize(byteLen(full))}]`

const bodyOf = (text: string): string => text.slice(text.indexOf('\n\n') + 2)

afterAll(() => rmSync(USER_DATA_DIR, { recursive: true, force: true }))

describe('TR-SPILL-01 / DPO 缺省落盘到执行面', () => {
  it('TR-SPILL-01: 超限文本经注入的 getExecClient 写入执行面 URI，返回逻辑定位符且控制面本地无新增文件', async () => {
    const sid = 'dpo-1'
    const store = createFakeExecStore()
    const r = await processToolOutput({
      sessionId: sid,
      toolCallId: 'call_dpo1',
      fullText: BIG,
      strategy: 'middle',
      getExecClient: store.getExecClient
    })

    expect(store.writeBytes).toHaveBeenCalledTimes(1)
    expect(store.writeBytes).toHaveBeenCalledWith(
      'shuvix://tool-result/dpo-1/call_dpo1.txt',
      expect.any(Uint8Array),
      { createDirs: true }
    )
    const written = store.files.get('shuvix://tool-result/dpo-1/call_dpo1.txt')
    expect(written).toBeDefined()
    expect(decoder.decode(written!)).toBe(BIG)

    expect(r.persisted).toBe(true)
    expect(r.truncated).toBe(true)
    expect(r.locator).toBe('shuvix://tool-result/call_dpo1.txt')
    expect(r.text).toContain('[Full output saved to: shuvix://tool-result/call_dpo1.txt]')
    expect(r.text).not.toContain(USER_DATA_DIR)
    expect(r.text).toMatch(/Read tool/i)
    // 控制面本地 tool_results 目录无任何新增文件
    expect(existsSync(join(USER_DATA_DIR, 'tool_results'))).toBe(false)
  })

  it('DPO-2 spill: true 与不传 spill 同义', async () => {
    const sid = 'dpo-2'
    const store = createFakeExecStore()
    const r = await processToolOutput({
      sessionId: sid,
      toolCallId: 'call_dpo2',
      fullText: BIG,
      strategy: 'middle',
      spill: true,
      getExecClient: store.getExecClient
    })

    expect(decoder.decode(store.files.get('shuvix://tool-result/dpo-2/call_dpo2.txt')!)).toBe(BIG)
    expect(r.persisted).toBe(true)
    expect(r.text).toContain('[Full output saved to: shuvix://tool-result/call_dpo2.txt]')
    expect(existsSync(resultsDir(sid))).toBe(false)
  })
})

describe('DPO spill: false —— 只在内存里截断', () => {
  it('DPO-3 超限：不触发执行面写、不指路，正文恰是 truncateMiddle 的结果', async () => {
    const sid = 'dpo-3'
    const store = createFakeExecStore()
    const r = await processToolOutput({
      sessionId: sid,
      toolCallId: 'call_dpo3',
      fullText: BIG,
      strategy: 'middle',
      spill: false,
      getExecClient: store.getExecClient
    })

    expect(store.writeBytes).not.toHaveBeenCalled()
    expect(existsSync(resultsDir(sid))).toBe(false)
    expect(r.truncated).toBe(true)
    expect(r.persisted).toBe(false)
    expect(r.text).toBe(
      `${header(BIG)}\n\n${truncateMiddle(BIG, DEFAULT_MAX_LINES, DEFAULT_MAX_BYTES).text}`
    )
    expect(r.text).not.toContain('Full output saved')
    expect(r.text).not.toMatch(/Read tool/i)
    expect(r.text).not.toContain('IMPORTANT')
  })

  it('DPO-4 未超限：文本原样，同样不写', async () => {
    const sid = 'dpo-4'
    const store = createFakeExecStore()
    const r = await processToolOutput({
      sessionId: sid,
      toolCallId: 'call_dpo4',
      fullText: MID,
      strategy: 'middle',
      spill: false,
      getExecClient: store.getExecClient
    })

    expect(r.text).toBe(MID)
    expect(r.truncated).toBe(false)
    expect(r.persisted).toBe(false)
    expect(store.writeBytes).not.toHaveBeenCalled()
  })

  it('DPO-5 spill: true 但未超限 → 不调 execClient', async () => {
    const sid = 'dpo-5'
    const store = createFakeExecStore()
    const r = await processToolOutput({
      sessionId: sid,
      toolCallId: 'call_dpo5',
      fullText: MID,
      strategy: 'middle',
      spill: true,
      getExecClient: store.getExecClient
    })

    expect(r.text).toBe(MID)
    expect(r.truncated).toBe(false)
    expect(store.writeBytes).not.toHaveBeenCalled()
  })

  it('DPO-8 strategy keep-start / keep-end 照常生效', async () => {
    const start = await processToolOutput({
      sessionId: 'dpo-8a',
      toolCallId: 'call_dpo8a',
      fullText: BIG,
      strategy: 'keep-start',
      spill: false
    })
    expect(start.text).toBe(
      `${header(BIG)}\n\n${truncateKeepStart(BIG, DEFAULT_MAX_LINES, DEFAULT_MAX_BYTES).text}`
    )

    const end = await processToolOutput({
      sessionId: 'dpo-8b',
      toolCallId: 'call_dpo8b',
      fullText: BIG,
      strategy: 'keep-end',
      spill: false
    })
    expect(end.text).toBe(
      `${header(BIG)}\n\n${truncateKeepEnd(BIG, DEFAULT_MAX_LINES, DEFAULT_MAX_BYTES).text}`
    )
  })
})

describe('DPO 工具自带的上限', () => {
  it('DPO-6 maxLines / maxBytes 在两种模式下都生效', async () => {
    expect(
      (
        await processToolOutput({
          sessionId: 'dpo-6pre',
          toolCallId: 'call_pre',
          fullText: MID,
          strategy: 'middle',
          spill: false
        })
      ).truncated
    ).toBe(false)

    const memory = await processToolOutput({
      sessionId: 'dpo-6a',
      toolCallId: 'call_dpo6a',
      fullText: MID,
      strategy: 'middle',
      maxLines: 100,
      maxBytes: 4096,
      spill: false
    })
    expect(memory.truncated).toBe(true)
    expect(byteLen(bodyOf(memory.text))).toBeLessThanOrEqual(4096)

    const store = createFakeExecStore()
    const spilled = await processToolOutput({
      sessionId: 'dpo-6b',
      toolCallId: 'call_dpo6b',
      fullText: MID,
      strategy: 'middle',
      maxLines: 100,
      maxBytes: 4096,
      spill: true,
      getExecClient: store.getExecClient
    })
    expect(spilled.persisted).toBe(true)
    expect(decoder.decode(store.files.get('shuvix://tool-result/dpo-6b/call_dpo6b.txt')!)).toBe(MID)
    expect(byteLen(bodyOf(spilled.text))).toBeLessThanOrEqual(4096)
  })
})

describe('TR-SPILL-02: desktopSpillSink 异常与非法会话 id 降级', () => {
  it.each(['', '../escape', 'a/b', 'a\\b', '..'])(
    '非法 sessionId (%j) 直接返回 null 且不调 getExecClient',
    async (badSid) => {
      const store = createFakeExecStore()
      const res = await desktopSpillSink(badSid, store.getExecClient).write('call_x', BIG)
      expect(res).toBeNull()
      expect(store.getExecClient).not.toHaveBeenCalled()
      expect(store.writeBytes).not.toHaveBeenCalled()
    }
  )

  it('client.writeBytes 抛错返回 null，processToolOutput 优雅降级为内存截断 (persisted: false)', async () => {
    const store = createFakeExecStore({ failWrite: new Error('EIO: remote disk full') })
    const r = await processToolOutput({
      sessionId: 'dpo-7',
      toolCallId: 'call_dpo7',
      fullText: BIG,
      strategy: 'middle',
      spill: true,
      getExecClient: store.getExecClient
    })

    expect(store.writeBytes).toHaveBeenCalledTimes(1)
    expect(r.persisted).toBe(false)
    expect(r.truncated).toBe(true)
    expect(r.text).toBe(
      `${header(BIG)}\n\n${truncateMiddle(BIG, DEFAULT_MAX_LINES, DEFAULT_MAX_BYTES).text}`
    )
    expect(r.text).not.toContain('Full output saved')
  })
})

describe('TR-SPILL-03: spillFileName 与 taskLogFileName 清洗与超长防撞名', () => {
  it('SFN-1 正常的 id 原样保留', () => {
    expect(spillFileName('call_abc-1')).toBe('call_abc-1.txt')
  })

  it('SFN-2 剥离 .. / | : 等非法字符，落点不越界', () => {
    const dir = resultsDir('sfn-2')
    const sanitized = spillFileName('../../x|y:z')
    const full = resolve(join(dir, sanitized))
    expect(full.startsWith(resolve(dir) + sep)).toBe(true)
    expect(sanitized).not.toContain('/')
    expect(sanitized).not.toContain('..')
    expect(sanitized).not.toContain('|')
    expect(sanitized).not.toContain(':')
  })

  it('SFN-3 分隔符换成下划线', () => {
    expect(spillFileName('a/b')).toBe('a_b.txt')
  })

  it('SFN-4 超长 id 截到 128 个字符', () => {
    const name = spillFileName('z'.repeat(500))
    expect(name).toBe(`${'z'.repeat(128)}.txt`)
  })

  it('SFN-5 空 id 回落安全默认名', () => {
    expect(spillFileName('')).toBe('tool-call.txt')
  })

  it('TLN-1 正常 id（含防撞 ~ 后缀）原样保留', () => {
    expect(taskLogFileName('call_fg')).toBe('call_fg.log')
    expect(taskLogFileName('call_1~a1b2c3')).toBe('call_1~a1b2c3.log')
  })

  it('TLN-2 codemode 嵌套子调用 id（含 |、: 与 /c1）清洗为单层安全文件名', () => {
    const id =
      'call_d396402de19f47fd9c12675d784a4126|ctc:0cc07b1d43f5aabd016b0a7cabb21087d2b5b1cbc85f640c71/c1'
    const name = taskLogFileName(id)
    expect(name).not.toContain('/')
    expect(name).not.toContain('|')
    expect(name).not.toContain(':')
    expect(name).not.toContain('..')
    expect(name.endsWith('_c1.log')).toBe(true)
  })

  it('TLN-3 超长 (>160 字符) id 截断并附带 16 位 sha256 短 hash 防撞名', () => {
    const prefix = 'call_' + 'a'.repeat(180)
    const n1 = taskLogFileName(`${prefix}/c1`)
    const n2 = taskLogFileName(`${prefix}/c2`)
    expect(n1).not.toBe(n2)
    expect(n1).toMatch(/^call_a{115}_[0-9a-f]{16}\.log$/)
    expect(n2).toMatch(/^call_a{115}_[0-9a-f]{16}\.log$/)
    expect(n1.length).toBeLessThanOrEqual(160)
    expect(n2.length).toBeLessThanOrEqual(160)
  })

  it('TLN-4 空 id 回落安全默认名', () => {
    expect(taskLogFileName('')).toBe('task.log')
  })
})

describe('DPO-S desktopSpillSink', () => {
  it('DPO-S1 write → 经 execClient 写入并返回逻辑 URI shuvix://tool-result/<id>.txt', async () => {
    const sid = 'dpo-s1'
    const store = createFakeExecStore()
    const res = await desktopSpillSink(sid, store.getExecClient).write('tc', BIG)
    expect(res).toEqual({ locator: 'shuvix://tool-result/tc.txt' })
    expect(decoder.decode(store.files.get('shuvix://tool-result/dpo-s1/tc.txt')!)).toBe(BIG)
  })

  it('DPO-S2 只造不写不调 execClient；危险 id 经 spillFileName 清洗', async () => {
    const sid = 'dpo-s2'
    const store = createFakeExecStore()
    const sink = desktopSpillSink(sid, store.getExecClient)
    expect(store.getExecClient).not.toHaveBeenCalled()

    const res = await sink.write('../../escape', 'x')
    expect(res).toEqual({ locator: `shuvix://tool-result/${spillFileName('../../escape')}` })
    expect(store.files.has(`shuvix://tool-result/${sid}/${spillFileName('../../escape')}`)).toBe(
      true
    )
  })
})
