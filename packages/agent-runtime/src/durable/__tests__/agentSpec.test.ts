/**
 * agent 规格的纯派生（durable/agentSpec.ts）：思考档位与工具名单的 root·spawned 决策表。
 *
 * 断言直接落在 `resolveThinkingLevel` / `normalizeToolNames` 上（锁与协调器各取这两个函数）。初始模型那一行
 *（`shuvix-model` 的解析、不可用回落、告警、没有 seam 时静默回落、与思考一行互不牵连）随旧的
 * `deriveAgentSpec` 一起退场（P2-13），由协调器的 `spawn.model.test.ts`（P2-03-17..23）在真实派生路径上钉。
 * 系统提示词的注入规则由 `promptSections.test.ts` / `persona.test.ts` 钉。
 */
import { describe, it, expect } from 'vitest'
import type { ThinkingLevel } from '@shuvix/chat-protocol/types/thinking'
import { normalizeToolNames, resolveThinkingLevel } from '../agentSpec'
import type { InProcessAgentType } from '../../subagent/types'
import { buildBuiltinProfile, PERMISSION_REVIEWER_SPEC } from '../../subagent/builtinAgents'
import { createInlineMdReader } from '../../subagent/builtinAgents/inlineSources'
import { toInProcessAgentType } from '../../subagent/dispatchTool'

// ── fakes ──
const PROFILE: InProcessAgentType = {
  name: 'default',
  displayName: 'Default',
  description: '',
  tools: ['read', 'grep', 'agent'],
  systemPrompt: 'BASE',
  promptBlocks: ['environment', 'agents_md', 'claude_md']
}

describe('resolveThinkingLevel / normalizeToolNames — root 决策列', () => {
  it('root：思考档位就是传入值（会话设置）', () => {
    expect(resolveThinkingLevel('root', PROFILE, 'medium')).toBe('medium')
  })

  it('归一名单保序去重、root overlay 只收 mcp:（及其取消记号）', () => {
    // bash 不在档案白名单里：勾选里混进的内置名不能借 overlay 越过档案；旧会话存着的 skill: 条目
    // 同样进不来（技能不在会话勾选里，2026-10-28）
    expect(
      normalizeToolNames('root', PROFILE.tools, ['mcp:ctx', 'bash', 'skill:pdf', 'mcp:ctx'])
    ).toEqual(['read', 'grep', 'agent', 'mcp:ctx'])
  })
})

/**
 * 决策表的思考一行（`shuvix-thinking`）：
 *   - spawned：档案声明压过派发方传入的档位 —— 派生 agent 没有思考选择器，档案是唯一能说话的地方；
 *     没声明 → 随派发方；
 *   - root：以传入值为准（会话设置）。档案的声明只在钉档案时作为种子写进去 —— 每次重建都按档案覆盖，
 *     会把用户在会话里手选的档位默默还原。
 */
describe('resolveThinkingLevel — 档案思考档位（shuvix-thinking）', () => {
  it.each<[string, ThinkingLevel, ThinkingLevel]>([
    ['声明 off / 派发方 high', 'off', 'high'],
    ['声明 xhigh / 派发方 off', 'xhigh', 'off']
  ])(
    'TH-1 spawned 且档案声明（%s）：运行时档位 = 声明值，压过派发方',
    (_label, declared, dispatcher) => {
      // 两个方向都要：只测「往低压」的话，一个「取两者较低者」的实现也能蒙混过去
      expect(
        resolveThinkingLevel('spawned', { ...PROFILE, thinkingLevel: declared }, dispatcher)
      ).toBe(declared)
    }
  )

  it('TH-2 spawned 且未声明：运行时档位 = 派发方传入的', () => {
    expect(resolveThinkingLevel('spawned', PROFILE, 'low')).toBe('low')
  })

  it('TH-3 root：档案声明 off、会话传入 high → high（会话设置为准，档案不在重建时覆盖用户的选择）', () => {
    expect(resolveThinkingLevel('root', { ...PROFILE, thinkingLevel: 'off' }, 'high')).toBe('high')
  })
})

/**
 * 工具名单归一（TN）—— 档案 `shuvix-tools` 声明的一切（内置名 / mcp: / 技能工具 `skill`）是这个 agent 的
 * 底子；root 会话的勾选（overlay）在其上**增减**，只管 MCP 服务器：`mcp:` 加一台，`-mcp:` 取消档案声明的
 * 一台（记号见 chat-protocol `toolSelection.ts`；同一项既勾又取消时取消赢）。内置名（`skill` 也是）既带
 * 不进来，也取消不掉；技能不在勾选里（2026-10-28），旧会话存着的 `skill:` / `-skill:` 条目什么也不做。
 * spawned 没有勾选，档案即全部。同一份名单喂给人设冻结时的提示词块（`promptBlocks` 的 `toolNames`）与工具解析
 *（都在锁里，见 lock.create.test.ts）。
 */
describe('normalizeToolNames —— 工具名单归一（TN）', () => {
  /** P：内置名、mcp、技能工具、派发四类各一 */
  const P = ['read', 'mcp:prof', 'skill', 'agent']

  it('TN-1 root 带勾选：档案声明的 mcp: 与 skill 原位留着，勾选的接在末尾；勾选里的 skill: 条目进不来', () => {
    expect(normalizeToolNames('root', P, ['mcp:sel'])).toEqual([
      'read',
      'mcp:prof',
      'skill',
      'agent',
      'mcp:sel'
    ])
    // 旧会话存着的技能勾选：不再被认，名单里既没有它，也不多出第二个 skill
    expect(normalizeToolNames('root', P, ['skill:sel', 'mcp:sel', 'skill'])).toEqual([
      'read',
      'mcp:prof',
      'skill',
      'agent',
      'mcp:sel'
    ])
    // 档案没带技能工具时，勾选里的 skill: 也不会把它带进来
    expect(normalizeToolNames('root', ['read'], ['skill:pdf'])).toEqual(['read'])
  })

  it('TN-2 root 不带勾选 / 勾选为空：档案全量照样生效 —— 声明项缺省就在，不必勾', () => {
    for (const overlay of [undefined, []]) {
      expect(normalizeToolNames('root', P, overlay), JSON.stringify(overlay)).toEqual(P)
    }
  })

  it('TN-3 root 勾选里的脏数据：声明项保位、重复塌缩、内置名（bash / write / read）一个都进不来', () => {
    const names = normalizeToolNames('root', P, [
      'skill:prof',
      'skill',
      'bash',
      'mcp:new',
      'write',
      'read',
      'mcp:prof',
      'mcp:new'
    ])
    expect(names).toEqual(['read', 'mcp:prof', 'skill', 'agent', 'mcp:new'])
    // 勾选混进内置名（手改的设置、被新会话继承的项目配置）不能借 overlay 越过档案
    expect(names).not.toContain('bash')
    expect(names).not.toContain('write')
    expect(names.filter((n) => n === 'read')).toHaveLength(1)
  })

  it('TN-4 spawned 没有勾选：名单恰为档案全量、保持档案顺序；root 不带勾选时与之逐项相同', () => {
    const spawned = normalizeToolNames('spawned', P, undefined)
    expect(spawned).toEqual(P)
    // 同一条规则：档案写了什么，这个 agent 就带什么 —— 不再分 root / spawned 两套
    expect(normalizeToolNames('root', P, undefined)).toEqual(spawned)
  })

  it('TN-5 root 取消记号：去掉档案声明的那一台，其余原位；加的照样接在末尾；技能工具取消不掉', () => {
    expect(normalizeToolNames('root', P, ['-mcp:prof'])).toEqual(['read', 'skill', 'agent'])
    expect(normalizeToolNames('root', P, ['-mcp:prof', 'mcp:sel'])).toEqual([
      'read',
      'skill',
      'agent',
      'mcp:sel'
    ])
    // 旧会话存着的技能取消记号（-skill:<名> / -skill）什么也不做：技能工具由档案定
    expect(normalizeToolNames('root', P, ['-skill:prof', '-skill'])).toEqual(P)
  })

  it('TN-6 同一项既勾又取消：两种顺序都是取消赢 —— 声明项与未声明项一样', () => {
    for (const overlay of [
      ['mcp:prof', '-mcp:prof'],
      ['-mcp:prof', 'mcp:prof']
    ]) {
      expect(normalizeToolNames('root', P, overlay), JSON.stringify(overlay)).toEqual([
        'read',
        'skill',
        'agent'
      ])
    }
    for (const overlay of [
      ['mcp:x', '-mcp:x'],
      ['-mcp:x', 'mcp:x']
    ]) {
      const names = normalizeToolNames('root', P, overlay)
      expect(names, JSON.stringify(overlay)).toEqual(P)
      expect(names).not.toContain('mcp:x')
    }
  })

  it('TN-7 取消不了的：档案没声明的项、内置名、畸形记号 —— 名单恰为档案全量；spawned 不读勾选', () => {
    // 取消一个档案没声明的项什么也不做
    expect(normalizeToolNames('root', P, ['-mcp:undeclared'])).toEqual(P)
    // 内置名（-read / -agent）不是取消记号：bot 基座的窄名单、派发能力都只由档案决定；
    // 双减号、大写前缀也都不是记号
    expect(normalizeToolNames('root', P, ['-read', '-agent', '--mcp:prof', '-MCP:prof'])).toEqual(P)
    expect(normalizeToolNames('spawned', P, undefined)).toEqual(P)
  })

  it('TN-8 档案没写技能工具：勾选里存着的裸 `skill`、旧写法 `skill:pdf` 都带不进来，`-read` 也取消不掉 read', () => {
    // `skill` 现在是「侧栏里启用着的全部技能」：一条手改 / 继承来的勾选不能给一份没写它的档案（bot / tab 那种
    // 窄名单）开出整个技能货架
    expect(normalizeToolNames('root', ['read', 'ls'], ['skill', '-read', 'skill:pdf'])).toEqual([
      'read',
      'ls'
    ])
  })

  // `tool_search` 开启的是会话的选择，而选择只作用于根 agent：派生 agent 手里有它只是一个永远开不到自己身上的工具
  it('TN-9 spawned：档案写了 tool_search 也去掉，overlay 里的同样；别的工具原位', () => {
    expect(normalizeToolNames('spawned', ['read', 'tool_search', 'grep'], undefined)).toEqual([
      'read',
      'grep'
    ])
    expect(normalizeToolNames('spawned', ['read'], ['tool_search', 'mcp:ctx'])).toEqual([
      'read',
      'mcp:ctx'
    ])
  })

  it('TN-10 root：档案声明的 tool_search 原位留着；勾选、取消记号都动不了它', () => {
    expect(normalizeToolNames('root', ['read', 'tool_search', 'skill'], undefined)).toEqual([
      'read',
      'tool_search',
      'skill'
    ])
    expect(
      normalizeToolNames('root', ['tool_search', 'skill'], ['mcp:ctx', '-tool_search'])
    ).toEqual(['tool_search', 'skill', 'mcp:ctx'])
  })

  it('TN-11 root 的 overlay 加不上 tool_search：档案没写就是没有（notebook / tab 的名单是结构保证）', () => {
    expect(normalizeToolNames('root', ['read', 'ls'], ['tool_search', 'mcp:ctx'])).toEqual([
      'read',
      'ls',
      'mcp:ctx'
    ])
  })

  // `update_plan`（任务列表）只画在会话的对话流末尾，读的也是根 agent 那条对话：与 tool_search 同一条（ROOT_ONLY_TOOL_NAMES）
  it('TN-12 spawned：档案写了 update_plan 也去掉，overlay 里的同样；别的工具原位', () => {
    expect(normalizeToolNames('spawned', ['read', 'update_plan', 'grep'], undefined)).toEqual([
      'read',
      'grep'
    ])
    expect(normalizeToolNames('spawned', ['read'], ['update_plan', 'mcp:ctx'])).toEqual([
      'read',
      'mcp:ctx'
    ])
  })

  it('TN-13 spawned：tool_search 与 update_plan 同时在 → 两个都去掉，其余保持顺序', () => {
    expect(
      normalizeToolNames(
        'spawned',
        ['update_plan', 'read', 'tool_search', 'grep', 'skill'],
        ['mcp:a', 'tool_search', 'update_plan', 'mcp:b']
      )
    ).toEqual(['read', 'grep', 'skill', 'mcp:a', 'mcp:b'])
  })

  it('TN-14 root：档案声明的 update_plan 原位留着；overlay 的 -update_plan 取消不掉它', () => {
    expect(normalizeToolNames('root', ['read', 'update_plan', 'skill'], undefined)).toEqual([
      'read',
      'update_plan',
      'skill'
    ])
    expect(
      normalizeToolNames('root', ['update_plan', 'skill'], ['mcp:ctx', '-update_plan'])
    ).toEqual(['update_plan', 'skill', 'mcp:ctx'])
  })

  it('TN-15 root 的 overlay 加不上 update_plan：档案没写就是没有', () => {
    expect(normalizeToolNames('root', ['read', 'ls'], ['update_plan', 'mcp:ctx'])).toEqual([
      'read',
      'ls',
      'mcp:ctx'
    ])
  })

  it('TN-16 [WB] spawned：只按原名裁 —— Update_plan（大小写不同）与 mcp:update_plan 都不是那个工具，留着', () => {
    expect(
      normalizeToolNames('spawned', ['read', 'Update_plan'], ['mcp:update_plan', 'update_plan'])
    ).toEqual(['read', 'Update_plan', 'mcp:update_plan'])
  })
})

/**
 * 内置权限审查员（permission-reviewer）走同一张决策表 —— 它要什么全由档案表达（只要 `read`，好在判断
 * 运行脚本的命令前看一眼脚本），这里验的是决策表照办：工具名单恰为 ['read']、档位按档案压到 low。
 */
describe('决策表 —— 内置权限审查员（permission-reviewer）', () => {
  it("PRV-C1 内置 md → toInProcessAgentType → spawned：名单恰为 ['read']；派发方 high → 运行时 low", () => {
    const built = buildBuiltinProfile(PERMISSION_REVIEWER_SPEC, { readMd: createInlineMdReader() })
    expect(built).not.toBeNull()
    const profile = toInProcessAgentType(built!)

    expect(normalizeToolNames('spawned', profile.tools, undefined)).toEqual(['read'])
    // 档案的 shuvix-thinking: low 压过派发方的 high
    expect(resolveThinkingLevel('spawned', profile, 'high')).toBe('low')
  })
})

describe('ROOT-01 root overlay 规则回归', () => {
  it('profile 自带内置工具不能被 overlay 增加/取消；只有 mcp: 条目可增删（含 -mcp:）；legacy 内置名不扩张工具表', () => {
    const profile = ['read', 'bash', 'agent']
    // 内置名（增/减）都不影响档案白名单
    expect(normalizeToolNames('root', profile, ['write', '-bash', '-read', 'bash'])).toEqual(
      profile
    )
    // 只有 mcp: / -mcp: 起作用，保持顺序且去重
    expect(
      normalizeToolNames('root', profile, ['mcp:new', 'mcp:new', '-mcp:late', 'bash', 'mcp:late'])
    ).toEqual([...profile, 'mcp:new'])
    expect(normalizeToolNames('root', ['read', 'mcp:old', 'bash'], ['-mcp:old'])).toEqual([
      'read',
      'bash'
    ])
    // 同一项既勾又取消：取消赢；档案没声明的取消记号什么也不做
    expect(normalizeToolNames('root', profile, ['mcp:x', '-mcp:x'])).toEqual(profile)
    expect(normalizeToolNames('root', profile, ['-mcp:undeclared'])).toEqual(profile)
  })
})
