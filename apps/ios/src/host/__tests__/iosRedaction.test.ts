/**
 * iOS RedactionHost 的密钥宿主边界：Keychain 成功/失败、web 持久化与无 window 的进程内回退。
 * 算法始终是真实共享 createRedactionCrypto；固定 key 的断言使用独立 Node crypto oracle。
 */
import { createCipheriv, createDecipheriv, createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  native: false,
  getRedactionKey: vi.fn()
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.native },
  registerPlugin: () => ({ getRedactionKey: mocks.getRedactionKey })
}))

import { createIosRedactionHost } from '../iosRedaction'

const KEY = Uint8Array.from({ length: 32 }, (_, index) => 0x90 + index)
const IV = Uint8Array.from({ length: 12 }, (_, index) => index + 1)
const PREFIX = '$SHUVIX_ENC$v1$'
const WEB_KEY = 'shuvix.ios.redaction-key'

function nodeSeal(value: string): string {
  const cipher = createCipheriv('aes-256-gcm', KEY, IV, { authTagLength: 16 })
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return `${PREFIX}${Buffer.from(IV).toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`
}

function nodeOpen(sealed: string): string {
  const [iv, tag, ciphertext] = sealed.slice(PREFIX.length).split(':')
  const decipher = createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'hex'), {
    authTagLength: 16
  })
  decipher.setAuthTag(Buffer.from(tag, 'hex'))
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'hex')),
    decipher.final()
  ]).toString('utf8')
}

function signature(host: Awaited<ReturnType<typeof createIosRedactionHost>>): string {
  return Buffer.from(host.signer.sign('fixed-data')).toString('hex')
}

function memoryStorage(initial: Record<string, string> = {}): {
  storage: Storage
  values: Map<string, string>
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
} {
  const values = new Map(Object.entries(initial))
  const storage = {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      values.set(key, value)
    })
  }
  return {
    storage: storage as unknown as Storage,
    values,
    getItem: storage.getItem,
    setItem: storage.setItem
  }
}

beforeEach(() => {
  mocks.native = false
  mocks.getRedactionKey.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createIosRedactionHost · Keychain', () => {
  it('原生成功读取固定 key：HMAC 与 Node 一致，Node/共享实现可双向解密', async () => {
    mocks.native = true
    mocks.getRedactionKey.mockResolvedValue({ keyBase64: Buffer.from(KEY).toString('base64') })
    const onError = vi.fn()

    const host = await createIosRedactionHost(onError)

    expect(onError).not.toHaveBeenCalled()
    expect(mocks.getRedactionKey).toHaveBeenCalledTimes(1)
    expect(signature(host)).toBe(createHmac('sha256', KEY).update('fixed-data').digest('hex'))
    expect(nodeOpen(host.vault.seal('from ios'))).toBe('v:from ios')
    expect(host.vault.open(nodeSeal('v:from desktop'))).toBe('from desktop')
  })

  it.each([
    ['读取抛错', new Error('Keychain locked')],
    ['key 长度错误', null]
  ])(
    'Keychain %s 时回退临时随机 key，不覆盖 Keychain，也不使用 web key',
    async (_label, failure) => {
      mocks.native = true
      if (failure) mocks.getRedactionKey.mockRejectedValue(failure)
      else
        mocks.getRedactionKey.mockResolvedValue({
          keyBase64: Buffer.from([1, 2, 3]).toString('base64')
        })
      const web = memoryStorage()
      vi.stubGlobal('window', { localStorage: web.storage })
      const onError = vi.fn()

      const host = await createIosRedactionHost(onError)

      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError.mock.calls[0][0]).toContain('using a temporary key for this run')
      expect(signature(host)).not.toBe(createHmac('sha256', KEY).update('fixed-data').digest('hex'))
      expect(host.vault.open(host.vault.seal('temporary but real crypto'))).toBe(
        'temporary but real crypto'
      )
      expect(mocks.getRedactionKey).toHaveBeenCalledTimes(1)
      expect(web.getItem).not.toHaveBeenCalled()
      expect(web.setItem).not.toHaveBeenCalled()
    }
  )
})

describe('createIosRedactionHost · web/process fallback', () => {
  it('web storage 首次生成 32 字节 key，重建宿主后复用同一 key', async () => {
    const web = memoryStorage()
    vi.stubGlobal('window', { localStorage: web.storage })
    const onError = vi.fn()

    const first = await createIosRedactionHost(onError)
    const stored = web.values.get(WEB_KEY)
    expect(stored).toBeTruthy()
    const storedKey = Buffer.from(stored!, 'base64')
    expect(storedKey).toHaveLength(32)

    const second = await createIosRedactionHost(onError)

    expect(onError).not.toHaveBeenCalled()
    expect(web.setItem).toHaveBeenCalledTimes(1)
    expect(signature(second)).toBe(signature(first))
    expect(signature(second)).toBe(
      createHmac('sha256', storedKey).update('fixed-data').digest('hex')
    )
  })

  it('web 中残留错误长度 key 时生成并持久化新 key，而不是误用', async () => {
    const web = memoryStorage({ [WEB_KEY]: Buffer.from([1, 2, 3]).toString('base64') })
    vi.stubGlobal('window', { localStorage: web.storage })
    const onError = vi.fn()

    const host = await createIosRedactionHost(onError)

    expect(onError).not.toHaveBeenCalled()
    expect(web.setItem).toHaveBeenCalledTimes(1)
    expect(Buffer.from(web.values.get(WEB_KEY)!, 'base64')).toHaveLength(32)
    expect(host.vault.open(host.vault.seal('replacement key'))).toBe('replacement key')
  })

  it('web storage 读取抛错时走临时 key 并报告，不再次写入坏 storage', async () => {
    const setItem = vi.fn()
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('storage denied')
        },
        setItem
      }
    })
    const onError = vi.fn()

    const host = await createIosRedactionHost(onError)

    expect(onError).toHaveBeenCalledWith(expect.stringContaining('storage denied'))
    expect(setItem).not.toHaveBeenCalled()
    expect(host.vault.open(host.vault.seal('fallback'))).toBe('fallback')
  })

  it('无 window 时使用进程内稳定 key；不访问 Keychain', async () => {
    vi.stubGlobal('window', undefined)
    const onError = vi.fn()

    const first = await createIosRedactionHost(onError)
    const second = await createIosRedactionHost(onError)

    expect(onError).not.toHaveBeenCalled()
    expect(mocks.getRedactionKey).not.toHaveBeenCalled()
    expect(signature(second)).toBe(signature(first))
    const sealed = first.vault.seal('same process')
    expect(second.vault.open(sealed)).toBe('same process')
  })
})
