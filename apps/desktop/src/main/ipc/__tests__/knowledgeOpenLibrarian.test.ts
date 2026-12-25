import { beforeEach, describe, expect, it, vi } from 'vitest'

type Handler = (ctx: unknown, ...args: unknown[]) => unknown

const handlers = vi.hoisted(() => new Map<string, (ctx: unknown, ...args: unknown[]) => unknown>())
const coreTarget = vi.hoisted(() => vi.fn())
const managerOpen = vi.hoisted(() => vi.fn())

vi.mock('../registry', () => ({
  defineHandler: (ch: string, fn: unknown) => {
    handlers.set(ch, fn as Handler)
  }
}))
vi.mock('electron', () => ({ shell: { openPath: vi.fn(), showItemInFolder: vi.fn() } }))
vi.mock('../../services/knowledge', () => ({
  createKnowledgeBase: vi.fn(),
  createKnowledgeEntry: vi.fn(),
  createKnowledgeFolder: vi.fn(),
  entryFilePath: vi.fn(),
  getUserKnowledgeRoot: vi.fn(() => '/u'),
  knowledgeBaseOptions: vi.fn(),
  listKnowledgeEntries: vi.fn(),
  listKnowledgeMentionEntries: vi.fn(),
  locateBundle: vi.fn()
}))
vi.mock('../../services/knowledgeNotes', () => ({ openKnowledgeNote: vi.fn() }))
vi.mock('../../services/knowledgeAgentManager', () => ({
  knowledgeAgentManager: { listLibrarians: vi.fn(), openOrCreateLibrarianSession: managerOpen }
}))
vi.mock('../../services/knowledge/coreInstance', () => ({
  knowledgeCore: { librarianTargetForBundle: coreTarget }
}))

import { registerKnowledgeHandlers } from '../knowledgeHandlers'

const TARGET = {
  dir: '/u/notes',
  bundle: 'knowledge/notes',
  baseAlias: 'notes',
  label: 'knowledge base "notes"'
}
const NOT_FOUND = 'Knowledge base not found or does not support a librarian'

function librarianHandler(): Handler {
  const handler = handlers.get('knowledge:openOrCreateLibrarian')
  expect(handler).toBeDefined()
  return handler!
}

beforeEach(() => {
  handlers.clear()
  coreTarget.mockReset()
  managerOpen.mockReset()
  registerKnowledgeHandlers()
})

describe('knowledge:openOrCreateLibrarian IPC handler', () => {
  it('K01 合法 bundle 解析目标后交给 manager 并返回 sessionId', async () => {
    coreTarget.mockReturnValue(TARGET)
    managerOpen.mockResolvedValue('sess-1')
    const result = await Promise.resolve(
      librarianHandler()({} as never, { bundle: 'knowledge/notes' })
    )
    expect(coreTarget).toHaveBeenCalledTimes(1)
    expect(coreTarget).toHaveBeenCalledWith('knowledge/notes')
    expect(managerOpen).toHaveBeenCalledTimes(1)
    expect(managerOpen).toHaveBeenCalledWith(TARGET)
    expect(result).toEqual({ sessionId: 'sess-1' })
  })

  it('K02 core 解析为 null（含内置库）时拒绝且不调用 manager', async () => {
    coreTarget.mockReturnValue(null)
    const handler = librarianHandler()
    await expect(
      Promise.resolve(handler({} as never, { bundle: 'knowledge/ghost' }))
    ).rejects.toThrow(NOT_FOUND)
    await expect(
      Promise.resolve(handler({} as never, { bundle: 'builtin/shuvix' }))
    ).rejects.toThrow(NOT_FOUND)
    expect(managerOpen).not.toHaveBeenCalled()
  })

  it('K03 缺省参数按空 bundle 处理且 manager 错误原样透传', async () => {
    coreTarget.mockReturnValue(null)
    const handler = librarianHandler()
    await expect(Promise.resolve(handler({} as never, undefined))).rejects.toThrow(NOT_FOUND)
    await expect(Promise.resolve(handler({} as never, {} as never))).rejects.toThrow(NOT_FOUND)
    expect(coreTarget).toHaveBeenCalledTimes(2)
    expect(coreTarget).toHaveBeenNthCalledWith(1, '')
    expect(coreTarget).toHaveBeenNthCalledWith(2, '')
    expect(managerOpen).not.toHaveBeenCalled()

    const quotaError = new Error('quota')
    coreTarget.mockReturnValue(TARGET)
    managerOpen.mockRejectedValue(quotaError)
    await expect(Promise.resolve(handler({} as never, { bundle: 'knowledge/notes' }))).rejects.toBe(
      quotaError
    )
    await expect(
      Promise.resolve(handler({} as never, { bundle: 'knowledge/notes' }))
    ).rejects.toThrow('quota')
  })
})
