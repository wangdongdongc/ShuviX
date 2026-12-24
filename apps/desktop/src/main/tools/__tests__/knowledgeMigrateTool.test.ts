/**
 * knowledge 工具的迁移 —— 桌面注入的那三样（tools/knowledge.ts；docs/project-split-design.md §5）。工具内核的行为在
 * agent-runtime 的 knowledgeMigrate.test.ts；这里钉宿主一侧：
 *
 *   TM-1  带 `project` 的读：另一个项目的库按**会话 + 项目名**解析（projectBaseNamed），读之前过一次路径门 ——
 *         enforcePath('read', <库目录>)，给模型看的名字是「the knowledge base of project …」，不带说明
 *   TM-2  migrate 全程：写门（带一句给人看的说明）→ 派管理员（迁移的任务文本、迁移的结果契约、description
 *         「Migrate into <base>」）→ 它收下的条目从源库的磁盘上删掉，每条记一笔 Deletion（actor 是发起迁移的 agent、
 *         movedTo 是目标库的标签）；目标库里它写的条目照 submit 盖章；回包里没有任何库目录
 *   TM-3  收下了却删不掉（文件已经不在）：那一条列在「Taken in but still in …」里，只给错误码，不记 Deletion
 *   TM-4  写门被拒：失败，管理员不派，源库不动
 *   TM-5  submit 不受影响：照旧是提交的结果契约与「Record in <base>」
 *
 * services/knowledge 只替到接口那一层：locateBundle / bundleFilePath 用真的；扫描替身读临时目录里的真文件；变更管线、
 * 路径门（getDesktopSecurityContext）、管理员的派发（runTask）是替身。文件是真的（临时目录）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { failureText, invokeTool } from '@shuvix/agent-runtime/tools/testing/invokeTool'

const state = vi.hoisted(() => ({
  root: '',
  record: vi.fn(),
  resolveBase: vi.fn(),
  projectBase: vi.fn(),
  scan: vi.fn(),
  getProfile: vi.fn(),
  runTask: vi.fn(),
  enqueue: vi.fn(),
  saveFolders: vi.fn(),
  enqueued: [] as Array<{
    job: import('@shuvix/agent-runtime').KnowledgeAdminJob
    taskId: string
    done: {
      promise: Promise<import('@shuvix/agent-runtime').KnowledgeAdminJobDone>
      resolve: (v: import('@shuvix/agent-runtime').KnowledgeAdminJobDone) => void
    }
  }>,
  order: [] as string[],
  enforcePath: vi.fn(),
  securityContext: vi.fn()
}))

vi.mock('../../utils/paths', () => ({
  getShuvixKnowledgeRootDir: () => state.root,
  getUserKnowledgeRootDir: () => `${state.root}-user`,
  getBuiltinKnowledgeDir: () => `${state.root}-builtin`
}))
vi.mock('../../services/knowledge', async () => {
  const real = await vi.importActual<typeof import('../../services/knowledge/knowledgePaths')>(
    '../../services/knowledge/knowledgePaths'
  )
  return {
    locateBundle: real.locateBundle,
    bundleFilePath: real.bundleFilePath,
    recordKnowledgeChange: state.record,
    listBases: vi.fn(async () => []),
    resolveBase: state.resolveBase,
    projectBaseNamed: state.projectBase,
    scanBundle: state.scan,
    searchBundle: vi.fn(async () => []),
    recordFolderDescriptions: state.saveFolders
  }
})
vi.mock('../../services/toolRegistry', () => ({ registerBuiltinTool: () => {} }))
vi.mock('../../services/knowledgeAgentManager', () => ({
  knowledgeAgentManager: { enqueue: state.enqueue }
}))
vi.mock('../../utils/toolUtils/nodeFileSystemPort', async () => {
  const fs = await import('node:fs')
  return {
    nodeFileSystemPort: {
      stat: async (p: string) => {
        try {
          const st = fs.statSync(p)
          return {
            isFile: st.isFile(),
            isDirectory: st.isDirectory(),
            size: st.size,
            mtimeMs: st.mtimeMs
          }
        } catch {
          return null
        }
      },
      readFile: async (p: string) => fs.readFileSync(p, 'utf-8'),
      writeFile: async (p: string, content: string) => {
        fs.mkdirSync(dirname(p), { recursive: true })
        fs.writeFileSync(p, content, 'utf-8')
      },
      readLink: async () => null
    }
  }
})
vi.mock('../../services/toolContext', () => ({
  resolveProjectConfig: () => ({ workingDirectory: '/probe-ws' }),
  getDesktopSecurityContext: state.securityContext,
  TOOL_ABORTED: 'Aborted'
}))
vi.mock('../../services/agentService', () => ({
  agentService: { getProfile: state.getProfile }
}))
vi.mock('../../agents/AgentManager', () => ({ agentManager: { runTask: state.runTask } }))
vi.mock('../../i18n', () => ({ t: (k: string) => k }))
vi.mock('i18next', () => ({ default: { language: 'en', t: (key: string) => `i18n(${key})` } }))

import {
  readKnowledgeNote,
  type KnowledgeAdminJobDone,
  type KnowledgeBundleScan
} from '@shuvix/agent-runtime'
import { makeKnowledgeTool } from '../knowledge'
import type { ToolContext } from '../../services/toolContext'

const SUBMITTER = 'shuvix-work/gpt-5'
const ADMIN_CONVERSATION = 2
const identity = (
  profileName: string,
  model: string,
  kind: 'root' | 'spawned' = 'root'
): NonNullable<ToolContext['agent']> => ({
  profileName,
  kind,
  getModelConfig: () => ({ provider: 'anthropic', model, capabilities: {} })
})
const ctx: ToolContext = {
  sessionId: 's1',
  agentOf: (c: number) =>
    c === ADMIN_CONVERSATION
      ? identity('knowledge-writer', 'claude-haiku-4-5', 'spawned')
      : identity('work', 'gpt-5')
}

const targetDir = (): string => join(state.root, 'projects', 'acme')
const sourceDir = (): string => join(state.root, 'projects', 'big')
const TARGET_LABEL = 'project "Acme"'
const SOURCE_LABEL = 'project "Big"'

const okf = (title: string, body = 'What holds.'): string =>
  [
    '---',
    'shuvix: okf v0.2',
    'type: Memory',
    `title: ${title}`,
    `description: when touching ${title.toLowerCase()}`,
    'status: stable',
    '---',
    '',
    body,
    ''
  ].join('\n')

const LOGIN = okf('Login')
const REFRESH = okf('Refresh')

const seed = (dir: string, rel: string, text: string): void => {
  const abs = join(dir, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text, 'utf-8')
}
const treeOf = (dir: string): string[] => {
  try {
    return readdirSync(dir, { recursive: true })
      .map((p) => String(p).replace(/\\/g, '/'))
      .filter((p) => p.endsWith('.md'))
      .sort()
  } catch {
    return []
  }
}
const scanDir = (dir: string): KnowledgeBundleScan => {
  const files = treeOf(dir).map((p) => ({ path: p, text: readFileSync(join(dir, p), 'utf-8') }))
  const notes = files.map((f) => readKnowledgeNote(f.text, f.path))
  return { files, concepts: notes.flatMap((n) => (n.concept ? [n.concept] : [])), notes }
}

async function flush(n = 15): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

const ADMIN = 'shuvix-knowledge-writer/claude-haiku-4-5'

const migrate = async (
  entries = ['/auth/login.md', '/auth/refresh.md']
): Promise<Awaited<ReturnType<typeof invokeTool>>['result']> =>
  (
    await invokeTool(
      makeKnowledgeTool(ctx),
      { action: 'migrate', project: 'Big', base: 'project', entries },
      { callId: 'call-migrate', conversationId: 1 }
    )
  ).result

const textOf = (res: { content: unknown[] }): string => (res.content[0] as { text: string }).text

beforeAll(() => {
  state.root = mkdtempSync(join(tmpdir(), 'shuvix-knowledge-migrate-'))
})
afterAll(() => {
  rmSync(state.root, { recursive: true, force: true })
})

beforeEach(() => {
  rmSync(join(state.root, 'projects'), { recursive: true, force: true })
  seed(sourceDir(), 'auth/login.md', LOGIN)
  seed(sourceDir(), 'auth/refresh.md', REFRESH)
  seed(sourceDir(), 'release.md', okf('Release', 'See [login](/auth/login.md).'))
  mkdirSync(targetDir(), { recursive: true })
  for (const fn of Object.values(state)) if (typeof fn === 'function') fn.mockReset()
  state.enqueued.length = 0
  state.order.length = 0
  state.resolveBase.mockImplementation(async () => ({
    bundle: 'projects/acme',
    dir: targetDir(),
    label: TARGET_LABEL
  }))
  state.projectBase.mockImplementation(() => ({
    bundle: 'projects/big',
    dir: sourceDir(),
    label: SOURCE_LABEL
  }))
  state.scan.mockImplementation(async (bundle: string) => scanDir(join(state.root, bundle)))
  state.enqueue.mockImplementation((job) => {
    state.order.push('enqueue')
    const idx = state.enqueued.length + 1
    let resolveDone!: (v: KnowledgeAdminJobDone) => void
    const promise = new Promise<KnowledgeAdminJobDone>((r) => {
      resolveDone = r
    })
    const taskId = `m-${idx}`
    state.enqueued.push({ job, taskId, done: { promise, resolve: resolveDone } })
    return { taskId, position: 0, done: promise }
  })
  state.enforcePath.mockImplementation(async () => {
    state.order.push('enforcePath')
  })
  state.securityContext.mockReturnValue({ enforcePath: state.enforcePath })
})

describe('knowledge 工具的迁移 —— 桌面注入（TM）', () => {
  it('TM-1 带 project 的读：按会话 + 项目名解析，读之前过一次路径门（read、库目录、给模型看的名字不是目录、没有说明）', async () => {
    const res = (
      await invokeTool(
        makeKnowledgeTool(ctx),
        { action: 'list', project: 'Big' },
        { callId: 'call-list', conversationId: 1 }
      )
    ).result
    expect(textOf(res).split('\n')[0]).toBe('3 entries in the base of project "Big":')
    expect(state.projectBase).toHaveBeenCalledWith('s1', 'Big')
    expect(state.resolveBase).not.toHaveBeenCalled()

    expect(state.securityContext).toHaveBeenCalledTimes(1)
    const [gotCtx, getConfig] = state.securityContext.mock.calls[0]
    expect(gotCtx).toBe(ctx)
    expect(getConfig()).toEqual({ workingDirectory: '/probe-ws' })
    expect(state.enforcePath).toHaveBeenCalledTimes(1)
    const [access, path, opts] = state.enforcePath.mock.calls[0]
    expect(access).toBe('read')
    expect(path).toBe(sourceDir())
    expect(opts).toMatchObject({
      toolCallId: 'call-list',
      conversationId: 1,
      toolName: 'knowledge',
      displayPath: 'the knowledge base of project "Big"',
      abortError: 'Aborted'
    })
    expect(opts).not.toHaveProperty('description')
    expect(textOf(res)).not.toContain(state.root)
  })

  it('TM-2 migrate 受控时序：写门早于 enqueue、未 done 不返回且源不动；prepare/finish 后删源盖章记账、契约与目录 scrub', async () => {
    let settled = false
    const pending = migrate().then((r) => {
      settled = true
      return r
    })
    await flush()
    expect(state.enqueue).toHaveBeenCalledTimes(1)
    expect(state.runTask).not.toHaveBeenCalled()
    expect(settled).toBe(false)
    expect(treeOf(sourceDir())).toEqual(['auth/login.md', 'auth/refresh.md', 'release.md'])

    // 写门：先于 enqueue，带说明
    expect(state.order.slice(0, 2)).toEqual(['enforcePath', 'enqueue'])
    expect(state.enforcePath.mock.invocationCallOrder[0]).toBeLessThan(
      state.enqueue.mock.invocationCallOrder[0]
    )
    expect(state.enforcePath).toHaveBeenCalledTimes(1)
    const [access, path, opts] = state.enforcePath.mock.calls[0]
    expect(access).toBe('write')
    expect(path).toBe(sourceDir())
    expect(opts).toMatchObject({
      toolCallId: 'call-migrate',
      toolName: 'knowledge',
      displayPath: 'the knowledge base of project "Big"',
      description:
        'Migrate 2 knowledge entries from project "Big" into base "project" (project "Acme"). The ones the librarian takes in are removed from project "Big".'
    })

    const item = state.enqueued[0]
    const job = item.job
    expect(job.kind).toBe('migrate')
    expect(job.submission.migration?.from).toBe(SOURCE_LABEL)
    expect(job.submission.migration?.entries.map((e) => e.entry)).toEqual([
      'auth/login.md',
      'auth/refresh.md'
    ])
    const prompt = await job.prepare()
    expect(prompt).toContain('<entry path="/auth/login.md">')
    expect(prompt).toContain(LOGIN.trimEnd())
    expect(prompt).toContain('<result_contract>')
    expect(prompt).toContain('knowledge librarian task')
    expect(prompt).not.toContain(sourceDir())

    // 模拟管理员写入目标盘（target mock 不带 folderDescriptions）
    seed(targetDir(), 'auth/login.md', LOGIN)
    seed(targetDir(), 'auth/refresh.md', REFRESH)
    expect(settled).toBe(false)
    const fin = await job.finish({
      structured: {
        accepted: true,
        entries: [
          { entry: '/auth/login.md', change: 'created' },
          { entry: '/auth/refresh.md', change: 'created' }
        ],
        taken: ['auth/login.md', 'auth/refresh.md'],
        report: `Filed under ${targetDir()}/auth.`
      },
      adminActor: ADMIN
    })
    item.done.resolve(fin)
    const res = await pending
    const out = textOf(res)
    expect(res.isError).not.toBe(true)

    expect(treeOf(sourceDir())).toEqual(['release.md'])
    expect(treeOf(targetDir())).toEqual(['auth/login.md', 'auth/refresh.md'])
    for (const rel of ['auth/login.md', 'auth/refresh.md']) {
      const stamped = readFileSync(join(targetDir(), rel), 'utf-8')
      expect(stamped).toContain(`generated: { by: "${SUBMITTER}"`)
      expect(stamped).toContain(`verified: { by: "${ADMIN}"`)
    }

    const records = state.record.mock.calls.map((c) => c[0])
    expect(records.filter((r) => r.op === 'Deletion')).toEqual([
      {
        bundle: 'projects/big',
        path: 'auth/login.md',
        op: 'Deletion',
        actor: SUBMITTER,
        movedTo: TARGET_LABEL
      },
      {
        bundle: 'projects/big',
        path: 'auth/refresh.md',
        op: 'Deletion',
        actor: SUBMITTER,
        movedTo: TARGET_LABEL
      }
    ])
    expect(records.filter((r) => r.op === 'Update').map((r) => [r.bundle, r.path])).toEqual([
      ['projects/acme', 'auth/login.md'],
      ['projects/acme', 'auth/refresh.md']
    ])
    expect(state.saveFolders).not.toHaveBeenCalled()

    expect(out).toContain(
      'Removed from the base of project "Big": /auth/login.md, /auth/refresh.md.'
    )
    expect(out).toContain('- /release.md → /auth/login.md')
    expect(out).toContain('Filed under /auth.')
    expect(out).not.toContain(state.root)
  })

  it('TM-2b Left 段：未点进 taken 的条目留在源库并在回包 Left 段列出', async () => {
    const pending = migrate(['/auth/login.md', '/auth/refresh.md'])
    await flush()
    const item = state.enqueued[0]
    await item.job.prepare()
    seed(targetDir(), 'auth/login.md', LOGIN)
    const fin = await item.job.finish({
      structured: {
        accepted: true,
        entries: [{ entry: '/auth/login.md', change: 'created' }],
        taken: ['auth/login.md'],
        report: 'took one'
      },
      adminActor: ADMIN
    })
    item.done.resolve(fin)
    const out = textOf(await pending)
    expect(out).toContain('Left in the base of project "Big"')
    expect(out).toContain('/auth/refresh.md')
    expect(treeOf(sourceDir()).sort()).toEqual(['auth/refresh.md', 'release.md'])
  })

  it('TM-3 收下了却删不掉（prepare 后文件被删）：列在 Taken in but still in（只给 ENOENT），只记 refresh 的 Deletion、无目录泄露', async () => {
    const pending = migrate()
    await flush()
    const item = state.enqueued[0]
    await item.job.prepare()
    rmSync(join(sourceDir(), 'auth/login.md'))
    seed(targetDir(), 'auth/login.md', LOGIN)
    seed(targetDir(), 'auth/refresh.md', REFRESH)
    const fin = await item.job.finish({
      structured: {
        accepted: true,
        entries: [
          { entry: '/auth/login.md', change: 'created' },
          { entry: '/auth/refresh.md', change: 'created' }
        ],
        taken: ['auth/login.md', 'auth/refresh.md'],
        report: `Filed under ${targetDir()}/auth.`
      },
      adminActor: ADMIN
    })
    item.done.resolve(fin)
    const out = textOf(await pending)
    expect(out).toContain('Removed from the base of project "Big": /auth/refresh.md.')
    expect(out).toContain(
      'Taken in but still in the base of project "Big": /auth/login.md (could not be deleted (ENOENT)).'
    )
    expect(out).not.toContain(state.root)
    const deletions = state.record.mock.calls.map((c) => c[0]).filter((r) => r.op === 'Deletion')
    expect(deletions.map((r) => r.path)).toEqual(['auth/refresh.md'])
  })

  it('TM-4 写门被拒：失败；enqueue / runTask 0 次，源库不动，什么都没记', async () => {
    state.enforcePath.mockRejectedValue(
      new Error('User denied access to the knowledge base of project "Big"')
    )
    const failure = await failureText(migrate())
    expect(failure.split('\n')[0]).toBe('User denied access to the knowledge base of project "Big"')
    expect(failure).toContain('Nothing was migrated; do not try again unless the user asks.')
    expect(state.enqueue).not.toHaveBeenCalled()
    expect(state.runTask).not.toHaveBeenCalled()
    expect(treeOf(sourceDir())).toEqual(['auth/login.md', 'auth/refresh.md', 'release.md'])
    expect(existsSync(join(targetDir(), 'auth'))).toBe(false)
    expect(state.record).not.toHaveBeenCalled()
  })

  it('TM-5 submit 走 enqueue 且 kind=submit 无 migration、不过写门；prompt 含 Record this submission 与统一契约', async () => {
    const res = (
      await invokeTool(
        makeKnowledgeTool(ctx),
        { action: 'submit', base: 'project', content: '# T\n\nx' },
        { callId: 'call-submit', conversationId: 1 }
      )
    ).result
    expect(res.isError).toBeFalsy()
    expect(textOf(res)).toContain('Submitted to base "project"')
    expect(state.enqueue).toHaveBeenCalledTimes(1)
    const job = state.enqueued[0].job
    expect(job.kind).toBe('submit')
    expect(job.submission.migration).toBeUndefined()
    expect(state.enforcePath).not.toHaveBeenCalled()
    expect(state.runTask).not.toHaveBeenCalled()
    const prompt = await job.prepare()
    expect(prompt).toContain('Record this submission')
    expect(prompt).toContain('knowledge librarian task')
  })
})
