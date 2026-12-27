/**
 * notificationService —— 知识库管理员会话静默、安静收尾与回归对照（DT-N01..DT-N05）。
 *
 * 使用真实的 `createNotificationCenter`、`sessionService`、`sessionRecords` 与记账假 `Notification`，
 * 直接验证从会话创建/退役到原生通知构造、弹出与撤回的完整路径。
 *
 *   DT-N01  知识库管理员临时会话（ephemeral + knowledgeLibrarian）收到 agent_end(ok/error)、
 *           运行外 error 及 ask / choice / form 询问均不弹通知
 *   DT-N02  管理员临时会话删除退役（wasEphemeral）后迟到的 agent_end / error / askRaised 依然静默
 *   DT-N03  对照回归：普通持久会话后台收到 agent_end(ok/error) / askRaised 正常弹出且 askResolved
 *           正常撤回；Chrome 标签页会话仍静默
 *   DT-N04  setQuietRunEndReader 返回 true 时 agent_end(ok) 静默、agent_end(error) 照常弹失败通知，
 *           且不影响普通会话
 *   DT-N05  防御边界：非 ephemeral 但带 settings.knowledgeLibrarian 的会话记录触发 agent_end(ok/error)
 *           与 askRaised 同样静默（且保持 pickSettings(sid, ['chromeTab']) 契约）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import type { KnowledgeLibrarianBinding } from '@shuvix/chat-protocol/knowledge'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'

const table = vi.hoisted(() => new Map<string, unknown>())

const mocks = vi.hoisted(() => {
  interface FakeNotificationRecord {
    title: unknown
    body: unknown
    show: ReturnType<typeof vi.fn>
    close: ReturnType<typeof vi.fn>
  }
  const instances: FakeNotificationRecord[] = []

  class FakeNotification {
    static isSupported(): boolean {
      return true
    }
    readonly on = vi.fn()
    readonly show = vi.fn()
    readonly close = vi.fn()
    constructor(options: Record<string, unknown>) {
      instances.push({
        title: options.title,
        body: options.body,
        show: this.show,
        close: this.close
      })
    }
  }

  const rows = (): Map<string, Record<string, unknown>> =>
    table as unknown as Map<string, Record<string, unknown>>
  const clone = <T>(v: T): T => structuredClone(v)

  return {
    FakeNotification,
    instances,
    daoInsert: vi.fn((s: Record<string, unknown>) => {
      rows().set(s.id as string, clone(s))
    }),
    daoFindById: vi.fn((id: string) => {
      const r = rows().get(id)
      return r ? clone(r) : undefined
    }),
    daoFindAll: vi.fn(() => [...rows().values()].map((r) => clone(r))),
    daoFindChildren: vi.fn((pid: string) =>
      [...rows().values()].filter((r) => r.parentId === pid).map((r) => clone(r))
    ),
    daoPick: vi.fn((id: string, cols: string[]) => {
      const r = rows().get(id)
      return r ? Object.fromEntries(cols.map((c) => [c, clone(r[c])])) : undefined
    }),
    daoPickSettings: vi.fn((id: string, keys: string[]) => {
      const r = rows().get(id)
      if (!r) return undefined
      const settings = (r.settings ?? {}) as Record<string, unknown>
      return Object.fromEntries(keys.map((k) => [k, k in settings ? clone(settings[k]) : null]))
    }),
    daoDeleteById: vi.fn((id: string) => {
      rows().delete(id)
    })
  }
})

vi.mock('electron', () => ({
  app: { focus: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  Notification: mocks.FakeNotification
}))
vi.mock('../pinnedChatService', () => ({ focusFloating: vi.fn(), isPinned: vi.fn(() => false) }))
vi.mock('../../dao/sessionDao', () => ({
  sessionDao: {
    insert: mocks.daoInsert,
    findById: mocks.daoFindById,
    findAll: mocks.daoFindAll,
    findByProjectId: vi.fn(() => []),
    findChildren: mocks.daoFindChildren,
    findByProjectAndNotebookPath: vi.fn(),
    pick: mocks.daoPick,
    pickSettings: mocks.daoPickSettings,
    updateSettings: vi.fn(),
    updateTitle: vi.fn(),
    updateProjectId: vi.fn(),
    deleteById: mocks.daoDeleteById,
    existsWithTempDirOwner: vi.fn(() => false),
    touch: vi.fn(),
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
vi.mock('../../dao/settingsDao', () => ({ settingsDao: { findByKey: vi.fn(() => undefined) } }))
vi.mock('../messageService', () => ({ messageService: { clear: vi.fn() } }))
vi.mock('../sessionStorage', () => ({
  isDurableSession: () => true,
  readSessionRunConfig: vi.fn(async () => ({})),
  recordSessionModel: vi.fn()
}))
vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../utils/paths', () => ({
  getTempWorkspace: (sid: string) => `/nonexistent/shuvix-unit/tmp/${sid}`,
  getToolResultsBase: () => '/nonexistent/shuvix-unit/tool-results',
  getSessionArtifactsDir: (sid: string) => `/nonexistent/shuvix-unit/artifacts/${sid}`,
  tempWorkspaceOwnerOf: () => undefined,
  isSafeSessionId: (id: string) =>
    !!id && !/[/\\]/.test(id) && id !== '.' && id !== '..' && !id.includes('..')
}))
vi.mock('../mcpService', () => ({ mcpService: { closeSession: vi.fn(async () => {}) } }))
vi.mock('../toolAggregator', () => ({
  filterAvailableTools: vi.fn((tools: string[]) => tools)
}))
vi.mock('../acl', () => ({ sessionAcl: { initialize: vi.fn(), deleteSession: vi.fn() } }))
vi.mock('../agentService', () => ({
  agentService: { getProfile: vi.fn(), isSessionProfile: vi.fn() }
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

type SessionServiceModule = typeof import('../sessionService')
type SessionRecordsModule = typeof import('../sessionRecords')
type NotificationModule = typeof import('../notificationService')

let sessionService: SessionServiceModule['sessionService']
let sessionRecords: SessionRecordsModule['sessionRecords']
let notifications: NotificationModule

const LIBRARIAN_BINDING: KnowledgeLibrarianBinding = {
  bundle: 'kb-notes',
  baseAlias: 'notes',
  label: 'Notes',
  folderDescriptions: true
}

function makeAsk(id: string): InputRequest {
  return { id, kind: 'ask', toolName: 'edit', command: 'edit file.md', createdAt: 1 }
}

function makeChoice(id: string): InputRequest {
  return {
    id,
    kind: 'choice',
    toolName: 'ask',
    question: 'Choose a folder',
    options: [{ label: 'A', description: 'Folder A' }],
    createdAt: 2
  }
}

function makeForm(id: string): InputRequest {
  return {
    id,
    kind: 'form',
    toolName: 'ask',
    question: 'Provide metadata',
    fields: [{ key: 'tag', label: 'Tag', type: 'text' }],
    createdAt: 3
  }
}

function endEvent(sessionId: string, reason: 'ok' | 'error'): ChatEvent {
  return { type: 'agent_end', sessionId, reason }
}

function errorEvent(sessionId: string, error = 'network timeout'): ChatEvent {
  return { type: 'error', sessionId, error }
}

beforeEach(async () => {
  table.clear()
  mocks.instances.length = 0
  mocks.daoInsert.mockClear()
  mocks.daoFindById.mockClear()
  mocks.daoPickSettings.mockClear()

  vi.resetModules()
  ;({ sessionRecords } = await import('../sessionRecords'))
  sessionRecords.clearEphemeralForTests()
  ;({ sessionService } = await import('../sessionService'))
  notifications = await import('../notificationService')
  notifications.initNotificationService({ getMainWindow: () => null, ensureMainWindow: () => {} })
})

describe('知识库管理员静默、安静收尾与回归对照（DT-N01..DT-N05）', () => {
  it('DT-N01：知识库管理员临时会话收到 agent_end(ok/error)、运行外 error 与 ask/choice/form 均不弹通知', () => {
    const lib = sessionService.create(
      { title: 'Knowledge Librarian' },
      {
        ephemeral: true,
        workingDirectory: '/kb/notes',
        knowledgeLibrarian: LIBRARIAN_BINDING
      }
    )
    expect(sessionRecords.isEphemeral(lib.id)).toBe(true)
    expect(sessionRecords.findById(lib.id)?.settings.knowledgeLibrarian).toEqual(LIBRARIAN_BINDING)

    notifications.notifyOnChatEvent(endEvent(lib.id, 'ok'))
    notifications.notifyOnChatEvent(endEvent(lib.id, 'error'))
    notifications.notifyOnChatEvent(errorEvent(lib.id))
    notifications.notifyAskRaised(lib.id, makeAsk('req-ask'))
    notifications.notifyAskRaised(lib.id, makeChoice('req-choice'))
    notifications.notifyAskRaised(lib.id, makeForm('req-form'))

    expect(mocks.instances).toHaveLength(0)
  })

  it('DT-N02：管理员临时会话删除退役（wasEphemeral）后迟到的 agent_end / error / askRaised 依然静默', async () => {
    const lib = sessionService.create(
      { title: 'Knowledge Librarian' },
      {
        ephemeral: true,
        workingDirectory: '/kb/notes',
        knowledgeLibrarian: LIBRARIAN_BINDING
      }
    )
    await sessionService.delete(lib.id)
    expect(sessionRecords.isEphemeral(lib.id)).toBe(false)
    expect(sessionRecords.wasEphemeral(lib.id)).toBe(true)

    notifications.notifyOnChatEvent(endEvent(lib.id, 'ok'))
    notifications.notifyOnChatEvent(endEvent(lib.id, 'error'))
    notifications.notifyOnChatEvent(errorEvent(lib.id))
    notifications.notifyAskRaised(lib.id, makeAsk('req-late-ask'))
    notifications.notifyAskRaised(lib.id, makeChoice('req-late-choice'))
    notifications.notifyAskRaised(lib.id, makeForm('req-late-form'))

    expect(mocks.instances).toHaveLength(0)
  })

  it('DT-N03：对照回归——普通持久会话后台正常弹通知且 askResolved 撤回；Chrome 标签页会话仍静默', () => {
    const normal = sessionService.create({ title: 'Normal Session' })
    const chromeTab = sessionService.create({ title: 'Chrome Tab' })
    // 写入合法的 chromeTab 设置（模拟 Chrome 扩展侧栏创建的标签页会话）
    const chromeRow = table.get(chromeTab.id) as Record<string, unknown>
    chromeRow.settings = {
      ...(chromeRow.settings as Record<string, unknown>),
      chromeTab: { installId: 'inst-1', runId: 'run-1', tabId: 42 }
    }

    // 普通会话：agent_end(ok) → done，agent_end(error) → failed，askRaised → ask，askResolved → close
    notifications.notifyOnChatEvent(endEvent(normal.id, 'ok'))
    expect(mocks.instances).toHaveLength(1)
    expect(mocks.instances[0].body).toBe('notification.doneBody')
    expect(mocks.instances[0].show).toHaveBeenCalledTimes(1)

    notifications.notifyOnChatEvent(endEvent(normal.id, 'error'))
    expect(mocks.instances).toHaveLength(2)
    expect(mocks.instances[1].body).toBe('notification.failedBody')
    expect(mocks.instances[1].show).toHaveBeenCalledTimes(1)

    const ask = makeAsk('req-normal')
    notifications.notifyAskRaised(normal.id, ask)
    expect(mocks.instances).toHaveLength(3)
    expect(mocks.instances[2].body).toBe('notification.askBody')
    expect(mocks.instances[2].show).toHaveBeenCalledTimes(1)

    notifications.notifyAskResolved(normal.id, ask.id)
    expect(mocks.instances[2].close).toHaveBeenCalledTimes(1)

    // Chrome 标签页会话：全部静默
    notifications.notifyOnChatEvent(endEvent(chromeTab.id, 'ok'))
    notifications.notifyOnChatEvent(endEvent(chromeTab.id, 'error'))
    notifications.notifyOnChatEvent(errorEvent(chromeTab.id))
    notifications.notifyAskRaised(chromeTab.id, makeAsk('req-chrome'))
    expect(mocks.instances).toHaveLength(3)
  })

  it('DT-N04：setQuietRunEndReader 返回 true 时 agent_end(ok) 静默、agent_end(error) 照常弹失败通知，不影响普通会话', () => {
    const quiet = sessionService.create({ title: 'Quiet Session' })
    const normal = sessionService.create({ title: 'Normal Session' })

    notifications.setQuietRunEndReader((sid) => sid === quiet.id)

    notifications.notifyOnChatEvent(endEvent(quiet.id, 'ok'))
    expect(mocks.instances).toHaveLength(0)

    notifications.notifyOnChatEvent(endEvent(quiet.id, 'error'))
    expect(mocks.instances).toHaveLength(1)
    expect(mocks.instances[0].body).toBe('notification.failedBody')
    expect(mocks.instances[0].show).toHaveBeenCalledTimes(1)

    notifications.notifyOnChatEvent(endEvent(normal.id, 'ok'))
    expect(mocks.instances).toHaveLength(2)
    expect(mocks.instances[1].body).toBe('notification.doneBody')
    expect(mocks.instances[1].show).toHaveBeenCalledTimes(1)

    // 取消静默读口后恢复正常
    notifications.setQuietRunEndReader(null)
    notifications.notifyOnChatEvent(endEvent(quiet.id, 'ok'))
    expect(mocks.instances).toHaveLength(3)
    expect(mocks.instances[2].body).toBe('notification.doneBody')
  })

  it('DT-N05：防御边界——非 ephemeral 但带 settings.knowledgeLibrarian 的会话记录同样静默', () => {
    const persistedLib = sessionService.create(
      { title: 'Persisted Librarian' },
      { workingDirectory: '/kb/notes', knowledgeLibrarian: LIBRARIAN_BINDING }
    )
    const normal = sessionService.create({ title: 'Normal Session' })

    expect(sessionRecords.isEphemeral(persistedLib.id)).toBe(false)
    expect(sessionRecords.wasEphemeral(persistedLib.id)).toBe(false)
    expect(sessionRecords.findById(persistedLib.id)?.settings.knowledgeLibrarian).toEqual(
      LIBRARIAN_BINDING
    )

    notifications.notifyOnChatEvent(endEvent(persistedLib.id, 'ok'))
    notifications.notifyOnChatEvent(endEvent(persistedLib.id, 'error'))
    notifications.notifyOnChatEvent(errorEvent(persistedLib.id))
    notifications.notifyAskRaised(persistedLib.id, makeAsk('req-lib-ask'))
    notifications.notifyAskRaised(persistedLib.id, makeChoice('req-lib-choice'))
    notifications.notifyAskRaised(persistedLib.id, makeForm('req-lib-form'))

    expect(mocks.instances).toHaveLength(0)
    // 契约保留：chromeTab 判定依然按 ['chromeTab'] 查一次
    expect(mocks.daoPickSettings).toHaveBeenCalledWith(persistedLib.id, ['chromeTab'])

    // 同场普通会话照常弹通知
    notifications.notifyOnChatEvent(endEvent(normal.id, 'ok'))
    expect(mocks.instances).toHaveLength(1)
    expect(mocks.instances[0].body).toBe('notification.doneBody')
  })
})
