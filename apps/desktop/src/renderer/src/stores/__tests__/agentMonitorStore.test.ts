/**
 * agentMonitorStore（renderer 共享监控 store）单元测试（AM-07）：
 *   - 引用计数：首位订阅者立即拉取并启动 1s 轮询；第二位订阅者不重复拉取也不叠定时器；
 *     退订首位时轮询继续；最后一位退订时停表
 *   - 并发去重：在途请求未回时，下一轮 tick 复用在途请求而不叠发 monitorList
 *   - 失败降级：monitorList 抛错保留旧快照，且将 loading 置为 false
 *   - refreshAgentMonitor：无订阅者可用；存在在途请求时先等其落定再发新请求
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentMonitorEntry } from '@shuvix/chat-protocol/types/agentMonitor'
import {
  refreshAgentMonitor,
  subscribeAgentMonitor,
  useAgentMonitorStore
} from '../agentMonitorStore'

function entry(id: string): AgentMonitorEntry {
  return {
    agentId: id,
    kind: 'root',
    rootSessionId: id,
    depth: 0,
    profileName: 'work',
    displayName: 'Work',
    phase: 'idle',
    startedAt: 0,
    lastActivityAt: 0,
    queue: { steer: 0, followUp: 0 },
    model: { provider: 'p', id: 'm', contextWindow: 1000 },
    thinkingLevel: 'off',
    toolCount: 0,
    contextTokens: 0,
    cache: { input: 0, cacheRead: 0, cacheWrite: 0, reported: false }
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (v: T) => void
  reject: (e: unknown) => void
} {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const monitorList = vi.fn<() => Promise<AgentMonitorEntry[]>>()

beforeEach(() => {
  vi.useFakeTimers()
  monitorList.mockReset().mockResolvedValue([])
  vi.stubGlobal('window', { api: { agent: { monitorList } } })
  useAgentMonitorStore.setState({ entries: [], loading: true })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('AM-07 agentMonitorStore', () => {
  it('reference counting: first subscriber starts 1s polling, second shares it, last unsubscribe stops it', async () => {
    const row1 = entry('a1')
    monitorList.mockResolvedValue([row1])

    const unsub1 = subscribeAgentMonitor()
    expect(monitorList).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(useAgentMonitorStore.getState()).toEqual({ entries: [row1], loading: false })

    // 第二位订阅者：不再立即拉取，也不叠加第二个定时器
    const unsub2 = subscribeAgentMonitor()
    expect(monitorList).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(monitorList).toHaveBeenCalledTimes(2)

    // 退订第一位：仍有 1 位订阅者，继续轮询
    unsub1()
    await vi.advanceTimersByTimeAsync(1000)
    expect(monitorList).toHaveBeenCalledTimes(3)

    // 退订最后一位：停表
    unsub2()
    await vi.advanceTimersByTimeAsync(5000)
    expect(monitorList).toHaveBeenCalledTimes(3)
  })

  it('in-flight deduplication: a slow poll prevents overlapping monitorList calls on interval ticks', async () => {
    const slow = deferred<AgentMonitorEntry[]>()
    monitorList.mockImplementationOnce(() => slow.promise)

    const unsub = subscribeAgentMonitor()
    try {
      expect(monitorList).toHaveBeenCalledTimes(1)

      // 经过 3 秒，第一轮请求仍在途，不应叠发新请求
      await vi.advanceTimersByTimeAsync(3000)
      expect(monitorList).toHaveBeenCalledTimes(1)

      const row = entry('slow-1')
      slow.resolve([row])
      await vi.advanceTimersByTimeAsync(0)
      expect(useAgentMonitorStore.getState()).toEqual({ entries: [row], loading: false })

      // 在途落定后，下一拍正常拉取
      monitorList.mockResolvedValue([entry('next-2')])
      await vi.advanceTimersByTimeAsync(1000)
      expect(monitorList).toHaveBeenCalledTimes(2)
      expect(useAgentMonitorStore.getState().entries.map((e) => e.agentId)).toEqual(['next-2'])
    } finally {
      unsub()
    }
  })

  it('failure retains previous snapshot and clears loading', async () => {
    // 首次失败：loading 落地，不永远转圈
    monitorList.mockRejectedValueOnce(new Error('ipc down'))
    await refreshAgentMonitor()
    expect(useAgentMonitorStore.getState()).toEqual({ entries: [], loading: false })

    // 成功拿到快照后再次失败：保留旧快照
    const cached = [entry('kept')]
    monitorList.mockResolvedValueOnce(cached)
    await refreshAgentMonitor()
    expect(useAgentMonitorStore.getState()).toEqual({ entries: cached, loading: false })

    monitorList.mockRejectedValueOnce(new Error('transient error'))
    await refreshAgentMonitor()
    expect(useAgentMonitorStore.getState()).toEqual({ entries: cached, loading: false })
  })

  it('refreshAgentMonitor awaits an in-flight request before issuing a fresh monitorList call', async () => {
    const order: string[] = []
    const first = deferred<AgentMonitorEntry[]>()
    const second = deferred<AgentMonitorEntry[]>()
    monitorList
      .mockImplementationOnce(() => {
        order.push('fetch-1')
        return first.promise
      })
      .mockImplementationOnce(() => {
        order.push('fetch-2')
        return second.promise
      })

    const unsub = subscribeAgentMonitor()
    try {
      expect(order).toEqual(['fetch-1'])

      let refreshed = false
      const refreshPromise = refreshAgentMonitor().then(() => {
        refreshed = true
      })

      // 在途请求尚未落定：不能发出第二次请求
      await vi.advanceTimersByTimeAsync(0)
      expect(order).toEqual(['fetch-1'])
      expect(refreshed).toBe(false)

      // 首次请求返回旧快照后，refreshAgentMonitor 立即发出第二次请求
      first.resolve([entry('stale')])
      await vi.advanceTimersByTimeAsync(0)
      expect(order).toEqual(['fetch-1', 'fetch-2'])
      expect(refreshed).toBe(false)

      second.resolve([entry('fresh')])
      await refreshPromise
      expect(refreshed).toBe(true)
      expect(useAgentMonitorStore.getState().entries.map((e) => e.agentId)).toEqual(['fresh'])
    } finally {
      unsub()
    }
  })
})
