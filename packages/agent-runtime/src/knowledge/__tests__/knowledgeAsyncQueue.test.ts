/**
 * knowledge 工具的后台队列内核（`enqueueAdmin`）：submit 入队即回、finish 闭包收尾盖章 / 删源、
 * organize / migrate 等待 `ticket.done` 并按其成败返回。`admin` 旧同步口只作对照与优先级检查。
 */
import { describe, it, expect, vi } from 'vitest'
import { invokeTool, type InvokedToolResult } from '../../tools/testing/invokeTool'
import type { FileSystemPort } from '../../fileTools/port'
import { buildResultContractNote } from '../../subagent/nextTool'
import {
  KNOWLEDGE_MIGRATE_MAX_ENTRIES,
  createKnowledgeTool,
  type KnowledgeAdminJob,
  type KnowledgeAdminJobDone,
  type KnowledgeAdminTicket,
  type KnowledgeBundleTarget,
  type KnowledgeToolDeps,
  type KnowledgeToolParams
} from '../knowledgeTool'
import { KNOWLEDGE_LIBRARIAN_CONTRACT, buildKnowledgeAdminPrompt } from '../review'
import { readKnowledgeNote, type KnowledgeConcept, type KnowledgeNote } from '../conceptFile'
import { isProjectionFile, isReservedFile, type BundleFile } from '../validate'

const TARGET_DIR = '/kb/projects/auth'
const SOURCE_DIR = '/kb/projects/big'
const TARGET: KnowledgeBundleTarget = {
  bundle: 'projects/auth',
  dir: TARGET_DIR,
  label: 'project "Auth"',
  folderDescriptions: true
}
const PLAIN_TARGET: KnowledgeBundleTarget = {
  bundle: 'knowledge/notes',
  dir: TARGET_DIR,
  label: 'knowledge base "notes"'
}
const SOURCE: KnowledgeBundleTarget = {
  bundle: 'projects/big',
  dir: SOURCE_DIR,
  label: 'project "Big"'
}
const NOW = new Date('2026-12-24T08:00:00.000Z')
const ACTOR = 'shuvix-work/gpt-5'
const ADMIN = 'shuvix-knowledge-writer/claude-haiku-4-5'

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flush(n = 12): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

const entryText = (title: string, body = 'body'): string =>
  [
    '---',
    'shuvix: okf v0.2',
    'type: Memory',
    `title: ${title}`,
    `description: about ${title}`,
    'status: stable',
    '---',
    '',
    body,
    ''
  ].join('\n')

const textOf = (r: InvokedToolResult): string =>
  r.content.map((c) => (c.type === 'text' ? c.text : '')).join('')

function scanOf(files: Map<string, string>, bundleDir: string): KnowledgeToolDepsScan {
  const all: BundleFile[] = []
  const concepts: KnowledgeConcept[] = []
  const notes: KnowledgeNote[] = []
  for (const [abs, text] of files) {
    if (!abs.startsWith(`${bundleDir}/`)) continue
    const rel = abs.slice(bundleDir.length + 1)
    if (!rel.endsWith('.md')) continue
    all.push({ path: rel, text })
    if (isProjectionFile(rel, text)) continue
    const note = readKnowledgeNote(text, rel, { entry: !isReservedFile(rel) })
    notes.push(note)
    if (note.concept) concepts.push(note.concept)
  }
  return { files: all, concepts, notes }
}
type KnowledgeToolDepsScan = Awaited<ReturnType<KnowledgeToolDeps['scan']>>

interface RigOptions {
  files?: Record<string, string>
  target?: KnowledgeBundleTarget | { error: string }
  source?: KnowledgeBundleTarget | { error: string }
  withAdmin?: boolean
  withEnqueue?: boolean
  position?: number
  taskId?: string
  isAdmin?: boolean
  actor?: () => string
  authorize?: KnowledgeToolDeps['authorizeProjectBase']
  removeImpl?: (
    source: KnowledgeBundleTarget,
    entries: readonly string[]
  ) => Array<{ entry: string; reason: string }>
  withoutMigrateDeps?: boolean
  librarianPlainPaths?: boolean
}

interface Rig {
  files: Map<string, string>
  deps: KnowledgeToolDeps
  portWrite: ReturnType<typeof vi.fn>
  jobs: KnowledgeAdminJob[]
  runArgs: Array<{ call: unknown; toolCallId: string }>
  tickets: Array<{
    deferred: ReturnType<typeof deferred<KnowledgeAdminJobDone>>
    taskId: string
  }>
  admin: ReturnType<typeof vi.fn>
  enqueueAdmin: ReturnType<typeof vi.fn>
  resolveBase: ReturnType<typeof vi.fn>
  scan: ReturnType<typeof vi.fn>
  afterWrite: ReturnType<typeof vi.fn>
  saveFolderDescriptions: ReturnType<typeof vi.fn>
  authorizeProjectBase: ReturnType<typeof vi.fn>
  removeEntries: ReturnType<typeof vi.fn>
  actorSpy: ReturnType<typeof vi.fn>
  setActor: (a: string) => void
  run: (params: KnowledgeToolParams, signal?: AbortSignal) => Promise<InvokedToolResult>
  fail: (params: KnowledgeToolParams) => Promise<string>
}

function rig(opts: RigOptions = {}): Rig {
  const files = new Map<string, string>(
    Object.entries(
      opts.files ?? {
        [`${TARGET_DIR}/existing.md`]: entryText('Existing'),
        [`${SOURCE_DIR}/auth/login.md`]: entryText('Login'),
        [`${SOURCE_DIR}/auth/refresh.md`]: entryText('Refresh'),
        [`${SOURCE_DIR}/release.md`]: entryText('Release', 'See [login](/auth/login.md).')
      }
    )
  )
  const jobs: KnowledgeAdminJob[] = []
  const runArgs: Array<{ call: unknown; toolCallId: string }> = []
  const tickets: Array<{
    deferred: ReturnType<typeof deferred<KnowledgeAdminJobDone>>
    taskId: string
  }> = []
  const admin = vi.fn(async () => ({
    accepted: true,
    entries: [],
    report: 'sync admin',
    admin: ADMIN
  }))
  const enqueueAdmin = vi.fn(
    (job: KnowledgeAdminJob, ctx: { call: unknown; toolCallId: string }) => {
      jobs.push(job)
      runArgs.push(ctx)
      const d = deferred<KnowledgeAdminJobDone>()
      const taskId = opts.taskId ?? `task-${jobs.length}`
      tickets.push({ deferred: d, taskId })
      const ticket: KnowledgeAdminTicket = {
        taskId,
        position: opts.position ?? 0,
        done: d.promise
      }
      return ticket
    }
  )
  const portWrite = vi.fn(async (p: string, content: string) => {
    files.set(p, content)
  })
  const port: FileSystemPort = {
    stat: (p) => {
      const c = files.get(p)
      return Promise.resolve(
        c === undefined ? null : { isFile: true, isDirectory: false, size: c.length, mtimeMs: 1 }
      )
    },
    readFile: (p) => {
      const c = files.get(p)
      return c === undefined ? Promise.reject(new Error(`ENOENT: ${p}`)) : Promise.resolve(c)
    },
    async *readTextLines() {
      /* unused */
    },
    writeFile: portWrite,
    readBytes: () => Promise.resolve(new Uint8Array()),
    readdir: () => Promise.resolve([]),
    readLink: () => Promise.resolve(null)
  }
  const resolveBase = vi.fn(async (_base: string) => opts.target ?? TARGET)
  const scan = vi.fn(async (dir: string) => scanOf(files, dir))
  const afterWrite = vi.fn()
  const saveFolderDescriptions = vi.fn()
  const authorizeProjectBase = vi.fn(opts.authorize ?? (async () => {}))
  const removeEntries = vi.fn(async (source: KnowledgeBundleTarget, entries: readonly string[]) => {
    if (opts.removeImpl) return opts.removeImpl(source, entries)
    for (const e of entries) files.delete(`${source.dir}/${e}`)
    return []
  })
  let currentActor = ACTOR
  const actorSpy = vi.fn(opts.actor ?? (() => currentActor))
  const deps: KnowledgeToolDeps = {
    port,
    resolveBase,
    listBases: async () => [],
    scan,
    actor: actorSpy,
    now: () => NOW,
    label: 'Knowledge',
    admin: opts.withAdmin ? admin : undefined,
    enqueueAdmin: opts.withEnqueue === false ? undefined : enqueueAdmin,
    sessionId: 's1',
    workingDirectory: '/work/ws',
    isAdmin: () => opts.isAdmin === true,
    afterWrite,
    saveFolderDescriptions,
    resolveProjectBase: opts.withoutMigrateDeps ? undefined : async () => opts.source ?? SOURCE,
    authorizeProjectBase: opts.withoutMigrateDeps ? undefined : authorizeProjectBase,
    removeEntries: opts.withoutMigrateDeps ? undefined : removeEntries,
    abortError: 'Aborted',
    ...(opts.librarianPlainPaths !== undefined
      ? { librarianPlainPaths: opts.librarianPlainPaths }
      : {})
  }
  const tool = createKnowledgeTool(deps)
  const run = async (
    params: KnowledgeToolParams,
    signal?: AbortSignal
  ): Promise<InvokedToolResult> =>
    (await invokeTool(tool, params, { callId: 'call-1', signal })).result
  const fail = async (params: KnowledgeToolParams): Promise<string> => {
    const res = await run(params)
    expect(res.isError, textOf(res)).toBe(true)
    return textOf(res)
  }
  return {
    files,
    deps,
    portWrite,
    jobs,
    runArgs,
    tickets,
    admin,
    enqueueAdmin,
    resolveBase,
    scan,
    afterWrite,
    saveFolderDescriptions,
    authorizeProjectBase,
    removeEntries,
    actorSpy,
    setActor: (a: string) => {
      currentActor = a
    },
    run,
    fail
  }
}

const SUBMIT: KnowledgeToolParams = {
  action: 'submit',
  base: 'project',
  content: 'Refresh tokens before expiry (src/auth.ts).'
}

describe('KQ-01..KQ-06 submit 异步队列', () => {
  it.each([
    [0, 'starting now'],
    [1, 'queued behind 1 task'],
    [2, 'queued behind 2 tasks']
  ])(
    'KQ-01 position=%i：ticket.done 挂起时立即成功，文案 %s 与未落盘声明，prepare 前不 scan 不盖章',
    async (position, where) => {
      const r = rig({ position, taskId: 'tq-9' })
      const res = await r.run(SUBMIT)
      expect(res.isError).toBeFalsy()
      expect(textOf(res)).toContain('Submitted to base "project"')
      expect(textOf(res)).toContain(where)
      expect(textOf(res)).toContain('NOT recorded yet')
      expect(textOf(res)).toContain('NOT be reported back')
      expect(res.details).toEqual({ action: 'submit' })
      expect(res.details).not.toHaveProperty('path')
      expect(r.admin).not.toHaveBeenCalled()
      expect(r.afterWrite).not.toHaveBeenCalled()
      expect(r.saveFolderDescriptions).not.toHaveBeenCalled()
      expect(r.scan).not.toHaveBeenCalled()
      expect(r.portWrite).not.toHaveBeenCalled()
      // 未 prepare 直接 finish 也不盖章（无 before 快照）
      const fin = await r.jobs[0].finish({
        structured: { accepted: true, entries: [], report: 'x' },
        adminActor: ADMIN
      })
      expect(fin.error).toBeTruthy()
      expect(r.portWrite).not.toHaveBeenCalled()
    }
  )

  it('KQ-02 优先 enqueueAdmin（admin 0 次）；只给 admin 走旧同步盖章返回 Recorded；都不给报 not available', async () => {
    const both = rig({ withAdmin: true })
    await both.run(SUBMIT)
    expect(both.enqueueAdmin).toHaveBeenCalledTimes(1)
    expect(both.admin).not.toHaveBeenCalled()

    const legacyFiles = { [`${TARGET_DIR}/existing.md`]: entryText('Existing') }
    const legacy = rig({ withAdmin: true, withEnqueue: false, files: legacyFiles })
    legacy.admin.mockImplementationOnce(async (_req) => {
      legacy.files.set(`${TARGET_DIR}/topic.md`, entryText('Topic'))
      return {
        accepted: true,
        entries: [{ entry: '/topic.md', change: 'created' }],
        report: 'done',
        admin: ADMIN
      }
    })
    const res = await legacy.run(SUBMIT)
    expect(res.isError).toBeFalsy()
    expect(textOf(res)).toContain('Recorded in base "project"')
    expect(legacy.files.get(`${TARGET_DIR}/topic.md`)).toContain(`by: "${ACTOR}"`)

    const none = rig({ withAdmin: false, withEnqueue: false })
    expect(await none.fail(SUBMIT)).toContain('not available on this host')
  })

  it('KQ-03 管理员 submit / 空白 content / 缺 base / resolveBase error / 只读 / entry 不存在或越界：全部 isError 且不 enqueue 不 admin', async () => {
    const asAdmin = rig({ isAdmin: true, withAdmin: true })
    expect(await asAdmin.fail(SUBMIT)).toContain('You are the librarian')
    expect(asAdmin.resolveBase).not.toHaveBeenCalled()

    const normal = rig({ withAdmin: true })
    await normal.fail({ ...SUBMIT, content: '   ' })
    await normal.fail({ ...SUBMIT, base: undefined })
    await normal.fail({ ...SUBMIT, base: '  ' })
    expect(normal.resolveBase).not.toHaveBeenCalled()

    const missingBase = rig({ target: { error: 'No such base "project".' }, withAdmin: true })
    expect(await missingBase.fail(SUBMIT)).toContain('No such base')
    await missingBase.fail({ ...SUBMIT, base: 'other' })

    const ro = rig({ target: { ...TARGET, readonly: true }, withAdmin: true })
    expect(await ro.fail({ ...SUBMIT, entry: '/missing.md' })).toContain('read-only')
    expect(ro.scan).not.toHaveBeenCalled()

    expect(await normal.fail({ ...SUBMIT, entry: '/missing.md' })).toContain('No entry')
    expect(await normal.fail({ ...SUBMIT, entry: '../outside.md' })).toContain('not an entry name')
    for (const h of [asAdmin, normal, missingBase, ro]) {
      expect(h.enqueueAdmin).not.toHaveBeenCalled()
      expect(h.admin).not.toHaveBeenCalled()
    }
  })

  it('KQ-04 第二参 {call, toolCallId}、job 字段、actor 只取一次、prepare 快照与契约段', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 12; i++) files[`${TARGET_DIR}/busy/e${i}.md`] = entryText(`E${i}`)
    const r = rig({ files })
    r.setActor(ACTOR)
    const res = await r.run({ ...SUBMIT, entry: '/auth/token' }) // entry 不在册 → 失败
    expect(res.isError).toBe(true)

    r.files.set(`${TARGET_DIR}/auth/token.md`, entryText('Token'))
    const ok = await r.run({ ...SUBMIT, entry: '/auth/token' })
    expect(ok.isError).toBeFalsy()
    const job = r.jobs[0]
    expect(r.runArgs[0]).toMatchObject({ toolCallId: 'call-1' })
    expect(r.runArgs[0].call).toBeDefined()
    expect(job.kind).toBe('submit')
    expect(job.baseAlias).toBe('project')
    expect(job.target).toBe(TARGET)
    expect(job.submission.entry).toBe('auth/token.md')
    expect(job.submission.submittedBy).toBe(ACTOR)
    expect(r.actorSpy).toHaveBeenCalledTimes(1)

    r.setActor('shuvix-work/changed-later')
    // prepare 时新增第 13 条：crowded/undescribed 按 prepare 时快照算
    r.files.set(`${TARGET_DIR}/busy/e12.md`, entryText('E12'))
    const prompt = await job.prepare()
    const expectedBody = buildKnowledgeAdminPrompt({
      ...job.submission,
      crowded: [{ folder: 'busy', entries: 13 }],
      undescribed: ['auth', 'busy'],
      sessionId: 's1',
      workingDirectory: '/work/ws'
    })
    expect(prompt).toBe(
      `${expectedBody}\n\n${buildResultContractNote(KNOWLEDGE_LIBRARIAN_CONTRACT)}`
    )
    expect(prompt).toContain('shuvix://session/s1')
    expect(prompt).toContain('/work/ws')
    expect(prompt).toContain('busy (13)')
    expect(prompt).toContain('/busy')
    expect(job.submission.submittedBy).toBe(ACTOR)
  })

  it('KQ-05 finish：未 finish 不盖章；成功盖 generated=提交者 / verified=adminActor、afterWrite 与 folders、报告 scrub；失败变体 {error} 不 reject 不盖章', async () => {
    const r = rig()
    await r.run(SUBMIT)
    const job = r.jobs[0]
    await job.prepare()
    r.files.set(`${TARGET_DIR}/auth/token.md`, entryText('Token', 'fresh body'))
    r.files.set(`${TARGET_DIR}/plain.md`, '# Plain note\n')
    const folders = [{ folder: 'auth', description: 'Auth notes' }]
    const beforeWrite = r.portWrite.mock.calls.length
    const fin = await job.finish({
      structured: {
        accepted: true,
        entries: [
          { entry: '/auth/token.md', change: 'created' },
          { entry: '/plain.md', change: 'created' },
          { entry: '/ghost.md', change: 'created' }
        ],
        folders,
        report: `Wrote ${TARGET_DIR}/auth/token.md`
      },
      adminActor: ADMIN
    })
    expect(fin.error).toBeUndefined()
    const out = fin.result!
    expect(textOf(out)).toContain('Recorded in base "project"')
    expect(textOf(out)).toContain('/ghost.md (created; not found)')
    expect(textOf(out)).toContain('Wrote /auth/token.md')
    expect(textOf(out)).not.toContain(TARGET_DIR)
    expect(r.portWrite.mock.calls.length - beforeWrite).toBe(1)
    expect(r.files.get(`${TARGET_DIR}/auth/token.md`)).toContain(`generated: { by: "${ACTOR}"`)
    expect(r.files.get(`${TARGET_DIR}/auth/token.md`)).toContain(`verified: { by: "${ADMIN}"`)
    expect(r.files.get(`${TARGET_DIR}/plain.md`)).toBe('# Plain note\n')
    expect(r.afterWrite).toHaveBeenCalledTimes(1)
    expect(r.afterWrite.mock.calls[0][0]).toEqual({
      bundleDir: TARGET_DIR,
      path: 'auth/token.md',
      actor: ACTOR
    })
    expect(r.saveFolderDescriptions).toHaveBeenCalledTimes(1)
    expect(r.saveFolderDescriptions.mock.calls[0][0]).toEqual({
      bundleDir: TARGET_DIR,
      folders,
      actor: ACTOR
    })

    // 只 prepare 未 finish：不盖章、不写 folders
    const onlyPrep = rig()
    await onlyPrep.run(SUBMIT)
    await onlyPrep.jobs[0].prepare()
    onlyPrep.files.set(`${TARGET_DIR}/auth/token.md`, entryText('Token'))
    expect(onlyPrep.files.get(`${TARGET_DIR}/auth/token.md`)).not.toContain('verified:')
    expect(onlyPrep.portWrite).not.toHaveBeenCalled()
    expect(onlyPrep.saveFolderDescriptions).not.toHaveBeenCalled()

    for (const input of [
      { error: 'boom', adminActor: ADMIN },
      { adminActor: ADMIN },
      { structured: { accepted: 'yes', entries: [], report: '' }, adminActor: ADMIN }
    ]) {
      const bad = rig()
      await bad.run(SUBMIT)
      await bad.jobs[0].prepare()
      bad.files.set(`${TARGET_DIR}/new.md`, entryText('New'))
      const got = await bad.jobs[0].finish(input)
      expect(got.error).toBeTruthy()
      expect(got.result).toBeUndefined()
      expect(bad.portWrite).not.toHaveBeenCalled()
      expect(bad.saveFolderDescriptions).not.toHaveBeenCalled()
    }

    const fsFail = rig()
    await fsFail.run(SUBMIT)
    await fsFail.jobs[0].prepare()
    fsFail.files.set(`${TARGET_DIR}/new.md`, entryText('New'))
    const original = fsFail.files.get(`${TARGET_DIR}/new.md`)
    fsFail.portWrite.mockRejectedValueOnce(new Error('disk full'))
    const got = await fsFail.jobs[0].finish({
      structured: {
        accepted: true,
        entries: [{ entry: 'new.md', change: 'created' }],
        report: 'x'
      },
      adminActor: ADMIN
    })
    expect(got.error).toContain('disk full')
    expect(fsFail.files.get(`${TARGET_DIR}/new.md`)).toBe(original)
    expect(fsFail.afterWrite).not.toHaveBeenCalled()
  })

  it('KQ-06 投递后 abort 原 signal 不影响后台 finish；调用前已 abort 拒绝（取消语义）且 enqueue 0 次', async () => {
    const controller = new AbortController()
    const r = rig()
    const res = await r.run(SUBMIT, controller.signal)
    expect(res.isError).toBeFalsy()
    controller.abort()
    await r.jobs[0].prepare()
    r.files.set(`${TARGET_DIR}/auth/token.md`, entryText('Token'))
    const fin = await r.jobs[0].finish({
      structured: {
        accepted: true,
        entries: [{ entry: 'auth/token.md', change: 'created' }],
        report: 'ok'
      },
      adminActor: ADMIN
    })
    expect(fin.error).toBeUndefined()
    expect(r.files.get(`${TARGET_DIR}/auth/token.md`)).toContain(`verified: { by: "${ADMIN}"`)

    const pre = new AbortController()
    pre.abort(new Error('Aborted'))
    await expect(r.run(SUBMIT, pre.signal)).rejects.toThrow('Aborted')
    expect(r.enqueueAdmin).toHaveBeenCalledTimes(1)
  })
})

describe('KQ-O1..KQ-O4 organize 异步队列', () => {
  it('KQ-O1 空库直接 nothing to reorganize 且 enqueue 0 次', async () => {
    const r = rig({ files: {} })
    const res = await r.run({ action: 'organize', base: 'project' })
    expect(res.isError).toBeFalsy()
    expect(textOf(res)).toContain('nothing to reorganize')
    expect(r.enqueueAdmin).not.toHaveBeenCalled()
  })

  it('KQ-O2 工具 promise 挂到 ticket.done；prepare 快照反映开跑时内容；submission.organize === true', async () => {
    const r = rig({ target: PLAIN_TARGET })
    let settled = false
    const p = r.run({ action: 'organize', base: 'project', content: 'merge auth' }).then((res) => {
      settled = true
      return res
    })
    await flush()
    expect(settled).toBe(false)
    const job = r.jobs[0]
    expect(job.kind).toBe('organize')
    expect(job.submission.organize).toBe(true)
    // 投递后、prepare 前库内容变化应进入 before 快照（移动判定）
    const original = r.files.get(`${TARGET_DIR}/existing.md`)!
    const prompt = await job.prepare()
    r.files.set(`${TARGET_DIR}/sub/moved.md`, original)
    r.files.delete(`${TARGET_DIR}/existing.md`)
    expect(prompt).toContain('Reorganize this knowledge base')
    const fin = await job.finish({
      structured: {
        accepted: false,
        entries: [{ entry: 'sub/moved.md', change: 'created' }],
        report: 'moved only'
      },
      adminActor: ADMIN
    })
    r.tickets[0].deferred.resolve(fin)
    const out = await p
    expect(out.isError).toBeFalsy()
    expect(r.files.get(`${TARGET_DIR}/sub/moved.md`)).not.toContain('verified:')
    expect(r.afterWrite).not.toHaveBeenCalled()
  })

  it('KQ-O3 改写条目 generated/verified 都是 adminActor；只挪位置不盖章；entries 空时 Nothing was changed', async () => {
    const files: Record<string, string> = {
      [`${TARGET_DIR}/change.md`]: entryText('Change', 'old'),
      [`${TARGET_DIR}/move.md`]: entryText('Move', 'same')
    }
    const r = rig({ files, target: PLAIN_TARGET })
    const p = r.run({ action: 'organize', base: 'notes' })
    await flush()
    await r.jobs[0].prepare()
    r.files.set(`${TARGET_DIR}/change.md`, entryText('Change', 'new'))
    r.files.set(`${TARGET_DIR}/sub/move.md`, entryText('Move', 'same'))
    r.files.delete(`${TARGET_DIR}/move.md`)
    const fin = await r.jobs[0].finish({
      structured: {
        accepted: true,
        entries: [
          { entry: '/change.md', change: 'updated' },
          { entry: '/sub/move.md', change: 'created' }
        ],
        report: 'done'
      },
      adminActor: ADMIN
    })
    r.tickets[0].deferred.resolve(fin)
    const out = await p
    expect(out.isError).toBeFalsy()
    for (const key of ['generated', 'verified']) {
      expect(r.files.get(`${TARGET_DIR}/change.md`)).toContain(`${key}: { by: "${ADMIN}"`)
    }
    expect(r.files.get(`${TARGET_DIR}/sub/move.md`)).not.toContain('verified:')
    expect(r.afterWrite).toHaveBeenCalledTimes(1)

    const empty = rig({ files, target: PLAIN_TARGET })
    const p2 = empty.run({ action: 'organize', base: 'notes' })
    await flush()
    await empty.jobs[0].prepare()
    const fin2 = await empty.jobs[0].finish({
      structured: { accepted: false, entries: [], report: 'tidy' },
      adminActor: ADMIN
    })
    empty.tickets[0].deferred.resolve(fin2)
    const out2 = await p2
    expect(out2.isError).toBeFalsy()
    expect(textOf(out2)).toContain('Nothing was changed')
  })

  it('KQ-O4 ticket.done 给 {error} 或 {} → 工具 isError 且不盖章', async () => {
    for (const done of [{ error: 'librarian failed' }, {}] as KnowledgeAdminJobDone[]) {
      const r = rig()
      const p = r.run({ action: 'organize', base: 'project' })
      await flush()
      r.tickets[0].deferred.resolve(done)
      const res = await p
      expect(res.isError).toBe(true)
      if (done.error) expect(textOf(res)).toContain('librarian failed')
      else expect(textOf(res)).toContain('could not reorganize')
      expect(r.portWrite).not.toHaveBeenCalled()
    }
  })
})

describe('KQ-M1..KQ-M4 migrate 异步队列', () => {
  const MIGRATE: KnowledgeToolParams = {
    action: 'migrate',
    project: 'Big',
    base: 'project',
    entries: ['/auth/login.md', 'auth/refresh']
  }

  it('KQ-M1 authorizeProjectBase 严格早于 enqueueAdmin；被拒时 enqueue/remove 0 次、错误含原因与警告、源不变', async () => {
    const order: string[] = []
    const r = rig({
      authorize: async (_t, access) => {
        order.push(`auth:${access}`)
      }
    })
    r.enqueueAdmin.mockImplementation((_job, _ctx) => {
      order.push('enqueue')
      return {
        taskId: 'm1',
        position: 0,
        done: new Promise(() => {})
      }
    })
    void r.run(MIGRATE)
    await flush()
    expect(order).toEqual(['auth:write', 'enqueue'])

    const denied = rig({
      authorize: async () => {
        throw new Error('User denied write')
      }
    })
    const before = new Map(denied.files)
    const msg = await denied.fail(MIGRATE)
    expect(msg).toContain('User denied write')
    expect(msg).toContain('Nothing was migrated; do not try again unless the user asks.')
    expect(denied.enqueueAdmin).not.toHaveBeenCalled()
    expect(denied.removeEntries).not.toHaveBeenCalled()
    expect(denied.files).toEqual(before)
  })

  it('KQ-M2 准入失败（缺 project/entries/base、源同目标、超条数上限）在写门与 enqueue 前失败', async () => {
    const same = rig({ source: { dir: TARGET_DIR, label: 'project "Auth"' } })
    await same.fail(MIGRATE)
    const many = rig({
      files: Object.fromEntries(
        Array.from({ length: KNOWLEDGE_MIGRATE_MAX_ENTRIES + 1 }, (_, i) => [
          `${SOURCE_DIR}/bulk/e${i}.md`,
          entryText(`E${i}`)
        ])
      )
    })
    expect(await many.fail({ ...MIGRATE, entries: ['/bulk'] })).toContain('at most')
    for (const bad of [
      { ...MIGRATE, project: '' },
      { ...MIGRATE, entries: [] },
      { ...MIGRATE, base: '' }
    ]) {
      const r = rig()
      await r.fail(bad)
      expect(r.authorizeProjectBase).not.toHaveBeenCalled()
      expect(r.enqueueAdmin).not.toHaveBeenCalled()
    }
    expect(same.authorizeProjectBase).not.toHaveBeenCalled()
    expect(same.enqueueAdmin).not.toHaveBeenCalled()
    expect(many.authorizeProjectBase).not.toHaveBeenCalled()
    expect(many.enqueueAdmin).not.toHaveBeenCalled()
  })

  it('KQ-M3 done resolve 前工具不返回、源全在；finish 只 removeEntries 一次且只删 taken∩清单、盖章与文案正确', async () => {
    const r = rig({ target: PLAIN_TARGET })
    let settled = false
    const p = r.run(MIGRATE).then((res) => {
      settled = true
      return res
    })
    await flush()
    expect(settled).toBe(false)
    expect(r.files.has(`${SOURCE_DIR}/auth/login.md`)).toBe(true)
    expect(r.files.has(`${SOURCE_DIR}/auth/refresh.md`)).toBe(true)
    const job = r.jobs[0]
    await job.prepare()
    r.files.set(`${TARGET_DIR}/merged.md`, entryText('Merged'))
    const fin = await job.finish({
      structured: {
        accepted: true,
        entries: [{ entry: '/merged.md', change: 'created' }],
        taken: ['auth/login', 'auth/login.md', 'release.md', '/outside.md'],
        report: `Filed in ${TARGET_DIR}/merged.md`
      },
      adminActor: ADMIN
    })
    r.tickets[0].deferred.resolve(fin)
    const out = await p
    expect(out.isError).toBeFalsy()
    expect(r.removeEntries).toHaveBeenCalledTimes(1)
    expect(r.removeEntries.mock.calls[0][1]).toEqual(['auth/login.md'])
    expect(r.removeEntries.mock.calls[0][2]).toEqual({
      call: r.runArgs[0].call,
      movedTo: PLAIN_TARGET.label,
      actor: ACTOR
    })
    expect(textOf(out)).toContain('Removed from')
    expect(textOf(out)).toContain('Left in')
    expect(textOf(out)).not.toContain(TARGET_DIR)
    expect(textOf(out)).not.toContain(SOURCE_DIR)
    expect(r.files.get(`${TARGET_DIR}/merged.md`)).toContain(`by: "${ACTOR}"`)
  })

  it('KQ-M4 error / 缺 structured / 坏 structured → finish {error} 含 Nothing was removed、remove 0 次；accepted:false 正常文本不删源；部分失败如实列出；ticket.done error 工具 isError', async () => {
    for (const input of [
      { error: 'failed', adminActor: ADMIN },
      { adminActor: ADMIN },
      { structured: { accepted: 'yes' }, adminActor: ADMIN }
    ]) {
      const r = rig()
      await jobFinishHelper(r, input)
      expect(r.removeEntries).not.toHaveBeenCalled()
    }

    const declined = rig()
    const fin = await jobFinishHelper(declined, {
      structured: { accepted: false, entries: [], taken: ['auth/login.md'], report: 'keep' },
      adminActor: ADMIN
    })
    expect(fin.error).toBeUndefined()
    expect(textOf(fin.result!)).toContain('Nothing was migrated')
    expect(declined.removeEntries).not.toHaveBeenCalled()

    const partial = rig({ removeImpl: () => [{ entry: 'auth/login.md', reason: 'locked' }] })
    const p = partial.run(MIGRATE)
    await flush()
    await partial.jobs[0].prepare()
    partial.tickets[0].deferred.resolve(
      await partial.jobs[0].finish({
        structured: { accepted: true, entries: [], taken: ['auth/login.md'], report: 'partial' },
        adminActor: ADMIN
      })
    )
    const pres = await p
    expect(pres.isError).toBeFalsy()
    expect(textOf(pres)).toContain('Taken in but still in')
    expect(textOf(pres)).toContain('locked')
    expect(textOf(pres)).not.toContain(SOURCE_DIR)

    const failDone = rig()
    const pf = failDone.run(MIGRATE)
    await flush()
    failDone.tickets[0].deferred.resolve({ error: 'librarian crashed' })
    const fres = await pf
    expect(fres.isError).toBe(true)
    expect(textOf(fres)).toContain('librarian crashed')
    expect(failDone.removeEntries).not.toHaveBeenCalled()
    expect(failDone.files.has(`${SOURCE_DIR}/auth/login.md`)).toBe(true)
  })
})

async function jobFinishHelper(
  r: Rig,
  input: Parameters<KnowledgeAdminJob['finish']>[0]
): Promise<KnowledgeAdminJobDone> {
  const p = r.run({
    action: 'migrate',
    project: 'Big',
    base: 'project',
    entries: ['/auth/login.md']
  })
  await flush()
  await r.jobs[0].prepare()
  const fin = await r.jobs[0].finish(input)
  r.tickets[0].deferred.resolve(fin)
  await p
  if (!fin.error && input.error) throw new Error('expected error')
  if (
    input.error ||
    !input.structured ||
    (input.structured as { accepted?: unknown }).accepted === 'yes'
  ) {
    expect(fin.error).toBeTruthy()
    expect(fin.error).toContain('Nothing was removed')
  }
  return fin
}

describe('librarianPlainPaths 投递与提示词契约', () => {
  const ACTIONS = ['submit', 'organize', 'migrate'] as const
  type Action = (typeof ACTIONS)[number]

  function paramsOf(action: Action): KnowledgeToolParams {
    if (action === 'submit') return SUBMIT
    if (action === 'organize') return { action: 'organize', base: 'project', content: 'merge auth' }
    return {
      action: 'migrate',
      project: 'Big',
      base: 'project',
      entries: ['/auth/login.md', 'auth/refresh']
    }
  }

  async function runAndCapture(
    action: Action,
    librarianPlainPaths?: boolean
  ): Promise<{ r: Rig; job: KnowledgeAdminJob; prompt: string; settle: () => Promise<void> }> {
    const r = rig(librarianPlainPaths === undefined ? {} : { librarianPlainPaths })
    if (action === 'submit') {
      const res = await r.run(paramsOf(action))
      expect(res.isError, textOf(res)).toBeFalsy()
      expect(r.tickets[0].deferred).toBeDefined()
      const job = r.jobs[0]
      const prompt = await job.prepare()
      return {
        r,
        job,
        prompt,
        settle: async () => {
          r.tickets[0].deferred.resolve({ error: 'captured' })
        }
      }
    }

    let settled = false
    const pending = r.run(paramsOf(action)).then((res) => {
      settled = true
      return res
    })
    await flush()
    expect(settled).toBe(false)
    expect(r.jobs).toHaveLength(1)
    const job = r.jobs[0]
    const prompt = await job.prepare()
    return {
      r,
      job,
      prompt,
      settle: async () => {
        r.tickets[0].deferred.resolve({ error: 'captured' })
        await pending
      }
    }
  }

  it.each(ACTIONS)(
    'RP-03 librarianPlainPaths:true 时 %s 投递对象带 plainPathRoot=target.dir 且 prepare() 文本含该行',
    async (action) => {
      const { job, prompt, settle } = await runAndCapture(action, true)
      try {
        expect(job.submission.plainPathRoot).toBe(job.target.dir)
        expect(job.submission.plainPathRoot).toBe(TARGET_DIR)
        const plainLine = `- Base directory on disk for file tools (also your working directory — for read/write/edit/move/delete/grep pass paths inside this directory instead of shuvix:// URIs): ${job.target.dir}`
        expect(prompt.split('\n').filter((l) => l === plainLine)).toHaveLength(1)
        const baseIdx = prompt.split('\n').findIndex((l) => l.startsWith('- Base:'))
        expect(prompt.split('\n')[baseIdx + 1]).toBe(plainLine)
        expect(prompt).toContain(buildResultContractNote(KNOWLEDGE_LIBRARIAN_CONTRACT))
        if (action === 'migrate') {
          expect(prompt).not.toContain(SOURCE_DIR)
        }
      } finally {
        await settle()
      }
    }
  )

  it.each([undefined, false] as const)(
    'RP-04 librarianPlainPaths 为 %s（桌面契约）时 job.submission 无 plainPathRoot 键、提示词零变化',
    async (flag) => {
      for (const action of ACTIONS) {
        const { job, prompt, settle } = await runAndCapture(action, flag)
        try {
          expect('plainPathRoot' in job.submission).toBe(false)
          expect(prompt).not.toContain('Base directory on disk for file tools')
          expect(prompt).toContain(buildResultContractNote(KNOWLEDGE_LIBRARIAN_CONTRACT))
          if (action === 'submit') {
            const expectedBody = buildKnowledgeAdminPrompt({
              ...job.submission,
              sessionId: 's1',
              workingDirectory: '/work/ws'
            })
            expect(prompt).toBe(
              `${expectedBody}\n\n${buildResultContractNote(KNOWLEDGE_LIBRARIAN_CONTRACT)}`
            )
          }
        } finally {
          await settle()
        }
      }
    }
  )
})
