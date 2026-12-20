import { gcm } from '@noble/ciphers/aes'

const KEY_LENGTH = 32
const IV_LENGTH = 12
const TAG_LENGTH = 16
const PREFIX = '$SHUVIX_ENC$v1$'
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export interface StringSecretCodec {
  encrypt(plaintext: string): string
  decrypt(ciphertext: string): string
}

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

function fromHex(hex: string, expectedBytes?: number): Uint8Array {
  if (!/^[0-9a-f]*$/i.test(hex) || hex.length % 2 !== 0) throw new Error('Invalid ciphertext')
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  if (expectedBytes !== undefined && out.length !== expectedBytes) {
    throw new Error('Invalid ciphertext')
  }
  return out
}

function randomBytes(length: number): Uint8Array {
  const crypto = globalThis.crypto
  if (!crypto?.getRandomValues) throw new Error('A secure random source is not available')
  const out = new Uint8Array(length)
  crypto.getRandomValues(out)
  return out
}

/**
 * Standard AES-256-GCM string codec shared by hosts that protect a 32-byte key with their OS
 * secure storage (iOS Keychain). Ciphertext matches desktop v1: `$SHUVIX_ENC$v1$iv:tag:data`.
 */
export function createAesGcmStringCodec(
  key: Uint8Array,
  random: (length: number) => Uint8Array = randomBytes
): StringSecretCodec {
  const keyBytes = Uint8Array.from(key)
  if (keyBytes.length !== KEY_LENGTH) throw new Error('Secret encryption key must be 32 bytes')
  return {
    encrypt(plaintext) {
      if (!plaintext) return ''
      if (plaintext.startsWith(PREFIX)) return plaintext
      const iv = random(IV_LENGTH)
      if (iv.length !== IV_LENGTH) throw new Error('Random source returned an invalid IV')
      const encrypted = gcm(keyBytes, iv).encrypt(encoder.encode(plaintext))
      const ciphertext = encrypted.subarray(0, encrypted.length - TAG_LENGTH)
      const tag = encrypted.subarray(encrypted.length - TAG_LENGTH)
      return `${PREFIX}${toHex(iv)}:${toHex(tag)}:${toHex(ciphertext)}`
    },
    decrypt(ciphertext) {
      if (!ciphertext) return ''
      if (!ciphertext.startsWith(PREFIX)) throw new Error('Invalid ciphertext')
      const parts = ciphertext.slice(PREFIX.length).split(':')
      if (parts.length !== 3) throw new Error('Invalid ciphertext')
      const iv = fromHex(parts[0], IV_LENGTH)
      const tag = fromHex(parts[1], TAG_LENGTH)
      const data = fromHex(parts[2])
      const encrypted = new Uint8Array(data.length + TAG_LENGTH)
      encrypted.set(data)
      encrypted.set(tag, data.length)
      return decoder.decode(gcm(keyBytes, iv).decrypt(encrypted))
    }
  }
}
