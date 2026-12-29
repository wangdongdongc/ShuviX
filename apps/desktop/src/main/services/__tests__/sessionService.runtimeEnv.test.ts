/**
 * SessionService —— 运行环境绑定（create / 子会话继承 / insertForkRow）。
 *
 *   ENV-S01 显式指定存在的 unikernel ID（覆盖本机默认）→ settings.runtimeEnvId === 'env-alpine'
 *   ENV-S02 显式指定存在的 unikernel ID（覆盖另一 unikernel 默认）→ 写入显式 ID
 *   ENV-S03 显式指定 'host'（覆盖 unikernel 默认）→ settings.runtimeEnvId 为 undefined（不写入键）
 *   ENV-S04 省略 runtimeEnvId 时沿用全局默认（存在的 unikernel 写入；host 或未设不写入）
 *   ENV-S05 显式传入不存在的 ID → 不抛错，安全降级为本机（不回落全局默认）
 *   ENV-S06 显式传入空串或纯空白 → 安全降级为本机（不回落全局默认）
 *   ENV-S07 全局默认指向已删除环境且未传显式 ID → 安全降级为本机
 *   ENV-S08 笔记本会话（notebookPath）即使显式传 unikernel ID 也固定本机
 *   ENV-S09 Chrome 标签页会话（chromeTab）即使显式传 unikernel ID 也固定本机
 *   ENV-S10 带首尾空白的合法显式 ID（'  env-alpine  '）→ trim 后写入 'env-alpine'
 *   ENV-S11 子会话继承父会话环境（父本机 + 默认 unikernel → 继承本机；父 unikernel → 继承；父环境已删 → 降级本机）
 *   ENV-S12 insertForkRow 复制源会话的 runtimeEnvId（无则不写入）
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_RUNTIME_ENV_SETTING_KEY,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { Session } from '../../types'
import { resetFakeHost } from './support/fakeSessionHost'

const mocks = vi.hoisted(() => ({
  daoInsert: vi.fn(),
  daoPick: vi.fn<(id: string, cols: string[]) => unknown>(),
  daoFindById: vi.fn(),
  daoUpdateSettings: vi.fn(),
  findByKey: vi.fn<(key: string) => string | undefined>(),
  runtimeEnvGet: vi.fn<(id: string) => RuntimeEnvironment | undefined>(),
  aclInitialize: vi.fn()
}))

vi.mock('../projectService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../projectService')>()
  const { withOpenProjectAdmission } = await import('./support/projectServiceMock')
  return withOpenProjectAdmission(actual)
})

vi.mock('../../dao/sessionDao', () => ({
  sessionDao: {
    insert: mocks.daoInsert,
    deleteById: vi.fn(),
    pick: mocks.daoPick,
    findById: mocks.daoFindById,
    findChildren: vi.fn(() => []),
    updateProjectId: vi.fn(),
    updateTitle: vi.fn(),
    updateSettings: mocks.daoUpdateSettings,
    pickSettings: () => undefined,
    existsWithWorkingDirectory: () => false,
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
vi.mock('../../dao/providerDao', () => ({ providerDao: {} }))
vi.mock('../../dao/projectDao', () => ({ projectDao: { pick: vi.fn() } }))
vi.mock('../../dao/settingsDao', () => ({ settingsDao: { findByKey: mocks.findByKey } }))
vi.mock('../runtimeEnv', () => ({
  runtimeEnvStore: { get: mocks.runtimeEnvGet }
}))
vi.mock('../messageService', () => ({ messageService: { clear: vi.fn() } }))
vi.mock('../sessionStorage', () => ({
  isDurableSession: () => true,
  readSessionRunConfig: vi.fn(),
  recordSessionModel: vi.fn(),
  recordSessionThinkingLevel: vi.fn()
}))
vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../utils/paths', () => ({
  getTempWorkspace: vi.fn((sid: string) => `/nonexistent/tmp/${sid}`),
  getToolResultsBase: vi.fn(() => '/nonexistent/results'),
  tempWorkspaceOwnerOf: vi.fn(() => undefined),
  getSessionArtifactsDir: (sid: string) => `/nonexistent/artifacts/${sid}`,
  getShownImagesDir: (sid: string) => `/nonexistent/shown/${sid}`,
  isSafeSessionId: () => true
}))
vi.mock('../mcpService', () => ({ mcpService: { closeSession: vi.fn() } }))
vi.mock('../toolAggregator', () => ({
  filterAvailableTools: vi.fn((tools: string[]) => tools)
}))
vi.mock('../acl', () => ({
  sessionAcl: { initialize: mocks.aclInitialize, deleteSession: vi.fn() }
}))
vi.mock('../agentService', () => ({ agentService: { getProfile: vi.fn() } }))
vi.mock('../fileLibrary', () => ({ removeSessionLibraryLinks: vi.fn() }))
vi.mock('../artifacts/store', () => ({ deleteSessionArtifacts: vi.fn() }))
vi.mock('../shownImages', () => ({ removeShownImages: vi.fn() }))
vi.mock('../sandbox', () => ({ cleanupSession: vi.fn() }))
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

let sessionService: typeof import('../sessionService').sessionService

function makeEnv(id: string, name: string): RuntimeEnvironment {
  return {
    id,
    name,
    kind: id === HOST_ENVIRONMENT_ID ? 'host' : 'unkernel',
    builtin: id === HOST_ENVIRONMENT_ID,
    capabilities: { mcpViaHost: true },
    createdAt: 1,
    updatedAt: 1
  }
}

const KNOWN_ENVS: Record<string, RuntimeEnvironment> = {
  [HOST_ENVIRONMENT_ID]: makeEnv(HOST_ENVIRONMENT_ID, 'Local Host'),
  'env-alpine': makeEnv('env-alpine', 'Alpine Dev'),
  'env-rust': makeEnv('env-rust', 'Rust Sandbox')
}

function setDefaultEnv(envId: string | undefined): void {
  mocks.findByKey.mockImplementation((key) =>
    key === DEFAULT_RUNTIME_ENV_SETTING_KEY ? envId : undefined
  )
}

beforeAll(async () => {
  ;({ sessionService } = await import('../sessionService'))
})

beforeEach(() => {
  resetFakeHost()
  mocks.daoInsert.mockReset()
  mocks.daoPick.mockReset()
  mocks.daoFindById.mockReset()
  mocks.findByKey.mockReset()
  mocks.runtimeEnvGet.mockReset()
  mocks.aclInitialize.mockReset()
  mocks.runtimeEnvGet.mockImplementation((id) => KNOWN_ENVS[id])
  setDefaultEnv(undefined)
})

describe('SessionService.create 运行环境绑定', () => {
  it('ENV-S01 显式指定存在的 unikernel ID（覆盖本机默认）→ 写入 env-alpine', () => {
    setDefaultEnv(HOST_ENVIRONMENT_ID)

    const session = sessionService.create({ projectId: 'p1', runtimeEnvId: 'env-alpine' })
    expect(session.settings.runtimeEnvId).toBe('env-alpine')
  })

  it('ENV-S02 显式指定存在的 unikernel ID（覆盖另一 unikernel 默认）→ 写入显式 ID', () => {
    setDefaultEnv('env-rust')

    const session = sessionService.create({ projectId: 'p1', runtimeEnvId: 'env-alpine' })
    expect(session.settings.runtimeEnvId).toBe('env-alpine')
  })

  it('ENV-S03 显式指定 host（覆盖 unikernel 默认）→ runtimeEnvId 为 undefined 且不写入键', () => {
    setDefaultEnv('env-alpine')

    const session = sessionService.create({ projectId: 'p1', runtimeEnvId: HOST_ENVIRONMENT_ID })
    expect(session.settings.runtimeEnvId).toBeUndefined()
    expect('runtimeEnvId' in session.settings).toBe(false)
  })

  it('ENV-S04 省略 runtimeEnvId 时沿用全局默认（存在的 unikernel 写入；host 或未设不写入）', () => {
    setDefaultEnv('env-alpine')
    const sUk = sessionService.create({ projectId: 'p1' })
    expect(sUk.settings.runtimeEnvId).toBe('env-alpine')

    setDefaultEnv(HOST_ENVIRONMENT_ID)
    const sHost = sessionService.create({ projectId: 'p1' })
    expect(sHost.settings.runtimeEnvId).toBeUndefined()
    expect('runtimeEnvId' in sHost.settings).toBe(false)

    setDefaultEnv(undefined)
    const sUnset = sessionService.create({ projectId: 'p1' })
    expect(sUnset.settings.runtimeEnvId).toBeUndefined()
    expect('runtimeEnvId' in sUnset.settings).toBe(false)
  })

  it('ENV-S05 显式传入不存在的 ID → 不抛错，安全降级为本机（不回落全局默认）', () => {
    setDefaultEnv('env-alpine')

    const session = sessionService.create({ projectId: 'p1', runtimeEnvId: 'env-nonexistent' })
    expect(session.settings.runtimeEnvId).toBeUndefined()
    expect('runtimeEnvId' in session.settings).toBe(false)
  })

  it.each(['', '   ', '\t\n'])(
    'ENV-S06 显式传入空串或纯空白（%j）→ 安全降级为本机（不回落全局默认）',
    (blank) => {
      setDefaultEnv('env-alpine')

      const session = sessionService.create({ projectId: 'p1', runtimeEnvId: blank })
      expect(session.settings.runtimeEnvId).toBeUndefined()
      expect('runtimeEnvId' in session.settings).toBe(false)
    }
  )

  it('ENV-S07 全局默认指向已删除环境且未传显式 ID → 安全降级为本机', () => {
    setDefaultEnv('env-deleted')

    const session = sessionService.create({ projectId: 'p1' })
    expect(session.settings.runtimeEnvId).toBeUndefined()
    expect('runtimeEnvId' in session.settings).toBe(false)
  })

  it('ENV-S08 普通笔记本会话（未显式传 runtimeEnvId）不继承全局默认 unikernel，保持本机', () => {
    setDefaultEnv('env-alpine')

    const session = sessionService.create({
      notebookPath: '/tmp/note.md'
    })
    expect(session.settings.notebookPath).toBe('/tmp/note.md')
    expect(session.settings.runtimeEnvId).toBeUndefined()
    expect('runtimeEnvId' in session.settings).toBe(false)
  })

  it('SN-06 【回归 DEF-2】非默认环境技能笔记显式传 runtimeEnvId 予以保留；普通笔记本未传则仍保持 undefined', () => {
    setDefaultEnv('env-alpine')

    const skillNote = sessionService.create({
      projectId: '__skills:env-alpine:default__',
      notebookPath: 'deploy/SKILL.md',
      runtimeEnvId: 'env-alpine'
    })
    expect(skillNote.settings.runtimeEnvId).toBe('env-alpine')

    const plainNote = sessionService.create({
      projectId: 'p1',
      notebookPath: '/tmp/plain.md'
    })
    expect(plainNote.settings.runtimeEnvId).toBeUndefined()
    expect('runtimeEnvId' in plainNote.settings).toBe(false)
  })

  it('ENV-S09 Chrome 标签页会话（chromeTab）即使显式传 unikernel ID 也固定本机', () => {
    setDefaultEnv('env-alpine')

    const session = sessionService.create({
      chromeTab: { installId: 'inst-1', runId: 'run-1', tabId: 42 },
      runtimeEnvId: 'env-alpine'
    })
    expect(session.settings.chromeTab).toEqual({ installId: 'inst-1', runId: 'run-1', tabId: 42 })
    expect(session.settings.runtimeEnvId).toBeUndefined()
    expect('runtimeEnvId' in session.settings).toBe(false)
  })

  it('ENV-S10 带首尾空白的合法显式 ID → trim 后写入 env-alpine', () => {
    setDefaultEnv(HOST_ENVIRONMENT_ID)

    const session = sessionService.create({ projectId: 'p1', runtimeEnvId: '  env-alpine  ' })
    expect(session.settings.runtimeEnvId).toBe('env-alpine')
  })

  describe('ENV-S11 子会话继承父会话运行环境', () => {
    it('父会话在本机且全局默认是 unikernel → 子会话仍继承本机', () => {
      setDefaultEnv('env-alpine')
      mocks.daoPick.mockImplementation((id) =>
        id === 'parent-host' ? { projectId: 'p1', settings: {} } : undefined
      )

      const child = sessionService.create({ parentId: 'parent-host' })
      expect(child.settings.runtimeEnvId).toBeUndefined()
      expect('runtimeEnvId' in child.settings).toBe(false)
    })

    it('父会话绑定 unikernel → 子会话继承该 unikernel（覆盖不同的全局默认）', () => {
      setDefaultEnv('env-alpine')
      mocks.daoPick.mockImplementation((id) =>
        id === 'parent-rust'
          ? { projectId: 'p1', settings: { runtimeEnvId: 'env-rust' } }
          : undefined
      )

      const child = sessionService.create({ parentId: 'parent-rust' })
      expect(child.settings.runtimeEnvId).toBe('env-rust')
    })

    it('父会话绑定的环境已被删 → 子会话降级为本机（不回落全局默认）', () => {
      setDefaultEnv('env-alpine')
      mocks.daoPick.mockImplementation((id) =>
        id === 'parent-deleted'
          ? { projectId: 'p1', settings: { runtimeEnvId: 'env-deleted' } }
          : undefined
      )

      const child = sessionService.create({ parentId: 'parent-deleted' })
      expect(child.settings.runtimeEnvId).toBeUndefined()
      expect('runtimeEnvId' in child.settings).toBe(false)
    })
  })
})

describe('SessionService.insertForkRow 运行环境复制', () => {
  it('ENV-S12 insertForkRow 复制源会话的 runtimeEnvId；源会话无绑定时不写入', () => {
    const baseSource: Session = {
      id: 'src-1',
      title: 'Origin',
      projectId: 'p1',
      parentId: null,
      storageKind: 'durable-sqlite-1',
      settings: { runtimeEnvId: 'env-alpine' },
      createdAt: 1,
      updatedAt: 1,
      lastActiveAt: 1
    }

    const forkedUk = sessionService.insertForkRow(baseSource, 'fork-1')
    expect(forkedUk.settings.runtimeEnvId).toBe('env-alpine')

    const forkedHost = sessionService.insertForkRow(
      { ...baseSource, id: 'src-2', settings: {} },
      'fork-2'
    )
    expect(forkedHost.settings.runtimeEnvId).toBeUndefined()
    expect('runtimeEnvId' in forkedHost.settings).toBe(false)
  })
})

describe('SessionService.updateRuntimeEnv 切回宿主机', () => {
  it('ENV-S13 从已失效的 unikernel 环境切回 host 时显式写入 runtimeEnvId: "host"（不被 json_set 跳过）', async () => {
    mocks.daoUpdateSettings.mockClear()
    mocks.runtimeEnvGet.mockReturnValue(undefined)
    mocks.daoPick.mockImplementation((id: string) => {
      if (id === 'sess-missing-env') {
        return {
          id,
          storageKind: 'durable-sqlite-1',
          settings: { runtimeEnvId: 'uk-deleted', runState: 'idle' }
        }
      }
      return undefined
    })

    const ok = await sessionService.updateRuntimeEnv('sess-missing-env', HOST_ENVIRONMENT_ID)
    expect(ok).toBe(true)
    expect(mocks.daoUpdateSettings).toHaveBeenCalledWith(
      'sess-missing-env',
      expect.objectContaining({
        runtimeEnvId: HOST_ENVIRONMENT_ID,
        runtimeEnvSwitchedAt: expect.any(Number)
      })
    )
  })
})
