/**
 * P1-11 —— 桌面 PromptHost（`desktopPromptHost`）：系统提示词四个段落的数据源（H11-55…60）。
 * 都按根会话解析、交回**原文**（围栏由运行时的段落统一加），每次调用都现读 —— 不缓存。系统提示词冻结之后
 * （2026-11-06）运行时只在第一次上锁时渲染一次、之后比对来源时（`compare`）再调；还没冻结的旧对话照旧每次请求现调。
 *
 * bot 段落的「已读」（2026-11-06）：正文真进了系统提示词才记 bot 文件已读 ——
 *   DPH-1 `resolveBotContext(sid, {compare:true})`（只拿来比对）→ 不记已读，文本与不带选项时逐字相同
 *   DPH-2 不带选项（真进提示词）→ 恰记一次 `recordRead(sid, basePath)`
 *   DPH-3 `noteSectionsCurrent`：keys 含 `bot_profile` → 记一次已读；不含 → 不记、也不问 botService；
 *         绑定的 bot 不在了 → 不抛、不记
 *   （真 fileTime 的读后被改检测见 desktopPromptHostBotRead.test.ts，DPH-4）
 *
 * 指令文件走**真的** resolveInstructionContent（临时目录）；项目 / 会话 / 知识库 / bot 是替身。
 *
 * H11-57b：bot 会话只归属 bot（projectId 空），项目提示词跟着它引用的工作项目（settings.workProject）来；
 * 先看 projectId，没有才读引用。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mocks = vi.hoisted(() => ({
  pick: vi.fn(),
  /** 会话设置（sessionProject 在没有 projectId 时读 workProject，H11-57b）；缺省 undefined */
  pickSettings: vi.fn(),
  projectPick: vi.fn(),
  resolveProjectConfig: vi.fn(),
  enabledBaseGuide: vi.fn(),
  forSession: vi.fn(),
  recordRead: vi.fn()
}))

vi.mock('electron', () => ({ app: { getVersion: () => '9.9.9', getPath: () => '/tmp/x' } }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
vi.mock('../../services/sessionRecords', () => ({
  sessionRecords: { pick: mocks.pick, pickSettings: mocks.pickSettings }
}))
vi.mock('../../dao/projectDao', () => ({ projectDao: { pick: mocks.projectPick } }))
vi.mock('../../dao/providerDao', () => ({ providerDao: { findAllEnabledModels: () => [] } }))
vi.mock('../../services/knowledge', () => ({ enabledBaseGuide: mocks.enabledBaseGuide }))
vi.mock('../../frontend/core', () => ({ chatFrontendRegistry: { broadcast: vi.fn() } }))
vi.mock('../../services/agentRuntimeAdapters', () => ({
  electronEventSink: {},
  runtimeLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))
vi.mock('../../services/toolContext', () => ({
  getDesktopSecurityContext: vi.fn(),
  resolveProjectConfig: mocks.resolveProjectConfig
}))
vi.mock('../../services/userInputBroker', () => ({ requestUserInputFor: vi.fn() }))
vi.mock('../../services/sandbox', () => ({ sandboxGloballyActive: () => false }))
vi.mock('../../services/botService', () => ({ botService: { forSession: mocks.forSession } }))
vi.mock('../../utils/toolUtils/fileTime', () => ({ recordRead: mocks.recordRead }))
vi.mock('../../services/mcpService', () => ({ mcpService: {} }))
vi.mock('../../services/skillService', () => ({ skillService: { findEnabled: () => [] } }))
vi.mock('../../services/skillTool', () => ({ SkillTool: class {} }))
vi.mock('../AgentTool', () => ({ createAgentTool: vi.fn() }))
vi.mock('../../services/wrapToolOutput', () => ({ wrapDurableTool: (tool: object) => tool }))

import { renderBotContext, renderKnowledgeGuide } from '@shuvix/agent-runtime'
import { desktopPromptHost } from '../agentHost'

const host = desktopPromptHost
let root = ''

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'shuvix-h11-prompt-'))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset()
  mocks.pick.mockReturnValue({ projectId: 'p1' })
  mocks.projectPick.mockReturnValue({ name: 'Proj', path: '/w/proj', systemPrompt: 'Be terse.' })
})

/** 一个新的工作目录，按给定内容写文件 */
function workspace(files: Record<string, string>): string {
  const dir = join(root, `ws-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content)
  return dir
}

describe('resolveInstruction', () => {
  const CANDIDATES = ['CLAUDE.md', 'AGENTS.md']

  it('H11-55 按候选次序取第一个存在且非空的：(a) 只有 AGENTS.md → 它（已修剪）；(b) 两个都有 → CLAUDE.md；(c) CLAUDE.md 只有空白 → AGENTS.md；(d) 都没有 → null；(e) 候选为空 → null', async () => {
    const a = workspace({ 'AGENTS.md': '  rules\n' })
    expect(await host.resolveInstruction!('s1', a, CANDIDATES)).toEqual({
      filename: 'AGENTS.md',
      content: 'rules'
    })
    const b = workspace({ 'CLAUDE.md': 'claude', 'AGENTS.md': 'agents' })
    expect(await host.resolveInstruction!('s1', b, CANDIDATES)).toEqual({
      filename: 'CLAUDE.md',
      content: 'claude'
    })
    const c = workspace({ 'CLAUDE.md': '   \n\t', 'AGENTS.md': 'agents' })
    expect(await host.resolveInstruction!('s1', c, CANDIDATES)).toEqual({
      filename: 'AGENTS.md',
      content: 'agents'
    })
    const d = workspace({})
    expect(await host.resolveInstruction!('s1', d, CANDIDATES)).toBeNull()
    expect(await host.resolveInstruction!('s1', a, [])).toBeNull()
    expect(mocks.resolveProjectConfig).not.toHaveBeenCalled()
  })

  it('H11-56 cwd 为空串：按 resolveProjectConfig(s1).workingDirectory 兜底（项目会话 = 项目根；否则会话自己的目录）', async () => {
    const project = workspace({ 'AGENTS.md': 'project rules' })
    mocks.resolveProjectConfig.mockReturnValue({ workingDirectory: project })
    expect(await host.resolveInstruction!('s1', '', ['AGENTS.md'])).toEqual({
      filename: 'AGENTS.md',
      content: 'project rules'
    })
    expect(mocks.resolveProjectConfig).toHaveBeenCalledWith('s1')

    const own = workspace({ 'AGENTS.md': 'temp rules' })
    mocks.resolveProjectConfig.mockReturnValue({ workingDirectory: own })
    expect((await host.resolveInstruction!('s2', '', ['AGENTS.md']))?.content).toBe('temp rules')
    expect(mocks.resolveProjectConfig).toHaveBeenLastCalledWith('s2')
  })
})

describe('resolveProjectPrompt', () => {
  it('H11-57 修剪后的原文；只有空白 / 没有项目 → null；两次之间改了就看到新的（不缓存）', async () => {
    mocks.projectPick.mockReturnValue({ name: 'P', path: '/p', systemPrompt: '  Be terse.  ' })
    expect(await host.resolveProjectPrompt!('s1')).toBe('Be terse.')
    mocks.projectPick.mockReturnValue({ name: 'P', path: '/p', systemPrompt: '   ' })
    expect(await host.resolveProjectPrompt!('s1')).toBeNull()
    mocks.projectPick.mockReturnValue({ name: 'P', path: '/p', systemPrompt: 'Be kind.' })
    expect(await host.resolveProjectPrompt!('s1')).toBe('Be kind.')
    mocks.pick.mockReturnValue(undefined)
    expect(await host.resolveProjectPrompt!('s1')).toBeNull()
  })

  it('H11-57b bot 会话不是项目的成员（projectId 空）：项目提示词跟着它引用的工作项目（settings.workProject）来', async () => {
    mocks.pick.mockReturnValue({ projectId: null })
    mocks.pickSettings.mockReturnValue({ workProject: 'p2' })
    mocks.projectPick.mockImplementation((id: string) =>
      id === 'p2' ? { name: 'Two', path: '/w/two', systemPrompt: ' Ship it. ' } : undefined
    )
    expect(await host.resolveProjectPrompt!('b1')).toBe('Ship it.')
    expect(mocks.pickSettings).toHaveBeenCalledWith('b1', ['workProject'])
    expect(mocks.projectPick.mock.calls.map((c) => c[0])).toEqual(['p2'])

    // 引用的项目已被删 → null
    mocks.projectPick.mockReturnValue(undefined)
    expect(await host.resolveProjectPrompt!('b1')).toBeNull()
  })

  it('H11-57b 先看 projectId：成员会话不读 workProject；空白引用不算、不查项目表', async () => {
    mocks.pick.mockReturnValue({ projectId: 'p1' })
    mocks.pickSettings.mockReturnValue({ workProject: 'p2' })
    expect(await host.resolveProjectPrompt!('s1')).toBe('Be terse.')
    expect(mocks.projectPick.mock.calls.map((c) => c[0])).toEqual(['p1'])
    expect(mocks.pickSettings).not.toHaveBeenCalled()

    mocks.projectPick.mockClear()
    mocks.pick.mockReturnValue({ projectId: null })
    mocks.pickSettings.mockReturnValue({ workProject: '   ' })
    expect(await host.resolveProjectPrompt!('b2')).toBeNull()
    expect(mocks.projectPick).not.toHaveBeenCalled()
  })
})

describe('resolveKnowledgeBases', () => {
  it('H11-58 一个库都没勾 → null；勾了 → 恰为 renderKnowledgeGuide(那几个)；每次现问', async () => {
    mocks.enabledBaseGuide.mockResolvedValue([])
    expect(await host.resolveKnowledgeBases!('s1')).toBeNull()
    const bases = [
      { name: 'project', label: 'Acme' },
      { name: 'notes', label: '' }
    ]
    mocks.enabledBaseGuide.mockResolvedValue(bases)
    expect(await host.resolveKnowledgeBases!('s1')).toBe(renderKnowledgeGuide(bases))
    expect(mocks.enabledBaseGuide).toHaveBeenCalledTimes(2)
    expect(mocks.enabledBaseGuide).toHaveBeenLastCalledWith('s1')
  })
})

describe('resolveBotContext', () => {
  const bot = (body: string): unknown => ({
    file: { name: 'pal', displayName: 'Pal', body },
    basePath: '/b/pal.md'
  })

  it('H11-60 绑定的 bot → 恰为 renderBotContext({name, displayName, file: shuvix://bot/<name>, body})，每次（不带选项）都记一次已读；文件没了 / 不是 bot 会话 → null、不记；改了正文下一次就是新的（PIN-16）', async () => {
    mocks.forSession.mockReturnValue(bot(' hi '))
    expect(await host.resolveBotContext!('s1')).toBe(
      renderBotContext({ name: 'pal', displayName: 'Pal', file: 'shuvix://bot/pal', body: ' hi ' })
    )
    expect(mocks.forSession).toHaveBeenCalledWith('s1')
    expect(mocks.recordRead.mock.calls).toEqual([['s1', 'shuvix://bot/pal']])

    mocks.forSession.mockReturnValue(bot('edited'))
    expect(await host.resolveBotContext!('s1')).toBe(
      renderBotContext({
        name: 'pal',
        displayName: 'Pal',
        file: 'shuvix://bot/pal',
        body: 'edited'
      })
    )
    expect(mocks.recordRead).toHaveBeenCalledTimes(2)

    mocks.recordRead.mockClear()
    mocks.forSession.mockReturnValue(null)
    expect(await host.resolveBotContext!('s1')).toBeNull()
    expect(mocks.recordRead).not.toHaveBeenCalled()
  })

  it('DPH-1 compare 只拿来比对：不记已读，文本与不带选项时逐字相同；bot 不在了照样 null', async () => {
    mocks.forSession.mockReturnValue(bot('likes tea'))
    const compared = await host.resolveBotContext!('s1', { compare: true })
    expect(compared).toBe(
      renderBotContext({
        name: 'pal',
        displayName: 'Pal',
        file: 'shuvix://bot/pal',
        body: 'likes tea'
      })
    )
    expect(mocks.forSession).toHaveBeenCalledWith('s1')
    expect(mocks.recordRead).not.toHaveBeenCalled()

    expect(await host.resolveBotContext!('s1')).toBe(compared)
    expect(mocks.recordRead.mock.calls).toEqual([['s1', 'shuvix://bot/pal']])

    mocks.recordRead.mockClear()
    mocks.forSession.mockReturnValue(null)
    expect(await host.resolveBotContext!('s1', { compare: true })).toBeNull()
    expect(mocks.recordRead).not.toHaveBeenCalled()
  })

  it('DPH-2 不带选项 / compare:false（要进提示词）→ 恰记一次已读，按调用的会话 id 记', async () => {
    mocks.forSession.mockReturnValue(bot('hi'))
    await host.resolveBotContext!('s7')
    expect(mocks.recordRead.mock.calls).toEqual([['s7', 'shuvix://bot/pal']])
    await host.resolveBotContext!('s7', { compare: false })
    expect(mocks.recordRead.mock.calls).toEqual([
      ['s7', 'shuvix://bot/pal'],
      ['s7', 'shuvix://bot/pal']
    ])
    await host.resolveBotContext!('s7', {})
    expect(mocks.recordRead).toHaveBeenCalledTimes(3)
  })
})

describe('noteSectionsCurrent', () => {
  const bot = { file: { name: 'pal', displayName: 'Pal', body: 'b' }, basePath: '/b/pal.md' }

  it('DPH-3 keys 含 bot_profile → 记一次已读（按会话 id、bot URI）；与别的 key 一起也一样', () => {
    mocks.forSession.mockReturnValue(bot)
    host.noteSectionsCurrent!('s1', ['bot_profile'])
    expect(mocks.forSession).toHaveBeenCalledWith('s1')
    expect(mocks.recordRead.mock.calls).toEqual([['s1', 'shuvix://bot/pal']])

    host.noteSectionsCurrent!('s2', ['project_prompt', 'knowledge_bases', 'bot_profile'])
    expect(mocks.recordRead.mock.calls).toEqual([
      ['s1', 'shuvix://bot/pal'],
      ['s2', 'shuvix://bot/pal']
    ])
  })

  it('DPH-3 keys 不含 bot_profile → 不记已读，也不问 botService', () => {
    mocks.forSession.mockReturnValue(bot)
    host.noteSectionsCurrent!('s1', ['project_instructions', 'project_prompt', 'knowledge_bases'])
    host.noteSectionsCurrent!('s1', [])
    expect(mocks.forSession).not.toHaveBeenCalled()
    expect(mocks.recordRead).not.toHaveBeenCalled()
  })

  it('DPH-3 绑定的 bot 不在了（forSession → null / undefined）→ 不抛、不记', () => {
    mocks.forSession.mockReturnValue(null)
    expect(() => host.noteSectionsCurrent!('s1', ['bot_profile'])).not.toThrow()
    mocks.forSession.mockReturnValue(undefined)
    expect(() => host.noteSectionsCurrent!('s1', ['bot_profile'])).not.toThrow()
    expect(mocks.forSession).toHaveBeenCalledTimes(2)
    expect(mocks.recordRead).not.toHaveBeenCalled()
  })
})
