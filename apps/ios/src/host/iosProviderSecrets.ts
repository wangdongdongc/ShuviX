import { Capacitor, registerPlugin } from '@capacitor/core'
import { createAesGcmStringCodec } from '@shuvix/agent-runtime'
import { ProviderSecretUnavailableError, type ProviderSecretCodec } from '@shuvix/app-storage'

interface ShuviXProviderSecretsPlugin {
  getProviderSecretsKey(): Promise<{ keyBase64: string }>
}

const ShuviXSystem = registerPlugin<ShuviXProviderSecretsPlugin>('ShuviXSystem')
const KEY_LENGTH = 32

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

/** Native codec: fetch the 32-byte key from the dedicated iOS Keychain item once, lazily. */
export function createNativeProviderSecretCodec(): ProviderSecretCodec {
  let codecPromise: Promise<ReturnType<typeof createAesGcmStringCodec>> | undefined
  const getCodec = (): Promise<ReturnType<typeof createAesGcmStringCodec>> => {
    if (!codecPromise) {
      codecPromise = ShuviXSystem.getProviderSecretsKey()
        .then((result) => {
          const key = fromBase64(result.keyBase64 ?? '')
          if (key.length !== KEY_LENGTH) {
            throw new ProviderSecretUnavailableError(
              'The Keychain provider secret key has an invalid length'
            )
          }
          return createAesGcmStringCodec(key)
        })
        .catch(() => {
          codecPromise = undefined
          throw new ProviderSecretUnavailableError(
            'The Keychain provider secret key is unavailable'
          )
        })
    }
    return codecPromise
  }
  return {
    encrypt: async (plaintext) => (await getCodec()).encrypt(plaintext),
    decrypt: async (ciphertext) => {
      const plain = (await getCodec()).decrypt(ciphertext)
      return plain || undefined
    }
  }
}

/** Preview-only isolated test key; never used by the native host. */
const PREVIEW_KEY = Uint8Array.from({ length: KEY_LENGTH }, (_, index) => (index * 37 + 11) & 0xff)

export function createPreviewProviderSecretCodec(): ProviderSecretCodec {
  const codec = createAesGcmStringCodec(PREVIEW_KEY)
  return {
    encrypt: (plaintext) => (plaintext ? codec.encrypt(plaintext) : ''),
    decrypt: (ciphertext) => {
      if (!ciphertext) return undefined
      try {
        return codec.decrypt(ciphertext) || undefined
      } catch {
        return undefined
      }
    }
  }
}

export function createIosProviderSecretCodec(): ProviderSecretCodec {
  return Capacitor.isNativePlatform()
    ? createNativeProviderSecretCodec()
    : createPreviewProviderSecretCodec()
}
