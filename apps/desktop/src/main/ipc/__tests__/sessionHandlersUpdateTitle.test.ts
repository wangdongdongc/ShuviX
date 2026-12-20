import { beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({
  updateTitle: vi.fn(),
  updateProjectId: vi.fn(),
  create: vi.fn()
}))

vi.mock('electron', () => ({
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn() }
}))
vi.mock('../ipcAdapter', () => ({ windowOf: () => undefined }))
vi.mock('../../services/sessionService', () => ({
  sessionService: fake
}))
vi.mock('../../services/filesWatcherService', () => ({
  closeWatcherIfWorkingDirectory: vi.fn()
}))
vi.mock('../../frontend', () => ({
  chatGateway: {},
  operationContext: {},
  createClientContext: vi.fn()
}))
vi.mock('../../services/pinnedChatService', () => ({
  isPinned: () => false,
  unpin: vi.fn()
}))
vi.mock('../../services/sessionFork', () => ({ forkSession: vi.fn() }))
vi.mock('../../services/acl', () => ({ sessionAcl: {} }))
vi.mock('../../services/sessionMentions', () => ({ listSessionMentions: vi.fn() }))
vi.mock('../../services/unreadService', () => ({ unreadService: {} }))

import { listDefinitions } from '../registry'
import { registerSessionHandlers } from '../sessionHandlers'

registerSessionHandlers()

type Handler = (ctx: unknown, ...args: unknown[]) => unknown
const handlerOf = (channel: string): Handler => {
  const definition = listDefinitions().find(
    (entry) => entry.kind === 'handle' && entry.channel === channel
  )
  if (!definition || definition.kind !== 'handle') throw new Error(`missing handler ${channel}`)
  return definition.fn as Handler
}

beforeEach(() => {
  fake.updateTitle.mockReset()
  fake.updateProjectId.mockReset()
  fake.create.mockReset()
})

describe('session:updateTitle IPC handler result', () => {
  it('缺失 id 返回 {success:false}、存在返回 {success:true}；原样委托 id/title（默认 user 来源）', () => {
    const handler = handlerOf('session:updateTitle')
    fake.updateTitle.mockReturnValueOnce(false)
    expect(handler({}, { id: 'missing', title: 'Nope' })).toEqual({ success: false })
    expect(fake.updateTitle).toHaveBeenLastCalledWith('missing', 'Nope')

    fake.updateTitle.mockReturnValueOnce(true)
    expect(handler({}, { id: 's1', title: 'New Title' })).toEqual({ success: true })
    expect(fake.updateTitle).toHaveBeenLastCalledWith('s1', 'New Title')
  })
})
