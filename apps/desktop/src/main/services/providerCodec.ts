import type { ProviderSecretCodec } from '@shuvix/app-storage'
import { decrypt, encrypt } from '../utils/crypto'

/** Desktop v1/v2 `$SHUVIX_ENC$` encryption/decryption; empty stays empty. */
export const desktopProviderSecretCodec: ProviderSecretCodec = {
  encrypt: (plaintext) => encrypt(plaintext),
  decrypt: (ciphertext) => {
    const plain = decrypt(ciphertext)
    return plain || undefined
  }
}
