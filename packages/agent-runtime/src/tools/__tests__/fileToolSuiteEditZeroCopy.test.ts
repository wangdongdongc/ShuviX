/**
 * `EditFileTool` 执行面零拷贝编排与 `reviewWrittenMd` 零回拉单测（RT-ED-01 ~ RT-ED-03, RT-MD-01）：
 *
 * - RT-ED-01: `editText` 驱动存在且 `preview` 命中时，零 `port.readFile` / `port.writeFile`，
 *   严格按锁内顺序执行 preview -> ask -> apply(expectedSha256) -> recordRead -> onFileChange；
 *   ask 拒绝或读后被改时阻断 apply。
 * - RT-ED-02: `skipPostAskMtimeCheck` 语义：false/未设时 ask 后保留 `assertNotModifiedSinceRead`；
 *   true（远端 / Unkernel）跳过跨时钟 ask 后 mtime 检查，直接由 `apply(expectedSha256)` 防覆盖。
 * - RT-ED-03: `preview === null` 释放外层非重入文件锁后回落本地 `applyEdit`（无死锁），
 *   且经 `onWritten` 复用内存文本给 `reviewWrittenMd` / `writtenNote`。
 * - RT-MD-01: `reviewWrittenMd` 全矩阵零回拉（非 md / 执行面普通 md / 契约 md / 知识库 md / write / edit 本地回落）。
 */
import { describe, expect, it, vi, type Mock } from 'vitest'
import type { FileGuards, FileSystemPort } from '../../fileTools/port'
import type { SecurityContext } from '../../security/types'
import {
  createFileToolSuite,
  type EditTextDriver,
  type ExecEditTextApplied,
  type ExecEditTextPreview,
  type FileToolDeps
} from '../fileToolSuite'
import { executeTool, failureText, resultText } from '../testing/invokeTool'

interface MemFile {
  content: string
  mtimeMs: number
}

interface Harness {
  deps: FileToolDeps
  files: Map<string, MemFile>
  readFile: Mock
  writeFile: Mock
  stat: Mock
  enforcePath: Mock
  assertNotModifiedSinceRead: Mock
  recordRead: Mock
  onFileChange: Mock
  events: string[]
  seedFile(path: string, content: string): void
  seedRead(path: string): void
  externalModify(path: string, content: string): void
}

function makeHarness(overrides: Partial<FileToolDeps> = {}): Harness {
  const files = new Map<string, MemFile>()
  const readTimes = new Map<string, number>()
  const locks = new Map<string, Promise<void>>()
  const events: string[] = []
  let clock = 1000
  const tick = (): number => ++clock

  const stat = vi.fn(async (p: string) => {
    const f = files.get(p)
    return f
      ? { isFile: true, isDirectory: false, size: f.content.length, mtimeMs: f.mtimeMs }
      : null
  })
  const readFile = vi.fn(async (p: string) => {
    events.push(`port.readFile:${p}`)
    const f = files.get(p)
    if (!f) throw new Error(`ENOENT: ${p}`)
    return f.content
  })
  const writeFile = vi.fn(async (p: string, content: string) => {
    events.push(`port.writeFile:${p}`)
    files.set(p, { content, mtimeMs: tick() })
  })

  const port: FileSystemPort = {
    stat,
    readFile,
    writeFile,
    readTextLines: vi.fn(() => {
      throw new Error('not used')
    }),
    readBytes: vi.fn(async () => new Uint8Array(0)),
    readdir: vi.fn(async () => [])
  }

  const assertNotModifiedSinceRead = vi.fn(async (p: string) => {
    events.push(`assertNotModified:${p}`)
    const rt = readTimes.get(p)
    if (rt === undefined) {
      throw new Error(`You must read file ${p} before overwriting it.`)
    }
    const f = files.get(p)
    if (f && f.mtimeMs > rt) {
      throw new Error(`File ${p} has been modified since it was last read.`)
    }
  })

  const recordRead = vi.fn((p: string) => {
    events.push(`recordRead:${p}`)
    readTimes.set(p, tick())
  })

  // 真实非重入串行文件锁：若在持锁回调内再次请求同一路径锁会死锁，用于真实验证 RT-ED-03 释放锁再回落
  const guards: FileGuards = {
    hasReadTime: (p) => readTimes.has(p),
    assertNotModifiedSinceRead,
    recordRead,
    withFileLock: async (p, fn) => {
      const prev = locks.get(p) ?? Promise.resolve()
      let release!: () => void
      const next = new Promise<void>((r) => {
        release = r
      })
      const chained = prev.then(() => next)
      locks.set(p, chained)
      await prev
      events.push(`lock.acquire:${p}`)
      try {
        return await fn()
      } finally {
        events.push(`lock.release:${p}`)
        release()
        if (locks.get(p) === chained) locks.delete(p)
      }
    }
  }

  const enforcePath = vi.fn(async (_mode: string, p: string) => {
    events.push(`ask:${p}`)
  })
  const security = {
    enforcePath,
    enforceResource: vi.fn(async () => {}),
    enforceLibrary: vi.fn(async () => {}),
    enforceUrl: vi.fn(async () => {})
  } as unknown as SecurityContext

  const onFileChange = vi.fn((ev: { portPath: string; kind: string }) => {
    events.push(`onFileChange:${ev.kind}:${ev.portPath}`)
  })

  const deps: FileToolDeps = {
    port,
    guards,
    resolvePath: (p) => (p.startsWith('/') ? p : `/ws/${p}`),
    security,
    onFileChange,
    labels: { read: 'Read', write: 'Write', edit: 'Edit' },
    descriptions: { read: 'Read', write: 'Write', edit: 'Edit' },
    ...overrides
  }

  return {
    deps,
    files,
    readFile,
    writeFile,
    stat,
    enforcePath,
    assertNotModifiedSinceRead,
    recordRead,
    onFileChange,
    events,
    seedFile(path, content) {
      files.set(path, { content, mtimeMs: tick() })
    },
    seedRead(path) {
      readTimes.set(path, tick())
    },
    externalModify(path, content) {
      files.set(path, { content, mtimeMs: tick() })
    }
  }
}

describe('EditFileTool 执行面零拷贝编排（RT-ED-01 ~ RT-ED-03）', () => {
  it('RT-ED-01 零拷贝主路径：preview -> ask -> apply(expectedSha256)，零 port.readFile/writeFile；拒绝或前置脏检查阻断 apply', async () => {
    // 1. Happy path（未曾读过的文件：preview 后登记基线，ask 通过后 apply，再刷新 recordRead 与 onFileChange）
    {
      const sha = 'a'.repeat(64)
      const preview = vi.fn<EditTextDriver['preview']>(async (): Promise<ExecEditTextPreview> => {
        h.events.push('driver.preview')
        return {
          diff: '-2 old()\n+2 next()',
          firstChangedLine: 2,
          contentSha256: sha,
          isShuvixMd: false
        }
      })
      const apply = vi.fn<EditTextDriver['apply']>(async (): Promise<ExecEditTextApplied> => {
        h.events.push('driver.apply')
        return {
          diff: '-2 old()\n+2 next()',
          firstChangedLine: 2,
          mtimeMs: 5000,
          isShuvixMd: false
        }
      })
      const h = makeHarness({ editText: { preview, apply } })
      const { edit } = createFileToolSuite(h.deps)

      const res = await executeTool(edit, 'tc-ed-1', {
        path: 'src/app.ts',
        oldText: 'old()',
        newText: 'next()'
      })
      expect(res.isError).toBeFalsy()
      expect(resultText(res)).toBe('Successfully edited src/app.ts')
      expect(res.details).toEqual({
        type: 'edit',
        diff: '-2 old()\n+2 next()',
        firstChangedLine: 2
      })

      expect(h.readFile).not.toHaveBeenCalled()
      expect(h.writeFile).not.toHaveBeenCalled()
      expect(preview).toHaveBeenCalledTimes(1)
      expect(apply).toHaveBeenCalledWith(
        '/ws/src/app.ts',
        { path: 'src/app.ts', oldText: 'old()', newText: 'next()', expectedSha256: sha },
        undefined
      )
      expect(h.enforcePath).toHaveBeenCalledWith(
        'write',
        '/ws/src/app.ts',
        expect.objectContaining({
          toolCallId: 'tc-ed-1',
          toolName: 'edit',
          displayPath: 'src/app.ts',
          preview: {
            kind: 'diff',
            path: 'src/app.ts',
            diff: '-2 old()\n+2 next()',
            isNewFile: undefined
          }
        })
      )
      expect(h.events).toEqual([
        'lock.acquire:/ws/src/app.ts',
        'driver.preview',
        'recordRead:/ws/src/app.ts',
        'ask:/ws/src/app.ts',
        'assertNotModified:/ws/src/app.ts',
        'driver.apply',
        'recordRead:/ws/src/app.ts',
        'lock.release:/ws/src/app.ts',
        'onFileChange:edit:/ws/src/app.ts'
      ])
    }

    // 2. 用户在 ask 拒绝 -> 不调用 apply，不发 onFileChange
    {
      const preview = vi.fn<EditTextDriver['preview']>(async () => ({
        diff: '-1 a\n+1 b',
        firstChangedLine: 1,
        contentSha256: 'b'.repeat(64),
        isShuvixMd: false
      }))
      const apply = vi.fn<EditTextDriver['apply']>()
      const h = makeHarness({ editText: { preview, apply } })
      h.enforcePath.mockRejectedValueOnce(new Error('User denied edit'))
      const { edit } = createFileToolSuite(h.deps)

      const err = await failureText(
        executeTool(edit, 'tc-ed-deny', { path: 'a.ts', oldText: 'a', newText: 'b' })
      )
      expect(err).toContain('User denied edit')
      expect(preview).toHaveBeenCalledTimes(1)
      expect(apply).not.toHaveBeenCalled()
      expect(h.onFileChange).not.toHaveBeenCalled()
    }

    // 3. 读过且外部修改过 -> 前置 assertNotModifiedSinceRead 拦截，不调用 preview/apply
    {
      const preview = vi.fn<EditTextDriver['preview']>()
      const apply = vi.fn<EditTextDriver['apply']>()
      const h = makeHarness({ editText: { preview, apply } })
      h.seedFile('/ws/dirty.ts', 'v1')
      h.seedRead('/ws/dirty.ts')
      h.externalModify('/ws/dirty.ts', 'v2')
      const { edit } = createFileToolSuite(h.deps)

      const err = await failureText(
        executeTool(edit, 'tc-ed-dirty', { path: 'dirty.ts', oldText: 'v1', newText: 'v3' })
      )
      expect(err).toContain('has been modified since it was last read')
      expect(preview).not.toHaveBeenCalled()
      expect(apply).not.toHaveBeenCalled()
      expect(h.enforcePath).not.toHaveBeenCalled()
    }
  })

  it('RT-ED-02 skipPostAskMtimeCheck：本机(false)保留 ask 后 mtime 守卫，远端(true)跳过 ask 后 mtime 检查直通 apply(expectedSha256)', async () => {
    // 1. skipPostAskMtimeCheck = false（本机模式）：ask 期间文件外部被改 -> ask 后 assertNotModifiedSinceRead 阻断 apply
    {
      const preview = vi.fn<EditTextDriver['preview']>(async () => ({
        diff: '-1 a\n+1 b',
        firstChangedLine: 1,
        contentSha256: 'c'.repeat(64),
        isShuvixMd: false
      }))
      const apply = vi.fn<EditTextDriver['apply']>()
      const h = makeHarness({
        editText: {
          preview,
          apply,
          skipPostAskMtimeCheck: () => false
        }
      })
      h.seedFile('/ws/local.ts', 'a')
      h.seedRead('/ws/local.ts')
      h.enforcePath.mockImplementationOnce(async () => {
        // 模拟询问停留期间外部编辑器改动文件
        h.externalModify('/ws/local.ts', 'external')
      })
      const { edit } = createFileToolSuite(h.deps)

      const err = await failureText(
        executeTool(edit, 'tc-local-mtime', { path: 'local.ts', oldText: 'a', newText: 'b' })
      )
      expect(err).toContain('has been modified since it was last read')
      // 前置 + ask 后共 2 次校验
      expect(h.assertNotModifiedSinceRead).toHaveBeenCalledTimes(2)
      expect(apply).not.toHaveBeenCalled()
    }

    // 2. skipPostAskMtimeCheck = true（远端 / Unkernel）：跳过 ask 后 mtime 校验，由 apply(expectedSha256) 强一致裁决
    {
      const sha = 'd'.repeat(64)
      const preview = vi.fn<EditTextDriver['preview']>(async () => ({
        diff: '-1 a\n+1 b',
        firstChangedLine: 1,
        contentSha256: sha,
        isShuvixMd: false
      }))
      const apply = vi.fn<EditTextDriver['apply']>(async () => ({
        diff: '-1 a\n+1 b',
        firstChangedLine: 1,
        mtimeMs: 9000,
        isShuvixMd: false
      }))
      const h = makeHarness({
        editText: {
          preview,
          apply,
          skipPostAskMtimeCheck: () => true
        }
      })
      h.seedFile('/ws/remote.ts', 'a')
      h.seedRead('/ws/remote.ts')
      // 即使 ask 期间模拟时钟漂移导致本地 mtime 变化，远端模式也不做 ask 后 mtime 检查
      h.enforcePath.mockImplementationOnce(async () => {
        h.externalModify('/ws/remote.ts', 'clock-skew-only')
      })
      const { edit } = createFileToolSuite(h.deps)

      const res = await executeTool(edit, 'tc-remote-skip', {
        path: 'remote.ts',
        oldText: 'a',
        newText: 'b'
      })
      expect(res.isError).toBeFalsy()
      // 仅前置检查 1 次，ask 后跳过
      expect(h.assertNotModifiedSinceRead).toHaveBeenCalledTimes(1)
      expect(apply).toHaveBeenCalledWith(
        '/ws/remote.ts',
        { path: 'remote.ts', oldText: 'a', newText: 'b', expectedSha256: sha },
        undefined
      )
    }

    // 3. skipPostAskMtimeCheck = true 且远端 apply 检测到内容冲突（ECONFLICT 映射错）-> 干净报错不触发 onFileChange
    {
      const preview = vi.fn<EditTextDriver['preview']>(async () => ({
        diff: '-1 a\n+1 b',
        firstChangedLine: 1,
        contentSha256: 'e'.repeat(64),
        isShuvixMd: false
      }))
      const apply = vi.fn<EditTextDriver['apply']>(async () => {
        throw new Error(
          'File remote.ts has been modified since it was last read; please read it again before modifying it.'
        )
      })
      const h = makeHarness({
        editText: { preview, apply, skipPostAskMtimeCheck: () => true }
      })
      const { edit } = createFileToolSuite(h.deps)

      const err = await failureText(
        executeTool(edit, 'tc-remote-conflict', { path: 'remote.ts', oldText: 'a', newText: 'b' })
      )
      expect(err).toContain('has been modified since it was last read')
      expect(h.assertNotModifiedSinceRead).not.toHaveBeenCalled()
      expect(h.onFileChange).not.toHaveBeenCalled()
    }
  })

  it('RT-ED-03 preview === null 释放非重入锁后回落本地 applyEdit（无死锁），并经 onWritten 零二次读盘喂给 writtenNote', async () => {
    const preview = vi.fn<EditTextDriver['preview']>(async () => null)
    const apply = vi.fn<EditTextDriver['apply']>()
    const writtenNote = vi.fn((_path: string, text: string) =>
      text.includes('NEW_POLICY') ? 'POLICY-NOTE-OK' : null
    )
    const h = makeHarness({
      editText: { preview, apply },
      writtenNote
    })
    const target = '/config/policies/allow.md'
    h.seedFile(target, '# Policy\nOLD_POLICY\n')
    const { edit } = createFileToolSuite(h.deps)

    const res = await executeTool(edit, 'tc-fallback', {
      path: target,
      oldText: 'OLD_POLICY',
      newText: 'NEW_POLICY'
    })
    expect(res.isError).toBeFalsy()
    expect(resultText(res)).toContain(`Successfully edited ${target}`)
    expect(resultText(res)).toContain('POLICY-NOTE-OK')

    // driver.apply 绝不调用；port.readFile 仅被 applyEdit 调 1 次（reviewWrittenMd 复用 onWritten 内存文本）
    expect(preview).toHaveBeenCalledTimes(1)
    expect(apply).not.toHaveBeenCalled()
    expect(h.readFile).toHaveBeenCalledTimes(1)
    expect(h.writeFile).toHaveBeenCalledTimes(1)
    expect(writtenNote).toHaveBeenCalledWith(target, '# Policy\nNEW_POLICY\n')
    expect(h.files.get(target)?.content).toBe('# Policy\nNEW_POLICY\n')

    // 确认外层锁先释放再由 applyEdit 重新加锁（绝不嵌套重入）
    const lockEvents = h.events.filter((e) => e.startsWith('lock.'))
    expect(lockEvents).toEqual([
      `lock.acquire:${target}`,
      `lock.release:${target}`,
      `lock.acquire:${target}`,
      `lock.release:${target}`,
      `lock.acquire:${target}`,
      `lock.release:${target}`
    ])
  }, 5000)
})

describe('reviewWrittenMd 全矩阵零回拉（RT-MD-01）', () => {
  const INVALID_AGENT_MD = '---\nshuvix: agent v1\nname: [unclosed\ndescription: d\n---\n\nBody.\n'
  const VALID_MEMORY_MD =
    '---\nshuvix: memory v1\nname: pref\ndescription: user pref\n---\nlikes vim\n'

  it('RT-MD-01 覆盖非 .md / 执行面普通 .md / 契约 .md / 知识库 .md / write / edit 回落 6 种路径的读盘次数', async () => {
    // 1. 非 .md（editText）-> 0 次 port.readFile，writtenNote 不调用
    {
      const writtenNote = vi.fn(() => 'SHOULD_NOT_RUN')
      const h = makeHarness({
        editText: {
          preview: vi.fn(async () => ({
            diff: '-1 a\n+1 b',
            contentSha256: '1'.repeat(64),
            isShuvixMd: true
          })),
          apply: vi.fn(async () => ({
            diff: '-1 a\n+1 b',
            mtimeMs: 1,
            isShuvixMd: true
          }))
        },
        writtenNote
      })
      const { edit } = createFileToolSuite(h.deps)
      const res = await executeTool(edit, 'md-1', { path: 'code.ts', oldText: 'a', newText: 'b' })
      expect(res.isError).toBeFalsy()
      expect(h.readFile).not.toHaveBeenCalled()
      expect(writtenNote).not.toHaveBeenCalled()
    }

    // 2. 执行面普通 .md（isShuvixMd=false 且不在知识库）-> 0 次 port.readFile（彻底零回拉）
    {
      const writtenNote = vi.fn(() => 'SHOULD_SKIP')
      const h = makeHarness({
        editText: {
          preview: vi.fn(async () => ({
            diff: '-1 old\n+1 new',
            contentSha256: '2'.repeat(64),
            isShuvixMd: false
          })),
          apply: vi.fn(async () => ({
            diff: '-1 old\n+1 new',
            mtimeMs: 2,
            isShuvixMd: false
          }))
        },
        knowledge: { locate: () => null, actor: () => 'agent' },
        writtenNote
      })
      const { edit } = createFileToolSuite(h.deps)
      const res = await executeTool(edit, 'md-2', {
        path: 'README.md',
        oldText: 'old',
        newText: 'new'
      })
      expect(res.isError).toBeFalsy()
      expect(resultText(res)).toBe('Successfully edited README.md')
      expect(h.readFile).not.toHaveBeenCalled()
      expect(writtenNote).not.toHaveBeenCalled()
    }

    // 3. 执行面契约 .md（isShuvixMd=true）-> 精准回拉 1 次做校验/盖章
    {
      const h = makeHarness({
        sessionId: 'sess-md-3',
        editText: {
          preview: vi.fn(async () => ({
            diff: '-1 x\n+1 y',
            contentSha256: '3'.repeat(64),
            isShuvixMd: true
          })),
          apply: vi.fn(async (p) => {
            // 模拟执行面已落盘合法 memory md
            h.seedFile(p, VALID_MEMORY_MD)
            return { diff: '-1 x\n+1 y', mtimeMs: 3, isShuvixMd: true }
          })
        }
      })
      const { edit } = createFileToolSuite(h.deps)
      const res = await executeTool(edit, 'md-3', { path: 'mem.md', oldText: 'x', newText: 'y' })
      expect(res.isError).toBeFalsy()
      expect(h.readFile).toHaveBeenCalledTimes(1)
      // 补写了 shuvix-memory-updated 与 shuvix-memory-session
      expect(h.writeFile).toHaveBeenCalledTimes(1)
      expect(h.files.get('/ws/mem.md')?.content).toContain('shuvix-memory-session: sess-md-3')
      expect(resultText(res)).toContain('Filled in for you')
    }

    // 4. 知识库 bundle 内 .md（即便 driver 报 isShuvixMd=false，只要 knowledge.locate !== null 仍回拉 1 次并走 OKF 审阅/盖章）
    {
      const okfEntry = [
        '---',
        'shuvix: okf v0.2',
        'type: Memory',
        'title: Topic',
        'description: desc',
        'status: draft',
        '---',
        '',
        'Content body.',
        ''
      ].join('\n')
      const h = makeHarness({
        editText: {
          preview: vi.fn(async () => ({
            diff: '-9 old\n+9 Content body.',
            contentSha256: '4'.repeat(64),
            isShuvixMd: false
          })),
          apply: vi.fn(async (p) => {
            h.seedFile(p, okfEntry)
            return { diff: '-9 old\n+9 Content body.', mtimeMs: 4, isShuvixMd: false }
          })
        },
        knowledge: {
          locate: (p) => (p.startsWith('/kb/') ? 'notes/topic.md' : null),
          actor: () => 'shuvix-work/gpt-5'
        }
      })
      const { edit } = createFileToolSuite(h.deps)
      const res = await executeTool(edit, 'md-4', {
        path: '/kb/notes/topic.md',
        oldText: 'old',
        newText: 'Content body.'
      })
      expect(res.isError).toBeFalsy()
      expect(h.readFile).toHaveBeenCalledTimes(1)
      expect(h.writeFile).toHaveBeenCalledTimes(1)
      expect(h.files.get('/kb/notes/topic.md')?.content).toContain('shuvix-work/gpt-5')
      expect(resultText(res)).toContain('[OKF] Stamped generated')
    }

    // 5. write 工具写契约 .md（新文件）-> reviewWrittenMd 复用 writtenContent，port.readFile 0 次！
    {
      const writtenNote = vi.fn(() => 'WRITE-EXTRA-NOTE')
      const h = makeHarness({ writtenNote })
      const { write } = createFileToolSuite(h.deps)
      const res = await executeTool(write, 'md-5', {
        path: 'bad-agent.md',
        content: INVALID_AGENT_MD
      })
      expect(res.isError).toBeFalsy()
      expect(h.readFile).not.toHaveBeenCalled()
      expect(writtenNote).toHaveBeenCalledWith('/ws/bad-agent.md', INVALID_AGENT_MD)
      expect(resultText(res)).toContain('INVALID')
      expect(resultText(res)).toContain('WRITE-EXTRA-NOTE')
    }

    // 6. edit 工具无 editText（本地 applyEdit 路径）改 .md -> 仅 applyEdit 读盘 1 次，reviewWrittenMd 零额外读盘
    {
      const writtenNote = vi.fn((_p: string, text: string) =>
        text.includes('updated-body') ? 'LOCAL-EDIT-NOTE' : null
      )
      const h = makeHarness({ editText: undefined, writtenNote })
      h.seedFile('/ws/local-doc.md', '# Doc\nold-body\n')
      const { edit } = createFileToolSuite(h.deps)
      const res = await executeTool(edit, 'md-6', {
        path: 'local-doc.md',
        oldText: 'old-body',
        newText: 'updated-body'
      })
      expect(res.isError).toBeFalsy()
      expect(h.readFile).toHaveBeenCalledTimes(1)
      expect(writtenNote).toHaveBeenCalledWith('/ws/local-doc.md', '# Doc\nupdated-body\n')
      expect(resultText(res)).toContain('LOCAL-EDIT-NOTE')
    }
  })
})
