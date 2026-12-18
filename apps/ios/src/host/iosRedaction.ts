/**
 * iOS Redaction 宿主适配：原生端只负责从 Keychain 取主密钥，算法与密文格式使用共享
 * `createRedactionCrypto`。Vite 预览使用 localStorage，测试/无浏览器存储环境退为进程内密钥。
 */
import { Capacitor, registerPlugin } from '@capacitor/core'
import { createRedactionCrypto, type RedactionHost } from '@shuvix/agent-runtime'

interface ShuviXRedactionKeyPlugin {
  getRedactionKey(): Promise<{ keyBase64: string }>
}

const ShuviXSystem = registerPlugin<ShuviXRedactionKeyPlugin>('ShuviXSystem')
const WEB_KEY = 'shuvix.ios.redaction-key'
const KEY_LENGTH = 32
let processKey: Uint8Array | undefined

function randomKey(): Uint8Array {
  const key = new Uint8Array(KEY_LENGTH)
  globalThis.crypto.getRandomValues(key)
  return key
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function webStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

async function loadKey(): Promise<Uint8Array> {
  if (Capacitor.isNativePlatform()) {
    const result = await ShuviXSystem.getRedactionKey()
    const key = fromBase64(result.keyBase64)
    if (key.length !== KEY_LENGTH)
      throw new Error('The Keychain redaction key has the wrong length')
    return key
  }

  const storage = webStorage()
  if (storage) {
    const existing = storage.getItem(WEB_KEY)
    if (existing) {
      const key = fromBase64(existing)
      if (key.length === KEY_LENGTH) return key
    }
    const key = randomKey()
    storage.setItem(WEB_KEY, toBase64(key))
    return key
  }

  processKey ??= randomKey()
  return processKey
}

/**
 * Keychain 暂时不可用时使用只活在本进程的新密钥：旧表项会明确变成不可还原，不覆盖原密钥；
 * 显式 secrets 仍按核心契约 fail-closed，自动检测则沿用核心的 fail-open 边界。
 */
export async function createIosRedactionHost(
  onError: (message: string) => void
): Promise<RedactionHost> {
  try {
    return createRedactionCrypto({ key: await loadKey() })
  } catch (error) {
    onError(
      `Cannot load the iOS redaction key; using a temporary key for this run: ${String(error)}`
    )
    return createRedactionCrypto({ key: randomKey() })
  }
}
