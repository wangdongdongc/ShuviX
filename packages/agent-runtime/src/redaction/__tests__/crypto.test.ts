/**
 * Redaction 密码学契约：共享实现必须与 Node desktop v1 字节级兼容，而不只是 self-roundtrip。
 * Node crypto 在这里是独立 oracle；桌面产品代码不参与计算，避免用同一实现证明它自己。
 */
import { createCipheriv, createDecipheriv, createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createRedactionCrypto } from '../crypto'

const PREFIX = '$SHUVIX_ENC$v1$'
const VALUE_TAG = 'v:'
const KEY = Uint8Array.from({ length: 32 }, (_, index) => index)
const IV = Uint8Array.from({ length: 12 }, (_, index) => 0xa0 + index)

function nodeSeal(value: string, key: Uint8Array = KEY, iv: Uint8Array = IV): string {
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return `${PREFIX}${Buffer.from(iv).toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`
}

function nodeOpen(sealed: string, key: Uint8Array = KEY): string {
  expect(sealed.startsWith(PREFIX)).toBe(true)
  const parts = sealed.slice(PREFIX.length).split(':')
  expect(parts).toHaveLength(3)
  const [ivHex, tagHex, ciphertextHex] = parts
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'), {
    authTagLength: 16
  })
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'))
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextHex, 'hex')),
    decipher.final()
  ]).toString('utf8')
}

function cryptoWithFixedIv(key: Uint8Array = KEY): ReturnType<typeof createRedactionCrypto> {
  return createRedactionCrypto({ key, randomBytes: () => Uint8Array.from(IV) })
}

describe('createRedactionCrypto · desktop v1 oracle', () => {
  it('固定 key/IV 下密封结果与 Node AES-256-GCM 逐字节相同，且 Node 可以解开', () => {
    const host = cryptoWithFixedIv()
    const sealed = host.vault.seal('byte-for-byte')

    expect(sealed).toBe(nodeSeal(`${VALUE_TAG}byte-for-byte`))
    expect(nodeOpen(sealed)).toBe(`${VALUE_TAG}byte-for-byte`)
  })

  it.each([
    ['ASCII', 'plain-value'],
    ['Unicode', '秘密 🔐 — Ελληνικά — 日本語'],
    ['NUL', 'before\0after'],
    ['空串', ''],
    ['形似密文', '$SHUVIX_ENC$v1$00010203:not-real:ciphertext'],
    ['占位符形文本', '{{REDACTED_SECRET_aaaaaaaa}}']
  ])('双向解密边界值：%s', (_label, value) => {
    const host = cryptoWithFixedIv()

    const fromShared = host.vault.seal(value)
    expect(nodeOpen(fromShared)).toBe(`${VALUE_TAG}${value}`)
    expect(host.vault.open(fromShared)).toBe(value)

    const fromNode = nodeSeal(`${VALUE_TAG}${value}`)
    expect(host.vault.open(fromNode)).toBe(value)
  })

  it('HMAC-SHA256 与 Node crypto 一致，包括 UTF-8 与 NUL', () => {
    const host = cryptoWithFixedIv()
    for (const data of ['placeholder:API_KEY:value', '秘密\0🔐']) {
      expect(Buffer.from(host.signer.sign(data)).toString('hex')).toBe(
        createHmac('sha256', KEY).update(data, 'utf8').digest('hex')
      )
    }
  })

  it('key 是构造时快照；缺省随机源可生成 Node 能解开的随机 IV 密文', () => {
    const key = Uint8Array.from(KEY)
    const host = createRedactionCrypto({ key })
    key.fill(0xff)

    const sealed = host.vault.seal('snapshot')
    expect(nodeOpen(sealed, KEY)).toBe(`${VALUE_TAG}snapshot`)
    expect(host.vault.open(sealed)).toBe('snapshot')
    expect(sealed.slice(PREFIX.length)).toMatch(/^[0-9a-f]{24}:/)
  })
})

describe('createRedactionCrypto · 同步失败边界', () => {
  it.each([0, 16, 31, 33])('拒绝 %d 字节主密钥', (length) => {
    expect(() => createRedactionCrypto({ key: new Uint8Array(length) })).toThrow(
      'The redaction key must contain 32 bytes'
    )
  })

  it.each([0, 11, 13, 16])('随机源返回 %d 字节时密封同步失败', (length) => {
    const host = createRedactionCrypto({ key: KEY, randomBytes: () => new Uint8Array(length) })
    expect(() => host.vault.seal('value')).toThrow('The random source returned an invalid IV')
  })

  it('错误 key 无法打开有效密文', () => {
    const sealed = cryptoWithFixedIv().vault.seal('classified')
    const wrongKey = Uint8Array.from(KEY, (byte) => byte ^ 0xff)
    expect(() => cryptoWithFixedIv(wrongKey).vault.open(sealed)).toThrow()
  })

  it.each([
    ['非 ShuviX 密文', 'plain-text'],
    ['段数不足', `${PREFIX}00:11`],
    ['段数过多', `${PREFIX}${Buffer.from(IV).toString('hex')}:00:11:22`],
    ['非法 hex', `${PREFIX}gg:00:11`],
    ['奇数 hex', `${PREFIX}0:00:11`],
    ['IV 过短', `${PREFIX}00:00:11`],
    ['IV 过长', `${PREFIX}${Buffer.from(new Uint8Array(13)).toString('hex')}:00:11`],
    ['auth tag 长度错误', `${PREFIX}${Buffer.from(IV).toString('hex')}:00:11`]
  ])('坏密文同步失败：%s', (_label, sealed) => {
    expect(() => cryptoWithFixedIv().vault.open(sealed)).toThrow()
  })

  it.each(['ciphertext', 'authTag'])('有效格式但 %s 被篡改时认证失败', (part) => {
    const sealed = cryptoWithFixedIv().vault.seal('tamper-me')
    const [iv, tag, ciphertext] = sealed.slice(PREFIX.length).split(':')
    const flip = (hex: string): string => `${hex.slice(0, -1)}${hex.endsWith('0') ? '1' : '0'}`
    const damaged =
      part === 'authTag'
        ? `${PREFIX}${iv}:${flip(tag)}:${ciphertext}`
        : `${PREFIX}${iv}:${tag}:${flip(ciphertext)}`

    expect(() => cryptoWithFixedIv().vault.open(damaged)).toThrow()
  })

  it('有效 AES-GCM 载荷缺少 v: 真值标记时仍拒绝，不把它当作对照表值', () => {
    const sealedWithoutTag = nodeSeal('not-tagged')
    expect(() => cryptoWithFixedIv().vault.open(sealedWithoutTag)).toThrow(
      'not a redaction table value'
    )
  })
})
