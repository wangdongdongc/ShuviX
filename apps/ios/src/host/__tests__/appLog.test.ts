import { describe, expect, it, vi } from 'vitest'
import { parseAppLog } from '../../../../desktop/src/shared/appLog'

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: {
    onLog: vi.fn(() => () => undefined)
  }
}))

import { MobileAppLogBuffer } from '../bridge/appLog'

const MAX_BUFFER_CHARS = 256 * 1024

describe('ios/bridge/appLog', () => {
  it('LOG-01 初始空状态、自定义前缀路径、行格式可被共享 parseAppLog 精确解析（无 orphan）且 info().size 精确一致', () => {
    const defaultBuf = new MobileAppLogBuffer()
    expect(defaultBuf.info()).toEqual({ path: 'ios://memory/main.log', size: 0 })
    const emptyTail = defaultBuf.tail(null)
    expect(emptyTail).toMatchObject({
      path: 'ios://memory/main.log',
      start: 0,
      end: 0,
      text: '',
      reset: true,
      truncated: false
    })
    expect(emptyTail.fileId.startsWith('ios-')).toBe(true)

    // 自定义前缀
    const androidBuf = new MobileAppLogBuffer('android')
    expect(androidBuf.info()).toEqual({ path: 'android://memory/main.log', size: 0 })
    expect(androidBuf.tail().fileId.startsWith('android-')).toBe(true)

    // 追加 info / warn / error（含多行堆栈），验证桌面共享 parseAppLog 零 orphan 精确解析
    androidBuf.append('info', 'boot', 'host ready')
    androidBuf.append('warn', 'net', 'retrying request')
    androidBuf.append(
      'error',
      'worker',
      'crash happened\n  at step1 (a.ts:10)\n  at step2 (b.ts:20)'
    )

    const tail = androidBuf.tail(null)
    expect(androidBuf.info().size).toBe(tail.text.length)
    expect(tail.end).toBe(tail.text.length)
    expect(tail.start).toBe(0)

    const parsed = parseAppLog(tail.text)
    expect(parsed.orphan).toEqual([])
    expect(parsed.entries).toHaveLength(3)
    expect(parsed.entries[0]).toMatchObject({
      level: 'info',
      scope: 'boot',
      text: 'host ready',
      more: []
    })
    expect(parsed.entries[1]).toMatchObject({
      level: 'warn',
      scope: 'net',
      text: 'retrying request',
      more: []
    })
    expect(parsed.entries[2]).toMatchObject({
      level: 'error',
      scope: 'worker',
      text: 'crash happened',
      more: ['  at step1 (a.ts:10)', '  at step2 (b.ts:20)']
    })
    // 验证时间戳格式符合 YYYY-MM-DD HH:MM:SS.mmm
    for (const entry of parsed.entries) {
      expect(entry.time).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/)
    }
  })

  it('LOG-02 tail(cursor) 增量游标、无新日志幂等、换 fileId 与超界游标重置', () => {
    const buf = new MobileAppLogBuffer('ios')
    buf.append('info', 's', 'line-1')

    const t0 = buf.tail(null)
    expect(t0.reset).toBe(true)
    expect(t0.truncated).toBe(false)
    expect(t0.start).toBe(0)
    expect(t0.end).toBe(t0.text.length)

    // 无新日志幂等
    const idle = buf.tail({ fileId: t0.fileId, offset: t0.end })
    expect(idle).toEqual({
      path: t0.path,
      fileId: t0.fileId,
      start: t0.end,
      end: t0.end,
      text: '',
      reset: false,
      truncated: false
    })

    // 追加新行后增量续读
    buf.append('warn', 's', 'line-2')
    const inc = buf.tail({ fileId: t0.fileId, offset: t0.end })
    expect(inc.reset).toBe(false)
    expect(inc.truncated).toBe(false)
    expect(inc.start).toBe(t0.end)
    expect(inc.end).toBe(t0.end + inc.text.length)
    expect(inc.text).toContain('line-2')
    expect(inc.text).not.toContain('line-1')

    const fullText = t0.text + inc.text

    // 换 fileId 重置返回完整缓冲
    const wrongFile = buf.tail({ fileId: 'ios-stale-file', offset: inc.end })
    expect(wrongFile).toEqual({
      path: t0.path,
      fileId: t0.fileId,
      start: 0,
      end: inc.end,
      text: fullText,
      reset: true,
      truncated: false
    })

    // 负游标与超过 end 的超界游标均触发重置
    for (const badOffset of [-1, inc.end + 1, inc.end + 100]) {
      const res = buf.tail({ fileId: t0.fileId, offset: badOffset })
      expect(res.reset, String(badOffset)).toBe(true)
      expect(res.truncated, String(badOffset)).toBe(false)
      expect(res.start, String(badOffset)).toBe(0)
      expect(res.end, String(badOffset)).toBe(inc.end)
      expect(res.text, String(badOffset)).toBe(fullText)
    }
  })

  it('LOG-03 超过 256 KiB 环形截断保持行边界并推进 baseOffset；单行超 256 KiB 保留尾部不清空缓冲', () => {
    // 1. 多行超出 256 KiB：按行边界裁切，baseOffset > 0，reset: true, truncated: true
    const buf = new MobileAppLogBuffer('ios')
    const payload = 'x'.repeat(500)
    for (let i = 0; i < 650; i++) {
      buf.append('info', 'ring', `seq=${i} ${payload}`)
    }

    const snap = buf.tail(null)
    expect(snap.reset).toBe(true)
    expect(snap.truncated).toBe(true)
    expect(snap.start).toBeGreaterThan(0)
    expect(snap.end).toBe(snap.start + snap.text.length)
    expect(snap.text.length).toBeLessThanOrEqual(MAX_BUFFER_CHARS)
    expect(snap.text.length).toBeGreaterThan(0)
    expect(buf.info().size).toBe(snap.text.length)

    // 行边界完好：无半截 orphan 行，最旧行已淘汰，最新行仍在末尾
    const parsed = parseAppLog(snap.text)
    expect(parsed.orphan).toEqual([])
    expect(parsed.entries.length).toBeGreaterThan(0)
    expect(snap.text).not.toContain('seq=0 ')
    expect(parsed.entries[parsed.entries.length - 1].text).toContain('seq=649 ')

    // 2. 单行超过 256 KiB（缺陷 #4 修复验证）：保留最后 256 KiB 尾部，不会清空整个缓冲区
    const singleBuf = new MobileAppLogBuffer('ios')
    singleBuf.append('info', 'pre', 'earlier line')
    const hugeBody = `${'A'.repeat(MAX_BUFFER_CHARS + 1024)}TAIL_MARKER`
    singleBuf.append('error', 'huge', hugeBody)

    expect(singleBuf.info().size).toBe(MAX_BUFFER_CHARS)
    const hugeSnap = singleBuf.tail(null)
    expect(hugeSnap.reset).toBe(true)
    expect(hugeSnap.truncated).toBe(true)
    expect(hugeSnap.start).toBeGreaterThan(0)
    expect(hugeSnap.text.length).toBe(MAX_BUFFER_CHARS)
    expect(hugeSnap.end).toBe(hugeSnap.start + MAX_BUFFER_CHARS)
    expect(hugeSnap.text.endsWith('TAIL_MARKER\n')).toBe(true)
  })

  it('LOG-04 截断后过期游标重置与有效游标增量续读（校验 cursor.offset - baseOffset）', () => {
    const buf = new MobileAppLogBuffer('ios')
    const filler = 'y'.repeat(600)
    for (let i = 0; i < 600; i++) {
      buf.append('info', 'stream', `msg=${i} ${filler}`)
    }

    const snap = buf.tail(null)
    const baseOffset = snap.start
    expect(baseOffset).toBeGreaterThan(0)
    expect(snap.truncated).toBe(true)

    // 1. 过期游标（offset < baseOffset）触发重置且 truncated: true
    for (const staleOffset of [0, baseOffset - 1]) {
      const res = buf.tail({ fileId: snap.fileId, offset: staleOffset })
      expect(res, String(staleOffset)).toEqual({
        path: snap.path,
        fileId: snap.fileId,
        start: baseOffset,
        end: snap.end,
        text: snap.text,
        reset: true,
        truncated: true
      })
    }

    // 2. 有效游标落在 [baseOffset, end] 内按 cursor.offset - baseOffset 精确切片
    const firstNewline = snap.text.indexOf('\n')
    expect(firstNewline).toBeGreaterThan(0)
    const midOffset = baseOffset + firstNewline + 1
    const midTail = buf.tail({ fileId: snap.fileId, offset: midOffset })
    expect(midTail).toEqual({
      path: snap.path,
      fileId: snap.fileId,
      start: midOffset,
      end: snap.end,
      text: snap.text.slice(midOffset - baseOffset),
      reset: false,
      truncated: false
    })

    // 3. 在截断后的末尾追加一行短日志，使用 snap.end 游标增量续读（不触发重置）
    buf.append('warn', 'stream', 'fresh-after-wrap')
    const next = buf.tail({ fileId: snap.fileId, offset: snap.end })
    expect(next.reset).toBe(false)
    expect(next.truncated).toBe(false)
    expect(next.start).toBe(snap.end)
    expect(next.end).toBe(snap.end + next.text.length)
    const parsedNext = parseAppLog(next.text)
    expect(parsedNext.orphan).toEqual([])
    expect(parsedNext.entries).toHaveLength(1)
    expect(parsedNext.entries[0]).toMatchObject({
      level: 'warn',
      scope: 'stream',
      text: 'fresh-after-wrap'
    })
  })
})
