/**
 * IPC-03 —— commandHandlers: `command:list` 按运行环境路由与 mounted 项目 guest 路径映射回归测试（DEF-4）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment
} from '@shuvix/chat-protocol/runtimeEnvironment'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  sessions: new Map<string, { projectId?: string | null; settings?: Record<string, unknown> }>(),
  projects: new Map<string, { path?: string }>(),
  sessionEnvIds: new Map<string, string>(),
  envs: new Map<string, RuntimeEnvironment>(),
  defaultRuntimeEnvId: 'host',
  discoverCommands: vi.fn((_path: string) => []),
  findEnabledAsCommandsAsync: vi.fn(async () => []),
  expectedRemoteWorkspaceCwd: vi.fn((sessionId: string) => `/workspace/${sessionId}`)
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => {
      mocks.handlers.set(channel, handler)
    }
  }
}))

vi.mock('../../services/commandService', () => ({
  commandService: {
    discoverCommands: (p: string) => mocks.discoverCommands(p)
  }
}))

vi.mock('../../services/skillService', () => ({
  skillService: {
    findEnabledAsCommandsAsync: (...args: unknown[]) =>
      mocks.findEnabledAsCommandsAsync(...(args as []))
  }
}))

vi.mock('../../services/sessionRecords', () => ({
  sessionRecords: {
    pick: (sessionId: string) => mocks.sessions.get(sessionId)
  }
}))

vi.mock('../../services/sessionExecEnv', () => ({
  sessionRuntimeEnvId: (sessionId: string) =>
    mocks.sessionEnvIds.get(sessionId) ?? HOST_ENVIRONMENT_ID,
  expectedRemoteWorkspaceCwd: (sessionId: string) => mocks.expectedRemoteWorkspaceCwd(sessionId)
}))

vi.mock('../../services/runtimeEnv', () => ({
  runtimeEnvStore: {
    get: (id: string) => mocks.envs.get(id)
  }
}))

vi.mock('../../dao/projectDao', () => ({
  projectDao: {
    pick: (id: string) => mocks.projects.get(id)
  }
}))

vi.mock('../runtimeEnvHandlers', () => ({
  resolveDefaultRuntimeEnvId: () => {
    const id = mocks.defaultRuntimeEnvId
    if (!id || id === HOST_ENVIRONMENT_ID) return HOST_ENVIRONMENT_ID
    return mocks.envs.has(id) ? id : HOST_ENVIRONMENT_ID
  }
}))

import { registerCommandHandlers } from '../commandHandlers'
import { attachIpcAdapter } from '../ipcAdapter'

registerCommandHandlers()
attachIpcAdapter()

const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const fn = mocks.handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return Promise.resolve(fn({ sender: { id: 1 } }, ...args))
}

beforeEach(() => {
  mocks.sessions.clear()
  mocks.projects.clear()
  mocks.sessionEnvIds.clear()
  mocks.envs.clear()
  mocks.defaultRuntimeEnvId = HOST_ENVIRONMENT_ID
  mocks.discoverCommands.mockClear()
  mocks.findEnabledAsCommandsAsync.mockClear()
  mocks.expectedRemoteWorkspaceCwd.mockClear()
})

describe('IPC-03 command:list 运行环境路由与 mounted 项目路径映射（DEF-4）', () => {
  it('有会话（host）按 sessionRuntimeEnvId 与宿主机项目路径拉取命令与技能', async () => {
    mocks.projects.set('proj-1', { path: '/Users/dev/repo' })
    mocks.sessions.set('sess-host', { projectId: 'proj-1', settings: {} })
    mocks.sessionEnvIds.set('sess-host', HOST_ENVIRONMENT_ID)

    await invoke('command:list', { sessionId: 'sess-host' })

    expect(mocks.discoverCommands).toHaveBeenCalledWith('/Users/dev/repo')
    expect(mocks.findEnabledAsCommandsAsync).toHaveBeenCalledWith(
      '/Users/dev/repo',
      undefined,
      HOST_ENVIRONMENT_ID
    )
  })

  it('欢迎页（sessionId: null）按 resolveDefaultRuntimeEnvId() 拉取，已删除默认环境回落 host', async () => {
    mocks.envs.set('uk-1', {
      id: 'uk-1',
      name: 'Alpine',
      kind: 'unkernel',
      builtin: false,
      capabilities: { mcpViaHost: true },
      createdAt: 1,
      updatedAt: 1
    })
    mocks.defaultRuntimeEnvId = 'uk-1'

    await invoke('command:list', { sessionId: null })
    expect(mocks.discoverCommands).not.toHaveBeenCalled()
    expect(mocks.findEnabledAsCommandsAsync).toHaveBeenCalledWith(undefined, undefined, 'uk-1')

    // 模拟默认环境已被删除 → 回落 host
    mocks.findEnabledAsCommandsAsync.mockClear()
    mocks.envs.delete('uk-1')
    await invoke('command:list', { sessionId: null })
    expect(mocks.findEnabledAsCommandsAsync).toHaveBeenCalledWith(
      undefined,
      undefined,
      HOST_ENVIRONMENT_ID
    )
  })

  it('【回归 DEF-4】mounted（Unkernel）会话带项目时映射为 guest 路径传给 findEnabledAsCommandsAsync', async () => {
    mocks.envs.set('uk-1', {
      id: 'uk-1',
      name: 'Alpine Mounted',
      kind: 'unkernel',
      builtin: false,
      capabilities: { mcpViaHost: true },
      config: {
        distro: 'alpine',
        memoryMiB: 1024,
        diskSizeMiB: 4096,
        mountMode: 'ro',
        networkMode: 'none'
      },
      createdAt: 1,
      updatedAt: 1
    })
    mocks.projects.set('proj-1', { path: '/Users/dev/my-app' })
    mocks.sessions.set('sess-uk', { projectId: 'proj-1', settings: { runtimeEnvId: 'uk-1' } })
    mocks.sessionEnvIds.set('sess-uk', 'uk-1')
    mocks.expectedRemoteWorkspaceCwd.mockReturnValueOnce('/mnt/workspace/my-app')

    await invoke('command:list', { sessionId: 'sess-uk' })

    expect(mocks.discoverCommands).toHaveBeenCalledWith('/Users/dev/my-app')
    expect(mocks.expectedRemoteWorkspaceCwd).toHaveBeenCalledWith('sess-uk')
    expect(mocks.findEnabledAsCommandsAsync).toHaveBeenCalledWith(
      '/mnt/workspace/my-app',
      undefined,
      'uk-1'
    )
  })
})
