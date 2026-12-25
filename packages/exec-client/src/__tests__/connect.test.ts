import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ByteDuplex } from '../transport'
import { connectExecdDuplex } from '../connect'

const mocks = vi.hoisted(() => ({
  createEncryptedDuplex: vi.fn(),
  ExecClient: vi.fn(),
  connect: vi.fn()
}))

vi.mock('../encryptedDuplex', () => ({
  createEncryptedDuplex: mocks.createEncryptedDuplex
}))

vi.mock('../client', () => ({
  ExecClient: mocks.ExecClient
}))

const PSK_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function makeDuplex(): ByteDuplex & { write: ReturnType<typeof vi.fn> } {
  return {
    write: vi.fn(async () => {}),
    onData: () => () => {},
    onClose: () => () => {},
    close: vi.fn()
  }
}

describe('connectExecdDuplex', () => {
  let encrypted: ByteDuplex
  let fakeClient: { connect: ReturnType<typeof vi.fn> }
  let ctorOptions: Array<{ transport: unknown; options: unknown }>

  beforeEach(() => {
    vi.clearAllMocks()
    ctorOptions = []
    encrypted = makeDuplex()
    fakeClient = { connect: mocks.connect }
    mocks.connect.mockReset().mockResolvedValue(undefined)
    mocks.createEncryptedDuplex.mockReset().mockResolvedValue(encrypted)
    mocks.ExecClient.mockReset().mockImplementation(function (
      this: unknown,
      transport: unknown,
      options: unknown
    ) {
      ctorOptions.push({ transport, options })
      return fakeClient
    })
  })

  it.each([
    ['default opts', {}],
    ['sendPskLine: true', { sendPskLine: true }]
  ])(
    'CONN-01 默认与 sendPskLine:true 先写 ${pskHex}\\n 再走加密握手 (%s)',
    async (_label, opts) => {
      const duplex = makeDuplex()
      const result = await connectExecdDuplex(duplex, PSK_HEX, opts)

      expect(duplex.write).toHaveBeenCalledTimes(1)
      expect(new TextDecoder().decode(duplex.write.mock.calls[0]![0] as Uint8Array)).toBe(
        `${PSK_HEX}\n`
      )
      expect(mocks.createEncryptedDuplex).toHaveBeenCalledTimes(1)
      expect(mocks.createEncryptedDuplex).toHaveBeenCalledWith(duplex, PSK_HEX)
      const writeOrder = duplex.write.mock.invocationCallOrder[0]!
      const encryptOrder = mocks.createEncryptedDuplex.mock.invocationCallOrder[0]!
      expect(writeOrder).toBeLessThan(encryptOrder)

      expect(mocks.ExecClient).toHaveBeenCalledTimes(1)
      expect(ctorOptions[0]).toEqual({
        transport: encrypted,
        options: { heartbeatIntervalMs: 15000 }
      })
      expect(mocks.connect).toHaveBeenCalledTimes(1)
      expect(mocks.connect.mock.invocationCallOrder[0]!).toBeGreaterThan(encryptOrder)
      expect(result).toBe(fakeClient)
    }
  )

  it('CONN-01b 显式 heartbeatIntervalMs 透传给 ExecClient', async () => {
    const duplex = makeDuplex()
    await connectExecdDuplex(duplex, PSK_HEX, { heartbeatIntervalMs: 2500 })
    expect(ctorOptions[0]).toEqual({ transport: encrypted, options: { heartbeatIntervalMs: 2500 } })
  })

  it('CONN-02 sendPskLine:false 不写明文 PSK 行，其余握手照常', async () => {
    const duplex = makeDuplex()
    const result = await connectExecdDuplex(duplex, PSK_HEX, {
      sendPskLine: false,
      heartbeatIntervalMs: 5000
    })

    expect(duplex.write).not.toHaveBeenCalled()
    expect(mocks.createEncryptedDuplex).toHaveBeenCalledWith(duplex, PSK_HEX)
    expect(ctorOptions[0]).toEqual({ transport: encrypted, options: { heartbeatIntervalMs: 5000 } })
    expect(mocks.connect).toHaveBeenCalledTimes(1)
    expect(result).toBe(fakeClient)
  })

  it('CONN-03a createEncryptedDuplex reject 原样 reject 且不构造 client', async () => {
    const failure = new Error('handshake failed')
    mocks.createEncryptedDuplex.mockRejectedValueOnce(failure)
    const duplex = makeDuplex()

    await expect(connectExecdDuplex(duplex, PSK_HEX)).rejects.toBe(failure)
    expect(mocks.ExecClient).not.toHaveBeenCalled()
    expect(mocks.connect).not.toHaveBeenCalled()
  })

  it('CONN-03b client.connect() reject 原样 reject 不返回未连接 client', async () => {
    const failure = new Error('sep hello failed')
    mocks.connect.mockRejectedValueOnce(failure)
    const duplex = makeDuplex()

    await expect(connectExecdDuplex(duplex, PSK_HEX, { sendPskLine: false })).rejects.toBe(failure)
    expect(mocks.ExecClient).toHaveBeenCalledTimes(1)
    expect(mocks.connect).toHaveBeenCalledTimes(1)
  })
})
