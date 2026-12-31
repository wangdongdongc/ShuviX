import { afterAll, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  createSpy: vi.fn(() => ({ id: 'sess-kw-1' }))
}))

vi.mock('../sessionService', () => ({
  sessionService: {
    create: h.createSpy,
    delete: vi.fn(async () => {}),
    onDeleting: vi.fn(() => () => {})
  }
}))
vi.mock('../sessionRecords', () => ({
  sessionRecords: {
    isEphemeral: () => true,
    findById: () => ({ id: 'sess-kw-1' })
  }
}))
vi.mock('../../utils/appEventBus', () => ({
  appEventBus: { publish: vi.fn(), subscribe: () => () => {} }
}))
vi.mock('../../i18n', () => ({ t: () => 'Knowledge librarian' }))
vi.mock('../sessionHost', () => ({
  getSessionHost: () => ({ open: vi.fn() })
}))
vi.mock('../sessionSignalSeams', () => ({
  sessionSignalsReady: async () => true
}))
vi.mock('../sessionPresence', () => ({
  isSessionInFront: () => false
}))
vi.mock('../knowledge/librarianRemoteSync', () => ({
  desktopAfterLibrarianTaskFinish: vi.fn(async () => {})
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))

import { knowledgeAgentManager, type KnowledgeAgentManagerDeps } from '../knowledgeAgentManager'

afterAll(() => {
  knowledgeAgentManager.dispose()
})

describe('knowledgeAgentManager 临时管理员会话创建参数', () => {
  it('KW-C1 创建参数不带 bundle 物理目录 cwd，且透传 ephemeral 与 knowledgeLibrarian binding', async () => {
    const target = {
      dir: '/phys/knowledge-shuvix/user/notes',
      bundle: 'user/notes',
      baseAlias: 'notes',
      label: 'Notes'
    }
    // openOrCreateLibrarianSession 会在同一 tick 并发发起 onExternalDelete 与 createSession 两次
    // import('./sessionService')，触发 Vitest 手动 mock 的并发自引用 guard（第二次拿到未 mock 的真模块）。
    // 这里直接调用单例上真实 desktopDeps().createSession 适配闭包，单次触发以精确验证 sessionService.create 参数。
    const deps = (knowledgeAgentManager as unknown as { deps: KnowledgeAgentManagerDeps }).deps
    const binding = {
      bundle: target.bundle,
      baseAlias: target.baseAlias,
      label: target.label
    }
    const sid = await deps.createSession(target.dir, binding, 'Knowledge librarian')

    expect(sid).toBe('sess-kw-1')
    expect(h.createSpy).toHaveBeenCalledTimes(1)
    const call = h.createSpy.mock.calls[0] as unknown as unknown[]
    expect(call[0]).toEqual({ projectId: null, title: 'Knowledge librarian', runtimeEnvId: 'host' })
    expect(call[1]).toEqual({ ephemeral: true, knowledgeLibrarian: binding })
    expect(JSON.stringify(call)).not.toContain(target.dir)
  })
})
