import { describe, expect, it, vi } from 'vitest'
import type { AgentMonitorEntry } from '@shuvix/chat-protocol/types/agentMonitor'
import type { AgentRuntimeInfo } from '@shuvix/chat-protocol/chatApi'
import { SessionClosedError, type DurableSession } from '../../durable/durableSession'
import type { AgentMonitorRow } from '../../durable/monitorSnapshot'
import {
  getAgentRuntimeDetailCore,
  listAgentRuntimesCore,
  orderByLineage
} from '../agentMonitorCore'

function makeEntry(
  overrides: Partial<AgentMonitorEntry> & Pick<AgentMonitorEntry, 'agentId' | 'rootSessionId'>
): AgentMonitorEntry {
  return {
    kind: 'root',
    depth: 0,
    profileName: 'work',
    displayName: 'Work',
    phase: 'idle',
    startedAt: 100,
    lastActivityAt: 100,
    queue: { steer: 0, followUp: 0 },
    model: { provider: 'openai', id: 'gpt-4o', contextWindow: 128_000 },
    thinkingLevel: 'off',
    toolCount: 5,
    contextTokens: 0,
    cache: { input: 0, cacheRead: 0, cacheWrite: 0, reported: false },
    ...overrides
  }
}

function makeRow(
  overrides: Partial<AgentMonitorRow> & Pick<AgentMonitorRow, 'agentId' | 'rootSessionId'>
): AgentMonitorRow {
  return {
    kind: 'root',
    depth: 0,
    profileName: 'work',
    conversationId: 1,
    phase: 'idle',
    startedAt: 100,
    lastActivityAt: 100,
    queue: { steer: 0, followUp: 0 },
    model: { provider: 'prov-1', id: 'gpt-4o', contextWindow: 128_000 },
    thinkingLevel: 'off',
    toolCount: 5,
    contextTokens: 0,
    cache: { input: 0, cacheRead: 0, cacheWrite: 0, reported: false },
    ...overrides
  }
}

function makeRuntimeInfo(id: string): AgentRuntimeInfo {
  return {
    agentId: id,
    profileName: 'work',
    model: { provider: 'openai', id: 'gpt-4o', contextWindow: 128_000 },
    thinkingLevel: 'off',
    tools: []
  } as unknown as AgentRuntimeInfo
}

function makeFakeSession(opts: {
  closed?: boolean
  lock?: { conversationId: number } | undefined
  rows?: AgentMonitorRow[]
  snapshotError?: Error
  snapshotClosesSession?: boolean
  spawned?: Array<{ agentId: string; conversationId: number }>
  agentInfoImpl?: (conversationId: number) => Promise<AgentRuntimeInfo | undefined>
}): DurableSession {
  const session = {
    closed: opts.closed ?? false,
    lock: opts.lock,
    monitorSnapshot: vi.fn(async () => {
      if (opts.snapshotClosesSession) session.closed = true
      if (opts.snapshotError) throw opts.snapshotError
      return opts.rows ?? []
    }),
    spawnedRecords: vi.fn(() => opts.spawned ?? []),
    agentInfo: vi.fn(async (convId: number) =>
      opts.agentInfoImpl ? await opts.agentInfoImpl(convId) : makeRuntimeInfo(`conv-${convId}`)
    )
  }
  return session as unknown as DurableSession
}

describe('host/agentMonitorCore', () => {
  it('AM-C-01 orderByLineage 按血缘分组、注意力排序、3层DFS、孤儿与环保护', () => {
    expect(orderByLineage([])).toEqual([])

    // 组间：running (turn/compaction) 优先于 idle/interrupted，同档按最大 lastActivityAt 倒序
    const entries: AgentMonitorEntry[] = [
      // 组 s-idle-new：idle, lastActivityAt=500
      makeEntry({
        agentId: 's-idle-new',
        rootSessionId: 's-idle-new',
        phase: 'idle',
        lastActivityAt: 500
      }),
      // 组 s-interrupted：interrupted, lastActivityAt=900（非运行中，但比 500 新）
      makeEntry({
        agentId: 's-interrupted',
        rootSessionId: 's-interrupted',
        phase: 'interrupted',
        lastActivityAt: 900
      }),
      // 组 s-comp：根 idle(50)，但子 compaction(400) 把整组抬升到运行档
      makeEntry({ agentId: 's-comp', rootSessionId: 's-comp', phase: 'idle', lastActivityAt: 50 }),
      makeEntry({
        agentId: 's-comp-child',
        rootSessionId: 's-comp',
        parentAgentId: 's-comp',
        kind: 'spawned',
        depth: 1,
        phase: 'compaction',
        lastActivityAt: 400
      }),
      // 组 s-turn：3层父→子 DFS + 兄弟按注意力排 + 孤儿顶格保留
      makeEntry({ agentId: 's-turn', rootSessionId: 's-turn', phase: 'idle', lastActivityAt: 200 }),
      makeEntry({
        agentId: 'child-idle-old',
        rootSessionId: 's-turn',
        parentAgentId: 's-turn',
        kind: 'spawned',
        depth: 1,
        phase: 'idle',
        lastActivityAt: 100
      }),
      makeEntry({
        agentId: 'child-turn',
        rootSessionId: 's-turn',
        parentAgentId: 's-turn',
        kind: 'spawned',
        depth: 1,
        phase: 'turn',
        lastActivityAt: 800
      }),
      makeEntry({
        agentId: 'grandchild-b',
        rootSessionId: 's-turn',
        parentAgentId: 'child-turn',
        kind: 'spawned',
        depth: 2,
        phase: 'idle',
        lastActivityAt: 300
      }),
      makeEntry({
        agentId: 'grandchild-a',
        rootSessionId: 's-turn',
        parentAgentId: 'child-turn',
        kind: 'spawned',
        depth: 2,
        phase: 'turn',
        lastActivityAt: 150
      }),
      makeEntry({
        agentId: 'child-idle-new',
        rootSessionId: 's-turn',
        parentAgentId: 's-turn',
        kind: 'spawned',
        depth: 1,
        phase: 'idle',
        lastActivityAt: 600
      }),
      // 孤儿：parentAgentId 不存在于组内，顶格保留（按注意力排在 root 前面因为 lastActivityAt=350 > 200）
      makeEntry({
        agentId: 'orphan',
        rootSessionId: 's-turn',
        parentAgentId: 'missing-parent',
        kind: 'spawned',
        depth: 1,
        phase: 'idle',
        lastActivityAt: 350
      })
    ]

    const ordered = orderByLineage(entries).map((e) => e.agentId)
    expect(ordered).toEqual([
      // 组 s-turn（最强 lastActivityAt=800 turn）
      'orphan',
      's-turn',
      'child-turn',
      'grandchild-a',
      'grandchild-b',
      'child-idle-new',
      'child-idle-old',
      // 组 s-comp（最强 lastActivityAt=400 compaction）
      's-comp',
      's-comp-child',
      // 非运行组按 lastActivityAt 倒序
      's-interrupted',
      's-idle-new'
    ])

    // 互环（A <-> B）与自环（C -> C）不死循环且每条恰好输出一次
    const cyclic: AgentMonitorEntry[] = [
      makeEntry({
        agentId: 'cyc-a',
        rootSessionId: 's-cyc',
        parentAgentId: 'cyc-b',
        lastActivityAt: 200
      }),
      makeEntry({
        agentId: 'cyc-b',
        rootSessionId: 's-cyc',
        parentAgentId: 'cyc-a',
        lastActivityAt: 300
      }),
      makeEntry({
        agentId: 'self-c',
        rootSessionId: 's-cyc',
        parentAgentId: 'self-c',
        lastActivityAt: 100
      })
    ]
    const cycOrdered = orderByLineage(cyclic).map((e) => e.agentId)
    expect(cycOrdered).toHaveLength(3)
    expect(new Set(cycOrdered)).toEqual(new Set(['cyc-a', 'cyc-b', 'self-c']))
    // self-c 作为 top 先出，随后按注意力从 cyc-b(300) → cyc-a(200)
    expect(cycOrdered).toEqual(['self-c', 'cyc-b', 'cyc-a'])
  })

  it('AM-C-02 listAgentRuntimesCore 只读已开会话、剥离 conversationId、跳过关闭会话、缓存查询并拼接环境名', async () => {
    // host === undefined 返回空数组
    expect(
      await listAgentRuntimesCore({
        host: undefined,
        getSessionTitle: () => undefined,
        getProviderName: (id) => id,
        getProfileDisplayName: (n) => n
      })
    ).toEqual([])

    const s1 = makeFakeSession({
      rows: [
        makeRow({
          agentId: 's1',
          rootSessionId: 's1',
          kind: 'root',
          profileName: 'work',
          conversationId: 10,
          model: { provider: 'p-custom', id: 'm1', contextWindow: 1000 },
          lastActivityAt: 200
        }),
        makeRow({
          agentId: 's1-sub',
          rootSessionId: 's1',
          parentAgentId: 's1',
          kind: 'spawned',
          depth: 1,
          profileName: 'explore',
          displayName: 'Explorer',
          conversationId: 11,
          model: { provider: 'p-custom', id: 'm1', contextWindow: 1000 },
          lastActivityAt: 150
        }),
        // 派生 displayName 缺省时，baseDisplay 为空 → 有 envName 直接取 envName
        makeRow({
          agentId: 's1-nameless',
          rootSessionId: 's1',
          parentAgentId: 's1',
          kind: 'spawned',
          depth: 1,
          profileName: 'titler',
          displayName: undefined,
          conversationId: 12,
          model: { provider: 'p-custom', id: 'm1', contextWindow: 1000 },
          lastActivityAt: 100
        })
      ]
    })
    const s2NoEnv = makeFakeSession({
      rows: [
        makeRow({
          agentId: 's2',
          rootSessionId: 's2',
          kind: 'root',
          profileName: 'chat',
          conversationId: 20,
          model: { provider: 'p-openai', id: 'gpt-4o', contextWindow: 1000 },
          lastActivityAt: 50
        })
      ]
    })
    const sClosed = makeFakeSession({
      closed: true,
      rows: [makeRow({ agentId: 's-closed', rootSessionId: 's-closed', conversationId: 30 })]
    })

    const map = new Map<string, DurableSession>([
      ['s1', s1],
      ['s2', s2NoEnv],
      ['s-closed', sClosed]
    ])
    const host = {
      openSessionIds: vi.fn(() => ['s1', 's2', 's-closed', 's-missing']),
      get: vi.fn((id: string) => map.get(id))
    }

    const getSessionTitle = vi.fn((sid: string) => (sid === 's1' ? 'Session One' : undefined))
    const getProviderName = vi.fn((id: string) =>
      id === 'p-custom' ? 'My Proxy' : id === 'p-openai' ? 'OpenAI' : id
    )
    const getProfileDisplayName = vi.fn((name: string) =>
      name === 'work' ? 'Work Agent' : name === 'chat' ? 'Chat' : name
    )
    const getRuntimeEnvName = vi.fn((sid: string) => (sid === 's1' ? 'Alpine Sandbox' : undefined))

    const list = await listAgentRuntimesCore({
      host,
      getSessionTitle,
      getProviderName,
      getProfileDisplayName,
      getRuntimeEnvName
    })

    expect(list.map((e) => e.agentId)).toEqual(['s1', 's1-sub', 's1-nameless', 's2'])
    expect(sClosed.monitorSnapshot).not.toHaveBeenCalled()

    // 剥离 conversationId
    for (const entry of list) {
      expect('conversationId' in entry).toBe(false)
    }

    // 缓存去重查询：s1 有 3 行但只查一次标题和一次 provider 名
    expect(getSessionTitle).toHaveBeenCalledTimes(2)
    expect(getSessionTitle).toHaveBeenCalledWith('s1')
    expect(getSessionTitle).toHaveBeenCalledWith('s2')
    expect(getProviderName).toHaveBeenCalledTimes(2)
    expect(getProviderName).toHaveBeenCalledWith('p-custom')
    expect(getProviderName).toHaveBeenCalledWith('p-openai')

    // displayName、runtimeEnvName、provider、rootSessionTitle
    const byId = new Map(list.map((e) => [e.agentId, e]))
    expect(byId.get('s1')).toMatchObject({
      displayName: 'Work Agent · Alpine Sandbox',
      runtimeEnvName: 'Alpine Sandbox',
      rootSessionTitle: 'Session One',
      model: { provider: 'My Proxy', id: 'm1', contextWindow: 1000 }
    })
    expect(byId.get('s1-sub')).toMatchObject({
      displayName: 'Explorer · Alpine Sandbox',
      runtimeEnvName: 'Alpine Sandbox',
      rootSessionTitle: 'Session One'
    })
    expect(byId.get('s1-nameless')).toMatchObject({
      displayName: 'Alpine Sandbox',
      runtimeEnvName: 'Alpine Sandbox'
    })
    expect(byId.get('s2')).toMatchObject({
      displayName: 'Chat',
      model: { provider: 'OpenAI', id: 'gpt-4o', contextWindow: 1000 }
    })
    expect('runtimeEnvName' in byId.get('s2')!).toBe(false)
    expect('rootSessionTitle' in byId.get('s2')!).toBe(false)
  })

  it('AM-C-03 listAgentRuntimesCore 单会话故障隔离与关闭异常静默跳过', async () => {
    const boom = new Error('corrupt snapshot')
    const sBad = makeFakeSession({ snapshotError: boom })
    const sClosedErr = makeFakeSession({ snapshotError: new SessionClosedError('s-closed-err') })
    const sClosingMidway = makeFakeSession({
      snapshotClosesSession: true,
      snapshotError: new Error('closed halfway')
    })
    const sOk = makeFakeSession({
      rows: [makeRow({ agentId: 's-ok', rootSessionId: 's-ok', conversationId: 1 })]
    })

    const map = new Map<string, DurableSession>([
      ['s-bad', sBad],
      ['s-closed-err', sClosedErr],
      ['s-closing', sClosingMidway],
      ['s-ok', sOk]
    ])
    const onSnapshotError = vi.fn()

    const list = await listAgentRuntimesCore({
      host: {
        openSessionIds: () => ['s-bad', 's-closed-err', 's-closing', 's-ok'],
        get: (id) => map.get(id)
      },
      getSessionTitle: () => undefined,
      getProviderName: (id) => id,
      getProfileDisplayName: (n) => n,
      onSnapshotError
    })

    expect(list.map((e) => e.agentId)).toEqual(['s-ok'])
    expect(onSnapshotError).toHaveBeenCalledTimes(1)
    expect(onSnapshotError).toHaveBeenCalledWith('s-bad', boom)
  })

  it('AM-C-04 getAgentRuntimeDetailCore 查找优先级：空id / getRootRuntimeInfo / host根锁 / spawnedRecords / fallback', async () => {
    // 空 id 返回 null
    expect(await getAgentRuntimeDetailCore('', { host: undefined })).toBeNull()

    const rootCustom = makeRuntimeInfo('root-custom')
    const rootLock = makeRuntimeInfo('root-lock')
    const spawnedInfo = makeRuntimeInfo('spawn-1')
    const fallbackInfo = makeRuntimeInfo('fallback-1')

    const s1 = makeFakeSession({
      lock: { conversationId: 10 },
      spawned: [{ agentId: 'spawn-1', conversationId: 11 }],
      agentInfoImpl: async (convId) => {
        if (convId === 10) return rootLock
        if (convId === 11) return spawnedInfo
        return undefined
      }
    })
    const host = {
      openSessionIds: () => ['s1'],
      get: (id: string) => (id === 's1' ? s1 : undefined)
    }

    // 1. getRootRuntimeInfo 返回非 undefined（含 null）时直接返回，不再向下找
    const getRoot = vi.fn(async (id: string) => {
      if (id === 's1') return rootCustom
      if (id === 'explicit-null') return null
      return undefined
    })
    const getFallback = vi.fn(async () => fallbackInfo)

    expect(
      await getAgentRuntimeDetailCore('s1', {
        host,
        getRootRuntimeInfo: getRoot,
        getFallbackRuntimeInfo: getFallback
      })
    ).toBe(rootCustom)
    expect(
      await getAgentRuntimeDetailCore('explicit-null', {
        host,
        getRootRuntimeInfo: getRoot,
        getFallbackRuntimeInfo: getFallback
      })
    ).toBeNull()
    expect(getFallback).not.toHaveBeenCalled()

    // getRootRuntimeInfo 返回 undefined 时继续向下查 spawnedRecords
    expect(
      await getAgentRuntimeDetailCore('spawn-1', {
        host,
        getRootRuntimeInfo: getRoot,
        getFallbackRuntimeInfo: getFallback
      })
    ).toBe(spawnedInfo)
    expect(getFallback).not.toHaveBeenCalled()

    // 2. 无 getRootRuntimeInfo 时查 host.get(agentId) 根锁
    expect(await getAgentRuntimeDetailCore('s1', { host })).toBe(rootLock)

    // 3. 未命中根锁时遍历 openSessionIds() 的 spawnedRecords()
    expect(await getAgentRuntimeDetailCore('spawn-1', { host })).toBe(spawnedInfo)

    // 4. 均未命中走 getFallbackRuntimeInfo
    expect(
      await getAgentRuntimeDetailCore('unknown-id', {
        host,
        getFallbackRuntimeInfo: getFallback
      })
    ).toBe(fallbackInfo)
    expect(getFallback).toHaveBeenCalledWith('unknown-id')

    // 5. 无兜底返回 null
    expect(await getAgentRuntimeDetailCore('unknown-id', { host })).toBeNull()
  })

  it('AM-C-05 getAgentRuntimeDetailCore 关闭异常返回 null、非关闭异常原样上抛、无 host 时按兜底处理', async () => {
    const genericErr = new Error('db I/O failure')

    // 根查询：SessionClosedError → null
    const rootClosedErr = makeFakeSession({
      lock: { conversationId: 1 },
      agentInfoImpl: async () => {
        throw new SessionClosedError('r1')
      }
    })
    expect(
      await getAgentRuntimeDetailCore('r1', {
        host: { openSessionIds: () => ['r1'], get: () => rootClosedErr }
      })
    ).toBeNull()

    // 根查询：调用期间 session.closed 变为 true → null
    const rootClosing = makeFakeSession({ lock: { conversationId: 1 } })
    ;(rootClosing.agentInfo as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      ;(rootClosing as unknown as { closed: boolean }).closed = true
      throw new Error('closed mid-call')
    })
    expect(
      await getAgentRuntimeDetailCore('r2', {
        host: { openSessionIds: () => ['r2'], get: () => rootClosing }
      })
    ).toBeNull()

    // 根查询：非关闭异常原样上抛
    const rootBoom = makeFakeSession({
      lock: { conversationId: 1 },
      agentInfoImpl: async () => {
        throw genericErr
      }
    })
    await expect(
      getAgentRuntimeDetailCore('r3', {
        host: { openSessionIds: () => ['r3'], get: () => rootBoom }
      })
    ).rejects.toBe(genericErr)

    // 派生查询：SessionClosedError → null
    const spawnClosedErr = makeFakeSession({
      spawned: [{ agentId: 'sp1', conversationId: 2 }],
      agentInfoImpl: async () => {
        throw new SessionClosedError('s1')
      }
    })
    expect(
      await getAgentRuntimeDetailCore('sp1', {
        host: {
          openSessionIds: () => ['s1'],
          get: (id) => (id === 's1' ? spawnClosedErr : undefined)
        }
      })
    ).toBeNull()

    // 派生查询：调用期间 closed === true → null
    const spawnClosing = makeFakeSession({
      spawned: [{ agentId: 'sp2', conversationId: 2 }]
    })
    ;(spawnClosing.agentInfo as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      ;(spawnClosing as unknown as { closed: boolean }).closed = true
      throw new Error('closed mid-spawn')
    })
    expect(
      await getAgentRuntimeDetailCore('sp2', {
        host: {
          openSessionIds: () => ['s1'],
          get: (id) => (id === 's1' ? spawnClosing : undefined)
        }
      })
    ).toBeNull()

    // 派生查询：非关闭异常原样上抛
    const spawnBoom = makeFakeSession({
      spawned: [{ agentId: 'sp3', conversationId: 2 }],
      agentInfoImpl: async () => {
        throw genericErr
      }
    })
    await expect(
      getAgentRuntimeDetailCore('sp3', {
        host: { openSessionIds: () => ['s1'], get: (id) => (id === 's1' ? spawnBoom : undefined) }
      })
    ).rejects.toBe(genericErr)

    // host === undefined：有兜底走兜底，否则 null
    const fb = makeRuntimeInfo('fb')
    expect(
      await getAgentRuntimeDetailCore('any', {
        host: undefined,
        getFallbackRuntimeInfo: async () => fb
      })
    ).toBe(fb)
    expect(await getAgentRuntimeDetailCore('any', { host: undefined })).toBeNull()
  })
})
