/**
 * agentHandlers —— 会话模型、销毁运行时与工具列表的 IPC 透传（ML-U-8）。
 *
 *   ML-U-8a `agent:setModel` 只把 `(sessionId, provider, model)` 交给网关 —— 载荷里夹带的
 *           baseUrl / apiProtocol（旧前端的热切换覆盖值）不再往下传；网关答 true / false →
 *           `{ success: true / false }`（false = 会话已有运行时，什么也没写）；
 *   ML-U-8b 网关 reject → handler reject（不吞成 success，否则前端永远以为写进去了）；
 *   RD-8    `agent:previewChange` 把载荷拆成 `(sessionId, change)` 交给网关 —— change 里不再带 sessionId；网关的
 *           预判原样交回（不包成 `{ success }`）；
 *   ML-U-8c `agent:destroy` 调 `destroyAgent(sid)`，等它落定才回 `{ success: true }`；
 *   ML-U-8d `tools:list` 原样转发 `(sessionId, options)` —— 欢迎页的 `(undefined, {profile:'chat'})`
 *           与会话里的 `(sid)` 都一样；
 *   P2-05-39 派生 agent 的三个面板 IPC 按 agentId 交给路由：追问 fire-and-forget、中断 / 销毁等路由做完，
 *           路由的拒绝都只记日志（PIN-17）。
 *   P2-05-39b 追问的来源（2026-10-21）由宿主按调用方盖章：载荷里伪造的 `origin` / `source` 不往下传，
 *           窗口 → `{kind:'local'}`；网络客户端（经注册表 `listDefinitions()` 以网络上下文直接调）→ remote 带 UA。
 *   P3-13-19 `agentMonitor:list` 把服务的结果原样交回（每行都是纯 JSON）。
 *   P3-06-31 `agent:getInfo` 在 `createClientContext(ctx, sessionId)` 的请求上下文里把 `(sessionId, options)` 原样交给
 *           网关；网关的 null 原样交回。
 *   P3-12-07 `agent:continue` 在 `createClientContext(ctx, sessionId)` 里把 sessionId 交给网关，等它落定才回（PIN-17）；
 *           `{}` → `{success:true}`，`{error, code}` → `{success:false, error, code}`。
 *   P3-08-60 `agent:respondToInput` 带上答题方 `ipc:<webContentsId>`（PIN-20），只交给网关，回 {success:true}。
 *   P3-11-07 `agent:withdrawQueued` 在 `createClientContext(ctx, sessionId)` 的上下文里把 `(sessionId, submissionId)`
 *           交给网关，回 `{ result }`；「下一轮」的通道不再注册。
 *   PAC-2   `agent:askCounts` 把网关的那份原样交回（不包、不改）。
 *   IPC-SP-1 `agent:systemPromptStatus`（2026-11-06）把 sessionId 交给网关，状态原样交回（不包成 `{ success }`）；
 *           只读，不进请求上下文；网关 reject → handler reject。
 *   IPC-SP-2 `agent:rebuildSystemPrompt` 在 `createClientContext(ctx, sessionId)` 的请求上下文里把 sessionId 交给网关，
 *           结果（success / busy）原样交回；网关 reject → handler reject。
 *   WR-2    设定目标的通道：`agent:goalStart` 在 `createClientContext(ctx, sessionId)` 的请求上下文里把 (sessionId,
 *           objective, 来源) 交给 goalService.start —— 来源由宿主按调用方盖（窗口 → local、网络客户端 → remote；载荷里
 *           伪造的不认）；结果原样交回；访问级别 write；旧的 `agent:goal` / `agent:goalAct` / `agent:goalStatuses` 不再注册
 *   TL-93…95 输入框里添加的文件登记进文件库（docs/file-library-timeline-tests.md §7.3）：四条通道都在交给网关之前
 *           调 `recordAttachedPaths(sessionId, 载荷里的 attachedPaths 原样)`；网络客户端一样
 *
 * electron 是替身（handle 收进 Map）；`../frontend` 只替到网关与 operationContext 那一层，handler
 * import 的其余重模块（工具注册表、工具定义、AgentManager、监控）整个换成空壳。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const state = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  gateway: {
    setModel: vi.fn<(sessionId: string, ...rest: unknown[]) => Promise<boolean>>(),
    previewAgentChange: vi.fn<(sessionId: string, change: unknown) => Promise<unknown>>(),
    systemPromptStatus: vi.fn<(sessionId: string) => Promise<unknown>>(),
    rebuildSystemPrompt: vi.fn<(sessionId: string) => Promise<unknown>>(),
    pendingAskCounts: vi.fn<() => Record<string, number>>(),
    destroyAgent: vi.fn<(sessionId: string) => Promise<void>>(),
    listTools: vi.fn<(sessionId?: string, options?: { profile?: string }) => unknown[]>(),
    getAgentInfo: vi.fn<(sessionId: string, options?: { ensure?: boolean }) => Promise<unknown>>(),
    prompt: vi.fn(),
    steer: vi.fn(),
    followUp: vi.fn(),
    respondToInput: vi.fn(),
    withdrawQueued: vi.fn<(sessionId: string, submissionId: number) => Promise<string>>(),
    takeWithdrawnInput: vi.fn<(sessionId: string, submissionId: number) => unknown>(),
    continue: vi.fn<(sessionId: string) => Promise<{ error?: string; code?: string }>>()
  },
  contexts: [] as unknown[],
  /** sessionAcl.grantAttachedFiles 收到的参数 */
  grants: [] as unknown[][],
  /** fileLibrary.recordAttachedPaths 收到的参数（TL-93…95） */
  attached: [] as unknown[][],
  /** createClientContext 收到的调用上下文的传输（经 IPC 适配器来的都是 'ipc'） */
  transports: [] as string[],
  /** operationContext.run 的嵌套深度（>0 = 在请求上下文里） */
  runDepth: 0,
  router: {
    continueTask: vi.fn<(params: unknown) => Promise<void>>(),
    interrupt: vi.fn<(agentId: string) => Promise<void>>(),
    destroy: vi.fn<(agentId: string) => Promise<void>>()
  },
  warn: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => {
      state.handlers.set(channel, handler)
    }
  }
}))
vi.mock('../../frontend', () => ({
  chatGateway: state.gateway,
  operationContext: {
    run: (_ctx: unknown, fn: () => unknown) => {
      state.runDepth++
      try {
        return fn()
      } finally {
        state.runDepth--
      }
    }
  },
  createClientContext: (ctx: { transport: string }, sessionId?: string) => {
    state.contexts.push(sessionId)
    state.transports.push(ctx.transport)
    return { sessionId }
  }
}))
vi.mock('../../services/goalService', () => ({
  goalService: {
    start: vi.fn(async () => ({ ok: true, sessionId: 'manager-1' }))
  }
}))
vi.mock('../../services/toolRegistry', () => ({ getBuiltinToolPresentations: vi.fn(() => ({})) }))
vi.mock('../../services/agentToolBuilder', () => ({ getBuiltinToolDefinitions: vi.fn(() => []) }))
vi.mock('../../agents/AgentManager', () => ({ agentManager: state.router }))
vi.mock('../../services/acl', () => ({
  sessionAcl: { grantAttachedFiles: (...args: unknown[]) => state.grants.push(args) }
}))
vi.mock('../../services/fileLibrary', () => ({
  recordAttachedPaths: (...args: unknown[]) => state.attached.push(args)
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: state.warn, error: () => {} })
}))
vi.mock('../../services/agentMonitorService', () => ({
  getAgentRuntimeDetail: vi.fn(),
  listAgentRuntimes: vi.fn(async () => [])
}))

import type { AgentMonitorEntry } from '@shuvix/chat-protocol/types/agentMonitor'
import { listAgentRuntimes } from '../../services/agentMonitorService'
import { registerAgentHandlers } from '../agentHandlers'
import { attachIpcAdapter } from '../ipcAdapter'
import { listDefinitions, type ClientContext } from '../registry'
import { goalService } from '../../services/goalService'
import { CHANNEL_ACCESS } from '../../../shared/channelAccess'

registerAgentHandlers()
// 注册表经 IPC 适配器挂到（替身）ipcMain 上：handlers 里收的是适配器包过的处理函数
attachIpcAdapter()

/** 像渲染端 invoke 那样调一个已注册的处理函数（发送方 = webContents 1） */
const invoke = (channel: string, ...args: unknown[]): unknown => {
  const handler = state.handlers.get(channel)
  if (!handler) throw new Error(`no handler for ${channel}`)
  return handler({ sender: { id: 1 } }, ...args)
}

const SID = 's1'

beforeEach(() => {
  state.gateway.setModel.mockReset().mockResolvedValue(true)
  state.gateway.destroyAgent.mockReset().mockResolvedValue(undefined)
  state.gateway.listTools.mockReset().mockReturnValue([{ name: 'read', label: 'read' }])
  state.contexts.length = 0
  state.transports.length = 0
})

describe('ML-U-8a / 8b agent:setModel', () => {
  it('ML-U-8a 只转发 (sessionId, provider, model)：载荷夹带的 baseUrl / apiProtocol 不往下传', async () => {
    await invoke('agent:setModel', {
      sessionId: SID,
      provider: 'prov',
      model: 'm-b',
      baseUrl: 'https://evil.example/v1',
      apiProtocol: 'openai'
    })
    expect(state.gateway.setModel).toHaveBeenCalledTimes(1)
    expect(state.gateway.setModel.mock.calls[0]).toEqual([SID, 'prov', 'm-b'])
    expect(state.contexts).toEqual([SID])
  })

  it.each<[boolean]>([[true], [false]])('ML-U-8a 网关答 %s → { success: %s }', async (accepted) => {
    state.gateway.setModel.mockResolvedValue(accepted)
    await expect(
      invoke('agent:setModel', { sessionId: SID, provider: 'prov', model: 'm-b' })
    ).resolves.toEqual({ success: accepted })
  })

  it('ML-U-8b 网关 reject → handler reject（错误原样上交）', async () => {
    state.gateway.setModel.mockRejectedValue(new Error('tree write failed'))
    await expect(
      invoke('agent:setModel', { sessionId: SID, provider: 'prov', model: 'm-b' })
    ).rejects.toThrow('tree write failed')
  })
})

describe('RD-8 agent:previewChange', () => {
  it('RD-8 (sessionId, change) 交给网关：change 不带 sessionId；预判原样交回，不包成 { success }', async () => {
    const verdict = { locked: true, cache: 'lost', reasons: ['tools'], promptTokens: 900 }
    state.gateway.previewAgentChange.mockReset().mockResolvedValue(verdict)
    await expect(
      invoke('agent:previewChange', {
        sessionId: SID,
        enabledTools: ['mcp:a', '-skill:b'],
        provider: 'prov',
        model: 'm-b'
      })
    ).resolves.toBe(verdict)
    expect(state.gateway.previewAgentChange.mock.calls).toEqual([
      [SID, { enabledTools: ['mcp:a', '-skill:b'], provider: 'prov', model: 'm-b' }]
    ])

    // 只给勾选：change 里也只有它
    await invoke('agent:previewChange', { sessionId: SID, enabledTools: [] })
    expect(state.gateway.previewAgentChange.mock.calls[1]).toEqual([SID, { enabledTools: [] }])
    expect(state.gateway.setModel).not.toHaveBeenCalled()
  })

  it('RD-8 网关 reject → handler reject', async () => {
    state.gateway.previewAgentChange.mockReset().mockRejectedValue(new Error('preview failed'))
    await expect(invoke('agent:previewChange', { sessionId: SID })).rejects.toThrow(
      'preview failed'
    )
  })
})

describe('IPC-SP-1 / IPC-SP-2 冻结的系统提示词（2026-11-06）', () => {
  it('IPC-SP-1 agent:systemPromptStatus：sessionId 交给网关，状态原样交回；不进请求上下文', async () => {
    const status = { frozen: true, stale: [{ key: 'project_prompt' }] }
    const depths: number[] = []
    state.gateway.systemPromptStatus.mockReset().mockImplementation(async () => {
      depths.push(state.runDepth)
      return status
    })
    await expect(invoke('agent:systemPromptStatus', SID)).resolves.toBe(status)
    expect(state.gateway.systemPromptStatus.mock.calls).toEqual([[SID]])
    expect(depths).toEqual([0])
    expect(state.contexts).toEqual([])
    expect(state.gateway.rebuildSystemPrompt).not.toHaveBeenCalled()

    state.gateway.systemPromptStatus.mockRejectedValue(new Error('status failed'))
    await expect(invoke('agent:systemPromptStatus', SID)).rejects.toThrow('status failed')
  })

  it.each([[{ success: true }], [{ success: false, reason: 'busy' }]])(
    'IPC-SP-2 agent:rebuildSystemPrompt：在 createClientContext(ctx, sessionId) 的上下文里交给网关，%j 原样交回',
    async (result) => {
      const depths: number[] = []
      state.gateway.rebuildSystemPrompt.mockReset().mockImplementation(async () => {
        depths.push(state.runDepth)
        return result
      })
      await expect(invoke('agent:rebuildSystemPrompt', SID)).resolves.toBe(result)
      expect(state.gateway.rebuildSystemPrompt.mock.calls).toEqual([[SID]])
      expect(depths).toEqual([1])
      expect(state.contexts).toEqual([SID])
      expect(state.transports).toEqual(['ipc'])
      expect(state.gateway.destroyAgent).not.toHaveBeenCalled()
    }
  )

  it('IPC-SP-2 网关 reject → handler reject', async () => {
    state.gateway.rebuildSystemPrompt.mockReset().mockRejectedValue(new Error('rebuild failed'))
    await expect(invoke('agent:rebuildSystemPrompt', SID)).rejects.toThrow('rebuild failed')
  })
})

describe('PAC-2 agent:askCounts', () => {
  it('PAC-2 网关的那份原样交回：同一个对象，不包成 { success }，不带参数调', () => {
    const counts = { a: 1, b: 2 }
    state.gateway.pendingAskCounts.mockReset().mockReturnValue(counts)
    expect(invoke('agent:askCounts')).toBe(counts)
    expect(state.gateway.pendingAskCounts.mock.calls).toEqual([[]])
  })
})

describe('ML-U-8c agent:destroy', () => {
  it('ML-U-8c 调 destroyAgent(sid)，等关停落定才回 { success: true }', async () => {
    let finish!: () => void
    state.gateway.destroyAgent.mockReturnValue(new Promise<void>((r) => (finish = r)))

    let result: unknown = 'pending'
    const pending = Promise.resolve(invoke('agent:destroy', SID)).then((r) => {
      result = r
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(state.gateway.destroyAgent).toHaveBeenCalledTimes(1)
    expect(state.gateway.destroyAgent.mock.calls[0]).toEqual([SID])
    expect(result).toBe('pending')

    finish()
    await pending
    expect(result).toEqual({ success: true })
    expect(state.contexts).toEqual([SID])
  })
})

describe('ML-U-8d tools:list', () => {
  it("ML-U-8d 欢迎页的 (undefined, {profile:'chat'}) 原样转发，回网关的列表", async () => {
    const result = await invoke('tools:list', undefined, { profile: 'chat' })
    expect(state.gateway.listTools).toHaveBeenCalledTimes(1)
    expect(state.gateway.listTools.mock.calls[0]).toEqual([undefined, { profile: 'chat' }])
    expect(result).toEqual([{ name: 'read', label: 'read' }])
  })

  it('ML-U-8d 会话里的 (sid) 原样转发：没有 options 就不造一个', async () => {
    await invoke('tools:list', SID)
    expect(state.gateway.listTools.mock.calls[0]).toEqual([SID, undefined])
    expect(state.contexts).toEqual([SID])
  })
})

describe('P3-06-31 agent:getInfo', () => {
  const INFO = { systemPrompt: 'p', tools: [], messageCount: 0, isStreaming: false }

  beforeEach(() => {
    state.gateway.getAgentInfo.mockReset()
  })

  it('P3-06-31 (sessionId, options) 原样交给网关，且在 createClientContext(ctx, sessionId) 的上下文里', async () => {
    const depths: number[] = []
    state.gateway.getAgentInfo.mockImplementation(async () => {
      depths.push(state.runDepth)
      return INFO
    })
    await expect(invoke('agent:getInfo', SID, { ensure: true })).resolves.toEqual(INFO)
    await expect(invoke('agent:getInfo', SID)).resolves.toEqual(INFO)
    expect(state.gateway.getAgentInfo.mock.calls).toEqual([
      [SID, { ensure: true }],
      [SID, undefined]
    ])
    expect(depths).toEqual([1, 1])
    expect(state.contexts).toEqual([SID, SID])
    expect(state.transports).toEqual(['ipc', 'ipc'])
  })

  it('P3-06-31 网关答 null → null；网关 reject → handler reject', async () => {
    state.gateway.getAgentInfo.mockResolvedValue(null)
    await expect(invoke('agent:getInfo', SID, { ensure: true })).resolves.toBeNull()
    state.gateway.getAgentInfo.mockRejectedValue(new Error('tool host exploded'))
    await expect(invoke('agent:getInfo', SID, { ensure: true })).rejects.toThrow(
      'tool host exploded'
    )
  })
})

describe('P3-11-07 agent:withdrawQueued', () => {
  it('P3-11-07 (sessionId, submissionId) 交给网关、在请求上下文里；回 { result }', async () => {
    const depths: number[] = []
    state.gateway.withdrawQueued.mockReset().mockImplementation(async () => {
      depths.push(state.runDepth)
      return 'already_placed'
    })
    await expect(
      invoke('agent:withdrawQueued', { sessionId: SID, submissionId: 4 })
    ).resolves.toEqual({ result: 'already_placed' })
    expect(state.gateway.withdrawQueued.mock.calls).toEqual([[SID, 4]])
    expect(depths).toEqual([1])
    expect(state.contexts).toEqual([SID])
  })

  it('P3-11-07b 撤回成功：宿主记着的那条输入随结果交回；没记着 → 只有 { result }', async () => {
    const input = {
      text: 'hello',
      images: [{ type: 'image', data: 'aGk=', mimeType: 'image/png' }]
    }
    state.gateway.withdrawQueued.mockReset().mockResolvedValue('aborted')
    state.gateway.takeWithdrawnInput.mockReset().mockReturnValueOnce(input)
    await expect(
      invoke('agent:withdrawQueued', { sessionId: SID, submissionId: 4 })
    ).resolves.toStrictEqual({ result: 'aborted', input })
    expect(state.gateway.takeWithdrawnInput.mock.calls).toEqual([[SID, 4]])
    await expect(
      invoke('agent:withdrawQueued', { sessionId: SID, submissionId: 4 })
    ).resolves.toStrictEqual({ result: 'aborted' })
  })

  it('P3-11-07 「下一轮」的通道不再注册（Q-P3-09）', () => {
    expect([...state.handlers.keys()].filter((channel) => /turn/i.test(channel))).toEqual([])
    expect(state.handlers.has('agent:withdrawQueued')).toBe(true)
  })
})

describe('P2-05-39 派生 agent 面板 IPC 按 agentId 交给路由', () => {
  const TOKENS = { t1: { kind: 'skill', name: 'pdf' } }

  beforeEach(() => {
    state.router.continueTask.mockReset().mockResolvedValue(undefined)
    state.router.interrupt.mockReset().mockResolvedValue(undefined)
    state.router.destroy.mockReset().mockResolvedValue(undefined)
    state.warn.mockReset()
  })

  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

  it('agent:subAgentPrompt 同步答 {success:true}，continueTask 恰一次、参数原样，带上按调用方盖的来源', async () => {
    let settle!: () => void
    state.router.continueTask.mockReturnValue(new Promise<void>((resolve) => (settle = resolve)))
    const answer = invoke('agent:subAgentPrompt', {
      subSessionId: 'sub-1',
      text: 't',
      inlineTokens: TOKENS
    })
    // 不 await 整轮：处理函数直接交回结果对象，不是 Promise
    expect(answer).toEqual({ success: true })
    expect(state.router.continueTask).toHaveBeenCalledTimes(1)
    // 经 IPC 适配器来的是窗口 → 本机
    expect(state.router.continueTask).toHaveBeenCalledWith({
      subSessionId: 'sub-1',
      text: 't',
      inlineTokens: TOKENS,
      origin: { kind: 'local' }
    })
    settle()
  })

  it('agent:subAgentPrompt 的 continueTask 拒绝：不成为未处理的拒绝，只记一条日志', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      state.router.continueTask.mockRejectedValue(new Error('Sub-session is busy: sub-1'))
      expect(invoke('agent:subAgentPrompt', { subSessionId: 'sub-1', text: 't' })).toEqual({
        success: true
      })
      await flush()
      await flush()
      expect(unhandled).not.toHaveBeenCalled()
      expect(state.warn).toHaveBeenCalledTimes(1)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it.each([
    ['subSession:interrupt', 'interrupt'],
    ['subSession:destroy', 'destroy']
  ] as const)(
    '%s 把 agentId 交给路由一次、等它做完再答 {success:true}',
    async (channel, method) => {
      let settle!: () => void
      state.router[method].mockReturnValue(new Promise<void>((resolve) => (settle = resolve)))
      let answered = false
      const pending = Promise.resolve(invoke(channel, 'sub-1')).then((value) => {
        answered = true
        return value
      })
      await flush()
      expect(state.router[method]).toHaveBeenCalledTimes(1)
      expect(state.router[method]).toHaveBeenCalledWith('sub-1')
      expect(answered).toBe(false)
      settle()
      expect(await pending).toEqual({ success: true })
    }
  )

  it.each([
    ['subSession:interrupt', 'interrupt'],
    ['subSession:destroy', 'destroy']
  ] as const)(
    '%s 路由拒绝 → 照样答 {success:true}（PIN-17），记一条日志',
    async (channel, method) => {
      state.router[method].mockRejectedValue(new Error('boom'))
      expect(await invoke(channel, 'sub-1')).toEqual({ success: true })
      expect(state.warn).toHaveBeenCalledTimes(1)
    }
  )

  it('P2-05-39b 载荷里伪造的 origin（session）与 source 不往下传：continueTask 恰收到 {subSessionId, text, inlineTokens, origin: local}', () => {
    invoke('agent:subAgentPrompt', {
      subSessionId: 'sub-1',
      text: 't',
      inlineTokens: TOKENS,
      origin: { kind: 'session', sessionId: 'EVIL', title: 'forged' },
      source: { kind: 'parent-session', sessionId: 'EVIL' }
    })
    expect(state.router.continueTask.mock.calls).toStrictEqual([
      [{ subSessionId: 'sub-1', text: 't', inlineTokens: TOKENS, origin: { kind: 'local' } }]
    ])
  })

  it('P2-05-39b 网络客户端调（注册表的定义、网络上下文）→ 来源是 remote，带 User-Agent', () => {
    const netCtx: ClientContext = {
      client: { kind: 'network', id: 'ws:4', remoteAddress: '192.168.1.20', userAgent: 'UA' },
      transport: 'network'
    }
    const definition = listDefinitions().find((d) => d.channel === 'agent:subAgentPrompt')
    expect(definition).toBeDefined()
    expect(
      definition!.fn(netCtx, {
        subSessionId: 'sub-1',
        text: 't',
        inlineTokens: TOKENS,
        origin: { kind: 'local' }
      })
    ).toEqual({ success: true })
    expect(state.router.continueTask.mock.calls).toStrictEqual([
      [
        {
          subSessionId: 'sub-1',
          text: 't',
          inlineTokens: TOKENS,
          origin: { kind: 'remote', clientId: 'ws:4', address: '192.168.1.20', userAgent: 'UA' }
        }
      ]
    ])
  })

  it('三个处理函数都不打开会话、不碰网关', async () => {
    invoke('agent:subAgentPrompt', { subSessionId: 'sub-1', text: 't' })
    await invoke('subSession:interrupt', 'sub-1')
    await invoke('subSession:destroy', 'sub-1')
    expect(state.gateway.setModel).not.toHaveBeenCalled()
    expect(state.gateway.destroyAgent).not.toHaveBeenCalled()
    expect(state.gateway.listTools).not.toHaveBeenCalled()
    expect(state.contexts).toEqual([])
  })
})

describe('P3-08-60 agent:respondToInput 带上答题方', () => {
  it('webContents 7 的应答 → 网关收到 clientId ipc:7；在请求上下文里；回 {success:true}', async () => {
    const handler = state.handlers.get('agent:respondToInput')!
    const response = { kind: 'ask', allowed: true }
    await expect(
      Promise.resolve(handler({ sender: { id: 7 } }, { sessionId: SID, requestId: 'r', response }))
    ).resolves.toEqual({ success: true })
    expect(state.gateway.respondToInput.mock.calls).toEqual([
      [SID, 'r', response, { clientId: 'ipc:7' }]
    ])
    expect(state.contexts.at(-1)).toBe(SID)
  })
})

describe('P3-13-19 agentMonitor:list', () => {
  it('P3-13-19 returns the service result unchanged; every row survives structuredClone and a JSON round trip', async () => {
    const entry: AgentMonitorEntry = {
      agentId: SID,
      kind: 'root',
      rootSessionId: SID,
      depth: 0,
      profileName: 'work',
      displayName: 'Work',
      phase: 'interrupted',
      startedAt: 1,
      lastActivityAt: 2,
      queue: { steer: 1, followUp: 2 },
      model: { provider: 'faux', id: 'faux-1', contextWindow: 1000 },
      thinkingLevel: 'low',
      toolCount: 3,
      contextTokens: 40,
      cache: {
        input: 10,
        cacheRead: 5,
        cacheWrite: 0,
        reported: true,
        last: { input: 1, cacheRead: 0, cacheWrite: 0 }
      },
      rootSessionTitle: 'T'
    }
    const spawned: AgentMonitorEntry = {
      ...entry,
      agentId: 'sub-1',
      kind: 'spawned',
      parentAgentId: SID,
      depth: 1,
      dispatch: 'hook',
      phase: 'turn',
      activeToolName: 'read'
    }
    const result = [entry, spawned]
    vi.mocked(listAgentRuntimes).mockResolvedValueOnce(result)
    const listed = (await invoke('agentMonitor:list')) as AgentMonitorEntry[]
    expect(listed).toBe(result)
    for (const row of listed) {
      expect(structuredClone(row)).toEqual(row)
      expect(JSON.parse(JSON.stringify(row))).toEqual(row)
    }
  })
})

describe('P3-12-07 agent:continue', () => {
  it('P3-12-07 forwards sessionId inside the request context and resolves only after the run settles', async () => {
    let finish!: (value: { error?: string }) => void
    state.gateway.continue.mockReset().mockImplementation(() => {
      expect(state.runDepth).toBe(1)
      return new Promise((resolve) => (finish = resolve))
    })
    let result: unknown = 'pending'
    const pending = Promise.resolve(invoke('agent:continue', SID)).then((r) => {
      result = r
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(state.gateway.continue.mock.calls).toEqual([[SID]])
    expect(state.contexts).toEqual([SID])
    expect(result).toBe('pending')
    finish({})
    await pending
    expect(result).toEqual({ success: true })
  })

  it('P3-12-07 an error result → { success: false, error, code }', async () => {
    state.gateway.continue
      .mockReset()
      .mockResolvedValue({ error: 'Provider "Faux" model nope', code: 'no_model' })
    await expect(invoke('agent:continue', SID)).resolves.toEqual({
      success: false,
      error: 'Provider "Faux" model nope',
      code: 'no_model'
    })
    state.gateway.continue.mockReset().mockResolvedValue({ error: 'boom' })
    await expect(invoke('agent:continue', SID)).resolves.toEqual({ success: false, error: 'boom' })
  })
})

describe('AF-H 添加的文件：先授权，再发送', () => {
  it.each([
    ['agent:prompt', 'prompt'],
    ['agent:steer', 'steer'],
    ['agent:followUp', 'followUp']
  ] as const)('AF-H-1 %s：授权在发送之前', async (channel, method) => {
    state.grants.length = 0
    const order: string[] = []
    state.gateway[method].mockImplementationOnce(() => {
      order.push(`send grants=${state.grants.length}`)
      return undefined as never
    })
    const handler = state.handlers.get(channel)!
    await handler(
      { sender: { id: 7 } },
      { sessionId: SID, text: 't', attachedPaths: ['/Users/u/a.pdf'] }
    )
    expect(state.grants).toEqual([[SID, ['/Users/u/a.pdf']]])
    expect(order).toEqual(['send grants=1'])
  })

  it('AF-H-2 agent:respondToInput：先授权，再回答', async () => {
    state.grants.length = 0
    const handler = state.handlers.get('agent:respondToInput')!
    await handler(
      { sender: { id: 7 } },
      {
        sessionId: SID,
        requestId: 'r',
        response: { kind: 'other', text: 't' },
        attachedPaths: ['/Users/u/a.pdf']
      }
    )
    expect(state.grants).toEqual([[SID, ['/Users/u/a.pdf']]])
  })
})

describe('WR-2 设定目标的 IPC', () => {
  const start = vi.mocked(goalService.start)

  beforeEach(() => {
    start.mockClear()
    state.runDepth = 0
  })

  it('agent:goalStart（窗口）：在请求上下文里交给 goalService.start，来源 = local；载荷里伪造的来源不认；结果原样交回', async () => {
    let depth = -1
    start.mockImplementationOnce(async () => {
      depth = state.runDepth
      return { ok: false, error: 'nope' }
    })
    const result = await invoke('agent:goalStart', {
      sessionId: SID,
      objective: 'ship it',
      origin: { kind: 'session', sessionId: 'EVIL', title: 'forged' }
    })
    expect(result).toEqual({ ok: false, error: 'nope' })
    expect(start.mock.calls).toEqual([[SID, 'ship it', { kind: 'local' }, undefined]])
    expect(depth).toBe(1)
    expect(state.contexts).toEqual([SID])

    // 成功的结果（管理员会话的 id）同样原样交回
    expect(await invoke('agent:goalStart', { sessionId: SID, objective: 'again' })).toEqual({
      ok: true,
      sessionId: 'manager-1'
    })
  })

  it('agent:goalStart（网络客户端）：来源 = remote，带地址与 User-Agent', async () => {
    const netCtx: ClientContext = {
      client: { kind: 'network', id: 'ws:4', remoteAddress: '192.168.1.20', userAgent: 'UA' },
      transport: 'network'
    }
    const definition = listDefinitions().find((d) => d.channel === 'agent:goalStart')!
    await definition.fn(netCtx, { sessionId: SID, objective: 'ship it' })
    expect(start.mock.calls).toEqual([
      [
        SID,
        'ship it',
        { kind: 'remote', clientId: 'ws:4', address: '192.168.1.20', userAgent: 'UA' },
        undefined
      ]
    ])
  })

  it('载荷缺了也不抛：形状交给 goalService 自己验', async () => {
    await invoke('agent:goalStart', undefined)
    expect(start.mock.calls).toEqual([[undefined, undefined, { kind: 'local' }, undefined]])
  })

  it('访问级别 write；旧目标模式的三条通道不再注册、不在访问表里', () => {
    expect(CHANNEL_ACCESS['agent:goalStart']).toBe('write')
    const channels = listDefinitions().map((d) => d.channel)
    for (const gone of ['agent:goal', 'agent:goalAct', 'agent:goalStatuses']) {
      expect(channels, gone).not.toContain(gone)
      expect(gone in CHANNEL_ACCESS, gone).toBe(false)
    }
  })
})

describe('TL-93…95 添加的文件登记进文件库', () => {
  const CASES = [
    ['agent:prompt', 'prompt', { text: 't' }],
    ['agent:steer', 'steer', { text: 't' }],
    ['agent:followUp', 'followUp', { text: 't' }],
    [
      'agent:respondToInput',
      'respondToInput',
      { requestId: 'r', response: { kind: 'other', text: 't' } }
    ]
  ] as const

  /** 调一次通道；回「网关被调时已经登记了几次」 */
  const call = async (
    channel: string,
    method: (typeof CASES)[number][1],
    params: Record<string, unknown>,
    via: 'ipc' | 'network' = 'ipc'
  ): Promise<number[]> => {
    state.attached.length = 0
    const seenAtSend: number[] = []
    state.gateway[method].mockReset().mockImplementation(() => {
      seenAtSend.push(state.attached.length)
      return undefined as never
    })
    if (via === 'ipc') {
      await state.handlers.get(channel)!({ sender: { id: 7 } }, params)
    } else {
      const netCtx: ClientContext = {
        client: { kind: 'network', id: 'ws:4', remoteAddress: '192.168.1.20', userAgent: 'UA' },
        transport: 'network'
      }
      await listDefinitions()
        .find((d) => d.channel === channel)!
        .fn(netCtx, params)
    }
    return seenAtSend
  }

  it.each(CASES)('TL-93 %s：登记一次，载荷原样，在交给网关之前', async (channel, method, rest) => {
    const paths = ['/Users/u/a.pdf']
    const seenAtSend = await call(channel, method, {
      sessionId: SID,
      ...rest,
      attachedPaths: paths
    })
    expect(state.attached).toEqual([[SID, paths]])
    expect(state.attached[0][1]).toBe(paths)
    expect(seenAtSend).toEqual([1])
  })

  it('TL-95 网络客户端调 agent:prompt：同样登记', async () => {
    const seenAtSend = await call(
      'agent:prompt',
      'prompt',
      { sessionId: SID, text: 't', attachedPaths: ['/Users/u/a.pdf'] },
      'network'
    )
    expect(state.attached).toEqual([[SID, ['/Users/u/a.pdf']]])
    expect(seenAtSend).toEqual([1])
  })
})
