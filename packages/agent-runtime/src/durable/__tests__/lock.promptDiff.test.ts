/**
 * 锁 · 按需对比单个系统提示词段落的冻结版本与最新版本（`DurableSession.systemPromptDiff` →
 * `AgentLock.promptSectionDiff`）：
 *
 *   - SPD-RT-01：未冻结（从未上锁 / 删掉 `sections` / `rebuildSystemPrompt()` 后）返回 `null`，不建锁、不调 seam、零提交
 *   - SPD-RT-02：普通段落（`project_prompt` / `bot_profile` / `knowledge_bases`）变更产出准确 `frozen` / `current` /
 *                `diff` / `addedLines` / `removedLines` 且 `file === undefined`
 *   - SPD-RT-03：指令文件段落（`agents_md` / `claude_md`）变更携带正确 `file` 字段（`AGENTS.md` / `CLAUDE.md`）
 *   - SPD-RT-04：与冻结一致时返回 `diff: ''`, `addedLines: 0`, `removedLines: 0`
 *   - SPD-RT-05：新增段落（`frozen: null, current: string`）产出全增 diff（`removedLines: 0`）
 *   - SPD-RT-06：被移除段落（`frozen: string, current: null`）产出全删 diff（`addedLines: 0`）
 *   - SPD-RT-07：`persona` 段落按当前档案重算并与冻结人设比对（含 `promptBlocks` seam 抛错时返回 `null` 并记告警，覆盖 D-1）
 *   - SPD-RT-08：只读与无副作用保证（零提交、无锁不建锁、bot seam 仅带 `{ compare: true }`、不调用 `noteSectionsCurrent`）
 *   - SPD-RT-09：非 persona 宿主 seam 抛错时返回 `null` 并记告警
 *   - SPD-RT-10：CRLF 行尾归一化（仅行尾差异时 `diff: ''`，实质改动正常行级对比）
 *   - SPD-RT-11：运行中（busy）可正常只读查询；会话关闭后抛 `SessionClosedError`
 *   - SPD-RT-12：两端皆 `null` 时返回空 diff
 */
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import type { SystemPromptSectionDiff } from '@shuvix/chat-protocol/contextStatus'
import type { SystemPromptSectionKey } from '@shuvix/chat-protocol/systemPromptStatus'
import { describe, expect, it } from 'vitest'
import { backgroundContext as BG } from '../context'
import { AgentStateDoc } from '../docs'
import { SessionClosedError, type DurableSession } from '../durableSession'
import { fenceInstructionFile, fenceKnowledgeBases, fenceProjectPrompt } from '../prompt/fences'
import { scenarioToolHost } from './support/agentConfig'
import { recordPublications } from './support/commits'
import { answer, callTool } from './support/faux'
import {
  BODY,
  PERSONA_1,
  envScenario,
  environmentText,
  send,
  type FrozenScenario
} from './support/frozen'
import { registerHostCleanup, type TestHost } from './support/host'
import { sourceHost, type SourceHost } from './support/prompt'
import { holdTool } from './support/tools'
import { deferred, withTimeout } from './support/wait'

registerHostCleanup()

const TIMEOUT = 20000

const BOT_TEXT =
  'You are Aria.\n\n<bot_profile name="aria" file="/b/aria.md">\nlikes tea\n</bot_profile>'

function botScenario(sources: SourceHost = sourceHost({ bot: BOT_TEXT })): Promise<FrozenScenario> {
  return envScenario({
    sources,
    edit: (config) => {
      config.profile = { ...config.profile, name: 'bot' }
    }
  })
}

async function frozenSession(scenario: FrozenScenario): Promise<DurableSession> {
  const session = await scenario.t.open()
  await send(scenario.t, session, 'u1')
  return session
}

async function diffOf(
  session: DurableSession,
  key: SystemPromptSectionKey
): Promise<SystemPromptSectionDiff | null> {
  return withTimeout(session.systemPromptDiff(key), 5000, `systemPromptDiff(${key})`)
}

function hostCounts(t: TestHost): number[] {
  return [
    t.toolHost.resolveCalls.length,
    t.toolHost.builtinCalls.length,
    t.toolHost.rebuildCalls.length,
    t.toolHost.reconfigureCalls.length
  ]
}

describe('lock · systemPromptDiff', () => {
  it(
    'SPD-RT-01 unfrozen (never locked / sections deleted / after rebuildSystemPrompt): returns null, no lock, no seam call, zero publications',
    async () => {
      // 1. 从未上锁
      const scenario = await envScenario()
      const session = await scenario.t.open()
      const rec1 = recordPublications(session.harness)
      expect(await diffOf(session, 'project_prompt')).toBeNull()
      expect(await diffOf(session, 'persona')).toBeNull()
      rec1.stop()
      expect(rec1.publications).toEqual([])
      expect(session.lock).toBeUndefined()
      expect(scenario.t.configCalls).toEqual([])
      expect(scenario.sources.calls).toEqual([])
      expect(scenario.sources.notes).toEqual([])
      expect(scenario.vars.state.calls).toBe(0)

      // 2. 冻结后删掉 sections（旧文档）
      await send(scenario.t, session, 'u1')
      await session.harness.commit(async (tx) => {
        delete (await tx.doc(AgentStateDoc, ROOT_CONVERSATION_ID)).sections
      }, BG)
      scenario.t.configCalls.length = 0
      scenario.sources.calls.length = 0
      scenario.vars.state.calls = 0
      const rec2 = recordPublications(session.harness)
      expect(await diffOf(session, 'project_prompt')).toBeNull()
      rec2.stop()
      expect(rec2.publications).toEqual([])
      expect(scenario.t.configCalls).toEqual([])
      expect(scenario.sources.calls).toEqual([])
      expect(scenario.vars.state.calls).toBe(0)

      // 3. rebuildSystemPrompt() 之后未冻结
      const scenario3 = await envScenario()
      const session3 = await frozenSession(scenario3)
      expect(await session3.rebuildSystemPrompt()).toEqual({ success: true })
      scenario3.t.configCalls.length = 0
      scenario3.sources.calls.length = 0
      scenario3.vars.state.calls = 0
      const rec3 = recordPublications(session3.harness)
      expect(await diffOf(session3, 'project_prompt')).toBeNull()
      rec3.stop()
      expect(rec3.publications).toEqual([])
      expect(session3.lock).toBeUndefined()
      expect(scenario3.t.configCalls).toEqual([])
      expect(scenario3.sources.calls).toEqual([])
      expect(scenario3.vars.state.calls).toBe(0)
    },
    TIMEOUT
  )

  it(
    'SPD-RT-02 normal sections (project_prompt / knowledge_bases / bot_profile) changed: accurate frozen, current, diff, counts, and file === undefined',
    async () => {
      const scenario = await botScenario()
      const session = await frozenSession(scenario)

      // project_prompt
      scenario.sources.values.projectPrompt = 'Acme billing, v2.\nExtra rule.'
      const projDiff = await diffOf(session, 'project_prompt')
      expect(projDiff).not.toBeNull()
      expect(projDiff!.key).toBe('project_prompt')
      expect(projDiff!.file).toBeUndefined()
      expect('file' in projDiff!).toBe(false)
      expect(projDiff!.frozen).toBe(fenceProjectPrompt('Acme billing.'))
      expect(projDiff!.current).toBe(fenceProjectPrompt('Acme billing, v2.\nExtra rule.'))
      expect(projDiff!.removedLines).toBe(1)
      expect(projDiff!.addedLines).toBe(2)
      expect(projDiff!.diff).toContain('-2 Acme billing.')
      expect(projDiff!.diff).toContain('+2 Acme billing, v2.')
      expect(projDiff!.diff).toContain('+3 Extra rule.')

      // knowledge_bases
      scenario.sources.values.knowledge = 'Bases: recipes.'
      const kbDiff = await diffOf(session, 'knowledge_bases')
      expect(kbDiff).not.toBeNull()
      expect(kbDiff!.key).toBe('knowledge_bases')
      expect(kbDiff!.file).toBeUndefined()
      expect('file' in kbDiff!).toBe(false)
      expect(kbDiff!.frozen).toBe(fenceKnowledgeBases('Bases: notes.'))
      expect(kbDiff!.current).toBe(fenceKnowledgeBases('Bases: recipes.'))
      expect(kbDiff!.addedLines).toBe(1)
      expect(kbDiff!.removedLines).toBe(1)
      expect(kbDiff!.diff).toContain('Bases: notes.')
      expect(kbDiff!.diff).toContain('Bases: recipes.')

      // bot_profile
      const updatedBot = BOT_TEXT.replace('likes tea', 'likes coffee')
      scenario.sources.values.bot = updatedBot
      const botDiff = await diffOf(session, 'bot_profile')
      expect(botDiff).not.toBeNull()
      expect(botDiff!.key).toBe('bot_profile')
      expect(botDiff!.file).toBeUndefined()
      expect('file' in botDiff!).toBe(false)
      expect(botDiff!.frozen).toBe(BOT_TEXT)
      expect(botDiff!.current).toBe(updatedBot)
      expect(botDiff!.addedLines).toBe(1)
      expect(botDiff!.removedLines).toBe(1)
      expect(botDiff!.diff).toContain('likes tea')
      expect(botDiff!.diff).toContain('likes coffee')
    },
    TIMEOUT
  )

  it(
    'SPD-RT-03 instruction file sections (agents_md / claude_md) changed: carries correct file field',
    async () => {
      const sources = sourceHost({
        files: {
          'AGENTS.md': 'Use pnpm.',
          'CLAUDE.md': 'Prefer strict TypeScript.'
        }
      })
      const scenario = await envScenario({
        sources,
        edit: (config) => {
          config.profile = {
            ...config.profile,
            promptBlocks: ['environment', 'agents_md', 'claude_md', 'project_prompt']
          }
        }
      })
      const session = await frozenSession(scenario)

      sources.values.files = {
        'AGENTS.md': 'Use npm.',
        'CLAUDE.md': 'Prefer strict TypeScript.\nRun vitest.'
      }

      const agentsDiff = await diffOf(session, 'agents_md')
      expect(agentsDiff).not.toBeNull()
      expect(agentsDiff!.key).toBe('agents_md')
      expect(agentsDiff!.file).toBe('AGENTS.md')
      expect(agentsDiff!.frozen).toBe(fenceInstructionFile('AGENTS.md', 'Use pnpm.'))
      expect(agentsDiff!.current).toBe(fenceInstructionFile('AGENTS.md', 'Use npm.'))
      expect(agentsDiff!.addedLines).toBe(1)
      expect(agentsDiff!.removedLines).toBe(1)

      const claudeDiff = await diffOf(session, 'claude_md')
      expect(claudeDiff).not.toBeNull()
      expect(claudeDiff!.key).toBe('claude_md')
      expect(claudeDiff!.file).toBe('CLAUDE.md')
      expect(claudeDiff!.frozen).toBe(
        fenceInstructionFile('CLAUDE.md', 'Prefer strict TypeScript.')
      )
      expect(claudeDiff!.current).toBe(
        fenceInstructionFile('CLAUDE.md', 'Prefer strict TypeScript.\nRun vitest.')
      )
      expect(claudeDiff!.addedLines).toBe(1)
      expect(claudeDiff!.removedLines).toBe(0)
    },
    TIMEOUT
  )

  it(
    'SPD-RT-04 unchanged section returns empty diff and zero counts',
    async () => {
      const scenario = await envScenario()
      const session = await frozenSession(scenario)

      const result = await diffOf(session, 'project_prompt')
      expect(result).toEqual({
        key: 'project_prompt',
        frozen: fenceProjectPrompt('Acme billing.'),
        current: fenceProjectPrompt('Acme billing.'),
        diff: '',
        addedLines: 0,
        removedLines: 0
      })
    },
    TIMEOUT
  )

  it(
    'SPD-RT-05 newly added section (frozen: null, current: string) produces all-added diff (removedLines: 0)',
    async () => {
      const sources = sourceHost({ projectPrompt: null })
      const scenario = await envScenario({ sources })
      const session = await frozenSession(scenario)

      sources.values.projectPrompt = 'Line 1\nLine 2'
      const result = await diffOf(session, 'project_prompt')
      expect(result).not.toBeNull()
      expect(result!.frozen).toBeNull()
      expect(result!.current).toBe(fenceProjectPrompt('Line 1\nLine 2'))
      expect(result!.removedLines).toBe(0)
      expect(result!.addedLines).toBe(result!.current!.split('\n').length)
      expect(result!.diff).not.toBe('')
      expect(result!.diff.split('\n').some((l) => l.startsWith('-'))).toBe(false)
      expect(result!.diff.split('\n').every((l) => l.startsWith('+'))).toBe(true)
    },
    TIMEOUT
  )

  it(
    'SPD-RT-06 removed section (frozen: string, current: null) produces all-removed diff (addedLines: 0)',
    async () => {
      const scenario = await envScenario()
      const session = await frozenSession(scenario)

      // 1. 来源返回 null
      scenario.sources.values.projectPrompt = null
      const removedByNull = await diffOf(session, 'project_prompt')
      expect(removedByNull).not.toBeNull()
      expect(removedByNull!.frozen).toBe(fenceProjectPrompt('Acme billing.'))
      expect(removedByNull!.current).toBeNull()
      expect(removedByNull!.addedLines).toBe(0)
      expect(removedByNull!.removedLines).toBe(removedByNull!.frozen!.split('\n').length)
      expect(removedByNull!.diff.split('\n').some((l) => l.startsWith('+'))).toBe(false)
      expect(removedByNull!.diff.split('\n').every((l) => l.startsWith('-'))).toBe(true)

      // 2. 档案不再选择该段落
      scenario.sources.values.projectPrompt = 'Acme billing.'
      scenario.config.profile = {
        ...scenario.config.profile,
        promptBlocks: ['environment', 'agents_md']
      }
      const removedByProfile = await diffOf(session, 'project_prompt')
      expect(removedByProfile).not.toBeNull()
      expect(removedByProfile!.frozen).toBe(fenceProjectPrompt('Acme billing.'))
      expect(removedByProfile!.current).toBeNull()
      expect(removedByProfile!.addedLines).toBe(0)
      expect(removedByProfile!.removedLines).toBe(removedByProfile!.frozen!.split('\n').length)
    },
    TIMEOUT
  )

  it(
    'SPD-RT-07 persona section recomputes from current profile and diffs against frozen persona; throwing promptBlocks seam returns null and logs warning (D-1)',
    async () => {
      let failPromptBlocks = false
      const envState = { date: '2026-11-05', appVersion: '0.2.56', os: 'Darwin 25.0.0' }
      const scenario = await envScenario({
        host: {
          promptBlocks: () => {
            if (failPromptBlocks) throw new Error('promptBlocks exploded')
            return { environment: environmentText(envState) }
          }
        }
      })
      const session = await frozenSession(scenario)

      // 档案正文变化 → 与冻结人设比对出差异
      scenario.config.profile = { ...scenario.config.profile, systemPrompt: `${BODY}\nNew rule.` }
      const personaDiff = await diffOf(session, 'persona')
      expect(personaDiff).not.toBeNull()
      expect(personaDiff!.key).toBe('persona')
      expect(personaDiff!.file).toBeUndefined()
      expect(personaDiff!.frozen).toBe(PERSONA_1)
      expect(personaDiff!.current).toContain(`${BODY}\nNew rule.`)
      expect(personaDiff!.addedLines).toBe(1)
      expect(personaDiff!.removedLines).toBe(0)
      expect(personaDiff!.diff).toContain('+2 New rule.')

      // D-1: promptBlocks seam 抛错 → 返回 null 并记录告警
      failPromptBlocks = true
      expect(await diffOf(session, 'persona')).toBeNull()
      const warnings = scenario.t.warnings.filter((line) =>
        line.includes('rendering diff for system prompt section persona failed')
      )
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('promptBlocks exploded')
    },
    TIMEOUT
  )

  it(
    'SPD-RT-08 read-only & no side effects: zero publications, no lock created when unlocked, bot seam called with { compare: true }, noteSectionsCurrent never called',
    async () => {
      const scenario = await botScenario()
      const session = await frozenSession(scenario)
      await session.destroyAgent()
      expect(session.lock).toBeUndefined()

      scenario.sources.calls.length = 0
      scenario.sources.notes.length = 0
      const beforeToolCounts = hostCounts(scenario.t)
      const recorder = recordPublications(session.harness)

      scenario.sources.values.bot = BOT_TEXT.replace('likes tea', 'likes espresso')
      const result = await diffOf(session, 'bot_profile')

      recorder.stop()
      expect(result).not.toBeNull()
      expect(result!.addedLines).toBe(1)
      expect(result!.removedLines).toBe(1)
      expect(recorder.publications).toEqual([])
      expect(session.lock).toBeUndefined()
      expect(scenario.sources.calls).toEqual(['bot:s1:compare'])
      expect(scenario.sources.notes).toEqual([])
      expect(hostCounts(scenario.t)).toEqual(beforeToolCounts)
    },
    TIMEOUT
  )

  it(
    'SPD-RT-09 non-persona host seam throws: returns null and logs warning',
    async () => {
      const scenario = await envScenario()
      const session = await frozenSession(scenario)

      scenario.sources.fail.add('project')
      expect(await diffOf(session, 'project_prompt')).toBeNull()
      const warnings = scenario.t.warnings.filter((line) =>
        line.includes('rendering diff for system prompt section project_prompt failed')
      )
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('project exploded')
    },
    TIMEOUT
  )

  it(
    'SPD-RT-10 CRLF line ending normalization: CRLF-only change yields empty diff, substantive change diffs line-by-line',
    async () => {
      const sources = sourceHost({ projectPrompt: 'Alpha\nBeta\nGamma' })
      const scenario = await envScenario({ sources })
      const session = await frozenSession(scenario)

      // 仅行尾改为 CRLF → diff 为空
      sources.values.projectPrompt = 'Alpha\r\nBeta\r\nGamma'
      const crlfOnly = await diffOf(session, 'project_prompt')
      expect(crlfOnly).not.toBeNull()
      expect(crlfOnly!.diff).toBe('')
      expect(crlfOnly!.addedLines).toBe(0)
      expect(crlfOnly!.removedLines).toBe(0)

      // CRLF 下实质修改一行 → 仅报这一行的增删
      sources.values.projectPrompt = 'Alpha\r\nBeta v2\r\nGamma'
      const crlfChanged = await diffOf(session, 'project_prompt')
      expect(crlfChanged).not.toBeNull()
      expect(crlfChanged!.addedLines).toBe(1)
      expect(crlfChanged!.removedLines).toBe(1)
      expect(crlfChanged!.diff).toContain('-3 Beta')
      expect(crlfChanged!.diff).toContain('+3 Beta v2')
    },
    TIMEOUT
  )

  it(
    'SPD-RT-11 works read-only while busy; rejects with SessionClosedError after session closed',
    async () => {
      const gate = deferred()
      const running = deferred()
      const hold = holdTool('hold', gate.promise, { onRun: () => running.resolve() })
      const scenario = await envScenario({
        host: { toolHost: scenarioToolHost({ agentTools: [hold] }) }
      })
      const session = await scenario.t.open()
      scenario.t.kit.queue(callTool('hold'), answer('done'))
      const sending = session.submitUser('go')
      await running.promise
      expect(session.runState).toBe('busy')

      scenario.sources.values.projectPrompt = 'Acme billing, v2.'
      const busyDiff = await diffOf(session, 'project_prompt')
      expect(busyDiff).not.toBeNull()
      expect(busyDiff!.addedLines).toBe(1)
      expect(busyDiff!.removedLines).toBe(1)

      gate.resolve()
      expect(await sending).toEqual({})

      await scenario.t.host.closeAll()
      await expect(session.systemPromptDiff('project_prompt')).rejects.toBeInstanceOf(
        SessionClosedError
      )
    },
    TIMEOUT
  )

  it(
    'SPD-RT-12 both frozen and current are null: returns empty diff with zero counts',
    async () => {
      const sources = sourceHost({ projectPrompt: null })
      const scenario = await envScenario({ sources })
      const session = await frozenSession(scenario)

      const result = await diffOf(session, 'project_prompt')
      expect(result).toEqual({
        key: 'project_prompt',
        frozen: null,
        current: null,
        diff: '',
        addedLines: 0,
        removedLines: 0
      })
    },
    TIMEOUT
  )
})
