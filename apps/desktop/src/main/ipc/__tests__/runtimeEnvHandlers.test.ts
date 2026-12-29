/**
 * IPC-02 —— runtimeEnvHandlers: `runtimeEnv:delete` 级联清理顺序测试。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_RUNTIME_ENV_SETTING_KEY,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment
} from '@shuvix/chat-protocol/runtimeEnvironment'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  events: [] as string[],
  envs: new Map<string, RuntimeEnvironment>(),
  defaultEnvSetting: undefined as string | undefined,
  driverStop: vi.fn(),
  storeDelete: vi.fn(),
  removeEnvConfig: vi.fn(),
  dropEnvSkillCarriers: vi.fn(),
  settingsSet: vi.fn(),
  broadcast: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => {
      mocks.handlers.set(channel, handler)
    }
  },
  dialog: { showOpenDialog: vi.fn() }
}))

vi.mock('../registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../registry')>()
  return {
    ...actual,
    broadcastToClients: (channel: string, ...args: unknown[]) => {
      mocks.events.push(`broadcast:${channel}`)
      mocks.broadcast(channel, ...args)
    }
  }
})

vi.mock('../../services/runtimeEnv', () => ({
  runtimeEnvStore: {
    list: () => [...mocks.envs.values()],
    get: (id: string) => mocks.envs.get(id),
    create: vi.fn(),
    update: vi.fn(),
    delete: (id: string) => {
      mocks.events.push(`store.delete:${id}`)
      mocks.storeDelete(id)
      mocks.envs.delete(id)
    }
  }
}))

vi.mock('../../services/runtimeEnv/driver', () => ({
  runtimeDriverRegistry: {
    onStatusChange: vi.fn(),
    listStatuses: vi.fn(() => ({})),
    getStatusForEnv: vi.fn(() => ({
      envId: '',
      phase: 'stopped',
      readiness: 'ready',
      mountedProjects: []
    })),
    get: () => ({
      stop: async (id: string) => {
        mocks.events.push(`driver.stop:${id}`)
        mocks.driverStop(id)
      },
      getStatus: vi.fn(() => ({ envId: '', phase: 'stopped', mountedProjects: [] }))
    })
  }
}))

vi.mock('../../services/runtimeEnv/remoteDriver', () => ({}))
vi.mock('../../services/runtimeEnv/unkernelManager', () => ({}))

vi.mock('../../services/settingsService', () => ({
  settingsService: {
    get: (key: string) =>
      key === DEFAULT_RUNTIME_ENV_SETTING_KEY ? mocks.defaultEnvSetting : undefined,
    set: async (key: string, value: string) => {
      mocks.events.push(`settings.set:${key}=${value}`)
      mocks.settingsSet(key, value)
      if (key === DEFAULT_RUNTIME_ENV_SETTING_KEY) mocks.defaultEnvSetting = value
    }
  }
}))

vi.mock('../../services/skillService', () => ({
  skillService: {
    removeEnvConfig: (id: string) => {
      mocks.events.push(`skillService.removeEnvConfig:${id}`)
      mocks.removeEnvConfig(id)
    }
  }
}))

vi.mock('../../services/skillNotes', () => ({
  dropEnvSkillCarriers: async (id: string) => {
    mocks.events.push(`dropEnvSkillCarriers:${id}`)
    mocks.dropEnvSkillCarriers(id)
  }
}))

import { registerRuntimeEnvHandlers } from '../runtimeEnvHandlers'
import { attachIpcAdapter } from '../ipcAdapter'

registerRuntimeEnvHandlers()
attachIpcAdapter()

const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const fn = mocks.handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return Promise.resolve(fn({ sender: { id: 1 } }, ...args))
}

beforeEach(() => {
  mocks.events.length = 0
  mocks.envs.clear()
  mocks.defaultEnvSetting = undefined
  mocks.driverStop.mockClear()
  mocks.storeDelete.mockClear()
  mocks.removeEnvConfig.mockClear()
  mocks.dropEnvSkillCarriers.mockClear()
  mocks.settingsSet.mockClear()
  mocks.broadcast.mockClear()
})

describe('IPC-02 runtimeEnv:delete 级联清理顺序', () => {
  it('按顺序执行 stop → store.delete → skillService.removeEnvConfig → dropEnvSkillCarriers → 重置默认环境为 host → 广播 runtimeEnv:changed', async () => {
    mocks.envs.set('uk-1', {
      id: 'uk-1',
      name: 'Alpine Dev',
      kind: 'unkernel',
      builtin: false,
      capabilities: { mcpViaHost: true },
      createdAt: 1,
      updatedAt: 1
    })
    mocks.defaultEnvSetting = 'uk-1'

    await expect(invoke('runtimeEnv:delete', 'uk-1')).resolves.toEqual({ success: true })

    expect(mocks.events).toEqual([
      'driver.stop:uk-1',
      'store.delete:uk-1',
      'skillService.removeEnvConfig:uk-1',
      'dropEnvSkillCarriers:uk-1',
      `settings.set:${DEFAULT_RUNTIME_ENV_SETTING_KEY}=${HOST_ENVIRONMENT_ID}`,
      'broadcast:runtimeEnv:changed'
    ])
  })

  it('删除非默认环境时不重置默认环境设置，其余清理顺序不变', async () => {
    mocks.envs.set('uk-2', {
      id: 'uk-2',
      name: 'Ubuntu Dev',
      kind: 'unkernel',
      builtin: false,
      capabilities: { mcpViaHost: true },
      createdAt: 1,
      updatedAt: 1
    })
    mocks.defaultEnvSetting = 'uk-1'

    await expect(invoke('runtimeEnv:delete', 'uk-2')).resolves.toEqual({ success: true })

    expect(mocks.events).toEqual([
      'driver.stop:uk-2',
      'store.delete:uk-2',
      'skillService.removeEnvConfig:uk-2',
      'dropEnvSkillCarriers:uk-2',
      'broadcast:runtimeEnv:changed'
    ])
    expect(mocks.settingsSet).not.toHaveBeenCalled()
  })
})
