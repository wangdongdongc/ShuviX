/**
 * knowledge 工具（桌面注册）—— 复用 agent-runtime 的共享内核，桌面只注入端适配。钉：
 *
 *   TK-1         注册元数据（name / group / presentation / describe / label）
 *   TK-2..TK-11  读侧：目标库按**会话 + base** 解析（`project` 是根会话所属项目的库，其余名字是用户库 / 内置库），
 *                拿到的 bundle 目录再反查回 bundle id（`projects/<id>` / `knowledge/<库名>` / `builtin/<库名>`）
 *                交给扫描 / 检索 / 读；条目一律按库内路径（`/x.md`）点名，**库目录只印给管理员**（调用方档案是
 *                `knowledge-writer`，按这次调用认人）；`bases` 直接走宿主的 listBases；submit 打到内置库由工具自己拒
 *   TA-1..TA-16  `submit` 的宿主一半（runAdmin）：与 `agent` 工具同一条派发路由同步派知识库管理员（子对话挂在
 *                这次工具调用下、带结果契约 `{accepted, entries, report}`），它收了就给它报的、仍合规的条目盖章 ——
 *                `generated` 是**提交者**（按这次调用认人），`verified` 是**管理员那条对话**现取的身份；每盖一条，
 *                变更管线记一笔 `Update`（actor 是提交者）。管理员自己的 submit 一律拒，它的读侧照常、看得到目录
 *
 * services/knowledge 只替到接口那一层：locateBundle 用**真的**（目录 → bundle id 这条往返正是适配层的实质），
 * 扫描 / 检索 / 变更管线是替身（扫描替身按 bundle id 读临时目录里的真文件）。管理员的派发路由
 * （agentManager.runTask）与档案表（agentService.getProfile）是替身 —— runTask 替身像管理员那样在任务文本给的
 * 库目录里新建 / 改写 / 删除条目、交回契约结果；toInProcessAgentType、buildKnowledgeAdminPrompt、
 * KNOWLEDGE_ADMIN_CONTRACT、readKnowledgeNote 用真件。文件是真的（临时目录）。
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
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
import {
  executeTool,
  failureText,
  invokeTool,
  type InvokeArgs
} from '@shuvix/agent-runtime/tools/testing/invokeTool'

const state = vi.hoisted(() => ({
  root: '',
  registered: [] as Array<Record<string, unknown>>,
  record: vi.fn(),
  resolveBase: vi.fn(),
  listBases: vi.fn(),
  search: vi.fn(),
  scan: vi.fn(),
  getProfile: vi.fn(),
  runTask: vi.fn(),
  enqueue: vi.fn(),
  saveFolders: vi.fn(),
  enqueued: [] as Array<{
    job: import('@shuvix/agent-runtime').KnowledgeAdminJob
    ctx: unknown
    taskId: string
    done: {
      promise: Promise<import('@shuvix/agent-runtime').KnowledgeAdminJobDone>
      resolve: (v: import('@shuvix/agent-runtime').KnowledgeAdminJobDone) => void
    }
  }>
}))

vi.mock('../../utils/paths', () => ({
  getShuvixKnowledgeRootDir: () => state.root,
  getUserKnowledgeRootDir: () => `${state.root}-user`,
  // 内置库根替身：root 的兄弟目录 —— 缺省不存在，TK-6..TK-10 自己种
  getBuiltinKnowledgeDir: () => `${state.root}-builtin`
}))
vi.mock('../../services/knowledge', async () => {
  const real = await vi.importActual<typeof import('../../services/knowledge/knowledgePaths')>(
    '../../services/knowledge/knowledgePaths'
  )
  return {
    locateBundle: real.locateBundle,
    recordKnowledgeChange: state.record,
    listBases: state.listBases,
    resolveBase: state.resolveBase,
    scanBundle: state.scan,
    searchBundle: state.search,
    recordFolderDescriptions: state.saveFolders
  }
})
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
      readLink: async (p: string) => {
        try {
          return fs.lstatSync(p).isSymbolicLink()
            ? { target: fs.readlinkSync(p), resolved: p }
            : null
        } catch {
          return null
        }
      }
    }
  }
})
vi.mock('../../services/toolRegistry', () => ({
  registerBuiltinTool: (meta: Record<string, unknown>) => {
    state.registered.push(meta)
  }
}))
vi.mock('../../services/toolContext', () => ({
  // 管理员的任务文本带提交会话的工作目录（提交内容里的相对路径据此拼成 sources 的绝对路径）
  resolveProjectConfig: () => ({ workingDirectory: '/probe-ws' }),
  TOOL_ABORTED: 'Aborted'
}))
// 管理员的档案表与派发路由：真 agentService 会扫 ~/.shuvix/agents，真 AgentManager 连着整套运行时
vi.mock('../../services/agentService', () => ({
  agentService: { getProfile: state.getProfile }
}))
vi.mock('../../agents/AgentManager', () => ({ agentManager: { runTask: state.runTask } }))
vi.mock('../../services/knowledgeAgentManager', () => ({
  knowledgeAgentManager: { enqueue: state.enqueue }
}))
vi.mock('../../i18n', () => ({ t: (k: string) => k }))
// i18next 是单例：内置库的语言目录从它现读
const i18n = vi.hoisted(() => ({ language: 'en' }))
vi.mock('i18next', () => ({
  default: {
    get language() {
      return i18n.language
    },
    t: (key: string) => `i18n(${key})`
  }
}))

import {
  KNOWLEDGE_DESCRIPTION,
  KnowledgeParamsSchema,
  buildKnowledgeAdminPrompt,
  readKnowledgeNote,
  type KnowledgeAdminJobDone,
  type KnowledgeBundleScan
} from '@shuvix/agent-runtime'
import { BUILTIN_TOOL_PRESENTATIONS } from '@shuvix/chat-protocol/builtinToolPresentations'
import { makeKnowledgeTool } from '../knowledge'
import type { ToolContext } from '../../services/toolContext'

/** 一次 knowledge 调用的参数 */
type KnowledgeArgs = InvokeArgs<ReturnType<typeof makeKnowledgeTool>>

const BUNDLE = 'projects/acme'
const SUBMITTER = 'shuvix-work/gpt-5'
const ADMIN = 'shuvix-knowledge-writer/claude-haiku-4-5'
/** 认不出管理员那条对话时章上的身份 —— 绝不能是提交者自己 */
const ADMIN_UNKNOWN = 'shuvix-knowledge-writer/unknown'

/** 一个 agent 的身份（ToolContext['agent'] 的形状） */
const identity = (
  profileName: string,
  model: string | undefined,
  kind: 'root' | 'spawned' = 'root'
): NonNullable<ToolContext['agent']> => ({
  profileName,
  kind,
  ...(model === undefined
    ? {}
    : { getModelConfig: () => ({ provider: 'anthropic', model, capabilities: {} }) })
})

/** 按 agent 装配的 ctx：工具固定属于 work / gpt-5 */
const ctx: ToolContext = { sessionId: 's1', agent: identity('work', 'gpt-5') }
/** 管理员那条对话的 id（runTask 替身交回它） */
const ADMIN_CONVERSATION = 2
/** 会话级装配的 ctx：对话 2 是管理员，其余是 work / gpt-5 */
const sessionAgentOf = vi.fn((c: number) =>
  c === ADMIN_CONVERSATION
    ? identity('knowledge-writer', 'claude-haiku-4-5', 'spawned')
    : identity('work', 'gpt-5')
)
const sessionCtx: ToolContext = { sessionId: 's1', agentOf: sessionAgentOf }

const userRoot = (): string => `${state.root}-user`
const builtinRoot = (): string => `${state.root}-builtin`
/** 本会话的目标 bundle：`projects/acme`，落在临时 shuvix 根下 */
const projectDir = (): string => join(state.root, 'projects', 'acme')
const target = (): { bundle: string; dir: string; label: string } => ({
  bundle: BUNDLE,
  dir: projectDir(),
  label: 'project "Acme"'
})

const textOf = (res: { content: unknown[] }): string => (res.content[0] as { text: string }).text

/** 非管理员的回包里一个库目录都不该出现（用户根 / 内置根是 root 的兄弟，前缀相同，一并覆盖） */
const expectNoDirs = (out: string, ...more: string[]): void => {
  for (const dir of [state.root, ...more]) expect(out).not.toContain(dir)
}

/** 目录下的全部条目（递归、`/` 分隔、字典序）；目录不在给 `[]` */
const treeOf = (dir: string): string[] => {
  try {
    return readdirSync(dir, { recursive: true })
      .map((p) => String(p).replace(/\\/g, '/'))
      .sort()
  } catch {
    return []
  }
}

/** 扫描替身：读目录里的真 md，像宿主那样每个都当一条笔记（readKnowledgeNote 是真件） */
const scanDir = (dir: string): KnowledgeBundleScan => {
  const files = treeOf(dir)
    .filter((p) => p.endsWith('.md'))
    .map((p) => ({ path: p, text: readFileSync(join(dir, p), 'utf-8') }))
  const notes = files.map((f) => readKnowledgeNote(f.text, f.path))
  return { files, concepts: notes.flatMap((n) => (n.concept ? [n.concept] : [])), notes }
}

/** bundle id → 临时目录（替身的「宿主」一侧；内置库按界面语言取那一层） */
const dirOfBundle = (bundle: string): string => {
  const [head, ...rest] = bundle.split('/')
  if (head === 'knowledge') return join(userRoot(), ...rest)
  if (head === 'builtin') return join(builtinRoot(), ...rest, i18n.language.split('-')[0])
  return join(state.root, bundle)
}

/** 提交的内容 */
const CONTENT = '# Token refresh\n\nThe token is refreshed on 401 (see src/auth.ts).'
/** 用户自己的普通笔记（没有元数据） */
const PLAIN = "# Scratch\n\nThe user's own note.\n"
/** 管理员落笔的时刻（写钩子把 generated 盖成了管理员自己） */
const ADMIN_AT = '2026-10-12T00:00:00.000Z'
/** 一条合规的 OKF 条目，像管理员用文件工具写出来的那样 */
const okf = (title: string, body: string, by = ADMIN): string =>
  [
    '---',
    'shuvix: okf v0.2',
    'type: Memory',
    `title: ${title}`,
    `description: when touching ${title.toLowerCase()}`,
    'status: stable',
    `generated: { by: "${by}", at: "${ADMIN_AT}" }`,
    '---',
    '',
    body,
    ''
  ].join('\n')

/** 在某个库目录里种一篇，返回它的绝对路径 */
const seed = (dir: string, rel: string, text = PLAIN): string => {
  const abs = join(dir, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text, 'utf-8')
  return abs
}

/** 文件里两个章的 by / at */
const stampsOf = (
  text: string
): { generated?: { by: string; at: string }; verified?: { by: string; at: string } } => {
  const pick = (key: string): { by: string; at: string } | undefined => {
    const m = new RegExp(`^${key}: \\{ by: "([^"]*)", at: "([^"]*)" \\}$`, 'm').exec(text)
    return m ? { by: m[1], at: m[2] } : undefined
  }
  return { generated: pick('generated'), verified: pick('verified') }
}

/** 交一次 submit（缺省：会话级装配、work 的对话 1、项目库） */
const submit = async (
  opts: {
    ctx?: ToolContext
    callId?: string
    conversationId?: number
    signal?: AbortSignal
    base?: string
    entry?: string
    content?: string
  } = {}
): Promise<Awaited<ReturnType<typeof invokeTool>>['result']> =>
  (
    await invokeTool(
      makeKnowledgeTool(opts.ctx ?? sessionCtx),
      {
        action: 'submit',
        base: opts.base ?? 'project',
        content: opts.content ?? CONTENT,
        ...(opts.entry === undefined ? {} : { entry: opts.entry })
      },
      {
        callId: opts.callId ?? 'call-submit',
        conversationId: opts.conversationId ?? 1,
        signal: opts.signal
      }
    )
  ).result

beforeAll(() => {
  state.root = mkdtempSync(join(tmpdir(), 'shuvix-knowledge-tool-'))
})
afterAll(() => {
  rmSync(state.root, { recursive: true, force: true })
  // 用户根与内置根都是 root 的**兄弟**目录：不在被删的那棵树下，各自收
  rmSync(userRoot(), { recursive: true, force: true })
  rmSync(builtinRoot(), { recursive: true, force: true })
})

beforeEach(() => {
  for (const dir of [projectDir(), userRoot(), builtinRoot()]) {
    rmSync(dir, { recursive: true, force: true })
  }
  i18n.language = 'en'
  state.record.mockReset()
  state.resolveBase.mockReset().mockResolvedValue(target())
  state.listBases.mockReset().mockResolvedValue([])
  state.scan.mockReset().mockImplementation(async (bundle: string) => scanDir(dirOfBundle(bundle)))
  state.search.mockReset().mockResolvedValue([])
  state.getProfile.mockReset()
  state.runTask.mockReset()
  state.saveFolders.mockReset()
  state.enqueued.length = 0
  let n = 0
  state.enqueue.mockReset().mockImplementation((job, runCtx) => {
    n += 1
    let resolveDone!: (v: KnowledgeAdminJobDone) => void
    const promise = new Promise<KnowledgeAdminJobDone>((r) => {
      resolveDone = r
    })
    const taskId = `t-${n}`
    state.enqueued.push({ job, ctx: runCtx, taskId, done: { promise, resolve: resolveDone } })
    return { taskId, position: 0, done: promise }
  })
  sessionAgentOf.mockClear()
})

describe('knowledge 工具（桌面注册）', () => {
  it('TK-1 注册元数据：name / group / presentation / describe / label', () => {
    const meta = state.registered.find((m) => m.name === 'knowledge')!
    expect(meta).toBeDefined()
    expect(meta.group).toBe('general')
    expect(meta.presentation).toEqual(BUILTIN_TOOL_PRESENTATIONS.knowledge.presentation)
    expect((meta.presentation as { icon: string }).icon).toBe('BookOpen')
    const described = (meta.describe as () => { description: string; parameters: unknown })()
    expect(described.description).toBe(KNOWLEDGE_DESCRIPTION)
    expect(described.parameters).toBe(KnowledgeParamsSchema)
    expect((meta.getLabel as () => string)()).toBe('tool.knowledgeLabel')
  })

  it('TK-2 读侧（bases / list / search / read）不记账、不派管理员；base 原样交给宿主按根会话解析', async () => {
    seed(projectDir(), 'auth/token.md', okf('Token refresh', 'Body.'))
    const tool = makeKnowledgeTool(ctx)
    expect(tool.label).toBe('tool.knowledgeLabel')
    for (const params of [
      { action: 'list', base: 'project' },
      { action: 'search', base: 'project', query: 'q' },
      { action: 'read', base: 'project', entry: '/auth/token.md' }
    ] as const) {
      const res = await executeTool(tool, `c-${params.action}`, params)
      expect(res.isError, `${params.action}: ${textOf(res)}`).toBeFalsy()
      expect(state.resolveBase, params.action).toHaveBeenLastCalledWith('s1', 'project')
    }
    await executeTool(tool, 'c-bases', { action: 'bases' })
    expect(state.listBases).toHaveBeenCalledWith('s1')
    expect(state.record).not.toHaveBeenCalled()
    expect(state.runTask).not.toHaveBeenCalled()
    expect(state.enqueue).not.toHaveBeenCalled()
    expect(state.getProfile).not.toHaveBeenCalled()
  })

  it('TK-3 list / search 把 bundle 目录反查成 bundle id 再交给扫描 / 检索，条目按 `/库内路径` 点名、不印目录；解析不出 bundle 的目录 → 不扫不搜', async () => {
    seed(projectDir(), 'auth/token.md', okf('Token refresh', 'Body.'))
    seed(projectDir(), 'scratch.md')
    state.search.mockResolvedValue([
      { path: 'auth/token.md', title: 'Token refresh', description: 'when touching token refresh' }
    ])
    const tool = makeKnowledgeTool(ctx)

    const listed = textOf(await executeTool(tool, 'c5', { action: 'list', base: 'project' }))
    expect(state.scan).toHaveBeenLastCalledWith(BUNDLE)
    expect(listed.split('\n')).toEqual([
      '2 entries in base "project" (project "Acme"):',
      '- /auth/token.md (2026-10-12) — when touching token refresh',
      '- /scratch.md — Scratch'
    ])
    expectNoDirs(listed)

    const searched = textOf(
      await executeTool(tool, 'c6', { action: 'search', base: 'project', query: 'token', limit: 5 })
    )
    expect(state.search).toHaveBeenLastCalledWith(BUNDLE, 'token', { limit: 5 })
    expect(searched.split('\n')).toEqual([
      '1 result(s) for "token" in base "project" (project "Acme"):',
      '- /auth/token.md — when touching token refresh'
    ])
    expectNoDirs(searched)

    const stray = mkdtempSync(join(tmpdir(), 'shuvix-knowledge-stray-'))
    try {
      seed(stray, 'loose.md')
      state.resolveBase.mockResolvedValue({ bundle: BUNDLE, dir: stray, label: 'stray' })
      state.scan.mockClear()
      state.search.mockClear()
      const strayList = textOf(await executeTool(tool, 'c8', { action: 'list', base: 'project' }))
      expect(state.scan).not.toHaveBeenCalled()
      expect(strayList).toBe('No entries in base "project" (stray) yet.')
      const straySearch = textOf(
        await executeTool(tool, 'c9', { action: 'search', base: 'project', query: 'token' })
      )
      expect(state.search).not.toHaveBeenCalled()
      expect(straySearch).toBe('No entries match "token".')
      expectNoDirs(strayList + straySearch, stray)
    } finally {
      rmSync(stray, { recursive: true, force: true })
    }
  })

  it('TK-4 [白盒·适配层] 用户库：list / search 拿 `knowledge/<库名>`；submit 到用户库 —— 管理员拿到用户库目录，章落在用户库的文件里，变更管线记一笔 Update', async () => {
    const dir = join(userRoot(), 'notes')
    seed(dir, 'scratch.md')
    state.resolveBase.mockResolvedValue({
      bundle: 'knowledge/notes',
      dir,
      label: 'knowledge base "notes"'
    })
    const tool = makeKnowledgeTool(ctx)

    const listed = textOf(await executeTool(tool, 'u1', { action: 'list', base: 'notes' }))
    expect(state.resolveBase).toHaveBeenLastCalledWith('s1', 'notes')
    expect(state.scan).toHaveBeenLastCalledWith('knowledge/notes')
    expect(listed.split('\n')).toEqual([
      '1 entry in base "notes" (knowledge base "notes"):',
      '- /scratch.md — Scratch'
    ])
    await executeTool(tool, 'u2', { action: 'search', base: 'notes', query: 'q', limit: 3 })
    expect(state.search).toHaveBeenLastCalledWith('knowledge/notes', 'q', { limit: 3 })

    const res = await executeTool(tool, 'u3', { action: 'submit', base: 'notes', content: CONTENT })
    expect(res.isError, textOf(res)).toBeFalsy()
    expect(textOf(res)).toContain('Submitted to base "notes"')
    expect(textOf(res)).toContain('NOT recorded yet')
    expect(state.enqueue).toHaveBeenCalledTimes(1)
    expect(state.record).not.toHaveBeenCalled()
    expectNoDirs(textOf(res))

    const item = state.enqueued[0]
    expect(item.job.target.dir).toBe(dir)
    const prompt = await item.job.prepare()
    expect(prompt).toContain('resource root shuvix://knowledge/notes/')
    seed(dir, 'topic.md', okf('Topic', 'What holds.'))
    const fin = await item.job.finish({
      structured: {
        accepted: true,
        entries: [{ entry: '/topic.md', change: 'created' }],
        report: 'Recorded.'
      },
      adminActor: ADMIN
    })
    item.done.resolve(fin)
    expect(fin.error).toBeUndefined()
    expect(textOf(fin.result!).split('\n').slice(0, 2)).toEqual([
      'Recorded in base "notes":',
      '- /topic.md (created)'
    ])
    expectNoDirs(textOf(fin.result!))
    const stamped = stampsOf(readFileSync(join(dir, 'topic.md'), 'utf-8'))
    expect(stamped.generated?.by).toBe(SUBMITTER)
    expect(stamped.verified?.by).toBe(ADMIN)
    expect(state.record).toHaveBeenCalledTimes(1)
    expect(state.record).toHaveBeenCalledWith({
      bundle: 'knowledge/notes',
      path: 'topic.md',
      op: 'Update',
      actor: SUBMITTER
    })
  })

  it('TK-5 `bases` 直接走宿主的 listBases（传根会话 id），不解析任何 base；非管理员的行不带目录，管理员（按调用认人 / 按 agent 装配）的带', async () => {
    state.listBases.mockResolvedValue([
      { base: 'project', label: 'this project', note: 'this session does not belong to a project' },
      { base: 'notes', label: 'knowledge base "notes"', dir: '/u/notes' }
    ])
    const tool = makeKnowledgeTool(sessionCtx)

    const asWork = textOf(
      (await invokeTool(tool, { action: 'bases' }, { conversationId: 1 })).result
    )
    expect(state.listBases).toHaveBeenCalledWith('s1')
    expect(asWork.split('\n')).toEqual([
      'Knowledge bases in this session (pass the name as `base`):',
      '- project — this project (this session does not belong to a project)',
      '- notes — knowledge base "notes"'
    ])
    expect(asWork).not.toContain('/u/notes')

    const asAdmin = textOf(
      (await invokeTool(tool, { action: 'bases' }, { conversationId: ADMIN_CONVERSATION })).result
    )
    expect(sessionAgentOf).toHaveBeenCalledWith(ADMIN_CONVERSATION)
    expect(asAdmin.split('\n').slice(1)).toEqual([
      '- project — this project (this session does not belong to a project)',
      '- notes — knowledge base "notes" — /u/notes'
    ])

    // 按 agent 装配的管理员（工具固定属于它）同样看得到
    const perAgent = textOf(
      await executeTool(
        makeKnowledgeTool({
          sessionId: 's1',
          agent: identity('knowledge-writer', 'claude-haiku-4-5', 'spawned')
        }),
        'b3',
        { action: 'bases' }
      )
    )
    expect(perAgent).toContain('- notes — knowledge base "notes" — /u/notes')

    expect(state.listBases).toHaveBeenCalledTimes(3)
    expect(state.resolveBase).not.toHaveBeenCalled()
  })

  it('TK-11 read：条目经适配层按 bundle id 从扫描结果里取原文（不另读盘）；`/x.md`、省 `.md`、旧对话里的绝对路径都认，回包只印条目名；不在册 → 失败', async () => {
    const abs = seed(projectDir(), 'auth/token.md', okf('Token refresh', 'On disk.'))
    const cached = okf('Token refresh', 'From the scan cache.')
    state.scan.mockResolvedValue({
      files: [{ path: 'auth/token.md', text: cached }],
      concepts: [],
      notes: [readKnowledgeNote(cached, 'auth/token.md')]
    })
    const tool = makeKnowledgeTool(ctx)
    const total = cached.split('\n').length - 1

    for (const entry of ['/auth/token.md', 'auth/token', abs]) {
      state.scan.mockClear()
      const res = await executeTool(tool, 'r1', { action: 'read', base: 'project', entry })
      expect(res.isError, `${entry}: ${textOf(res)}`).toBeFalsy()
      expect(state.scan, entry).toHaveBeenCalledWith(BUNDLE)
      const lines = textOf(res).split('\n')
      expect(lines[0], entry).toBe(
        `Entry /auth/token.md in base "project" (project "Acme") — ${total} lines`
      )
      expect(lines.slice(2, -2).join('\n'), entry).toBe(cached.trimEnd())
      expect(lines[lines.length - 1], entry).toBe('(End of entry.)')
      expect(textOf(res)).not.toContain('On disk.')
      expectNoDirs(textOf(res))
    }

    const missing = await failureText(
      executeTool(tool, 'r2', { action: 'read', base: 'project', entry: '/nope.md' })
    )
    expect(missing).toBe(
      'No entry /nope.md in base "project" — "search" or "list" it for the right name'
    )
    expect(state.runTask).not.toHaveBeenCalled()
    expect(state.enqueue).not.toHaveBeenCalled()
  })
})

/**
 * 随应用发布的内置库（TK-6..TK-10）：磁盘上多一层**语言目录**、语言不进 bundle id；它**只读** ——
 * `submit` 由工具自己拒（不留给安全策略），读侧照常。
 */
describe('TK-6..TK-10 内置库（语言目录、只读、垫底）', () => {
  const BUILTIN_BUNDLE = 'builtin/shuvix'
  const BUILTIN_LABEL = 'ShuviX reference (read-only)'
  /** listBases 只给内置那一行加的只读提示 */
  const BUILTIN_NOTE = 'read-only: search and read it, never write or submit here'
  const ENTRY = 'agent-md.md'

  /** bundle 目录就是语言那一层 */
  const builtinDir = (lang = 'en'): string => join(builtinRoot(), 'shuvix', lang)
  const builtinTarget = (lang = 'en'): Record<string, unknown> => ({
    bundle: BUILTIN_BUNDLE,
    dir: builtinDir(lang),
    label: BUILTIN_LABEL,
    readonly: true
  })
  const entryText = (lang: string): string =>
    [
      '---',
      'shuvix: okf v0.2',
      'type: Guide',
      'title: Agent md',
      'description: how agent md is written',
      '---',
      '',
      `${lang} body`,
      ''
    ].join('\n')
  const seedBuiltin = (lang: string): string => seed(builtinDir(lang), ENTRY, entryText(lang))

  beforeEach(() => {
    state.resolveBase.mockResolvedValue(builtinTarget())
  })

  it('TK-6 [白盒·适配层] 反查连语言那一层一起认：两种语言反查回同一个 `builtin/<库名>`，读到的是生效语言那一版；换了语言，另一版的目录就不属于任何 bundle；目录只印给管理员', async () => {
    const en = seedBuiltin('en')
    const zh = seedBuiltin('zh')
    state.search.mockImplementation(async (bundle: string) =>
      bundle === BUILTIN_BUNDLE
        ? [{ path: ENTRY, title: 'Agent md', description: 'how agent md is written' }]
        : []
    )
    const tool = makeKnowledgeTool(sessionCtx)
    const run = async (params: KnowledgeArgs, conversationId = 1): Promise<string> =>
      textOf((await invokeTool(tool, params, { conversationId })).result)

    const listed = await run({ action: 'list', base: 'shuvix' })
    expect(state.resolveBase).toHaveBeenLastCalledWith('s1', 'shuvix')
    expect(state.scan).toHaveBeenLastCalledWith(BUILTIN_BUNDLE)
    expect(listed.split('\n')).toEqual([
      `1 entry in base "shuvix" (${BUILTIN_LABEL}):`,
      `- /${ENTRY} — how agent md is written`
    ])
    expectNoDirs(listed)

    const searched = await run({ action: 'search', base: 'shuvix', query: 'agent', limit: 5 })
    expect(state.search).toHaveBeenLastCalledWith(BUILTIN_BUNDLE, 'agent', { limit: 5 })
    expect(searched).toContain(`- /${ENTRY} — how agent md is written`)
    expectNoDirs(searched)
    expect(await run({ action: 'read', base: 'shuvix', entry: `/${ENTRY}` })).toContain('en body')

    // 切到 zh（`zh-CN` 取基础段）：同一个 bundle id，另一个目录 —— 读到 zh 那一版
    i18n.language = 'zh-CN'
    state.resolveBase.mockResolvedValue(builtinTarget('zh'))
    state.scan.mockClear()
    expect(await run({ action: 'list', base: 'shuvix' })).toContain(`- /${ENTRY}`)
    expect(state.scan).toHaveBeenLastCalledWith(BUILTIN_BUNDLE)
    expect(await run({ action: 'read', base: 'shuvix', entry: ENTRY })).toContain('zh body')
    // 管理员看得到生效语言那一层的目录
    expect((await run({ action: 'list', base: 'shuvix' }, ADMIN_CONVERSATION)).split('\n')[0]).toBe(
      `1 entry in base "shuvix" (${BUILTIN_LABEL} — ${builtinDir('zh')}):`
    )

    // 生效语言是 zh 时，en 那一版不属于任何 bundle：扫描一次都不该被调用
    state.scan.mockClear()
    state.resolveBase.mockResolvedValue(builtinTarget('en'))
    const stale = await run({ action: 'list', base: 'shuvix' })
    expect(state.scan).not.toHaveBeenCalled()
    expect(stale).toBe(`No entries in base "shuvix" (${BUILTIN_LABEL}) yet.`)

    expect(readFileSync(en, 'utf-8')).toBe(entryText('en'))
    expect(readFileSync(zh, 'utf-8')).toBe(entryText('zh'))
    expect(state.runTask).not.toHaveBeenCalled()
    expect(state.enqueue).not.toHaveBeenCalled()
  })

  it('TK-7 submit 打到内置库（点名条目也一样）：工具自己拒，话里点名「去用户的库记」、不印目录；管理员不派、不记账、不扫描、内置目录树不变', async () => {
    seedBuiltin('en')
    const before = treeOf(builtinRoot())
    const message = await failureText(
      executeTool(makeKnowledgeTool(ctx), 'k7', {
        action: 'submit',
        base: 'shuvix',
        content: CONTENT,
        entry: `/${ENTRY}`
      })
    )
    expect(message).toContain('"shuvix" is read-only')
    expect(message).toMatch(/user's knowledge bases/)
    expect(message).toContain('"bases"')
    expectNoDirs(message)
    expect(state.runTask).not.toHaveBeenCalled()
    expect(state.enqueue).not.toHaveBeenCalled()
    expect(state.getProfile).not.toHaveBeenCalled()
    expect(state.record).not.toHaveBeenCalled()
    expect(state.scan).not.toHaveBeenCalled()
    expect(treeOf(builtinRoot())).toEqual(before)
  })

  it('TK-8 对照：同一把工具紧接着 submit 用户库照常收录、记一笔 Update —— 只读守的是内置库，不是把提交关上', async () => {
    seedBuiltin('en')
    const untouched = treeOf(builtinRoot())
    const libDir = join(userRoot(), 'lib')
    state.resolveBase.mockImplementation(async (_sessionId: string, base: string) =>
      base === 'shuvix'
        ? builtinTarget()
        : { bundle: 'knowledge/lib', dir: libDir, label: 'knowledge base "lib"' }
    )
    const tool = makeKnowledgeTool(ctx)

    expect(
      await failureText(
        executeTool(tool, 'k8', { action: 'submit', base: 'shuvix', content: CONTENT })
      )
    ).toContain('read-only')
    expect(state.record).not.toHaveBeenCalled()
    expect(state.runTask).not.toHaveBeenCalled()
    expect(state.enqueue).not.toHaveBeenCalled()

    const res = await executeTool(tool, 'k9', { action: 'submit', base: 'lib', content: CONTENT })
    expect(res.isError, textOf(res)).toBeFalsy()
    expect(textOf(res)).toContain('Submitted to base "lib"')
    expect(state.enqueue).toHaveBeenCalledTimes(1)
    expect(state.record).not.toHaveBeenCalled()

    const item = state.enqueued[0]
    await item.job.prepare()
    seed(libDir, 'topic.md', okf('Topic', 'Body.'))
    const fin = await item.job.finish({
      structured: {
        accepted: true,
        entries: [{ entry: 'topic.md', change: 'created' }],
        report: 'ok'
      },
      adminActor: ADMIN
    })
    item.done.resolve(fin)
    expect(textOf(fin.result!)).toContain('Recorded in base "lib":')
    expect(stampsOf(readFileSync(join(libDir, 'topic.md'), 'utf-8')).verified?.by).toBe(ADMIN)
    expect(state.record).toHaveBeenCalledTimes(1)
    expect(state.record).toHaveBeenCalledWith({
      bundle: 'knowledge/lib',
      path: 'topic.md',
      op: 'Update',
      actor: SUBMITTER
    })
    expect(treeOf(builtinRoot())).toEqual(untouched)
  })

  it('TK-9 `bases` 的回包：内置那一行带 `(read-only: …)` 且排最后（宿主的次序原样印出），其余两行不带；非管理员的三行都不带目录', async () => {
    state.listBases.mockResolvedValue([
      { base: 'notes', label: 'knowledge base "notes"', dir: '/u/notes' },
      { base: 'project', label: 'project "Acme"', dir: '/p/acme' },
      { base: 'shuvix', label: BUILTIN_LABEL, dir: builtinDir(), note: BUILTIN_NOTE }
    ])
    const lines = textOf(
      await executeTool(makeKnowledgeTool(ctx), 'k10', { action: 'bases' })
    ).split('\n')
    expect(lines).toEqual([
      'Knowledge bases in this session (pass the name as `base`):',
      '- notes — knowledge base "notes"',
      '- project — project "Acme"',
      `- shuvix — ${BUILTIN_LABEL} (${BUILTIN_NOTE})`
    ])
    expect(lines.filter((l) => l.includes('(read-only:'))).toHaveLength(1)
    expect(state.resolveBase).not.toHaveBeenCalled()
  })

  it('TK-10 不带 `base` 的 search 覆盖全部可用库（含内置库，跳过没有目录的），按库分组；每个库各按自己的 bundle id 检索；目录只印给管理员', async () => {
    state.listBases.mockResolvedValue([
      { base: 'notes', label: 'knowledge base "notes"', dir: join(userRoot(), 'notes') },
      { base: 'project', label: 'project "Acme"', dir: projectDir() },
      { base: 'gone', label: 'knowledge base "gone"', note: 'not available right now' },
      { base: 'shuvix', label: BUILTIN_LABEL, dir: builtinDir(), note: BUILTIN_NOTE }
    ])
    state.search.mockImplementation(async (bundle: string) => [
      { path: ENTRY, title: 'T', description: `hit in ${bundle}` }
    ])
    const tool = makeKnowledgeTool(sessionCtx)

    const out = textOf(
      (await invokeTool(tool, { action: 'search', query: 'token' }, { conversationId: 1 })).result
    )
    expect(state.search.mock.calls.map((c) => c[0])).toEqual([
      'knowledge/notes',
      'projects/acme',
      BUILTIN_BUNDLE
    ])
    expect(out.split('\n')).toEqual([
      '3 result(s) for "token" across 3 base(s):',
      'base "notes" (knowledge base "notes"):',
      `- /${ENTRY} — hit in knowledge/notes`,
      'base "project" (project "Acme"):',
      `- /${ENTRY} — hit in projects/acme`,
      `base "shuvix" (${BUILTIN_LABEL}):`,
      `- /${ENTRY} — hit in ${BUILTIN_BUNDLE}`
    ])
    expectNoDirs(out)

    const asAdmin = textOf(
      (
        await invokeTool(
          tool,
          { action: 'search', query: 'token' },
          { conversationId: ADMIN_CONVERSATION }
        )
      ).result
    )
    expect(asAdmin).toContain(
      `base "notes" (knowledge base "notes" — ${join(userRoot(), 'notes')}):`
    )
    expect(asAdmin).toContain(`base "project" (project "Acme" — ${projectDir()}):`)
    expect(asAdmin).toContain(`base "shuvix" (${BUILTIN_LABEL} — ${builtinDir()}):`)
    expect(state.resolveBase).not.toHaveBeenCalled()
  })
})

// ─── runAdmin 与盖章接线 ───────────────────────────────────────────────────────

/** 在 job.target.dir 模拟管理员落笔并跑 finish；resolve ticket.done */
async function runLibrarian(
  index = 0,
  files: Record<string, string | null> = { 'topic.md': okf('Topic', 'What holds.') },
  opts: {
    accepted?: boolean
    report?: string | ((dir: string) => string)
    entries?: unknown[]
    adminActor?: string
  } = {}
): Promise<{ prompt: string; fin: KnowledgeAdminJobDone }> {
  const item = state.enqueued[index]
  const prompt = await item.job.prepare()
  const dir = item.job.target.dir
  const entries: Array<{ entry: string; change: string }> = []
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, rel)
    if (text === null) {
      rmSync(abs, { force: true })
      entries.push({ entry: `/${rel}`, change: 'deleted' })
      continue
    }
    const change = existsSync(abs) ? 'updated' : 'created'
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, text, 'utf-8')
    entries.push({ entry: `/${rel}`, change })
  }
  const report = typeof opts.report === 'function' ? opts.report(dir) : (opts.report ?? 'Recorded.')
  const fin = await item.job.finish({
    structured: { accepted: opts.accepted ?? true, entries: opts.entries ?? entries, report },
    adminActor: opts.adminActor ?? ADMIN
  })
  item.done.resolve(fin)
  return { prompt, fin }
}

describe('TA-1..TA-16 submit：异步入队与 finish 盖章', () => {
  it('TA-1 enqueue 恰一次：job 字段与 prepare prompt（resource root、提交者、工作目录、会话出处、统一契约段），runTask / getProfile 0 次', async () => {
    const res = await submit({ callId: 'k1', conversationId: 1 })
    expect(res.isError, textOf(res)).toBeFalsy()
    expect(textOf(res)).toContain('Submitted to base "project"')
    expect(res.details).toEqual({ action: 'submit' })
    expect(state.enqueue).toHaveBeenCalledTimes(1)
    expect(state.runTask).not.toHaveBeenCalled()
    expect(state.getProfile).not.toHaveBeenCalled()

    const item = state.enqueued[0]
    const job = item.job
    expect(item.ctx).toMatchObject({ toolCallId: 'k1' })
    expect(job.kind).toBe('submit')
    expect(job.target).toEqual(target())
    expect(job.baseAlias).toBe('project')
    expect(job.submission).toMatchObject({
      base: 'project',
      label: 'project "Acme"',
      bundleDir: projectDir(),
      content: CONTENT,
      submittedBy: SUBMITTER
    })

    const prompt = await job.prepare()
    const body = buildKnowledgeAdminPrompt({
      base: 'project',
      label: 'project "Acme"',
      bundleDir: projectDir(),
      content: CONTENT,
      submittedBy: SUBMITTER,
      sessionId: 's1',
      workingDirectory: '/probe-ws'
    })
    expect(prompt.startsWith(body)).toBe(true)
    expect(prompt).toContain('resource root shuvix://knowledge/project/')
    expect(prompt).toContain(`Submitted by: ${SUBMITTER}`)
    expect(prompt).toContain(
      '- Working directory of the submitting session (only for turning a relative path the submission names into an absolute one in sources; do not open anything there): /probe-ws'
    )
    expect(prompt).toContain('shuvix://session/s1')
    expect(prompt).toContain('<result_contract>')
    expect(prompt).toContain('knowledge librarian task')
    expect(prompt.trimEnd().endsWith('</result_contract>')).toBe(true)
    expect(state.runTask).not.toHaveBeenCalled()
    expect(state.getProfile).not.toHaveBeenCalled()
  })

  it('TA-2 点名 entry 归一 auth/token.md 与 prompt 行；不存在 entry、空白 content、缺 base 都失败且 enqueue/record 0 次', async () => {
    seed(projectDir(), 'auth/token.md', okf('Token refresh', 'Body.'))
    const res = await submit({ entry: '/auth/token' })
    expect(res.isError, textOf(res)).toBeFalsy()
    const job = state.enqueued[0].job
    expect(job.submission.entry).toBe('auth/token.md')
    const prompt = await job.prepare()
    expect(prompt).toContain('- It corrects or extends: /auth/token.md')

    state.enqueue.mockClear()
    state.record.mockClear()
    const unknown = await submit({ entry: '/nope.md' })
    expect(unknown.isError).toBe(true)
    expect(textOf(unknown)).toContain('No entry /nope.md')
    const empty = await submit({ content: '   ' })
    expect(empty.isError).toBe(true)
    expect(textOf(empty)).toContain('"submit" needs `content`')
    const noBase = await submit({ base: '  ' })
    expect(noBase.isError).toBe(true)
    expect(state.enqueue).not.toHaveBeenCalled()
    expect(state.record).not.toHaveBeenCalled()
  })

  it('TA-3 调用前 signal 已 abort 不 enqueue；submit 返回后 abort 不影响后台 job.finish 盖章（enqueue 参数不含 signal）', async () => {
    const pre = new AbortController()
    pre.abort()
    await expect(submit({ signal: pre.signal })).rejects.toThrow()
    expect(state.enqueue).not.toHaveBeenCalled()

    const controller = new AbortController()
    const res = await submit({ signal: controller.signal })
    expect(res.isError).toBeFalsy()
    expect(state.enqueue).toHaveBeenCalledTimes(1)
    expect(state.enqueued[0].ctx).not.toHaveProperty('signal')
    controller.abort()
    const { fin } = await runLibrarian()
    expect(fin.error).toBeUndefined()
    const { generated, verified } = stampsOf(readFileSync(join(projectDir(), 'topic.md'), 'utf-8'))
    expect(generated?.by).toBe(SUBMITTER)
    expect(verified?.by).toBe(ADMIN)
    expect(state.record).toHaveBeenCalledTimes(1)
  })

  it('TA-4 收了 → created/updated 各盖一章（generated 提交者 / verified adminActor、同时刻、各一笔 Update、deleted 不记），报告 scrub 目录', async () => {
    seed(projectDir(), 'auth/token.md', okf('Token refresh', 'Old body.', 'shuvix-work/old'))
    seed(projectDir(), 'old.md', okf('Old', 'Folded away.'))
    const immediate = await submit()
    expect(immediate.isError).toBeFalsy()
    expect(state.record).not.toHaveBeenCalled()
    const { fin } = await runLibrarian(
      0,
      {
        'topic.md': okf('Topic', 'New body.'),
        'auth/token.md': okf('Token refresh', 'Updated body.'),
        'old.md': null
      },
      { report: (dir) => `Created ${dir}/topic.md; folded /old.md into /auth/token.md.` }
    )
    const res = fin.result!
    expect(textOf(res)).toBe(
      [
        'Recorded in base "project":',
        '- /topic.md (created)',
        '- /auth/token.md (updated)',
        '- /old.md (deleted)',
        '',
        'Created /topic.md; folded /old.md into /auth/token.md.'
      ].join('\n')
    )
    expectNoDirs(textOf(res))
    expect(res.details).toEqual({ action: 'submit', path: 'topic.md' })

    const topic = readFileSync(join(projectDir(), 'topic.md'), 'utf-8')
    const token = readFileSync(join(projectDir(), 'auth', 'token.md'), 'utf-8')
    const stamps = [stampsOf(topic), stampsOf(token)]
    for (const { generated, verified } of stamps) {
      expect(generated?.by).toBe(SUBMITTER)
      expect(verified?.by).toBe(ADMIN)
      expect(generated?.at).toBe(verified?.at)
      expect(generated?.at).not.toBe(ADMIN_AT)
    }
    expect(stamps[0].generated?.at).toBe(stamps[1].generated?.at)
    expect(existsSync(join(projectDir(), 'old.md'))).toBe(false)
    expect(state.record.mock.calls).toEqual([
      [{ bundle: BUNDLE, path: 'topic.md', op: 'Update', actor: SUBMITTER }],
      [{ bundle: BUNDLE, path: 'auth/token.md', op: 'Update', actor: SUBMITTER }]
    ])
  })

  it('TA-5 普通笔记不盖不记；报了却不在的条目注明 not found；只 prepare 未 finish 时不盖章不写 folders', async () => {
    seed(projectDir(), 'scratch.md')
    const appended = `${PLAIN}\nAppended by the librarian.\n`
    await submit()
    const item = state.enqueued[0]
    await item.job.prepare()
    seed(projectDir(), 'prepared-only.md', okf('Prepared', 'Not finished.'))
    expect(
      stampsOf(readFileSync(join(projectDir(), 'prepared-only.md'), 'utf-8')).verified
    ).toBeUndefined()
    expect(state.record).not.toHaveBeenCalled()
    expect(state.saveFolders).not.toHaveBeenCalled()

    const { fin } = await runLibrarian(
      0,
      { 'scratch.md': appended, 'topic.md': okf('Topic', 'Body.') },
      {
        entries: [
          { entry: '/scratch.md', change: 'updated' },
          { entry: '/topic.md', change: 'created' },
          { entry: '/ghost.md', change: 'created' }
        ]
      }
    )
    expect(textOf(fin.result!).split('\n').slice(0, 4)).toEqual([
      'Recorded in base "project":',
      '- /scratch.md (updated)',
      '- /topic.md (created)',
      '- /ghost.md (created; not found)'
    ])
    expect(readFileSync(join(projectDir(), 'scratch.md'), 'utf-8')).toBe(appended)
    expect(existsSync(join(projectDir(), 'ghost.md'))).toBe(false)
    expect(state.record).toHaveBeenCalledTimes(1)
  })

  it('TA-6 不收 → finish result 为 Not recorded（带报告）；落过笔的文件不盖章、不记账', async () => {
    const written = okf('Topic', 'Drafted, then turned down.')
    await submit()
    const { fin } = await runLibrarian(
      0,
      { 'topic.md': written },
      { accepted: false, report: 'Already recorded in /auth/token.md.' }
    )
    expect(fin.error).toBeUndefined()
    expect(textOf(fin.result!)).toBe(
      'Not recorded in base "project".\n\nAlready recorded in /auth/token.md.'
    )
    expect(readFileSync(join(projectDir(), 'topic.md'), 'utf-8')).toBe(written)
    expect(state.record).not.toHaveBeenCalled()
  })

  it.each([
    ['input.error', { error: 'aborted', adminActor: ADMIN }],
    ['缺 structured', { adminActor: ADMIN }],
    [
      '坏 structured（accepted 非 boolean）',
      { structured: { accepted: 'yes', entries: [], report: '' }, adminActor: ADMIN }
    ]
  ])(
    'TA-7 无有效答复（%s）：submit 已即时成功；job.finish resolve {error} 不盖章不记账',
    async (_label, input) => {
      seed(projectDir(), 'topic.md', okf('Topic', 'Keep me.'))
      const res = await submit()
      expect(res.isError).toBeFalsy()
      expect(textOf(res)).toContain('Submitted to base "project"')
      const item = state.enqueued[0]
      await item.job.prepare()
      const fin = await item.job.finish(input)
      item.done.resolve(fin)
      expect(fin.result).toBeUndefined()
      expect(fin.error).toBeTruthy()
      expect(
        stampsOf(readFileSync(join(projectDir(), 'topic.md'), 'utf-8')).verified
      ).toBeUndefined()
      expect(state.record).not.toHaveBeenCalled()
    }
  )

  it('TA-7b ticket.done 意外 reject：submit 即时结果不受影响且无 unhandledRejection', async () => {
    const seen: unknown[] = []
    const listener = (e: unknown): void => {
      seen.push(e)
    }
    process.on('unhandledRejection', listener)
    try {
      state.enqueue.mockImplementationOnce(() => ({
        taskId: 'bad-ticket',
        position: 0,
        done: Promise.reject(new Error('ticket blew up'))
      }))
      const res = await submit()
      expect(res.isError).toBeFalsy()
      expect(textOf(res)).toContain('Submitted to base "project"')
      await new Promise((r) => setTimeout(r, 20))
      expect(seen).toEqual([])
    } finally {
      process.off('unhandledRejection', listener)
    }
  })

  it('TA-10 / TA-11 工具闭包用 finish 传入的 adminActor：unknown 时 verified 不退成提交者', async () => {
    const agentOfUnknown = (c: number): ToolContext['agent'] =>
      c === ADMIN_CONVERSATION ? undefined : identity('work', 'gpt-5')
    const agentOfThrow = (c: number): NonNullable<ToolContext['agent']> => {
      if (c === ADMIN_CONVERSATION) throw new Error('no lock')
      return identity('work', 'gpt-5')
    }
    for (const [i, c] of [
      [1, { sessionId: 's1', agentOf: agentOfUnknown } as ToolContext],
      [2, { sessionId: 's1', agentOf: agentOfThrow } as ToolContext],
      [3, ctx]
    ] as const) {
      state.enqueued.length = 0
      state.record.mockClear()
      const res = await submit({ ctx: c })
      expect(res.isError).toBeFalsy()
      const name = `u${i}.md`
      const { fin } = await runLibrarian(
        0,
        { [name]: okf('Topic', 'Body.') },
        { adminActor: ADMIN_UNKNOWN }
      )
      expect(fin.error).toBeUndefined()
      const { generated, verified } = stampsOf(readFileSync(join(projectDir(), name), 'utf-8'))
      expect(verified?.by).toBe(ADMIN_UNKNOWN)
      expect(generated?.by).toBe(SUBMITTER)
    }
  })

  it('TA-13 管理员自己 submit 被拒：resolveBase / enqueue / record 0 次；work 调用成功 enqueue 1 次', async () => {
    const agentOf = (c: number): NonNullable<ToolContext['agent']> =>
      c === 7
        ? identity('knowledge-writer', 'claude-haiku-4-5', 'spawned')
        : identity('work', 'gpt-5')
    const tool = makeKnowledgeTool({ sessionId: 's1', agentOf })
    const args = { action: 'submit', base: 'project', content: CONTENT } as const

    const refused = (await invokeTool(tool, args, { callId: 'w7', conversationId: 7 })).result
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain('You are the librarian')
    expect(state.resolveBase).not.toHaveBeenCalled()
    expect(state.enqueue).not.toHaveBeenCalled()
    expect(state.record).not.toHaveBeenCalled()

    const ok = (await invokeTool(tool, args, { callId: 'w1', conversationId: 1 })).result
    expect(ok.isError, textOf(ok)).toBeFalsy()
    expect(state.enqueue).toHaveBeenCalledTimes(1)
  })

  it('TA-14 管理员照常检索、盘点、读（isAdmin 只拦 submit），表头带库目录且不 enqueue', async () => {
    seed(projectDir(), 'auth/token.md', okf('Token refresh', 'Body.'))
    state.search.mockResolvedValue([
      { path: 'auth/token.md', title: 'Token refresh', description: 'when touching token refresh' }
    ])
    const tool = makeKnowledgeTool(sessionCtx)
    const asAdmin = async (
      params: KnowledgeArgs
    ): Promise<Awaited<ReturnType<typeof invokeTool>>['result']> =>
      (await invokeTool(tool, params, { conversationId: ADMIN_CONVERSATION })).result

    expect(textOf(await asAdmin({ action: 'list', base: 'project' })).split('\n')[0]).toBe(
      `1 entry in base "project" (project "Acme" — ${projectDir()}):`
    )
    expect(
      textOf(await asAdmin({ action: 'search', base: 'project', query: 'token' })).split('\n')[0]
    ).toBe(`1 result(s) for "token" in base "project" (project "Acme" — ${projectDir()}):`)
    expect(
      textOf(await asAdmin({ action: 'read', base: 'project', entry: '/auth/token.md' }))
    ).toContain('Body.')
    expect(state.enqueue).not.toHaveBeenCalled()
  })

  it('TA-15 目录反查不出 bundle：照常盖章、变更管线 0 次，submit 即时回包与 finish result 都不漏目录', async () => {
    const stray = mkdtempSync(join(tmpdir(), 'shuvix-knowledge-stray-'))
    try {
      state.resolveBase.mockResolvedValue({ bundle: BUNDLE, dir: stray, label: 'stray' })
      const immediate = await submit()
      expect(immediate.isError).toBeFalsy()
      expectNoDirs(textOf(immediate), stray)
      const { fin } = await runLibrarian(0, undefined, {
        report: (dir) => `Wrote ${dir}/topic.md.`
      })
      const { generated, verified } = stampsOf(readFileSync(join(stray, 'topic.md'), 'utf-8'))
      expect(generated?.by).toBe(SUBMITTER)
      expect(verified?.by).toBe(ADMIN)
      expect(state.record).not.toHaveBeenCalled()
      expect(textOf(fin.result!)).toContain('Wrote /topic.md.')
      expectNoDirs(textOf(fin.result!), stray)
    } finally {
      rmSync(stray, { recursive: true, force: true })
    }
  })

  it('TA-16 提交者按 submit 那一刻认人：5 组提交者全部 submit 后换身份，乱序 prepare/finish 各盖各的', async () => {
    const convAgents: Record<number, NonNullable<ToolContext['agent']> | undefined> = {
      101: identity('work', 'claude-sonnet-4-5'),
      102: undefined,
      103: identity('work', 'm1'),
      104: identity('bot', 'm2'),
      105: identity('explore', 'claude-haiku-4-5', 'spawned')
    }
    const tctx: ToolContext = { sessionId: 's1', agentOf: (c) => convAgents[c] }
    const cases = [
      { name: 'h1.md', conv: 101, expected: 'shuvix-work/claude-sonnet-4-5' },
      { name: 'h2.md', conv: 102, expected: 'shuvix-agent/unknown' },
      { name: 'h3.md', conv: 103, expected: 'shuvix-work/m1' },
      { name: 'h4.md', conv: 104, expected: 'shuvix-bot/m2' },
      { name: 'h5.md', conv: 105, expected: 'shuvix-explore/claude-haiku-4-5' }
    ]
    for (const c of cases) {
      const res = await submit({ ctx: tctx, conversationId: c.conv })
      expect(res.isError, textOf(res)).toBeFalsy()
    }
    // 投递后身份中途换：同一 conversationId 对应的 agent 全换成另一个
    for (const key of Object.keys(convAgents)) {
      convAgents[Number(key)] = identity('work', 'mutated-after-submit')
    }

    for (const idx of [4, 2, 0, 3, 1]) {
      const c = cases[idx]
      const { fin } = await runLibrarian(idx, { [c.name]: okf('Topic', 'Body.') })
      expect(fin.error).toBeUndefined()
      const { generated, verified } = stampsOf(readFileSync(join(projectDir(), c.name), 'utf-8'))
      expect(generated?.by, c.name).toBe(c.expected)
      expect(verified?.by, c.name).toBe(ADMIN)
      const rec = state.record.mock.calls
        .map((call) => call[0] as { path: string; actor: string })
        .find((r) => r.path === c.name)!
      expect(rec.actor, c.name).toBe(c.expected)
    }
  })
})
