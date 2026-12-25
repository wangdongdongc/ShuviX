import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HttpCredentialRecord, HttpCredentialSafeRecord } from '@shuvix/app-storage'

type Handler = (ctx: unknown, ...args: unknown[]) => unknown

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  findAll: vi.fn<() => HttpCredentialRecord[]>(),
  findAllSafe: vi.fn<() => HttpCredentialSafeRecord[]>(),
  findById: vi.fn<(id: string) => HttpCredentialRecord | undefined>(),
  insert: vi.fn<(params: unknown) => string>(),
  update: vi.fn<(id: string, fields: Record<string, unknown>) => void>(),
  deleteById: vi.fn<(id: string) => void>(),
  netHttp:
    vi.fn<(req: Record<string, unknown>) => Promise<{ status: number; statusText?: string }>>(),
  getLocalExecClient: vi.fn()
}))

vi.mock('../registry', () => ({
  defineHandler: (channel: string, handler: Handler) => {
    mocks.handlers.set(channel, handler)
  }
}))

vi.mock('../../dao/httpCredentialDao', () => ({
  httpCredentialDao: {
    findAll: mocks.findAll,
    findAllSafe: mocks.findAllSafe,
    findById: mocks.findById,
    insert: mocks.insert,
    update: mocks.update,
    deleteById: mocks.deleteById
  }
}))

vi.mock('../../utils/execd/localExecDriver', () => ({
  getLocalExecClient: mocks.getLocalExecClient
}))

import { registerHttpCredentialHandlers } from '../httpCredentialHandlers'

const invoke = (channel: string, ...args: unknown[]): unknown => {
  const handler = mocks.handlers.get(channel)
  if (!handler) throw new Error(`no handler registered for ${channel}`)
  return handler({ transport: 'ipc' }, ...args)
}

function makeSaved(overrides: Partial<HttpCredentialRecord> = {}): HttpCredentialRecord {
  return {
    id: 'hc-1',
    name: 'corp',
    kind: 'bearer',
    host: 'git.corp',
    pathPrefix: '',
    username: '',
    headerName: '',
    secret: 'saved-token-xyz',
    httpsOnly: true,
    enabled: true,
    description: '',
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

describe('httpCredentialHandlers', () => {
  beforeEach(() => {
    mocks.handlers.clear()
    vi.resetAllMocks()
    mocks.getLocalExecClient.mockResolvedValue({ netHttp: mocks.netHttp })
    registerHttpCredentialHandlers()
  })

  it('IP-01 registers exactly the five httpCredential channels', () => {
    expect([...mocks.handlers.keys()].sort()).toEqual([
      'httpCredential:add',
      'httpCredential:delete',
      'httpCredential:list',
      'httpCredential:testConnection',
      'httpCredential:update'
    ])
  })

  it('IP-02 forwards add params to insert and delete id to deleteById', async () => {
    mocks.insert.mockReturnValue('hc-1')
    const addParams = {
      name: 'corp',
      kind: 'bearer' as const,
      host: 'git.corp',
      secret: 'tok-add'
    }
    expect(await invoke('httpCredential:add', addParams)).toEqual({ id: 'hc-1' })
    expect(mocks.insert).toHaveBeenCalledWith(addParams)

    expect(await invoke('httpCredential:delete', 'hc-1')).toEqual({ success: true })
    expect(mocks.deleteById).toHaveBeenCalledWith('hc-1')
  })

  it('IP-03 list uses findAllSafe only and never calls findAll/findById', async () => {
    const safe: HttpCredentialSafeRecord[] = [
      {
        id: 'hc-1',
        name: 'corp',
        kind: 'bearer',
        host: 'git.corp',
        pathPrefix: '',
        username: '',
        headerName: '',
        hasSecret: true,
        httpsOnly: true,
        enabled: true,
        description: '',
        createdAt: 1,
        updatedAt: 1
      }
    ]
    mocks.findAllSafe.mockReturnValue(safe)
    expect(await invoke('httpCredential:list')).toEqual(safe)
    expect(mocks.findAllSafe).toHaveBeenCalledTimes(1)
    expect(mocks.findAll).not.toHaveBeenCalled()
    expect(mocks.findById).not.toHaveBeenCalled()
  })

  it('IP-04 strips empty/undefined secret from update fields and forwards non-empty secret', async () => {
    expect(
      await invoke('httpCredential:update', {
        id: 'hc-1',
        secret: '',
        description: 'keep-secret',
        enabled: false
      })
    ).toEqual({ success: true })
    expect(mocks.update).toHaveBeenNthCalledWith(1, 'hc-1', {
      description: 'keep-secret',
      enabled: false
    })

    await invoke('httpCredential:update', { id: 'hc-1', secret: undefined, headerName: 'X-Token' })
    expect(mocks.update).toHaveBeenNthCalledWith(2, 'hc-1', { headerName: 'X-Token' })

    await invoke('httpCredential:update', { id: 'hc-1', secret: 'new-secret' })
    expect(mocks.update).toHaveBeenNthCalledWith(3, 'hc-1', { secret: 'new-secret' })
  })

  it('IP-05 testConnection performs GET via netHttp with timeout_ms 15000, uses saved secret on empty form, and redacts secrets', async () => {
    mocks.netHttp.mockResolvedValue({ status: 200, statusText: 'OK' })
    const ok = (await invoke('httpCredential:testConnection', {
      kind: 'bearer',
      host: 'git.corp',
      secret: 'tok'
    })) as Record<string, unknown>
    expect(ok).toMatchObject({ success: true, status: 200 })
    expect(mocks.netHttp).toHaveBeenCalledTimes(1)
    expect(mocks.netHttp.mock.calls[0]?.[0]).toMatchObject({
      url: 'https://git.corp/',
      method: 'GET',
      headers: { authorization: 'Bearer tok' },
      timeout_ms: 15000
    })
    expect(JSON.stringify(ok)).not.toContain('tok')

    mocks.findById.mockReturnValue(makeSaved({ secret: 'saved-token-xyz' }))
    mocks.netHttp.mockClear()
    await invoke('httpCredential:testConnection', {
      id: 'hc-1',
      kind: 'bearer',
      host: 'git.corp',
      secret: ''
    })
    expect(mocks.findById).toHaveBeenCalledWith('hc-1')
    expect(mocks.netHttp.mock.calls[0]?.[0]).toMatchObject({
      headers: { authorization: 'Bearer saved-token-xyz' }
    })

    mocks.netHttp.mockRejectedValueOnce(new Error('request failed with saved-token-xyz'))
    const failed = (await invoke('httpCredential:testConnection', {
      id: 'hc-1',
      kind: 'bearer',
      host: 'git.corp',
      secret: ''
    })) as Record<string, unknown>
    expect(failed.success).toBe(false)
    expect(String(failed.error)).not.toContain('saved-token-xyz')
    expect(String(failed.error)).toContain('***')
  })
})
