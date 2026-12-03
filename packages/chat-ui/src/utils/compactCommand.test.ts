/**
 * 输入框的内置命令 `/compact`（compactCommand.ts）—— 纯逻辑。
 *
 *   TC-01 直输态：`/compact`、`/compact 重点`、纯空白参数、多行参数、首尾空格
 *   TC-02 拒识非目标命令：`/compacts`、`/compact-x`、`/compactfoo`、`/COMPACT`、普通文本、空串 → null
 *   TC-03 芯片态：内置 compact 芯片 → text.trim()；非内置同名芯片或其它内置芯片 → null
 *   TC-04 withCompactCommand：排在已有内置命令之后、项目命令/技能之前；同名让位去重；compact=null 原样返回
 */
import { describe, expect, it } from 'vitest'
import { COMPACT_COMMAND_ID, compactCommandArgs, withCompactCommand } from './compactCommand'

const compactChip = { commandId: COMPACT_COMMAND_ID, kind: 'builtin' }

describe('compactCommandArgs', () => {
  it.each([
    ['/compact', ''],
    ['/compact 保留接口契约', '保留接口契约'],
    ['/compact   \n\t  ', ''],
    ['/compact 行1\n行2', '行1\n行2'],
    ['  /compact 重点  ', '重点']
  ])('TC-01 直输态 %j → %j', (text, expected) => {
    expect(compactCommandArgs({ chip: null, text })).toBe(expected)
  })

  it.each(['/compacts', '/compact-x', '/compactfoo', '/COMPACT', '请 /compact 一下', ''])(
    'TC-02 拒识非目标命令 %j → null',
    (text) => {
      expect(compactCommandArgs({ chip: null, text })).toBeNull()
    }
  )

  it('TC-03 芯片态：内置 compact 芯片返回 trim 文本，非内置同名或其它内置芯片返回 null', () => {
    expect(compactCommandArgs({ chip: compactChip, text: '  保留接口契约  ' })).toBe('保留接口契约')
    expect(compactCommandArgs({ chip: compactChip, text: '' })).toBe('')
    expect(compactCommandArgs({ chip: compactChip, text: '   \n\t ' })).toBe('')
    expect(
      compactCommandArgs({ chip: { commandId: 'compact', kind: 'project' }, text: '重点' })
    ).toBeNull()
    expect(
      compactCommandArgs({ chip: { commandId: 'compact', kind: 'skill' }, text: '重点' })
    ).toBeNull()
    expect(
      compactCommandArgs({ chip: { commandId: 'goal', kind: 'builtin' }, text: '重点' })
    ).toBeNull()
  })
})

describe('withCompactCommand', () => {
  it('TC-04 排在已有内置命令之后、项目命令/技能之前；同名项目命令或技能被剔除；compact=null 原样返回', () => {
    const goal = { commandId: 'goal', kind: 'builtin' as const }
    const compact = { commandId: 'compact', kind: 'builtin' as const }
    const projectCompact = { commandId: 'compact', kind: 'project' as const }
    const skillCompact = { commandId: 'compact', kind: 'skill' as const }
    const deploy = { commandId: 'deploy', kind: 'project' as const }
    const review = { commandId: 'review', kind: 'skill' as const }

    const list = [goal, projectCompact, deploy, skillCompact, review]
    expect(withCompactCommand<{ commandId: string; kind: string }>(list, compact)).toEqual([
      goal,
      compact,
      deploy,
      review
    ])

    // 只有内置命令时追加在末尾
    expect(withCompactCommand<{ commandId: string; kind: string }>([goal], compact)).toEqual([
      goal,
      compact
    ])

    // 无其它内置命令时排在非内置之前
    expect(withCompactCommand<{ commandId: string; kind: string }>([deploy], compact)).toEqual([
      compact,
      deploy
    ])

    // compact = null 时原样返回同一引用
    expect(withCompactCommand(list, null)).toBe(list)
  })
})
