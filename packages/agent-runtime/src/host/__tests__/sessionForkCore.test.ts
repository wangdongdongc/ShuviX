import { describe, expect, it, vi } from 'vitest'
import type { Storage } from '@earendil-works/pi-durable'
import { DURABLE_SQLITE_1, HARNESS_V3_JSONL } from '@shuvix/chat-protocol/sessionStorageKind'
import { DAILY_PROJECT_ID } from '@shuvix/chat-protocol/dailyNotes'
import { TRACKING_PROJECT_ID } from '@shuvix/chat-protocol/trackingNotes'
import { SessionClosedError, type DurableSession } from '../../durable/durableSession'
import {
  forkSessionCore,
  parseForkEntryId,
  type ForkableSessionRow,
  type SessionForkPorts
} from '../sessionForkCore'

function makeRow(overrides: Partial<ForkableSessionRow> = {}): ForkableSessionRow {
  return {
    id: 'src-1',
    projectId: null,
    parentId: null,
    title: 'Source Chat',
    storageKind: DURABLE_SQLITE_1,
    settings: {},
    ...overrides
  }
}

function makeFakeDurable(
  overrides: {
    messages?: Array<{ id: string; role: string }>
    whileIdle?: DurableSession['whileIdle']
    branchAt?: DurableSession['branchAt']
  } = {}
): DurableSession {
  return {
    viewSnapshot: vi.fn(async () => ({
      messages: overrides.messages ?? []
    })),
    whileIdle:
      overrides.whileIdle ??
      vi.fn(async <T>(fn: () => Promise<T>) => {
        const value = await fn()
        return { ok: true as const, value }
      }),
    branchAt: overrides.branchAt ?? vi.fn(async () => ({ ok: true as const, conversationId: 1 }))
  } as unknown as DurableSession
}

function makePorts(
  row: ForkableSessionRow | undefined,
  overrides: Partial<SessionForkPorts> = {}
): {
  ports: SessionForkPorts
  mocks: {
    peekSession: ReturnType<typeof vi.fn>
    openSession: ReturnType<typeof vi.fn>
    adoptForkedAgent: ReturnType<typeof vi.fn>
    copyStorage: ReturnType<typeof vi.fn>
    openCopiedStorage: ReturnType<typeof vi.fn>
    resetForkedState: ReturnType<typeof vi.fn>
    deleteStorage: ReturnType<typeof vi.fn>
    insertForkRow: ReturnType<typeof vi.fn>
    deleteForkSession: ReturnType<typeof vi.fn>
    copyArtifacts: ReturnType<typeof vi.fn>
    copyShownImages: ReturnType<typeof vi.fn>
    copyLibraryLinks: ReturnType<typeof vi.fn>
    broadcastSessionListChanged: ReturnType<typeof vi.fn>
  }
} {
  const mocks = {
    peekSession: vi.fn(async () => undefined as DurableSession | undefined),
    openSession: vi.fn(async () => makeFakeDurable()),
    adoptForkedAgent: vi.fn(),
    copyStorage: vi.fn(async () => undefined),
    openCopiedStorage: vi.fn(async () => ({}) as Storage),
    resetForkedState: vi.fn(async () => ({ lockKept: true })),
    deleteStorage: vi.fn(async () => undefined),
    insertForkRow: vi.fn(async () => undefined),
    deleteForkSession: vi.fn(async () => undefined),
    copyArtifacts: vi.fn(async () => undefined),
    copyShownImages: vi.fn(async () => undefined),
    copyLibraryLinks: vi.fn(async () => undefined),
    broadcastSessionListChanged: vi.fn()
  }

  const ports: SessionForkPorts = {
    findSession: (id) => (row && row.id === id ? row : undefined),
    isEphemeral: () => false,
    isDurableSession: () => true,
    peekSession: mocks.peekSession,
    openSession: mocks.openSession,
    adoptForkedAgent: mocks.adoptForkedAgent,
    copyStorage: mocks.copyStorage,
    openCopiedStorage: mocks.openCopiedStorage,
    resetForkedState: mocks.resetForkedState,
    deleteStorage: mocks.deleteStorage,
    insertForkRow: mocks.insertForkRow,
    deleteForkSession: mocks.deleteForkSession,
    copyArtifacts: mocks.copyArtifacts,
    copyShownImages: mocks.copyShownImages,
    copyLibraryLinks: mocks.copyLibraryLinks,
    broadcastSessionListChanged: mocks.broadcastSessionListChanged,
    createForkId: () => 'fork-1',
    ...overrides
  }

  return { ports, mocks }
}

describe('sessionForkCore', () => {
  it('FORK-01 parseForkEntryId 只接受正整数安全整数字符串', () => {
    expect(parseForkEntryId('1')).toBe(1)
    expect(parseForkEntryId('42')).toBe(42)
    expect(parseForkEntryId(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER)

    for (const bad of [
      '0',
      '-1',
      '01',
      '1.5',
      'abc',
      '',
      ' 1',
      String(Number.MAX_SAFE_INTEGER + 1)
    ]) {
      expect(parseForkEntryId(bad), bad).toBeUndefined()
    }
  })

  it('FORK-02 前置资格与非法 messageId 拒绝时不插行、不拷贝、不广播', async () => {
    // 源不存在 -> no_session
    {
      const { ports, mocks } = makePorts(undefined)
      await expect(forkSessionCore({ sessionId: 'missing' }, ports)).resolves.toEqual({
        success: false,
        reason: 'no_session'
      })
      expect(mocks.insertForkRow).not.toHaveBeenCalled()
      expect(mocks.copyStorage).not.toHaveBeenCalled()
      expect(mocks.broadcastSessionListChanged).not.toHaveBeenCalled()
    }

    // 不可 fork 形态 -> not_forkable
    const unforkableCases: Array<{
      label: string
      row: ForkableSessionRow
      extra?: Partial<SessionForkPorts>
    }> = [
      { label: 'tracking hidden project', row: makeRow({ projectId: TRACKING_PROJECT_ID }) },
      { label: 'daily hidden project', row: makeRow({ projectId: DAILY_PROJECT_ID }) },
      { label: 'notebook', row: makeRow({ settings: { notebookPath: 'note.md' } }) },
      {
        label: 'chrome tab',
        row: makeRow({
          settings: { chromeTab: { installId: 'inst-1', runId: 'run-1', tabId: 1 } }
        })
      },
      { label: 'legacy jsonl', row: makeRow({ storageKind: HARNESS_V3_JSONL }) },
      { label: 'ephemeral', row: makeRow(), extra: { isEphemeral: () => true } },
      { label: 'non-durable', row: makeRow(), extra: { isDurableSession: () => false } }
    ]

    for (const c of unforkableCases) {
      const { ports, mocks } = makePorts(c.row, c.extra)
      await expect(forkSessionCore({ sessionId: c.row.id }, ports), c.label).resolves.toEqual({
        success: false,
        reason: 'not_forkable'
      })
      expect(mocks.insertForkRow, c.label).not.toHaveBeenCalled()
      expect(mocks.copyStorage, c.label).not.toHaveBeenCalled()
      expect(mocks.broadcastSessionListChanged, c.label).not.toHaveBeenCalled()
    }

    // 非法 messageId -> invalid_target
    {
      const { ports, mocks } = makePorts(makeRow())
      await expect(
        forkSessionCore({ sessionId: 'src-1', messageId: '01' }, ports)
      ).resolves.toEqual({
        success: false,
        reason: 'invalid_target'
      })
      expect(mocks.peekSession).not.toHaveBeenCalled()
      expect(mocks.insertForkRow).not.toHaveBeenCalled()
    }
  })

  it('FORK-03 空源会话不传 messageId 直接插行拷贝附属资源并广播；传了 messageId 返回 invalid_target', async () => {
    const row = makeRow()
    const { ports, mocks } = makePorts(row)

    await expect(forkSessionCore({ sessionId: 'src-1' }, ports)).resolves.toEqual({
      success: true,
      sessionId: 'fork-1'
    })
    expect(mocks.copyStorage).not.toHaveBeenCalled()
    expect(mocks.resetForkedState).not.toHaveBeenCalled()
    expect(mocks.adoptForkedAgent).not.toHaveBeenCalled()
    expect(mocks.insertForkRow).toHaveBeenCalledWith(row, 'fork-1')
    expect(mocks.copyArtifacts).toHaveBeenCalledWith('src-1', 'fork-1')
    expect(mocks.copyShownImages).toHaveBeenCalledWith('src-1', 'fork-1')
    expect(mocks.copyLibraryLinks).toHaveBeenCalledWith('src-1', 'fork-1')
    expect(mocks.broadcastSessionListChanged).toHaveBeenCalledTimes(1)

    // 空源传了 messageId -> invalid_target 且不插行
    const { ports: ports2, mocks: mocks2 } = makePorts(row)
    await expect(forkSessionCore({ sessionId: 'src-1', messageId: '5' }, ports2)).resolves.toEqual({
      success: false,
      reason: 'invalid_target'
    })
    expect(mocks2.insertForkRow).not.toHaveBeenCalled()
    expect(mocks2.broadcastSessionListChanged).not.toHaveBeenCalled()
  })

  it('FORK-04 非空源会话空闲拷贝、lockKept 决定是否 adoptForkedAgent、源忙返回 busy', async () => {
    const row = makeRow()
    const order: string[] = []
    const fakeStorage = { tag: 'copied' } as unknown as Storage

    // lockKept: true -> 在 insertForkRow 后调 adoptForkedAgent
    {
      const durable = makeFakeDurable()
      const { ports, mocks } = makePorts(row, {
        peekSession: vi.fn(async () => durable),
        openCopiedStorage: vi.fn(async () => fakeStorage),
        resetForkedState: vi.fn(async () => {
          order.push('reset')
          return { lockKept: true }
        }),
        insertForkRow: vi.fn(async () => {
          order.push('insert')
        }),
        adoptForkedAgent: vi.fn(() => {
          order.push('adopt')
        })
      })

      await expect(forkSessionCore({ sessionId: 'src-1' }, ports)).resolves.toEqual({
        success: true,
        sessionId: 'fork-1'
      })
      expect(mocks.copyStorage).toHaveBeenCalledWith('src-1', 'fork-1')
      expect(ports.resetForkedState).toHaveBeenCalledWith(fakeStorage, {
        keepLock: true,
        sessionId: 'fork-1'
      })
      expect(order).toEqual(['reset', 'insert', 'adopt'])
    }

    // lockKept: false -> 不调 adoptForkedAgent
    {
      const durable = makeFakeDurable()
      const { ports, mocks } = makePorts(row, {
        peekSession: vi.fn(async () => durable),
        resetForkedState: vi.fn(async () => ({ lockKept: false }))
      })
      await expect(forkSessionCore({ sessionId: 'src-1' }, ports)).resolves.toEqual({
        success: true,
        sessionId: 'fork-1'
      })
      expect(mocks.adoptForkedAgent).not.toHaveBeenCalled()
    }

    // 源会话忙 -> busy 且不插行
    {
      const busyDurable = makeFakeDurable({
        whileIdle: vi.fn(async () => ({ ok: false as const, reason: 'busy' as const }))
      })
      const { ports, mocks } = makePorts(row, {
        peekSession: vi.fn(async () => busyDurable)
      })
      await expect(forkSessionCore({ sessionId: 'src-1' }, ports)).resolves.toEqual({
        success: false,
        reason: 'busy'
      })
      expect(mocks.insertForkRow).not.toHaveBeenCalled()
      expect(mocks.broadcastSessionListChanged).not.toHaveBeenCalled()
    }
  })

  it('FORK-05 带 messageId 分支校验、branchAt 成功与 not_found/closed 失败回滚', async () => {
    const row = makeRow()
    const sourceDurable = makeFakeDurable({
      messages: [
        { id: '1', role: 'user' },
        { id: '2', role: 'assistant' }
      ]
    })

    // (1) 目标不存在或 role === 'user' -> 拷贝前拒绝
    for (const targetId of ['1', '99']) {
      const { ports, mocks } = makePorts(row, {
        peekSession: vi.fn(async () => sourceDurable)
      })
      await expect(
        forkSessionCore({ sessionId: 'src-1', messageId: targetId }, ports)
      ).resolves.toEqual({
        success: false,
        reason: 'invalid_target'
      })
      expect(mocks.copyStorage).not.toHaveBeenCalled()
      expect(mocks.insertForkRow).not.toHaveBeenCalled()
    }

    // (2) 可见 assistant 消息 -> openSession(forkId).branchAt(2) 成功
    {
      const forkDurable = makeFakeDurable({
        branchAt: vi.fn(async () => ({ ok: true as const, conversationId: 2 }))
      })
      const { ports, mocks } = makePorts(row, {
        peekSession: vi.fn(async () => sourceDurable),
        openSession: vi.fn(async () => forkDurable)
      })
      await expect(forkSessionCore({ sessionId: 'src-1', messageId: '2' }, ports)).resolves.toEqual(
        {
          success: true,
          sessionId: 'fork-1'
        }
      )
      expect(forkDurable.branchAt).toHaveBeenCalledWith(2)
      expect(mocks.broadcastSessionListChanged).toHaveBeenCalledTimes(1)
    }

    // (3a) branchAt 返回 not_found -> deleteForkSession 回滚返回 invalid_target
    {
      const forkDurable = makeFakeDurable({
        branchAt: vi.fn(async () => ({ ok: false as const, reason: 'not_found' as const }))
      })
      const { ports, mocks } = makePorts(row, {
        peekSession: vi.fn(async () => sourceDurable),
        openSession: vi.fn(async () => forkDurable)
      })
      await expect(forkSessionCore({ sessionId: 'src-1', messageId: '2' }, ports)).resolves.toEqual(
        {
          success: false,
          reason: 'invalid_target'
        }
      )
      expect(mocks.deleteForkSession).toHaveBeenCalledWith('fork-1')
      expect(mocks.broadcastSessionListChanged).not.toHaveBeenCalled()
    }

    // (3b) branchAt 返回 closed -> deleteForkSession 回滚返回 failed
    {
      const forkDurable = makeFakeDurable({
        branchAt: vi.fn(async () => ({ ok: false as const, reason: 'closed' as const }))
      })
      const { ports, mocks } = makePorts(row, {
        peekSession: vi.fn(async () => sourceDurable),
        openSession: vi.fn(async () => forkDurable)
      })
      await expect(forkSessionCore({ sessionId: 'src-1', messageId: '2' }, ports)).resolves.toEqual(
        {
          success: false,
          reason: 'failed'
        }
      )
      expect(mocks.deleteForkSession).toHaveBeenCalledWith('fork-1')
      expect(mocks.broadcastSessionListChanged).not.toHaveBeenCalled()
    }
  })

  it('FORK-06 SessionClosedError 单次重试与各阶段异常回滚（含 deleteForkSession 自身抛错容错）', async () => {
    const row = makeRow()

    // (1a) whileIdle 首次抛 SessionClosedError 重试一次成功
    {
      let calls = 0
      const durable = makeFakeDurable({
        whileIdle: vi.fn(async <T>(fn: () => Promise<T>) => {
          calls += 1
          if (calls === 1) throw new SessionClosedError('src-1')
          const value = await fn()
          return { ok: true as const, value }
        }) as unknown as DurableSession['whileIdle']
      })
      const { ports } = makePorts(row, { peekSession: vi.fn(async () => durable) })
      await expect(forkSessionCore({ sessionId: 'src-1' }, ports)).resolves.toEqual({
        success: true,
        sessionId: 'fork-1'
      })
      expect(calls).toBe(2)
    }

    // (1b) 连续 2 次抛 SessionClosedError 返回 failed
    {
      const durable = makeFakeDurable({
        whileIdle: vi.fn(async () => {
          throw new SessionClosedError('src-1')
        })
      })
      const { ports, mocks } = makePorts(row, { peekSession: vi.fn(async () => durable) })
      await expect(forkSessionCore({ sessionId: 'src-1' }, ports)).resolves.toEqual({
        success: false,
        reason: 'failed'
      })
      expect(durable.whileIdle).toHaveBeenCalledTimes(2)
      expect(mocks.insertForkRow).not.toHaveBeenCalled()
    }

    // (2) copyStorage / resetForkedState / insertForkRow 抛错 -> 调 deleteStorage 返回 failed
    for (const stage of ['copyStorage', 'resetForkedState', 'insertForkRow'] as const) {
      const durable = makeFakeDurable()
      const { ports, mocks } = makePorts(row, {
        peekSession: vi.fn(async () => durable),
        [stage]: vi.fn(async () => {
          throw new Error(`${stage} failed`)
        })
      })
      await expect(forkSessionCore({ sessionId: 'src-1' }, ports), stage).resolves.toEqual({
        success: false,
        reason: 'failed'
      })
      expect(mocks.deleteStorage, stage).toHaveBeenCalledWith('fork-1')
    }

    // (3) copyArtifacts / openSession 抛错 -> 调 deleteForkSession（即便其自身再抛错也不外泄）
    for (const stage of ['copyArtifacts', 'openSession'] as const) {
      const durable = makeFakeDurable({
        messages: [{ id: '2', role: 'assistant' }]
      })
      const deleteForkSession = vi.fn(async () => {
        throw new Error('cleanup boom')
      })
      const { ports } = makePorts(row, {
        peekSession: vi.fn(async () => durable),
        deleteForkSession,
        [stage]: vi.fn(async () => {
          throw new Error(`${stage} boom`)
        })
      })
      await expect(
        forkSessionCore(
          { sessionId: 'src-1', ...(stage === 'openSession' ? { messageId: '2' } : {}) },
          ports
        ),
        stage
      ).resolves.toEqual({
        success: false,
        reason: 'failed'
      })
      expect(deleteForkSession, stage).toHaveBeenCalledWith('fork-1')
    }
  })
})
