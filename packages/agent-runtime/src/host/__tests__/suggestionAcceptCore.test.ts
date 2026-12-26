import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@shuvix/chat-protocol/types/chatMessage'
import type { SuggestionRef } from '@shuvix/chat-protocol/types/inputOrigin'
import { SuggestionAcceptCore, type SuggestionAcceptPorts } from '../suggestionAcceptCore'

function makeSuggestMessage(
  messageId: string,
  toolCallId: string,
  suggestions: Array<{ title: string; message: string; detail?: string }>,
  opts: { settled?: boolean; isError?: boolean } = {}
): ChatMessage {
  const settled = opts.settled ?? true
  return {
    id: messageId,
    sessionId: 's1',
    role: 'assistant',
    type: 'message',
    content: '',
    model: 'test-model',
    createdAt: 1000,
    metadata: null,
    blocks: [
      {
        type: 'tool',
        toolCallId,
        toolName: 'suggest',
        args: { suggestions },
        ...(settled ? { result: 'ok' } : {}),
        ...(opts.isError ? { isError: true } : {})
      }
    ]
  }
}

function makeUserMessage(
  id: string,
  content: string,
  metadata: { origin?: { kind: 'local'; suggestion?: SuggestionRef } } | null = null
): ChatMessage {
  return {
    id,
    sessionId: 's1',
    role: 'user',
    type: 'text',
    content,
    model: '',
    createdAt: 2000,
    metadata
  }
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

describe('host/suggestionAcceptCore', () => {
  it('SAC-01 可注入 now/graceMs 精确边界：graceMs-1 拦截、流式期间仍拦截、空闲过窗清记号放行、同会话不同组互不阻塞', async () => {
    let nowMs = 10_000
    let streaming = false

    const messages: ChatMessage[] = [
      {
        id: 'msg-1',
        sessionId: 's1',
        role: 'assistant',
        type: 'message',
        content: '',
        model: 'test-model',
        createdAt: 1000,
        metadata: null,
        blocks: [
          {
            type: 'tool',
            toolCallId: 'tc-1',
            toolName: 'suggest',
            args: { suggestions: [{ title: 'A', message: 'Do A' }] },
            result: 'ok'
          },
          {
            type: 'tool',
            toolCallId: 'tc-2',
            toolName: 'suggest',
            args: { suggestions: [{ title: 'B', message: 'Do B' }] },
            result: 'ok'
          }
        ]
      },
      makeSuggestMessage('msg-2', 'tc-1', [{ title: 'C', message: 'Do C' }])
    ]
    const listMessages = vi.fn(async () => messages)
    const steer = vi.fn(async () => undefined)
    const submitPrompt = vi.fn(async () => undefined)

    const core = new SuggestionAcceptCore({
      listMessages,
      isStreaming: () => streaming,
      steer,
      submitPrompt,
      graceMs: 5_000,
      now: () => nowMs
    })

    const ref1: SuggestionRef = { messageId: 'msg-1', toolCallId: 'tc-1', index: 0 }
    const refDiffTool: SuggestionRef = { messageId: 'msg-1', toolCallId: 'tc-2', index: 0 }
    const refDiffMsg: SuggestionRef = { messageId: 'msg-2', toolCallId: 'tc-1', index: 0 }

    // 首次采纳成功
    await expect(core.accept('s1', ref1)).resolves.toEqual({ success: true })
    await flushMicrotasks()
    expect(submitPrompt).toHaveBeenCalledTimes(1)
    expect(submitPrompt).toHaveBeenLastCalledWith('s1', 'Do A', ref1)

    // graceMs - 1 时仍被拦截，不调 listMessages
    nowMs = 14_999
    listMessages.mockClear()
    await expect(core.accept('s1', ref1)).resolves.toEqual({ success: false, reason: 'closed' })
    expect(listMessages).not.toHaveBeenCalled()

    // 同一防抖窗内，同会话不同 toolCallId / 不同 messageId 互不阻塞
    await expect(core.accept('s1', refDiffTool)).resolves.toEqual({ success: true })
    await expect(core.accept('s1', refDiffMsg)).resolves.toEqual({ success: true })
    await flushMicrotasks()
    expect(submitPrompt).toHaveBeenCalledTimes(3)

    // 达到 graceMs，但会话正在流式运行 -> 仍拦截（不清除旧记号）
    nowMs = 15_000
    streaming = true
    listMessages.mockClear()
    await expect(core.accept('s1', ref1)).resolves.toEqual({ success: false, reason: 'closed' })
    expect(listMessages).not.toHaveBeenCalled()

    // 切回空闲状态且已过 graceMs -> 自动清除旧记号并放行
    streaming = false
    await expect(core.accept('s1', ref1)).resolves.toEqual({ success: true })
    await flushMicrotasks()
    expect(submitPrompt).toHaveBeenCalledTimes(4)
  })

  it('SAC-02 listMessages 异步挂起期间并发两次 accept 收敛：仅首次放行并透传参数，第二次被二次核对拦截为 closed', async () => {
    let resolveList!: (msgs: ChatMessage[]) => void
    const pendingList = new Promise<ChatMessage[]>((resolve) => {
      resolveList = resolve
    })
    const listMessages = vi.fn(() => pendingList)
    const submitPrompt = vi.fn(async () => undefined)
    const steer = vi.fn(async () => undefined)

    const core = new SuggestionAcceptCore({
      listMessages,
      isStreaming: () => false,
      steer,
      submitPrompt,
      now: () => 1_000
    })

    const ref: SuggestionRef = { messageId: 'm1', toolCallId: 'tc1', index: 1 }
    const p1 = core.accept('sess-race', ref)
    const p2 = core.accept('sess-race', ref)

    expect(listMessages).toHaveBeenCalledTimes(2)
    resolveList([
      makeSuggestMessage('m1', 'tc1', [
        { title: 'Opt 0', message: 'Zero' },
        { title: 'Opt 1', message: 'Run full suite' }
      ])
    ])

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual({ success: true })
    expect(r2).toEqual({ success: false, reason: 'closed' })

    await flushMicrotasks()
    expect(submitPrompt).toHaveBeenCalledTimes(1)
    expect(submitPrompt).toHaveBeenCalledWith('sess-race', 'Run full suite', ref)
    expect(steer).not.toHaveBeenCalled()
  })

  it('SAC-03 流式 steer 返回 { error }（含空串）或抛错（Error / 非 Error）均撤回记号返回 failed，紧接着重试立即成功', async () => {
    const messages = [makeSuggestMessage('m1', 'tc1', [{ title: 'Go', message: 'Proceed now' }])]
    const ref: SuggestionRef = { messageId: 'm1', toolCallId: 'tc1', index: 0 }

    const failureCases: Array<{
      label: string
      steerFail: SuggestionAcceptPorts['steer']
      expectedError: string
    }> = [
      {
        label: 'returns { error: "busy" }',
        steerFail: async () => ({ error: 'busy' }),
        expectedError: 'busy'
      },
      {
        label: 'returns { error: "" }',
        steerFail: async () => ({ error: '' }),
        expectedError: ''
      },
      {
        label: 'throws Error',
        steerFail: async () => {
          throw new Error('steer boom')
        },
        expectedError: 'steer boom'
      },
      {
        label: 'throws non-Error',
        steerFail: async () => {
          throw 'raw string error'
        },
        expectedError: 'raw string error'
      }
    ]

    for (const c of failureCases) {
      const steer = vi
        .fn<SuggestionAcceptPorts['steer']>()
        .mockImplementationOnce(c.steerFail)
        .mockImplementationOnce(async () => ({}))

      const core = new SuggestionAcceptCore({
        listMessages: async () => messages,
        isStreaming: () => true,
        steer,
        submitPrompt: vi.fn(async () => undefined),
        now: () => 5_000,
        graceMs: 10_000
      })

      await expect(core.accept('s-stream', ref), c.label).resolves.toEqual({
        success: false,
        reason: 'failed',
        error: c.expectedError
      })

      // 记号已撤回：在同一时间戳（仍在防抖窗内且仍在流式）立即重试应成功
      await expect(core.accept('s-stream', ref), `${c.label} retry`).resolves.toEqual({
        success: true
      })
      expect(steer, c.label).toHaveBeenCalledTimes(2)
      expect(steer, c.label).toHaveBeenLastCalledWith('s-stream', 'Proceed now', ref)
    }
  })

  it('SAC-04 空闲 submitPrompt 立即返回 success；后台 reject、同步抛错与 resolve { error } 均撤回记号允许立即重试、调 onWarn 且无 unhandledRejection', async () => {
    const messages = [makeSuggestMessage('m1', 'tc1', [{ title: 'Run', message: 'Do work' }])]
    const ref: SuggestionRef = { messageId: 'm1', toolCallId: 'tc1', index: 0 }

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      // 1. 立即返回 { success: true }，不等待 submitPrompt 整轮结束
      let finishTurn!: () => void
      const pendingTurn = new Promise<void>((resolve) => {
        finishTurn = resolve
      })
      const immediateCore = new SuggestionAcceptCore({
        listMessages: async () => messages,
        isStreaming: () => false,
        steer: vi.fn(async () => undefined),
        submitPrompt: vi.fn(() => pendingTurn),
        now: () => 1_000
      })
      await expect(immediateCore.accept('s-pending', ref)).resolves.toEqual({ success: true })
      finishTurn()
      await flushMicrotasks()

      // 2. 后台 reject（Error & 非 Error）、同步抛错、以及 resolve { error }（非空与空串）
      const cases: Array<{
        label: string
        failImpl: SuggestionAcceptPorts['submitPrompt']
        expectedWarnSubstr: string
      }> = [
        {
          label: 'async reject Error',
          failImpl: async () => {
            throw new Error('provider down')
          },
          expectedWarnSubstr: 'provider down'
        },
        {
          label: 'async reject non-Error',
          failImpl: async () => {
            throw 429
          },
          expectedWarnSubstr: '429'
        },
        {
          label: 'sync throw',
          failImpl: () => {
            throw new Error('sync exploded')
          },
          expectedWarnSubstr: 'sync exploded'
        },
        {
          label: 'resolve { error }',
          failImpl: async () => ({ error: 'session locked' }),
          expectedWarnSubstr: 'session locked'
        },
        {
          label: 'resolve { error: "" }',
          failImpl: async () => ({ error: '' }),
          expectedWarnSubstr: 'session=s-idle:'
        }
      ]

      for (const c of cases) {
        const onWarn = vi.fn<(msg: string) => void>()
        const submitPrompt = vi
          .fn<SuggestionAcceptPorts['submitPrompt']>()
          .mockImplementationOnce(c.failImpl)
          .mockImplementationOnce(async () => undefined)

        const core = new SuggestionAcceptCore({
          listMessages: async () => messages,
          isStreaming: () => false,
          steer: vi.fn(async () => undefined),
          submitPrompt,
          now: () => 1_000,
          graceMs: 10_000,
          onWarn
        })

        // 触发后立即返回 { success: true }
        await expect(core.accept('s-idle', ref), c.label).resolves.toEqual({ success: true })

        // 等微任务落地：释放去重记号并调用 onWarn
        await flushMicrotasks()
        expect(onWarn, c.label).toHaveBeenCalledTimes(1)
        expect(onWarn.mock.calls[0][0], c.label).toContain('s-idle')
        expect(onWarn.mock.calls[0][0], c.label).toContain(c.expectedWarnSubstr)

        // 同一时间戳仍在防抖窗内，立即重试应成功（证明记号已撤回）
        await expect(core.accept('s-idle', ref), `${c.label} retry`).resolves.toEqual({
          success: true
        })
        await flushMicrotasks()
        expect(submitPrompt, c.label).toHaveBeenCalledTimes(2)
      }

      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('SAC-05 提议不可采纳时透传 suggestionToAccept 拒绝原因（not-found / closed），不调端口且不立记号', async () => {
    const steer = vi.fn(async () => undefined)
    const submitPrompt = vi.fn(async () => undefined)
    let messages: ChatMessage[] = []

    const core = new SuggestionAcceptCore({
      listMessages: async () => messages,
      isStreaming: () => false,
      steer,
      submitPrompt,
      now: () => 1_000,
      graceMs: 10_000
    })

    const ref: SuggestionRef = { messageId: 'm1', toolCallId: 'tc1', index: 0 }

    // 1. 消息不存在 -> not-found
    await expect(core.accept('s1', ref)).resolves.toEqual({ success: false, reason: 'not-found' })

    // 2. 未落定的 suggest 工具块或出错块 -> not-found
    messages = [makeSuggestMessage('m1', 'tc1', [{ title: 'T', message: 'M' }], { settled: false })]
    await expect(core.accept('s1', ref)).resolves.toEqual({ success: false, reason: 'not-found' })

    messages = [makeSuggestMessage('m1', 'tc1', [{ title: 'T', message: 'M' }], { isError: true })]
    await expect(core.accept('s1', ref)).resolves.toEqual({ success: false, reason: 'not-found' })

    // 3. 下标越界 -> not-found
    messages = [makeSuggestMessage('m1', 'tc1', [{ title: 'T', message: 'M' }])]
    await expect(
      core.accept('s1', { messageId: 'm1', toolCallId: 'tc1', index: 2 })
    ).resolves.toEqual({ success: false, reason: 'not-found' })

    // 4. 之后用户已说话（提议组已关闭）-> closed
    messages = [
      makeSuggestMessage('m1', 'tc1', [{ title: 'T', message: 'M' }]),
      makeUserMessage('u1', 'Actually let us do something else')
    ]
    await expect(core.accept('s1', ref)).resolves.toEqual({ success: false, reason: 'closed' })

    expect(steer).not.toHaveBeenCalled()
    expect(submitPrompt).not.toHaveBeenCalled()

    // 5. 以上拒绝均未立去重记号：当消息历史变为可采纳时（同一时间戳仍在防抖窗内）可立即采纳
    messages = [makeSuggestMessage('m1', 'tc1', [{ title: 'T', message: 'M' }])]
    await expect(core.accept('s1', ref)).resolves.toEqual({ success: true })
    await flushMicrotasks()
    expect(submitPrompt).toHaveBeenCalledTimes(1)
    expect(submitPrompt).toHaveBeenCalledWith('s1', 'M', ref)
  })
})
