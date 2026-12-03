/**
 * TC-17：`sessionService.compactSession` 会话形态分流：
 *   - 不存在的 sessionId 或旧格式（harness-v3-jsonl）会话 → { ok: false, reason: 'unsupported' }，不碰宿主
 *   - 尚无对话存储的新 durable 会话（peekDurableSession 返回 undefined）→ { ok: false, reason: 'nothing_to_compact' } 且不创建存储文件
 *   - 已有存储的 durable 会话 → 透传给 durable.compact({ instructions }) 并原样返回结果
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeHost, resetFakeHost } from './support/fakeSessionHost'

const mocks = vi.hoisted(() => ({
  isDurableSession: vi.fn<(sessionId: string) => boolean>(() => true)
}))

vi.mock('../../dao/sessionDao', () => ({
  sessionDao: {
    pick: vi.fn(),
    pickSettings: vi.fn(),
    updateSettings: vi.fn(),
    insert: vi.fn(),
    findById: vi.fn(),
    deleteById: vi.fn(),
    findChildren: vi.fn(() => []),
    updateProjectId: vi.fn(),
    updateTitle: vi.fn(),
    touchActive: vi.fn()
  }
}))
vi.mock('../../dao/sessionDayPromptDao', () => ({
  sessionDayPromptDao: { deleteBySessionId: vi.fn() }
}))
vi.mock('../sessionDayPromptService', () => ({
  recordUserEntry: vi.fn(),
  recordSessionCreated: vi.fn()
}))
vi.mock('../../dao/httpLogDao', () => ({ httpLogDao: { deleteBySessionId: vi.fn() } }))
vi.mock('../../dao/providerDao', () => ({
  providerDao: {
    findModelsByProvider: vi.fn(() => []),
    findEnabled: vi.fn(() => []),
    findEnabledModels: vi.fn(() => [])
  }
}))
vi.mock('../../dao/projectDao', () => ({ projectDao: { pick: vi.fn() } }))
vi.mock('../models', () => ({
  getModelRegistry: vi.fn(),
  providerCredentialPort: { listProviders: vi.fn(() => []) }
}))
vi.mock('../../dao/settingsDao', () => ({ settingsDao: { findByKey: vi.fn() } }))
vi.mock('../messageService', () => ({ messageService: { clear: vi.fn() } }))
vi.mock('../sessionStorage', () => ({
  isDurableSession: mocks.isDurableSession,
  readSessionRunConfig: vi.fn(async () => ({})),
  recordSessionModel: vi.fn()
}))
vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../utils/paths', () => ({
  getTempWorkspace: (sid: string) => `/nonexistent/shuvix-unit/tmp/${sid}`,
  getToolResultsBase: () => '/nonexistent/shuvix-unit/tool-results'
}))
vi.mock('../mcpService', () => ({ mcpService: { closeSession: vi.fn() } }))
vi.mock('../toolAggregator', () => ({ filterAvailableTools: vi.fn((tools: string[]) => tools) }))
vi.mock('../acl', () => ({ sessionAcl: { initialize: vi.fn(), deleteSession: vi.fn() } }))
vi.mock('../agentService', () => ({
  agentService: {
    getProfile: vi.fn((name: string) => ({
      name,
      tools: [],
      promptBlocks: []
    }))
  }
}))
vi.mock('../sessionHost', async () =>
  (await import('./support/fakeSessionHost')).sessionHostModuleMock()
)
vi.mock('../agentSession', async () =>
  (await import('./support/fakeSessionHost')).agentSessionModuleMock()
)
vi.mock('../bgTaskService', () => ({ killBySession: vi.fn(), setBgTaskNotifier: vi.fn() }))
vi.mock('../../agents/agentHost', () => ({ resolveProfileModelSpec: vi.fn() }))
vi.mock('../../utils/sessionConfigBroadcast', () => ({
  broadcastSessionConfigChanged: vi.fn(),
  broadcastSessionListChanged: vi.fn(),
  broadcastSessionTitleChanged: vi.fn()
}))
vi.mock('../../frontend/core/ChatFrontendRegistry', () => ({
  chatFrontendRegistry: { broadcast: vi.fn() }
}))
vi.mock('../userInputBroker', () => ({ registerUserInputParticipant: vi.fn() }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

let sessionService: (typeof import('../sessionService'))['sessionService']

beforeAll(async () => {
  ;({ sessionService } = await import('../sessionService'))
})

beforeEach(() => {
  resetFakeHost()
  mocks.isDurableSession.mockReset()
  mocks.isDurableSession.mockReturnValue(true)
})

describe('TC-17 sessionService.compactSession 会话形态分流', () => {
  it('不存在的 sessionId 或旧格式（harness-v3-jsonl）会话返回 unsupported 且不碰宿主', async () => {
    mocks.isDurableSession.mockReturnValue(false)
    expect(await sessionService.compactSession('missing-session')).toEqual({
      ok: false,
      reason: 'unsupported'
    })
    expect(await sessionService.compactSession('legacy-jsonl-session', '保留要点')).toEqual({
      ok: false,
      reason: 'unsupported'
    })
    expect(fakeHost.calls).toEqual([])
  })

  it('尚无对话存储的新 durable 会话（peek 返回 undefined）返回 nothing_to_compact 且不创建存储文件', async () => {
    expect(await sessionService.compactSession('new-empty-durable')).toEqual({
      ok: false,
      reason: 'nothing_to_compact'
    })
    expect(fakeHost.callsOf('peek')).toEqual(['new-empty-durable'])
    expect(fakeHost.callsOf('open')).toEqual([])
    expect(fakeHost.storages.has('new-empty-durable')).toBe(false)
  })

  it('已有存储的 durable 会话透传给 durable.compact({ instructions }) 并返回其结果', async () => {
    fakeHost.storages.add('s-stored')
    fakeHost.configure = (session) => {
      session.compactResult = { ok: true }
    }

    expect(await sessionService.compactSession('s-stored', '保留接口契约')).toEqual({ ok: true })
    expect(fakeHost.callsOf('peek')).toEqual(['s-stored'])
    expect(fakeHost.callsOf('open')).toEqual([])
    const session = fakeHost.get('s-stored')!
    expect(session.calls.filter((c) => c[0] === 'compact')).toEqual([
      ['compact', { instructions: '保留接口契约' }]
    ])

    // 透传失败原因
    session.compactResult = { ok: false, reason: 'busy' }
    expect(await sessionService.compactSession('s-stored')).toEqual({ ok: false, reason: 'busy' })
    expect(session.calls.filter((c) => c[0] === 'compact').at(-1)).toEqual([
      'compact',
      { instructions: undefined }
    ])
  })
})
