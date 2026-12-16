/**
 * 宿主机远程工作区挂载解析单测（resolveRemoteSessionWorkspace）。
 *
 * 覆盖用例：
 *   U-WS-01 普通项目会话优先按 projectId 解析
 *   U-WS-02 Bot 会话按 settings.workProject 解析
 *   U-WS-03 项目行已删除（或 path 为空/纯空白）时回退 settings.workingDirectory（普通 + Bot）
 *   U-WS-04 无项目 ID 但显式设置 settings.workingDirectory → mountId: 'workdir' 且不查 projectDao
 *   U-WS-05 三者皆空或纯空白串返回 null（会话不存在 / 全空 / 纯空白 / 项目已删且 workingDirectory 空）
 *   U-WS-06 首尾空白裁剪（projectId / workProject / path / workingDirectory）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  sessionPick: vi.fn(),
  sessionPickSettings: vi.fn(),
  projectPick: vi.fn()
}))

vi.mock('../sessionRecords', () => ({
  sessionRecords: {
    pick: mocks.sessionPick,
    pickSettings: mocks.sessionPickSettings
  }
}))

vi.mock('../../dao/projectDao', () => ({
  projectDao: {
    pick: mocks.projectPick
  }
}))

vi.mock('../../agents/agentHost', () => ({
  createDesktopToolHost: vi.fn(),
  desktopPromptBlocks: vi.fn(),
  desktopPromptHost: {}
}))

vi.mock('../../frontend/core/ChatFrontendRegistry', () => ({
  chatFrontendRegistry: { broadcast: vi.fn() }
}))

vi.mock('../../frontend/sync/syncWiring', () => ({
  notifyRemoteSyncSessionClosed: vi.fn(),
  notifyRemoteSyncSessionOpened: vi.fn()
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  })
}))

vi.mock('../../utils/sessionConfigBroadcast', () => ({
  broadcastSessionConfigChanged: vi.fn()
}))

vi.mock('../models', () => ({
  getModelRegistry: vi.fn(),
  providerCredentialPort: { listProviders: vi.fn(() => []) }
}))

vi.mock('../runtimeEnv', () => ({
  runtimeEnvStore: { get: vi.fn() }
}))

vi.mock('../runtimeEnv/driver', () => ({
  runtimeDriverRegistry: {
    setCapabilityBridge: vi.fn(),
    get: vi.fn(),
    getChannelForEnv: vi.fn()
  }
}))

vi.mock('../runtimeEnv/unkernelManager', () => ({}))

vi.mock('../sessionMirror', () => ({
  writeSessionMirror: vi.fn()
}))

vi.mock('../sessionService', () => ({
  sessionService: {
    resolveAgentConfig: vi.fn(),
    updateTitle: vi.fn()
  }
}))

vi.mock('../sessionHost', () => ({
  peekSessionHost: vi.fn()
}))

vi.mock('../sessionStorage', () => ({
  deleteSessionStorage: vi.fn(),
  openSessionStorage: vi.fn(),
  sessionStorageExists: vi.fn()
}))

vi.mock('../toolRegistry', () => ({
  getPlatformBuiltinToolEntries: vi.fn(() => [])
}))

import { resolveRemoteSessionWorkspace } from '../runtimeEnvHostBridge'

describe('resolveRemoteSessionWorkspace', () => {
  beforeEach(() => {
    mocks.sessionPick.mockReset()
    mocks.sessionPickSettings.mockReset()
    mocks.projectPick.mockReset()
  })

  it('U-WS-01 普通项目会话优先按 projectId 解析，即使同时存在 workProject 与 workingDirectory', () => {
    mocks.sessionPick.mockReturnValue({ projectId: 'proj-a' })
    mocks.sessionPickSettings.mockReturnValue({
      workProject: 'proj-bot',
      workingDirectory: '/Users/dev/scratch'
    })
    mocks.projectPick.mockReturnValue({ path: '/Users/dev/a' })

    expect(resolveRemoteSessionWorkspace('s-normal')).toEqual({
      mountId: 'proj-a',
      hostPath: '/Users/dev/a'
    })
    expect(mocks.projectPick).toHaveBeenCalledTimes(1)
    expect(mocks.projectPick).toHaveBeenCalledWith('proj-a', ['path'])
  })

  it('U-WS-02 Bot 会话按 settings.workProject 解析项目实时路径', () => {
    mocks.sessionPick.mockReturnValue({ projectId: null })
    mocks.sessionPickSettings.mockReturnValue({
      workProject: 'proj-bot',
      workingDirectory: '/Users/dev/old-snapshot'
    })
    mocks.projectPick.mockReturnValue({ path: '/Users/dev/bot-repo' })

    expect(resolveRemoteSessionWorkspace('s-bot')).toEqual({
      mountId: 'proj-bot',
      hostPath: '/Users/dev/bot-repo'
    })
    expect(mocks.projectPick).toHaveBeenCalledTimes(1)
    expect(mocks.projectPick).toHaveBeenCalledWith('proj-bot', ['path'])
  })

  it('U-WS-03 项目行已删除或 path 为空/纯空白时回退 settings.workingDirectory（覆盖普通与 Bot 会话）', () => {
    // 1) 普通会话：项目行已删除
    mocks.sessionPick.mockReturnValue({ projectId: 'proj-deleted' })
    mocks.sessionPickSettings.mockReturnValue({ workingDirectory: '/Users/dev/fallback-normal' })
    mocks.projectPick.mockReturnValue(undefined)

    expect(resolveRemoteSessionWorkspace('s-normal-del')).toEqual({
      mountId: 'proj-deleted',
      hostPath: '/Users/dev/fallback-normal'
    })

    // 2) 普通会话：项目 path 为空/纯空白
    mocks.sessionPick.mockReturnValue({ projectId: 'proj-blank-path' })
    mocks.sessionPickSettings.mockReturnValue({ workingDirectory: '/Users/dev/fallback-blank' })
    mocks.projectPick.mockReturnValue({ path: '   \t ' })

    expect(resolveRemoteSessionWorkspace('s-normal-blank')).toEqual({
      mountId: 'proj-blank-path',
      hostPath: '/Users/dev/fallback-blank'
    })

    // 3) Bot 会话：workProject 已删除
    mocks.sessionPick.mockReturnValue({ projectId: null })
    mocks.sessionPickSettings.mockReturnValue({
      workProject: 'proj-bot-deleted',
      workingDirectory: '/Users/dev/fallback-bot'
    })
    mocks.projectPick.mockReturnValue(undefined)

    expect(resolveRemoteSessionWorkspace('s-bot-del')).toEqual({
      mountId: 'proj-bot-deleted',
      hostPath: '/Users/dev/fallback-bot'
    })

    // 4) Bot 会话：workProject 存在但 path 为空串
    mocks.projectPick.mockReturnValue({ path: '' })
    expect(resolveRemoteSessionWorkspace('s-bot-empty-path')).toEqual({
      mountId: 'proj-bot-deleted',
      hostPath: '/Users/dev/fallback-bot'
    })
  })

  it('U-WS-04 无项目 ID 但显式设置 settings.workingDirectory → 返回 workdir 挂点且不查 projectDao', () => {
    mocks.sessionPick.mockReturnValue({ projectId: null })
    mocks.sessionPickSettings.mockReturnValue({ workingDirectory: '/Users/dev/scratch' })

    expect(resolveRemoteSessionWorkspace('s-workdir')).toEqual({
      mountId: 'workdir',
      hostPath: '/Users/dev/scratch'
    })
    expect(mocks.projectPick).not.toHaveBeenCalled()
  })

  it('U-WS-05 三者皆空或纯空白串返回 null（会话不存在 / 全空 / 纯空白 / 项目已删且 workingDirectory 空）', () => {
    // 1) 会话行不存在
    mocks.sessionPick.mockReturnValue(undefined)
    mocks.sessionPickSettings.mockReturnValue(undefined)
    expect(resolveRemoteSessionWorkspace('s-missing')).toBeNull()
    expect(mocks.projectPick).not.toHaveBeenCalled()

    // 2) 全空
    mocks.sessionPick.mockReturnValue({ projectId: null })
    mocks.sessionPickSettings.mockReturnValue({})
    expect(resolveRemoteSessionWorkspace('s-empty')).toBeNull()
    expect(mocks.projectPick).not.toHaveBeenCalled()

    // 3) 纯空白串
    mocks.sessionPick.mockReturnValue({ projectId: '   ' })
    mocks.sessionPickSettings.mockReturnValue({
      workProject: ' \t ',
      workingDirectory: '  \n '
    })
    expect(resolveRemoteSessionWorkspace('s-whitespace')).toBeNull()
    expect(mocks.projectPick).not.toHaveBeenCalled()

    // 4) 项目已删且 workingDirectory 为空或纯空白
    mocks.sessionPick.mockReturnValue({ projectId: 'proj-gone' })
    mocks.sessionPickSettings.mockReturnValue({ workingDirectory: '' })
    mocks.projectPick.mockReturnValue(undefined)
    expect(resolveRemoteSessionWorkspace('s-gone-empty')).toBeNull()

    mocks.sessionPickSettings.mockReturnValue({ workingDirectory: '   ' })
    expect(resolveRemoteSessionWorkspace('s-gone-spaces')).toBeNull()
  })

  it('U-WS-06 首尾空白裁剪（projectId / workProject / path / workingDirectory 均 trim）', () => {
    // 1) projectId 与 project.path 均带首尾空白
    mocks.sessionPick.mockReturnValue({ projectId: '  proj-a  ' })
    mocks.sessionPickSettings.mockReturnValue({})
    mocks.projectPick.mockReturnValue({ path: '  /Users/dev/a  ' })

    expect(resolveRemoteSessionWorkspace('s-trim-proj')).toEqual({
      mountId: 'proj-a',
      hostPath: '/Users/dev/a'
    })
    expect(mocks.projectPick).toHaveBeenCalledWith('proj-a', ['path'])

    // 2) workProject 与 project.path 均带首尾空白
    mocks.projectPick.mockClear()
    mocks.sessionPick.mockReturnValue({ projectId: null })
    mocks.sessionPickSettings.mockReturnValue({ workProject: '\tproj-bot \n' })
    mocks.projectPick.mockReturnValue({ path: ' /Users/dev/bot-repo\t' })

    expect(resolveRemoteSessionWorkspace('s-trim-bot')).toEqual({
      mountId: 'proj-bot',
      hostPath: '/Users/dev/bot-repo'
    })
    expect(mocks.projectPick).toHaveBeenCalledWith('proj-bot', ['path'])

    // 3) 项目已删回退 workingDirectory 时也 trim
    mocks.projectPick.mockReturnValue(undefined)
    mocks.sessionPickSettings.mockReturnValue({
      workProject: '  proj-bot  ',
      workingDirectory: '  /Users/dev/fallback  '
    })
    expect(resolveRemoteSessionWorkspace('s-trim-fallback')).toEqual({
      mountId: 'proj-bot',
      hostPath: '/Users/dev/fallback'
    })

    // 4) 纯 workingDirectory 路径也 trim
    mocks.projectPick.mockClear()
    mocks.sessionPick.mockReturnValue({ projectId: null })
    mocks.sessionPickSettings.mockReturnValue({ workingDirectory: '  /Users/dev/scratch  ' })
    expect(resolveRemoteSessionWorkspace('s-trim-wd')).toEqual({
      mountId: 'workdir',
      hostPath: '/Users/dev/scratch'
    })
    expect(mocks.projectPick).not.toHaveBeenCalled()
  })
})
