import { describe, expect, it, vi } from 'vitest'
import type { TrackingStatus } from '@shuvix/chat-protocol/trackingNotes'
import { TrackingCore, createMemoryRegistryFs, type RegistryFsPort } from '../index'

function makeDeferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function withMtimes(base: RegistryFsPort, mtimes: Record<string, number>): RegistryFsPort {
  return {
    ...base,
    mtimeMs: (p) => mtimes[p] ?? base.mtimeMs?.(p) ?? 0
  }
}

describe('TrackingCore', () => {
  it('TRK-01 listItems() 提取元数据、按 updatedAt 倒序排列，忽略隐藏/非 md/子目录，目录不存在返回 []', () => {
    const emptyFs = createMemoryRegistryFs()
    const emptyCore = new TrackingCore({
      fs: emptyFs,
      getTrackingDir: () => '/tracking',
      deleteNoteSession: async () => null
    })
    expect(emptyCore.listItems()).toEqual([])

    const baseFs = createMemoryRegistryFs({
      '/tracking/item-active.md': [
        '---',
        'shuvix: track v1',
        'status: active',
        '---',
        '',
        '# 数据库迁移',
        '',
        '这是当前结论。第二句不进 latest。',
        '',
        '- 10-01 发起方案评审',
        '- 10-02 完成压测验证',
        '  并确认 P99 达标'
      ].join('\n'),
      '/tracking/item-waiting.md': [
        '---',
        'shuvix: track v1',
        'status: waiting',
        '---',
        '',
        '# 等待法务审批',
        '',
        '已经提交审批材料。待下周确认。'
      ].join('\n'),
      '/tracking/item-archived.md': [
        '---',
        'shuvix: track v1',
        'status: archived',
        '---',
        '',
        '# 季度复盘',
        '',
        '（请在此填写一句话结论）',
        '',
        '## 进展',
        '- 归档完成'
      ].join('\n'),
      '/tracking/fallback-name.md': [
        '---',
        'shuvix: track v1',
        'status: unknown-value',
        '---',
        '',
        '无一级标题正文'
      ].join('\n'),
      '/tracking/.hidden.md': '# Should be ignored',
      '/tracking/notes.txt': '# Not markdown',
      '/tracking/subdir/nested.md': '# Nested file'
    })

    const fs = withMtimes(baseFs, {
      '/tracking/item-active.md': 1000,
      '/tracking/item-waiting.md': 4000,
      '/tracking/item-archived.md': 3000,
      '/tracking/fallback-name.md': 2000
    })

    const core = new TrackingCore({
      fs,
      getTrackingDir: () => '/tracking',
      deleteNoteSession: async () => null
    })

    const items = core.listItems()
    expect(items.map((i) => i.fileName)).toEqual([
      'item-waiting.md',
      'item-archived.md',
      'fallback-name.md',
      'item-active.md'
    ])

    expect(items[0]).toEqual({
      fileName: 'item-waiting.md',
      title: '等待法务审批',
      updatedAt: 4000,
      path: '/tracking/item-waiting.md',
      status: 'waiting',
      latest: '已经提交审批材料。',
      conclusion: '已经提交审批材料。待下周确认。'
    })

    expect(items[1]).toEqual({
      fileName: 'item-archived.md',
      title: '季度复盘',
      updatedAt: 3000,
      path: '/tracking/item-archived.md',
      status: 'archived',
      latest: '归档完成',
      conclusion: undefined
    })

    expect(items[2]).toEqual({
      fileName: 'fallback-name.md',
      title: 'fallback-name',
      updatedAt: 2000,
      path: '/tracking/fallback-name.md',
      status: 'active',
      latest: undefined,
      conclusion: undefined
    })

    expect(items[3]).toEqual({
      fileName: 'item-active.md',
      title: '数据库迁移',
      updatedAt: 1000,
      path: '/tracking/item-active.md',
      status: 'active',
      latest: '10-02 完成压测验证 并确认 P99 达标',
      conclusion: '这是当前结论。第二句不进 latest。'
    })
  })

  it('TRK-02 assertOpenableFile() 校验合法文件存在与非法文件名/不存在抛错', () => {
    const fs = createMemoryRegistryFs({
      '/tracking/ok.md': '# OK',
      '/tracking/subdir/a.md': '# Sub'
    })
    const core = new TrackingCore({
      fs,
      getTrackingDir: () => '/tracking',
      deleteNoteSession: async () => null
    })

    expect(core.assertOpenableFile('ok.md')).toBe('/tracking/ok.md')

    for (const bad of ['../a.md', 'a/b.md', 'a\\b.md', '.hidden.md', 'foo.txt', '']) {
      expect(() => core.assertOpenableFile(bad), bad).toThrow(/not a tracking file/i)
    }

    expect(() => core.assertOpenableFile('missing.md')).toThrow(/not found/i)
    expect(() => core.assertOpenableFile('subdir')).toThrow(/not a tracking file/i)
  })

  it('TRK-03 setStatus() 覆盖三种文档形态、BOM/CRLF 保留、幂等短路与通知/提交分发', async () => {
    const onWrite = vi.fn()
    const crlfDoc = [
      '---',
      'shuvix: track v1',
      '# 保留注释',
      'shuvix-id: trk-1',
      'status: active',
      'owner: alice',
      '---',
      '',
      '# CRLF 跟踪项',
      '正文保留'
    ].join('\r\n')

    const noStatusDoc = ['---', 'shuvix: track v1', 'owner: bob', '---', '', '# 无状态键'].join(
      '\n'
    )

    const bomNoFmDoc = '\uFEFF# 无 frontmatter 正文\n\n第一段'

    const fs = createMemoryRegistryFs(
      {
        '/tracking/crlf.md': crlfDoc,
        '/tracking/no-status.md': noStatusDoc,
        '/tracking/bom.md': bomNoFmDoc
      },
      { onWrite }
    )

    const flush = vi.fn(async () => undefined)
    const onChanged = vi.fn()
    const core = new TrackingCore({
      fs,
      getTrackingDir: () => '/tracking',
      deleteNoteSession: async () => null,
      flush,
      onChanged
    })

    // (4) 显式状态已是目标值 -> 幂等返回 { changed: false }，不写盘/不 flush/不通知
    await expect(core.setStatus('crlf.md', 'active')).resolves.toEqual({ changed: false })
    expect(onWrite).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()

    // (1) 已有 frontmatter 且含 status 行 -> 逐行替换且保留其余键、注释、正文与 CRLF
    await expect(core.setStatus('crlf.md', 'waiting')).resolves.toEqual({ changed: true })
    expect(fs.readText('/tracking/crlf.md')).toBe(
      crlfDoc.replace('status: active', 'status: waiting')
    )
    expect(flush).toHaveBeenCalledTimes(1)
    expect(onChanged).toHaveBeenCalledTimes(1)

    // (2) 有 frontmatter 无 status 行 -> 插入 status 行
    await expect(core.setStatus('no-status.md', 'archived')).resolves.toEqual({ changed: true })
    const noStatusAfter = fs.readText('/tracking/no-status.md')!
    expect(noStatusAfter).toContain('shuvix: track v1\n')
    expect(noStatusAfter).toContain('owner: bob\n')
    expect(noStatusAfter).toContain('status: archived\n')
    expect(noStatusAfter).toContain('# 无状态键')

    // (3) 无 frontmatter（带 UTF-8 BOM）-> 头部补全 shuvix: track v1 + status，去掉正文前导 BOM
    await expect(core.setStatus('bom.md', 'waiting')).resolves.toEqual({ changed: true })
    expect(fs.readText('/tracking/bom.md')).toBe(
      '---\nshuvix: track v1\nstatus: waiting\n---\n\n# 无 frontmatter 正文\n\n第一段'
    )

    // (5) 提供 commitChanges 时调用 commitChanges 而不调用 onChanged
    const commitChanges = vi.fn(async () => true)
    const onChanged2 = vi.fn()
    const flush2 = vi.fn(async () => undefined)
    const commitCore = new TrackingCore({
      fs,
      getTrackingDir: () => '/tracking',
      deleteNoteSession: async () => null,
      commitChanges,
      flush: flush2,
      onChanged: onChanged2
    })
    await expect(commitCore.setStatus('crlf.md', 'archived')).resolves.toEqual({ changed: true })
    expect(flush2).toHaveBeenCalledTimes(1)
    expect(commitChanges).toHaveBeenCalledWith('track: archived crlf.md')
    expect(onChanged2).not.toHaveBeenCalled()
  })

  it('TRK-04 setStatus() 对非法状态、非法文件名与不存在文件均抛错且不写盘不通知', async () => {
    const onWrite = vi.fn()
    const fs = createMemoryRegistryFs(
      { '/tracking/valid.md': '---\nstatus: active\n---\n# Valid' },
      { onWrite }
    )
    const flush = vi.fn(async () => undefined)
    const onChanged = vi.fn()
    const core = new TrackingCore({
      fs,
      getTrackingDir: () => '/tracking',
      deleteNoteSession: async () => null,
      flush,
      onChanged
    })

    for (const badStatus of ['done', '', null, 123] as unknown as TrackingStatus[]) {
      await expect(core.setStatus('valid.md', badStatus)).rejects.toThrow(/tracking status/i)
    }
    for (const badFile of ['../valid.md', '.dot.md', 'foo.txt', '']) {
      await expect(core.setStatus(badFile, 'archived')).rejects.toThrow(/not a tracking file/i)
    }
    await expect(core.setStatus('missing.md', 'archived')).rejects.toThrow(/not found/i)

    expect(onWrite).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('TRK-05 setStatus() 并发串行队列保证顺序写盘且前序失败后队列恢复', async () => {
    const fs = createMemoryRegistryFs({
      '/tracking/item.md': '---\nshuvix: track v1\nstatus: active\n---\n\n# Item'
    })
    const gate = makeDeferred<void>()
    let flushCount = 0
    const order: string[] = []

    const core = new TrackingCore({
      fs,
      getTrackingDir: () => '/tracking',
      deleteNoteSession: async () => null,
      flush: async () => {
        flushCount += 1
        if (flushCount === 1) {
          order.push('flush-1-start')
          await gate.promise
          order.push('flush-1-end')
        } else {
          order.push(`flush-${flushCount}`)
        }
      },
      onChanged: () => {
        order.push(`changed-${flushCount}`)
      }
    })

    const p1 = core.setStatus('item.md', 'waiting')
    const p2 = core.setStatus('item.md', 'archived')

    // 等待第一个任务进入 flush 阻塞
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(['flush-1-start'])
    expect(fs.readText('/tracking/item.md')).toContain('status: waiting')

    gate.resolve()
    await expect(p1).resolves.toEqual({ changed: true })
    await expect(p2).resolves.toEqual({ changed: true })

    expect(order).toEqual(['flush-1-start', 'flush-1-end', 'changed-1', 'flush-2', 'changed-2'])
    expect(fs.readText('/tracking/item.md')).toContain('status: archived')

    // 前序任务抛错后队列恢复可继续执行后续任务
    await expect(core.setStatus('nonexistent.md', 'waiting')).rejects.toThrow(/not found/i)
    await expect(core.setStatus('item.md', 'active')).resolves.toEqual({ changed: true })
    expect(fs.readText('/tracking/item.md')).toContain('status: active')
  })

  it('TRK-06 deleteItem() 先删会话再删文件、无会话返回 null、不存在返回 deleted: false、非法名抛错', async () => {
    const events: string[] = []
    const fs = createMemoryRegistryFs(
      {
        '/tracking/with-note.md': '# With Note',
        '/tracking/no-note.md': '# No Note'
      },
      {
        onDelete: (p) => events.push(`delete:${p}`)
      }
    )

    const flush = vi.fn(async () => {
      events.push('flush')
    })
    const onChanged = vi.fn(() => {
      events.push('changed')
    })
    const deleteNoteSession = vi.fn(async (fileName: string) => {
      events.push(`deleteNote:${fileName}`)
      return fileName === 'with-note.md' ? 'sess-note-1' : null
    })

    const core = new TrackingCore({
      fs,
      getTrackingDir: () => '/tracking',
      deleteNoteSession,
      flush,
      onChanged
    })

    // 有打开中笔记本会话
    await expect(core.deleteItem('with-note.md')).resolves.toEqual({
      deleted: true,
      sessionId: 'sess-note-1'
    })
    expect(fs.exists('/tracking/with-note.md')).toBe(false)
    expect(events).toEqual([
      'deleteNote:with-note.md',
      'delete:/tracking/with-note.md',
      'flush',
      'changed'
    ])

    // 无打开会话
    events.length = 0
    await expect(core.deleteItem('no-note.md')).resolves.toEqual({
      deleted: true,
      sessionId: null
    })
    expect(fs.exists('/tracking/no-note.md')).toBe(false)

    // 文件不存在
    events.length = 0
    await expect(core.deleteItem('missing.md')).resolves.toEqual({
      deleted: false,
      sessionId: null
    })
    expect(events).toEqual(['deleteNote:missing.md', 'changed'])

    // 非法文件名抛错且不调 deleteNoteSession
    events.length = 0
    await expect(core.deleteItem('../escape.md')).rejects.toThrow(/not a tracking file/i)
    expect(events).toEqual([])
  })

  it('TRK-07 deleteItem() 删前 commitChanges fail-closed：返回 false 保留文件，返回 true 执行删文件并删后提交', async () => {
    const fs = createMemoryRegistryFs({
      '/tracking/keep.md': '# Keep Me',
      '/tracking/drop.md': '# Drop Me'
    })

    const commitFail = vi.fn(async () => false)
    const flushFail = vi.fn(async () => undefined)
    const onChangedFail = vi.fn()
    const failCore = new TrackingCore({
      fs,
      getTrackingDir: () => '/tracking',
      deleteNoteSession: async () => 'sess-keep',
      commitChanges: commitFail,
      flush: flushFail,
      onChanged: onChangedFail
    })

    await expect(failCore.deleteItem('keep.md')).rejects.toThrow(/was not deleted/i)
    expect(fs.isFile('/tracking/keep.md')).toBe(true)
    expect(commitFail).toHaveBeenCalledTimes(1)
    expect(commitFail).toHaveBeenCalledWith('Before deleting keep.md')
    expect(flushFail).not.toHaveBeenCalled()
    expect(onChangedFail).not.toHaveBeenCalled()

    const commitOk = vi.fn(async (_message: string) => true)
    const flushOk = vi.fn(async () => undefined)
    const onChangedOk = vi.fn()
    const okCore = new TrackingCore({
      fs,
      getTrackingDir: () => '/tracking',
      deleteNoteSession: async () => null,
      commitChanges: commitOk,
      flush: flushOk,
      onChanged: onChangedOk
    })

    await expect(okCore.deleteItem('drop.md')).resolves.toEqual({
      deleted: true,
      sessionId: null
    })
    expect(fs.exists('/tracking/drop.md')).toBe(false)
    expect(flushOk).toHaveBeenCalledTimes(1)
    expect(commitOk.mock.calls.map((c) => c[0])).toEqual([
      'Before deleting drop.md',
      'Deleted drop.md (by the user)'
    ])
    expect(onChangedOk).not.toHaveBeenCalled()
  })
})
