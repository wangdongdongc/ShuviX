/**
 * DESK-07：桌面端 `sessionService.delete` 临时工作区清理单测：
 *   1. 删除独立临时会话时清理目录并触发 `unmountTempWorkspaceFromRuntimeEnvs`；
 *   2. 共享临时目录（如子会话 / fork 引用）在最后一条引用会话删除前不删、不卸载；最后一条删除后清理并卸载；
 *   3. 删除项目会话时不先在磁盘凭空创建 `temp_workspace/<id>`（向 `getTempWorkspace` 传 `{ create: false }`）。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { tempWorkspaceOwnerOf as sharedTempWorkspaceOwnerOf } from '@shuvix/chat-protocol/sessionWorkspace'

const table = vi.hoisted(() => new Map<string, Record<string, unknown>>())

const mocks = vi.hoisted(() => {
  const clone = <T>(v: T): T => structuredClone(v)
  return {
    tempRoot: { dir: '' },
    getTempWorkspace: vi.fn<(sid: string, opts?: { create?: boolean }) => string>(),
    unmountTempWorkspaceFromRuntimeEnvs: vi.fn<
      (ownerSessionId: string, tempDirPath: string) => Promise<void>
    >(async () => undefined),
    daoInsert: vi.fn((s: Record<string, unknown>) => {
      table.set(s.id as string, clone(s))
    }),
    daoFindById: vi.fn((id: string) => {
      const r = table.get(id)
      return r ? clone(r) : undefined
    }),
    daoFindAll: vi.fn(() => [...table.values()].map((r) => clone(r))),
    daoFindByProjectId: vi.fn((pid: string) =>
      [...table.values()].filter((r) => r.projectId === pid).map((r) => clone(r))
    ),
    daoFindChildren: vi.fn((pid: string) =>
      [...table.values()].filter((r) => r.parentId === pid).map((r) => clone(r))
    ),
    daoPick: vi.fn((id: string, cols: string[]) => {
      const r = table.get(id)
      return r ? Object.fromEntries(cols.map((c) => [c, clone(r[c])])) : undefined
    }),
    daoPickSettings: vi.fn((id: string, keys: string[]) => {
      const r = table.get(id)
      if (!r) return undefined
      const settings = (r.settings ?? {}) as Record<string, unknown>
      return Object.fromEntries(keys.map((k) => [k, k in settings ? clone(settings[k]) : null]))
    }),
    daoUpdateSettings: vi.fn((id: string, patch: Record<string, unknown>) => {
      const r = table.get(id)
      if (!r) return
      const defined = Object.entries(patch).filter(([, v]) => v !== undefined)
      r.settings = { ...(r.settings as object), ...clone(Object.fromEntries(defined)) }
    }),
    daoDeleteById: vi.fn((id: string) => {
      table.delete(id)
    }),
    daoExistsWithWorkingDirectory: vi.fn((dir: string) =>
      [...table.values()].some(
        (r) => (r.settings as Record<string, unknown> | undefined)?.workingDirectory === dir
      )
    ),
    projectPick: vi.fn()
  }
})

vi.mock('../projectService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../projectService')>()
  const { withOpenProjectAdmission } = await import('./support/projectServiceMock')
  return withOpenProjectAdmission(actual)
})

vi.mock('../../dao/sessionDao', () => ({
  sessionDao: {
    insert: mocks.daoInsert,
    findById: mocks.daoFindById,
    findAll: mocks.daoFindAll,
    findByProjectId: mocks.daoFindByProjectId,
    findChildren: mocks.daoFindChildren,
    findByProjectAndNotebookPath: vi.fn(),
    pick: mocks.daoPick,
    pickSettings: mocks.daoPickSettings,
    updateSettings: mocks.daoUpdateSettings,
    updateTitle: vi.fn(),
    updateProjectId: vi.fn(),
    deleteById: mocks.daoDeleteById,
    touch: vi.fn(),
    touchActive: vi.fn(),
    existsWithWorkingDirectory: mocks.daoExistsWithWorkingDirectory,
    existsWithTempDirOwner: () => false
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
vi.mock('../../dao/projectDao', () => ({ projectDao: { pick: mocks.projectPick } }))
vi.mock('../../dao/settingsDao', () => ({ settingsDao: { findByKey: vi.fn() } }))
vi.mock('../messageService', () => ({ messageService: { clear: vi.fn() } }))
vi.mock('../sessionStorage', () => ({
  isDurableSession: () => true,
  readSessionRunConfig: vi.fn(async () => ({})),
  recordSessionModel: vi.fn()
}))
vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../utils/paths', () => ({
  getTempWorkspace: mocks.getTempWorkspace,
  getTempWorkspaceBase: () => join(mocks.tempRoot.dir, 'temp_workspace'),
  getToolResultsBase: () => join(mocks.tempRoot.dir, 'tool-results'),
  getSessionArtifactsDir: (sid: string) => join(mocks.tempRoot.dir, 'artifacts', sid),
  tempWorkspaceOwnerOf: (dir: string) =>
    sharedTempWorkspaceOwnerOf(dir, join(mocks.tempRoot.dir, 'temp_workspace')),
  isSafeSessionId: (id: string) =>
    !!id && !/[/\\]/.test(id) && id !== '.' && id !== '..' && !id.includes('..')
}))
vi.mock('../sessionExecEnv', () => ({
  unmountTempWorkspaceFromRuntimeEnvs: mocks.unmountTempWorkspaceFromRuntimeEnvs
}))
vi.mock('../mcpService', () => ({ mcpService: { closeSession: vi.fn(async () => undefined) } }))
vi.mock('../toolAggregator', () => ({
  filterAvailableTools: vi.fn((tools: string[]) => tools)
}))
vi.mock('../acl', () => ({ sessionAcl: { initialize: vi.fn(), deleteSession: vi.fn() } }))
vi.mock('../agentService', () => ({
  agentService: {
    getProfile: vi.fn((name: string) => ({ name, tools: [], promptBlocks: [] })),
    isSessionProfile: vi.fn()
  }
}))
vi.mock('../sessionHost', async () =>
  (await import('./support/fakeSessionHost')).sessionHostModuleMock()
)
vi.mock('../agentSession', async () =>
  (await import('./support/fakeSessionHost')).agentSessionModuleMock()
)
vi.mock('../bgTaskService', () => ({
  killBySession: vi.fn(),
  setBgTaskNotifier: vi.fn()
}))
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

import { sessionRecords } from '../sessionRecords'

let sessionService: (typeof import('../sessionService'))['sessionService']

const PROJECT_ROOT = '/nonexistent/shuvix-unit/project-root'

const flushAsync = async (): Promise<void> => {
  await new Promise((r) => setTimeout(r, 20))
}

beforeAll(async () => {
  mocks.tempRoot.dir = mkdtempSync(join(tmpdir(), 'shuvix-temp-cleanup-'))
  ;({ sessionService } = await import('../sessionService'))
})

afterAll(() => {
  rmSync(mocks.tempRoot.dir, { recursive: true, force: true })
})

beforeEach(() => {
  table.clear()
  sessionRecords.clearEphemeralForTests()
  vi.clearAllMocks()
  mocks.getTempWorkspace.mockImplementation((sid, opts) => {
    const dir = join(mocks.tempRoot.dir, 'temp_workspace', sid)
    if (opts?.create !== false) {
      mkdirSync(dir, { recursive: true })
    }
    return dir
  })
  mocks.projectPick.mockImplementation((id: string) =>
    id === 'p1' ? { path: PROJECT_ROOT, settings: {} } : undefined
  )
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('DESK-07 桌面端 sessionService 临时工作区清理与卸载契约', () => {
  it('DESK-07a 删除独立临时会话时清理目录并触发 unmountTempWorkspaceFromRuntimeEnvs', async () => {
    const s = sessionService.create({ title: 'temp-solo' })
    const tempDir = sessionService.getById(s.id)!.workingDirectory as string
    writeFileSync(join(tempDir, 'hello.txt'), 'world')
    expect(existsSync(tempDir)).toBe(true)

    await sessionService.delete(s.id)
    await flushAsync()

    expect(existsSync(tempDir)).toBe(false)
    expect(mocks.unmountTempWorkspaceFromRuntimeEnvs).toHaveBeenCalledTimes(1)
    expect(mocks.unmountTempWorkspaceFromRuntimeEnvs).toHaveBeenCalledWith(s.id, tempDir)
  })

  it('DESK-07b 共享临时目录在最后一条引用会话删除前不删、不卸载；全部删除后清理并卸载', async () => {
    const owner = sessionService.create({ title: 'temp-owner' })
    const sharedTempDir = sessionService.getById(owner.id)!.workingDirectory as string
    writeFileSync(join(sharedTempDir, 'shared.txt'), 'keep')

    // 模拟 fork 会话（独立根会话，settings.workingDirectory 指向 owner 的临时工作区）
    const fork = sessionService.create({ title: 'temp-fork' }, { workingDirectory: sharedTempDir })
    expect(fork.settings.workingDirectory).toBe(sharedTempDir)

    // 先删 owner：fork 仍在引用 sharedTempDir -> 不删、不卸载
    await sessionService.delete(owner.id)
    await flushAsync()
    expect(existsSync(sharedTempDir)).toBe(true)
    expect(mocks.unmountTempWorkspaceFromRuntimeEnvs).not.toHaveBeenCalled()

    // 再删 fork（最后一条引用会话）-> 清理目录并触发卸载（owner 为原主人 ID）
    await sessionService.delete(fork.id)
    await flushAsync()
    expect(existsSync(sharedTempDir)).toBe(false)
    expect(mocks.unmountTempWorkspaceFromRuntimeEnvs).toHaveBeenCalledTimes(1)
    expect(mocks.unmountTempWorkspaceFromRuntimeEnvs).toHaveBeenCalledWith(owner.id, sharedTempDir)
  })

  it('DESK-07c 删除项目会话时不先在磁盘凭空创建 temp_workspace/<id>', async () => {
    const projSession = sessionService.create({ projectId: 'p1', title: 'proj-chat' })
    const wouldBeTempDir = join(mocks.tempRoot.dir, 'temp_workspace', projSession.id)
    expect(existsSync(wouldBeTempDir)).toBe(false)

    mocks.getTempWorkspace.mockClear()
    await sessionService.delete(projSession.id)
    await flushAsync()

    expect(mocks.getTempWorkspace).toHaveBeenCalledWith(projSession.id, { create: false })
    expect(existsSync(wouldBeTempDir)).toBe(false)
    expect(mocks.unmountTempWorkspaceFromRuntimeEnvs).not.toHaveBeenCalled()
  })
})
