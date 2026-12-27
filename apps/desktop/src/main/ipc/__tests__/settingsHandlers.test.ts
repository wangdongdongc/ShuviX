import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelHandler, ClientContext } from '../registry'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, ChannelHandler>(),
  getAllOptimistic: vi.fn(),
  getOptimistic: vi.fn(),
  getAll: vi.fn(),
  get: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  nativeTheme: {}
}))
vi.mock('../registry', () => ({
  defineHandler: (channel: string, handler: ChannelHandler) => {
    mocks.handlers.set(channel, handler)
  }
}))
vi.mock('../../services/settingsService', () => ({
  settingsService: { set: vi.fn(), remove: vi.fn() },
  KNOWN_SETTINGS: {}
}))
vi.mock('../../dao/settingsDao', () => ({
  desktopSettings: {
    getAllOptimistic: mocks.getAllOptimistic,
    getOptimistic: mocks.getOptimistic,
    getAll: mocks.getAll,
    get: mocks.get
  }
}))
vi.mock('../../i18n', () => ({ changeLanguage: vi.fn() }))
vi.mock('../../services/knowledge', () => ({ refreshBuiltinKnowledge: vi.fn() }))
vi.mock('../../services/knowledgeNotes', () => ({ syncKnowledgeBuiltinProject: vi.fn() }))
vi.mock('../../services/skillNotes', () => ({ syncSkillBuiltinProject: vi.fn() }))
vi.mock('../../utils/appEventBus', () => ({ appEventBus: { publish: vi.fn() } }))
vi.mock('../../services/sandbox', () => ({ sandboxStatus: vi.fn() }))
vi.mock('../../services/mcpService', () => ({ resetWebSearchMcp: vi.fn(async () => {}) }))

import { resetWebSearchMcp } from '../../services/mcpService'
import { registerSettingsHandlers } from '../settingsHandlers'

const CONTEXT: ClientContext = {
  client: { kind: 'agent', id: 'agent:settings-test', sessionId: 'settings-test' },
  transport: 'agent'
}

function call<T>(channel: string, ...args: unknown[]): T {
  const handler = mocks.handlers.get(channel)
  if (!handler) throw new Error(`Missing handler ${channel}`)
  return handler(CONTEXT, ...args) as T
}

beforeEach(() => {
  mocks.handlers.clear()
  for (const mock of [mocks.getAllOptimistic, mocks.getOptimistic, mocks.getAll, mocks.get]) {
    mock.mockReset()
  }
  vi.mocked(resetWebSearchMcp).mockClear()
  registerSettingsHandlers()
})

describe('settingsHandlers · 公开读取 committed 快照', () => {
  it('SH-1 settings:getAll / settings:get 只读 committed，getOptimistic 零调用', () => {
    mocks.getAllOptimistic.mockReturnValue({ key: 'v2' })
    mocks.getOptimistic.mockReturnValue('v2')
    mocks.getAll.mockReturnValue({ key: 'v1' })
    mocks.get.mockReturnValue('v1')

    expect(call<Record<string, string>>('settings:getAll')).toEqual({ key: 'v1' })
    expect(call<string>('settings:get', 'key')).toBe('v1')

    expect(mocks.getAll).toHaveBeenCalledTimes(1)
    expect(mocks.get).toHaveBeenCalledWith('key')
    expect(mocks.getAllOptimistic).not.toHaveBeenCalled()
    expect(mocks.getOptimistic).not.toHaveBeenCalled()
  })

  it('WS-HOST-03 settings:set("webSearch.provider", ...) 调用 resetWebSearchMcp，其他 settings key 不误调', async () => {
    await call<Promise<{ success: boolean }>>('settings:set', {
      key: 'webSearch.provider',
      value: 'tavily'
    })
    expect(resetWebSearchMcp).toHaveBeenCalledTimes(1)

    vi.mocked(resetWebSearchMcp).mockClear()
    await call<Promise<{ success: boolean }>>('settings:set', {
      key: 'general.theme',
      value: 'dark'
    })
    await call<Promise<{ success: boolean }>>('settings:set', {
      key: 'general.fontSize',
      value: '16'
    })
    expect(resetWebSearchMcp).not.toHaveBeenCalled()
  })
})
