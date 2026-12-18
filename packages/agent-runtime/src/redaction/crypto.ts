/**
 * Redaction 的宿主无关密码学适配：同一把 32 字节主密钥派生 HMAC 占位符签名与 AES-256-GCM
 * 对照表 vault。密钥如何生成、由 Keychain / safeStorage 如何保护仍是宿主职责；这里不涉及
 * Node crypto、Web Crypto 或文件系统，接口保持 RedactionHost 所需的同步形状。
 *
 * 密文格式与桌面 v1 兼容：`$SHUVIX_ENC$v1$<iv hex>:<tag hex>:<ciphertext hex>`，真值前带 `v:`，
 * 防止把一段碰巧已经是 ShuviX 密文的原文反复加解密。
 */
import { gcm } from '@noble/ciphers/aes'
import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha2'
import type { RedactionHost } from '../durable/sessionRedaction'

const KEY_LENGTH = 32
const IV_LENGTH = 12
const AUTH_TAG_LENGTH = 16
const PREFIX_V1 = '$SHUVIX_ENC$v1$'
const VALUE_TAG = 'v:'
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export interface RedactionCryptoOptions {
  /** 宿主从安全存储取出的 32 字节主密钥 */
  key: Uint8Array
  /** 测试或宿主可注入的随机源；缺省使用 globalThis.crypto.getRandomValues */
  randomBytes?: (length: number) => Uint8Array
}

function defaultRandomBytes(length: number): Uint8Array {
  const crypto = globalThis.crypto
  if (!crypto?.getRandomValues) throw new Error('A secure random source is not available')
  const out = new Uint8Array(length)
  crypto.getRandomValues(out)
  return out
}

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

function fromHex(hex: string, expectedBytes?: number): Uint8Array {
  if (!/^[0-9a-f]*$/i.test(hex) || hex.length % 2 !== 0) throw new Error('Invalid ciphertext')
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  if (expectedBytes !== undefined && out.length !== expectedBytes)
    throw new Error('Invalid ciphertext')
  return out
}

/** 构造两端共用的 RedactionHost；每次调用密封使用新的 96-bit IV。 */
export function createRedactionCrypto(options: RedactionCryptoOptions): RedactionHost {
  const key = Uint8Array.from(options.key)
  if (key.length !== KEY_LENGTH) throw new Error('The redaction key must contain 32 bytes')
  const randomBytes = options.randomBytes ?? defaultRandomBytes

  return {
    signer: {
      sign: (data) => hmac(sha256, key, encoder.encode(data))
    },
    vault: {
      seal: (value) => {
        const iv = randomBytes(IV_LENGTH)
        if (iv.length !== IV_LENGTH) throw new Error('The random source returned an invalid IV')
        const encrypted = gcm(key, iv).encrypt(encoder.encode(VALUE_TAG + value))
        const ciphertext = encrypted.subarray(0, encrypted.length - AUTH_TAG_LENGTH)
        const authTag = encrypted.subarray(encrypted.length - AUTH_TAG_LENGTH)
        return `${PREFIX_V1}${toHex(iv)}:${toHex(authTag)}:${toHex(ciphertext)}`
      },
      open: (sealed) => {
        if (!sealed.startsWith(PREFIX_V1)) throw new Error('not a redaction table value')
        const parts = sealed.slice(PREFIX_V1.length).split(':')
        if (parts.length !== 3) throw new Error('Invalid ciphertext')
        const iv = fromHex(parts[0], IV_LENGTH)
        const authTag = fromHex(parts[1], AUTH_TAG_LENGTH)
        const ciphertext = fromHex(parts[2])
        const encrypted = new Uint8Array(ciphertext.length + AUTH_TAG_LENGTH)
        encrypted.set(ciphertext)
        encrypted.set(authTag, ciphertext.length)
        const plain = decoder.decode(gcm(key, iv).decrypt(encrypted))
        if (!plain.startsWith(VALUE_TAG)) throw new Error('not a redaction table value')
        return plain.slice(VALUE_TAG.length)
      }
    }
  }
}
