/**
 * 非正常收尾（`stopReason === 'length' | 'aborted' | 'error'`）的投影契约：
 *
 *  - PRJ-01 `stopReason === 'length'` 带文本块与 usage → stopped/truncated/usage/usedTokens
 *  - PRJ-02 `stopReason === 'length'` 含未回填 toolCall → stopped + truncated，工具块 skipped: true 且无 result 键
 *  - PRJ-03 `stopReason === 'aborted'` 含未回填 toolCall → stopped: true、无 truncated 键，工具块 skipped: true
 *  - PRJ-04 `stopReason === 'error'` 且无 errorMessage（undefined / ''）含正文/工具块 → 助手卡 stopped: true、无 truncated、工具块 skipped: true
 *  - PRJ-05 已停止卡片的部分回填（2 个 toolCall 仅第 1 个有 tool-result）→ 第 1 个正常回填无 skipped，第 2 个 skipped: true 无 result
 *  - PRJ-06 正常收尾回归（'stop' / 'toolUse'）→ metadata 无 stopped/truncated，未回填工具块无 skipped
 *  - PRJ-07 `stopReason === 'error'` 且带非空 errorMessage → 仍塌成 error_event
 *  - PRJ-08 `stopReason === 'length'` 仅含空白 thinking → 不留空卡
 *  - PRJ-09 流式中间态 liveCard 含 toolCall → metadata 无 stopped/truncated，工具块无 skipped
 *  - PRJ-10 ProjectionMemo 复用与失效：stopped 未回填（skipped）→ 追加 tool-result 复用同一 memo → 回填且无 skipped
 *  - PRJ-11 projectAgentView 面对 `stopReason === 'length'` + 未回填工具块产出相同 stopped / truncated / skipped 结构
 */
import type { AssistantMessage, AssistantToolBlock } from '@shuvix/chat-protocol/types/chatMessage'
import { describe, expect, it } from 'vitest'
import { ProjectionMemo } from '../project'
import { A, P, PA, R, U, USAGE, call, text, thinking } from './support'

function assistantOf(view: ReturnType<typeof P>, index = 0): AssistantMessage {
  const msg = view.messages[index]
  expect(msg?.role).toBe('assistant')
  expect(msg?.type).toBe('message')
  return msg as AssistantMessage
}

function toolBlocksOf(msg: AssistantMessage): AssistantToolBlock[] {
  return msg.blocks.filter((b): b is AssistantToolBlock => b.type === 'tool')
}

describe('Projection · stopped / truncated / skipped', () => {
  it('PRJ-01 stopReason=length 带文本块与 usage → stopped/truncated、保留 usage、计入 usedTokens', () => {
    const usage = USAGE(120, 45, 165)
    const view = P([
      U(1, 'hi'),
      A(2, [text('partial answer')], 10, { stopReason: 'length', usage })
    ])
    const card = assistantOf(view, 1)

    expect(card.content).toBe('partial answer')
    expect(card.metadata?.stopped).toBe(true)
    expect(card.metadata?.truncated).toBe(true)
    expect(card.metadata?.usage).toStrictEqual({
      input: 120,
      output: 45,
      cacheRead: 0,
      cacheWrite: 0,
      total: 165
    })
    const normalView = P([U(1, 'hi'), A(2, [text('done')], 10, { stopReason: 'stop', usage })])
    expect(view.context.usedTokens).toBe(120)
    expect(view.context.usedTokens).toBe(normalView.context.usedTokens)
  })

  it('PRJ-02 stopReason=length 含未回填 toolCall → stopped + truncated，未回填工具块 skipped: true 且不含 result 键', () => {
    const view = P([
      U(1, 'run'),
      A(2, [text('calling'), call('read', { path: 'a.ts' }, 'c1')], 10, { stopReason: 'length' })
    ])
    const card = assistantOf(view, 1)
    const [tool] = toolBlocksOf(card)

    expect(card.metadata?.stopped).toBe(true)
    expect(card.metadata?.truncated).toBe(true)
    expect(tool).toBeDefined()
    expect(tool!.skipped).toBe(true)
    expect('result' in tool!).toBe(false)
  })

  it('PRJ-03 stopReason=aborted 含未回填 toolCall → stopped: true、不含 truncated 键，工具块 skipped: true', () => {
    const view = P([
      U(1, 'run'),
      A(2, [call('bash', { command: 'ls' }, 'c1')], 10, { stopReason: 'aborted' })
    ])
    const card = assistantOf(view, 1)
    const [tool] = toolBlocksOf(card)

    expect(card.metadata?.stopped).toBe(true)
    expect('truncated' in (card.metadata ?? {})).toBe(false)
    expect(tool!.skipped).toBe(true)
    expect('result' in tool!).toBe(false)
  })

  it.each([
    ['undefined', undefined],
    ['空串', '']
  ] as const)(
    'PRJ-04 stopReason=error 且 errorMessage 为 %s 但含正文/工具块 → 投成助手卡 stopped: true、无 truncated、未回填工具块 skipped: true',
    (_label, errorMessage) => {
      const view = P([
        U(1, 'go'),
        A(2, [text('halfway'), call('read', { path: 'x.ts' }, 'c1')], 10, {
          stopReason: 'error',
          ...(errorMessage === undefined ? {} : { errorMessage })
        })
      ])
      const card = assistantOf(view, 1)
      const [tool] = toolBlocksOf(card)

      expect(card.content).toBe('halfway')
      expect(card.metadata?.stopped).toBe(true)
      expect('truncated' in (card.metadata ?? {})).toBe(false)
      expect(tool!.skipped).toBe(true)
      expect('result' in tool!).toBe(false)
    }
  )

  it.each(['length', 'aborted'] as const)(
    'PRJ-05 stopReason=%s 含 2 个 toolCall 仅第 1 个回填 → 第 1 个正常回填无 skipped，第 2 个 skipped: true 无 result',
    (stopReason) => {
      const view = P([
        U(1, 'go'),
        A(2, [call('read', { path: 'a.ts' }, 'c1'), call('read', { path: 'b.ts' }, 'c2')], 10, {
          stopReason
        }),
        R(3, 'c1', [text('file a')])
      ])
      const card = assistantOf(view, 1)
      const [first, second] = toolBlocksOf(card)

      expect(first!.result).toBe('file a')
      expect('skipped' in first!).toBe(false)
      expect(second!.skipped).toBe(true)
      expect('result' in second!).toBe(false)
    }
  )

  it('PRJ-06 正常收尾回归（stop / toolUse）→ metadata 无 stopped/truncated，toolUse 未回填工具块无 skipped', () => {
    const stoppedView = P([U(1, 'hi'), A(2, [text('done')], 10, { stopReason: 'stop' })])
    const stopCard = assistantOf(stoppedView, 1)
    expect('stopped' in (stopCard.metadata ?? {})).toBe(false)
    expect('truncated' in (stopCard.metadata ?? {})).toBe(false)

    const toolUseView = P([
      U(1, 'go'),
      A(2, [call('read', { path: 'a.ts' }, 'c1')], 10, { stopReason: 'toolUse' })
    ])
    const toolCard = assistantOf(toolUseView, 1)
    const [tool] = toolBlocksOf(toolCard)
    expect('stopped' in (toolCard.metadata ?? {})).toBe(false)
    expect('truncated' in (toolCard.metadata ?? {})).toBe(false)
    expect('skipped' in tool!).toBe(false)
    expect('result' in tool!).toBe(false)
  })

  it('PRJ-07 stopReason=error 且带非空 errorMessage → 仍塌成 error_event', () => {
    const view = P([
      U(1, 'go'),
      A(2, [text('partial'), call('read', { path: 'a.ts' }, 'c1')], 10, {
        stopReason: 'error',
        errorMessage: 'upstream failed'
      })
    ])
    expect(view.messages).toHaveLength(2)
    expect(view.messages[1]).toMatchObject({
      role: 'system_notify',
      type: 'error_event',
      content: 'upstream failed'
    })
  })

  it('PRJ-08 stopReason=length 仅含空白 thinking、无文本/工具/图片 → 不留空卡', () => {
    const view = P([U(1, 'go'), A(2, [thinking('   \n\t  ')], 10, { stopReason: 'length' })])
    expect(view.messages).toHaveLength(1)
    expect(view.messages[0]!.role).toBe('user')
  })

  it('PRJ-09 流式中间态 liveCard 含 toolCall → metadata 无 stopped/truncated，工具块无 skipped', () => {
    const partial = {
      role: 'assistant',
      content: [text('streaming'), call('read', { path: 'a.ts' }, 'c1')],
      provider: 'p',
      model: 'm',
      stopReason: 'length',
      timestamp: 50
    }
    const view = P([U(1, 'go')], {
      live: { run: { taskId: 7, inputs: [1] }, generation: { attempt: 1, message: partial } },
      runState: 'busy'
    })
    expect(view.live).not.toBeNull()
    const liveMsg = view.live!.message
    expect('stopped' in (liveMsg.metadata ?? {})).toBe(false)
    expect('truncated' in (liveMsg.metadata ?? {})).toBe(false)
    const [tool] = toolBlocksOf(liveMsg)
    expect(tool).toBeDefined()
    expect('skipped' in tool!).toBe(false)
    expect('result' in tool!).toBe(false)
  })

  it('PRJ-10 ProjectionMemo 复用与失效：stopped 未回填（skipped）→ 追加 pi.tool-result 复用同一 memo → 回填且无 skipped', () => {
    const memo = new ProjectionMemo()
    const u1 = U(1, 'go')
    const a2 = A(2, [call('read', { path: 'a.ts' }, 'c1')], 10, { stopReason: 'aborted' })

    const firstView = P([u1, a2], { memo })
    const firstCard = assistantOf(firstView, 1)
    expect(toolBlocksOf(firstCard)[0]!.skipped).toBe(true)
    expect('result' in toolBlocksOf(firstCard)[0]!).toBe(false)

    const r3 = R(3, 'c1', [text('late result')])
    const secondView = P([u1, a2, r3], { memo })
    const secondCard = assistantOf(secondView, 1)
    const [tool] = toolBlocksOf(secondCard)

    expect(secondCard).not.toBe(firstCard)
    expect(secondView.messages[0]).toBe(firstView.messages[0])
    expect(tool!.result).toBe('late result')
    expect('skipped' in tool!).toBe(false)
  })

  it('PRJ-11 projectAgentView 面对 stopReason=length + 未回填工具块产出相同 stopped / truncated / skipped 结构', () => {
    const entries = [
      U(1, 'go'),
      A(2, [text('cut off'), call('read', { path: 'a.ts' }, 'c1')], 10, { stopReason: 'length' })
    ]
    const sessionView = P(entries)
    const agentView = PA(entries)

    expect(agentView.messages).toStrictEqual(sessionView.messages)
    const card = agentView.messages[1] as AssistantMessage
    expect(card.metadata?.stopped).toBe(true)
    expect(card.metadata?.truncated).toBe(true)
    const [tool] = toolBlocksOf(card)
    expect(tool!.skipped).toBe(true)
    expect('result' in tool!).toBe(false)
  })
})
