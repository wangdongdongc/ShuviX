/**
 * 会话权限表的派生行（acl/derive.ts）—— 按会话此刻的设置算出应有的 workdir / system / knowledge / skill /
 * widgetDir 行。
 * 来源（会话目录、知识库、技能目录）都换成可控的假实现。
 *
 *   DR-1  完整的一份：工作目录（写）、三个会话目录（写）、知识库（写 / 内置库读）、技能目录（读），顺序固定
 *   DR-2  工作目录不适合（sessionOwnDirs 给 workdir null）：没有 workdir 行，其余照常
 *   DR-3  会话目录算不出（坏 id，sessionOwnDirsView 回 null）：一行都不派生
 *   DR-4  知识库 / 技能目录进表前过 settingDirForAcl：被拒的（覆盖家目录之类）不进表；路径取它给的写法
 *   DR-5  知识库扫描或技能配置读失败：那一类少给，其余照常（多问，不放行）
 *   DR-6  同一来源的重复行只留一份（技能目录与内置目录重名之类）
 *   DR-7  笔记本会话：多一行 document（可写，紧跟工作目录），路径按工作目录解析相对的 notebookPath、绝对的原样；
 *         settingDirForAcl 拒了就没有这一行
 *   DR-8  bot 会话（setAclBotFile 注入的来源给了文件）：多一行 bot（可写、sourceKey 空、目标 = settingDirForAcl
 *         给的写法），排在工作目录 / 文档之后、会话目录之前；来源收到的是会话 id；工作目录不适合时照样有
 *   DR-9  来源给 null / settingDirForAcl 拒了 / 来源抛错（warn `bot file unavailable: …`，其余行不变）：没有 bot 行；
 *         会话目录算不出（坏 id）：一行都没有，来源也不被问
 *   WT4-AC-13 有读写授权的组件（第二个参数）各派生一行可写的源码资源行（widgetDir，kind: 'resource'，
 *         sourceKey = 组件 id，target = shuvix://widget/<id>），排在技能之后、按传入顺序；不传 → 没有 widgetDir 行
 *   WT4-AC-14 不合规的 id 跳过；settingDirForAcl 拒了的那个跳过；取目录抛错 → warn `widget dirs unavailable: …`、
 *         别的来源照常；重复的 id 只留一行；会话目录算不出 → 一行都没有（组件的也没有）；派生不在家目录里建目录
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const state = vi.hoisted(() => ({
  own: null as null | {
    workdir: string | null
    workspaceUnsuitable: string | null
    tmp: string
    artifacts: string
    toolResults: string
  },
  targets: [] as Array<{ name: string; target: { dir: string; readonly?: boolean } }>,
  targetsThrow: false,
  skillRoots: [] as string[],
  skillsThrow: false,
  rejected: new Set<string>(),
  notebookPath: null as string | null,
  /** settingDirForAcl 遇到这些目录就抛错（WT4-AC-14） */
  throwing: new Set<string>(),
  /** widgetDirPath 的实现（缺省：假家目录下拼；WT4-AC-14 换成抛错的、真的） */
  widgetDirPath: (id: string): string => `/Users/u/.shuvix/widgets/${id}`,
  warns: [] as string[]
}))

vi.mock('../../../logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: (msg: string) => state.warns.push(msg),
    error: () => {}
  })
}))
vi.mock('../../../utils/paths', () => ({
  getBuiltinSkillsDir: () => '/app/skills/en',
  widgetDirPath: (id: string) => state.widgetDirPath(id)
}))
vi.mock('../workdir', () => ({ sessionWorkingDirectory: () => '/Users/u/proj' }))
vi.mock('../../sessionRecords', () => ({
  sessionRecords: { pickSettings: () => ({ notebookPath: state.notebookPath }) }
}))
vi.mock('../../sandbox', () => ({
  sessionOwnDirsView: () => state.own,
  settingDirForAcl: (dir: string) => {
    if (state.throwing.has(dir)) throw new Error(`cannot resolve ${dir}`)
    return state.rejected.has(dir) ? null : `real:${dir}`
  }
}))
vi.mock('../../knowledge/sessionBundle', () => ({
  enabledTargets: () => {
    if (state.targetsThrow) throw new Error('scan failed')
    return state.targets
  }
}))

import {
  canChangeAclAccess,
  canRemoveAclEntry,
  pathAclView,
  resourceAclView
} from '@shuvix/chat-protocol/sessionAcl'
import { derivePathEntries, setAclBotFile, setAclSkillRoots } from '../derive'

// 用户启用的技能目录由主进程注入（acl 不反向依赖 skillService）
setAclSkillRoots(() => {
  if (state.skillsThrow) throw new Error('config unreadable')
  return state.skillRoots
})

const OWN = {
  workdir: '/Users/u/proj',
  workspaceUnsuitable: null,
  tmp: '/private/tmp/shuvix-501/abcd1234',
  artifacts: '/Users/u/.shuvix/artifacts/s1',
  toolResults: '/Users/u/Library/Application Support/ShuviX/tool_results/s1'
}

beforeEach(() => {
  state.own = { ...OWN }
  state.targets = [
    { name: 'project', target: { dir: '/kb/project' } },
    { name: 'notes', target: { dir: '/kb/notes' } },
    { name: 'shuvix', target: { dir: '/app/kb/shuvix', readonly: true } }
  ]
  state.targetsThrow = false
  state.skillRoots = ['/Users/u/.shuvix/skills', '/ext/skills']
  state.skillsThrow = false
  state.rejected = new Set()
  state.notebookPath = null
  state.throwing = new Set()
  state.widgetDirPath = (id) => `/Users/u/.shuvix/widgets/${id}`
  state.warns = []
  // bot 文件的来源缺省不给（与主进程没注入时一样）；DR-8 / DR-9 各自换上
  setAclBotFile(() => null)
})

const rows = (): string[] =>
  derivePathEntries('s1').map((e) => `${e.source}:${e.sourceKey}:${e.target}:${e.access}`)

describe('derivePathEntries', () => {
  it('DR-1 完整的一份，顺序固定', () => {
    expect(rows()).toEqual([
      'workdir::/Users/u/proj:write',
      `system:tmp:${OWN.tmp}:write`,
      'system:artifacts:shuvix://artifact/s1:write',
      `system:toolResults:${OWN.toolResults}:write`,
      'knowledge:project:shuvix://knowledge/project:write',
      'knowledge:notes:shuvix://knowledge/notes:write',
      'knowledge:shuvix:shuvix://knowledge/shuvix:read',
      'skill:real:/app/skills/en:real:/app/skills/en:read',
      'skill:real:/Users/u/.shuvix/skills:real:/Users/u/.shuvix/skills:read',
      'skill:real:/ext/skills:real:/ext/skills:read'
    ])
  })

  it('DR-2 工作目录不适合：没有 workdir 行', () => {
    state.own = {
      ...OWN,
      workdir: null,
      workspaceUnsuitable: 'working directory covers the home folder'
    }
    expect(rows().some((r) => r.startsWith('workdir:'))).toBe(false)
    expect(rows()).toContain(`system:tmp:${OWN.tmp}:write`)
  })

  it('DR-3 会话目录算不出：一行都不派生', () => {
    state.own = null
    expect(derivePathEntries('s1')).toEqual([])
  })

  it('DR-4 被 settingDirForAcl 拒的目录不进表', () => {
    state.rejected = new Set(['/ext/skills'])
    expect(rows().join('\n')).not.toMatch(/\/ext\/skills/)
    expect(rows()).toContain('knowledge:project:shuvix://knowledge/project:write')
  })

  it('DR-5 知识库或技能读失败：那一类少给，其余照常', () => {
    state.targetsThrow = true
    expect(rows().some((r) => r.startsWith('knowledge:'))).toBe(false)
    expect(rows().filter((r) => r.startsWith('skill:'))).toHaveLength(3)

    state.targetsThrow = false
    state.skillsThrow = true
    expect(rows().some((r) => r.startsWith('skill:'))).toBe(false)
    expect(rows().filter((r) => r.startsWith('knowledge:'))).toHaveLength(3)
  })

  it('DR-6 同一来源的重复行只留一份', () => {
    state.skillRoots = ['/app/skills/en', '/ext/skills', '/ext/skills']
    expect(rows().filter((r) => r.startsWith('skill:'))).toEqual([
      'skill:real:/app/skills/en:real:/app/skills/en:read',
      'skill:real:/ext/skills:real:/ext/skills:read'
    ])
  })

  it('DR-7 笔记本会话多一行 document', () => {
    state.notebookPath = 'notes/plan.md'
    expect(rows().slice(0, 2)).toEqual([
      'workdir::/Users/u/proj:write',
      'document::real:/Users/u/proj/notes/plan.md:write'
    ])

    state.notebookPath = '/Users/u/.shuvix/agents/coding.md'
    expect(rows()[1]).toBe('document::real:/Users/u/.shuvix/agents/coding.md:write')

    state.rejected = new Set(['/Users/u/.shuvix/agents/coding.md'])
    expect(rows().some((r) => r.startsWith('document:'))).toBe(false)
  })
})

describe('derivePathEntries —— bot 文件（bot）', () => {
  const BOT_FILE = '/Users/u/.shuvix/bots/scout.md'

  it('DR-8 bot 会话多一行可写的 bot 文件，排在工作目录 / 文档之后、会话目录之前', () => {
    const asked: string[] = []
    setAclBotFile((sid) => {
      asked.push(sid)
      return BOT_FILE
    })
    const all = rows()
    expect(all.slice(0, 3)).toEqual([
      'workdir::/Users/u/proj:write',
      'bot::shuvix://bot/scout:write',
      `system:tmp:${OWN.tmp}:write`
    ])
    expect(all.filter((r) => r.startsWith('bot:'))).toHaveLength(1)
    expect(asked.length).toBeGreaterThan(0)
    expect(new Set(asked)).toEqual(new Set(['s1']))
    expect(state.warns).toEqual([])

    // 与笔记本文档同在（形态上 bot 与笔记本互斥，派生本身不管）：文档在前、bot 在后
    state.notebookPath = 'notes/plan.md'
    expect(rows().slice(0, 4)).toEqual([
      'workdir::/Users/u/proj:write',
      'document::real:/Users/u/proj/notes/plan.md:write',
      'bot::shuvix://bot/scout:write',
      `system:tmp:${OWN.tmp}:write`
    ])

    // 工作目录不适合：没有 workdir 行，bot 行照样有、仍在会话目录之前
    state.notebookPath = null
    state.own = {
      ...OWN,
      workdir: null,
      workspaceUnsuitable: 'working directory covers the home folder'
    }
    expect(rows().slice(0, 2)).toEqual([
      'bot::shuvix://bot/scout:write',
      `system:tmp:${OWN.tmp}:write`
    ])
  })

  it('DR-9 来源给 null、被 settingDirForAcl 拒、来源抛错：没有 bot 行，其余不变', () => {
    const baseline = rows()
    expect(baseline.some((r) => r.startsWith('bot:'))).toBe(false)

    setAclBotFile(() => null)
    expect(rows()).toEqual(baseline)

    setAclBotFile(() => BOT_FILE)
    state.rejected = new Set([BOT_FILE])
    expect(rows()).toEqual(baseline)
    state.rejected = new Set()

    setAclBotFile(() => {
      throw new Error('bots dir unreadable')
    })
    expect(rows()).toEqual(baseline)
    expect(state.warns).toEqual(['bot file unavailable: bots dir unreadable'])

    // settingDirForAcl 自己抛错也算这一类，别的来源照常
    state.warns = []
    setAclBotFile(() => BOT_FILE)
    state.throwing = new Set([BOT_FILE])
    expect(rows()).toEqual(baseline)
    expect(state.warns).toEqual([`bot file unavailable: cannot resolve ${BOT_FILE}`])
  })

  it('DR-9 会话目录算不出（坏 id）：一行都没有，来源也不被问', () => {
    const asked: string[] = []
    setAclBotFile((sid) => {
      asked.push(sid)
      return BOT_FILE
    })
    state.own = null
    expect(derivePathEntries('s1')).toEqual([])
    expect(asked).toEqual([])
  })
})

describe('derivePathEntries —— 组件源码资源（widgetDir）', () => {
  const widgetRows = (widgets?: readonly string[]): string[] =>
    derivePathEntries('s1', widgets)
      .filter((e) => e.source === 'widgetDir')
      .map((e) => `${e.sourceKey}:${e.target}:${e.access}`)

  it('WT4-AC-13 每个有读写授权的组件一行可写的 shuvix:// 源码资源行，排在技能之后、按传入顺序；不传 → 没有', () => {
    const all = derivePathEntries('s1', ['w-a', 'w-b'])
    expect(all.slice(-2)).toEqual([
      {
        kind: 'resource',
        source: 'widgetDir',
        sourceKey: 'w-a',
        target: 'shuvix://widget/w-a',
        access: 'write'
      },
      {
        kind: 'resource',
        source: 'widgetDir',
        sourceKey: 'w-b',
        target: 'shuvix://widget/w-b',
        access: 'write'
      }
    ])
    // 前面照旧是完整的一份（DR-1）
    expect(
      all.slice(0, -2).map((e) => `${e.source}:${e.sourceKey}:${e.target}:${e.access}`)
    ).toEqual(rows())
    expect(widgetRows(['w-b', 'w-a'])).toEqual([
      'w-b:shuvix://widget/w-b:write',
      'w-a:shuvix://widget/w-a:write'
    ])
    expect(widgetRows()).toEqual([])
    expect(widgetRows([])).toEqual([])
    expect(state.warns).toEqual([])
  })

  it('WT4-AC-14 不合规的 id 跳过；重复的只留一行；不派生物理路径行', () => {
    expect(widgetRows(['nodash', 'w-a', '../x-y', 'A-b', '', 'w-b', 'w-a', 'w-c'])).toEqual([
      'w-a:shuvix://widget/w-a:write',
      'w-b:shuvix://widget/w-b:write',
      'w-c:shuvix://widget/w-c:write'
    ])
    const widgetEntries = derivePathEntries('s1', ['w-a']).filter((e) => e.source === 'widgetDir')
    expect(widgetEntries.every((e) => e.kind === 'resource')).toBe(true)
    expect(state.warns).toEqual([])
  })

  it('WT4-AC-14 会话目录算不出：一行都不派生，组件的也没有', () => {
    state.own = null
    expect(derivePathEntries('s1', ['w-a', 'w-b'])).toEqual([])
  })

  it('WT4-AC-14 派生只拼逻辑 URI：不碰文件系统目录，家目录里不建任何目录', async () => {
    const id = `wt4-derive-${process.pid}-${Date.now()}`
    const dir = join(homedir(), '.shuvix', 'widgets', id)
    expect(existsSync(dir)).toBe(false)
    expect(widgetRows([id])).toEqual([`${id}:shuvix://widget/${id}:write`])
    expect(existsSync(dir)).toBe(false)
  })

  it('DRV-WD-01 widgetDir 派生为 resource 行：只进 resourceAclView，不进 pathAclView，不可改不可删', () => {
    const all = derivePathEntries('s1', ['my-w', 'w-b']).map((e) => ({
      ...e,
      kind: e.kind ?? ('path' as const)
    }))
    const wd = all.filter((e) => e.source === 'widgetDir')
    expect(wd.map((e) => e.kind)).toEqual(['resource', 'resource'])

    const pv = pathAclView(all)
    for (const view of [pv.read, pv.write]) {
      expect(view).not.toContain('shuvix://widget/my-w')
      expect(view).not.toContain('shuvix://widget/w-b')
      expect(view.some((t) => t.startsWith('shuvix://widget') || t.includes('/widgets/'))).toBe(
        false
      )
    }

    const rv = resourceAclView(wd)
    expect(rv.read).toContain('shuvix://widget/my-w')
    expect(rv.read).toContain('shuvix://widget/w-b')
    expect(rv.write).toContain('shuvix://widget/my-w')
    expect(rv.write).toContain('shuvix://widget/w-b')

    for (const row of wd) {
      expect(canChangeAclAccess(row)).toBe(false)
      expect(canRemoveAclEntry(row)).toBe(false)
    }
  })
})
