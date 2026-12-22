/**
 * sshCredentialHandlers IPC 单元测试（IPC-01 / IPC-02）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SshCredentialRecord, SshCredentialSafeRecord } from '@shuvix/app-storage'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  findAllSafe: vi.fn<() => SshCredentialSafeRecord[]>(),
  findById: vi.fn<(id: string) => SshCredentialRecord | undefined>(),
  insert: vi.fn<(params: unknown) => string>(),
  update: vi.fn<(id: string, fields: Record<string, unknown>) => void>(),
  deleteById: vi.fn<(id: string) => void>(),
  testSshCredentialConnection: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => {
      mocks.handlers.set(channel, handler)
    }
  }
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

vi.mock('../../dao/sshCredentialDao', () => ({
  sshCredentialDao: {
    findAllSafe: mocks.findAllSafe,
    findById: mocks.findById,
    insert: mocks.insert,
    update: mocks.update,
    deleteById: mocks.deleteById
  }
}))

vi.mock('../../services/sshCredentialTest', () => ({
  testSshCredentialConnection: mocks.testSshCredentialConnection
}))

import { registerSshCredentialHandlers } from '../sshCredentialHandlers'
import { attachIpcAdapter } from '../ipcAdapter'

registerSshCredentialHandlers()
attachIpcAdapter()

const invoke = (channel: string, ...args: unknown[]): unknown => {
  const handler = mocks.handlers.get(channel)
  if (!handler) throw new Error(`no handler registered for ${channel}`)
  return handler({ sender: { id: 1 } }, ...args)
}

beforeEach(() => {
  mocks.findAllSafe.mockReset()
  mocks.findById.mockReset()
  mocks.insert.mockReset()
  mocks.update.mockReset()
  mocks.deleteById.mockReset()
  mocks.testSshCredentialConnection.mockReset()
})

describe('sshCredentialHandlers (IPC-01 & IPC-02)', () => {
  it('IPC-01: update strips empty secrets to preserve stored values and prioritizes clearPassphrase: true', () => {
    expect(
      invoke('sshCredential:update', {
        id: 'ssh-1',
        host: '10.0.0.2',
        privateKey: '',
        passphrase: '',
        password: ''
      })
    ).toEqual({ success: true })

    expect(mocks.update).toHaveBeenCalledTimes(1)
    expect(mocks.update).toHaveBeenCalledWith('ssh-1', { host: '10.0.0.2' })

    // clearPassphrase: true explicitly clears passphrase even if passphrase field is non-empty
    mocks.update.mockClear()
    expect(
      invoke('sshCredential:update', {
        id: 'ssh-1',
        privateKey: '',
        passphrase: 'ignored-when-clear',
        clearPassphrase: true,
        password: ''
      })
    ).toEqual({ success: true })

    expect(mocks.update).toHaveBeenCalledWith('ssh-1', { passphrase: '' })

    // Non-empty secrets are forwarded as-is when clearPassphrase is not set
    mocks.update.mockClear()
    expect(
      invoke('sshCredential:update', {
        id: 'ssh-1',
        privateKey: 'NEW-KEY',
        passphrase: 'NEW-PASS',
        password: 'NEW-PW'
      })
    ).toEqual({ success: true })

    expect(mocks.update).toHaveBeenCalledWith('ssh-1', {
      privateKey: 'NEW-KEY',
      passphrase: 'NEW-PASS',
      password: 'NEW-PW'
    })
  })

  it('IPC-02: forwards list, add, delete, and testConnection contracts', async () => {
    const safeRows: SshCredentialSafeRecord[] = [
      {
        id: 'ssh-1',
        name: 'prod',
        host: '10.0.0.1',
        port: 22,
        username: 'root',
        authType: 'key',
        hasPrivateKey: true,
        hasPassphrase: false,
        hasPassword: false,
        jumpHostId: null,
        description: '',
        createdAt: 1,
        updatedAt: 1
      }
    ]
    mocks.findAllSafe.mockReturnValue(safeRows)
    expect(invoke('sshCredential:list')).toEqual(safeRows)
    expect(mocks.findAllSafe).toHaveBeenCalledTimes(1)

    mocks.insert.mockReturnValue('ssh-new-id')
    const addParams = {
      name: 'staging',
      host: '10.0.0.9',
      port: 2222,
      username: 'ubuntu',
      authType: 'password' as const,
      password: 'secret'
    }
    expect(invoke('sshCredential:add', addParams)).toEqual({ id: 'ssh-new-id' })
    expect(mocks.insert).toHaveBeenCalledWith(addParams)

    expect(invoke('sshCredential:delete', 'ssh-1')).toEqual({ success: true })
    expect(mocks.deleteById).toHaveBeenCalledWith('ssh-1')

    const storedRecord: SshCredentialRecord = {
      id: 'ssh-1',
      name: 'prod',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
      authType: 'key',
      privateKey: 'SAVED-KEY',
      passphrase: '',
      password: '',
      jumpHostId: null,
      description: '',
      createdAt: 1,
      updatedAt: 1
    }
    mocks.findById.mockReturnValue(storedRecord)
    mocks.testSshCredentialConnection.mockImplementation(
      async (params: unknown, lookup: (id: string) => SshCredentialRecord | undefined) => {
        expect(lookup('ssh-1')).toEqual(storedRecord)
        return { success: true, latencyMs: 12, echo: params }
      }
    )

    const testParams = {
      id: 'ssh-1',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
      authType: 'key' as const
    }
    await expect(invoke('sshCredential:testConnection', testParams)).resolves.toMatchObject({
      success: true,
      latencyMs: 12
    })
    expect(mocks.testSshCredentialConnection).toHaveBeenCalledTimes(1)
    expect(mocks.findById).toHaveBeenCalledWith('ssh-1')
  })
})
