/**
 * SEP Secure Channel v1 (`SXSC\x01`):
 * 1-RTT mutual-authenticated key exchange (P-256 ECDH + 32-byte PSK + HKDF-SHA256)
 * followed by an AES-256-GCM record layer with strict monotonic 64-bit sequence nonces.
 *
 * Host-agnostic (zero `node:*` imports): runs identically in Desktop Electron (Node)
 * and iOS WKWebView over any `ByteDuplex` transport (stdio, TCP, vsock, Docker, etc.).
 */
import { gcm } from '@noble/ciphers/aes'
import { hkdf } from '@noble/hashes/hkdf'
import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha2'
import type { ByteDuplex } from './transport'

export const SEPC_MAGIC = new Uint8Array([0x53, 0x58, 0x53, 0x43, 0x01]) // "SXSC\x01"
export const SEPC_PSK_LEN = 32
export const SEPC_PUBKEY_LEN = 65 // Uncompressed SEC1 P-256 point
export const SEPC_NONCE_LEN = 16
export const SEPC_MAC_LEN = 32
export const SEPC_HANDSHAKE_MSG_LEN = 5 + SEPC_PUBKEY_LEN + SEPC_NONCE_LEN + SEPC_MAC_LEN // 118

export const SEPC_RECORD_HEADER_LEN = 5 // [1B type] [4B u32_be ct_len]
export const SEPC_TAG_LEN = 16
export const SEPC_MAX_RECORD_PLAINTEXT = 65_536
export const SEPC_MAX_RECORD_CIPHERTEXT = SEPC_MAX_RECORD_PLAINTEXT + SEPC_TAG_LEN

export const SEPC_RECORD_TYPE_DATA = 0x01
export const SEPC_RECORD_TYPE_CLOSE = 0x02

const MAX_SEQ = 0xffff_ffff_ffff_fffen
const utf8 = new TextEncoder()
const LABEL_INIT = utf8.encode('SXSC-V1-INIT')
const LABEL_RESP = utf8.encode('SXSC-V1-RESP')
const LABEL_TRANSCRIPT = utf8.encode('SXSC-V1-TRANSCRIPT')
const LABEL_C2S_KEY = utf8.encode('SXSC-V1-C2S-KEY')
const LABEL_S2C_KEY = utf8.encode('SXSC-V1-S2C-KEY')

export interface EncryptedDuplexOptions {
  /** Handshake timeout in ms. Default: 10_000. */
  handshakeTimeoutMs?: number
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const p of parts) total += p.byteLength
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  let diff = 0
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i]
  }
  return diff === 0
}

function buildNonce(seq: bigint): Uint8Array {
  const n = new Uint8Array(12)
  const view = new DataView(n.buffer, n.byteOffset, n.byteLength)
  view.setBigUint64(4, seq, false)
  return n
}

function buildAad(recType: number, ctLen: number, seq: bigint): Uint8Array {
  const aad = new Uint8Array(13)
  const view = new DataView(aad.buffer, aad.byteOffset, aad.byteLength)
  aad[0] = recType
  view.setUint32(1, ctLen, false)
  view.setBigUint64(5, seq, false)
  return aad
}

export function generateExecdPskHex(): string {
  const bytes = new Uint8Array(SEPC_PSK_LEN)
  globalThis.crypto.getRandomValues(bytes)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  bytes.fill(0)
  return hex
}

export function parsePskBytes(psk: string | Uint8Array): Uint8Array {
  if (psk instanceof Uint8Array) {
    if (psk.byteLength !== SEPC_PSK_LEN) {
      throw new Error(`PSK must be ${SEPC_PSK_LEN} bytes, got ${psk.byteLength}`)
    }
    return new Uint8Array(psk)
  }
  const trimmed = psk.trim()
  if (trimmed.length !== SEPC_PSK_LEN * 2 || !/^[0-9a-fA-F]+$/.test(trimmed)) {
    throw new Error(`PSK must be ${SEPC_PSK_LEN * 2} hex characters (32 bytes)`)
  }
  const out = new Uint8Array(SEPC_PSK_LEN)
  for (let i = 0; i < SEPC_PSK_LEN; i++) {
    out[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function deriveKeys(
  dhShared: Uint8Array,
  psk: Uint8Array,
  eCPub: Uint8Array,
  nonceC: Uint8Array,
  eSPub: Uint8Array,
  nonceS: Uint8Array
): { c2s: Uint8Array; s2c: Uint8Array } {
  const transcript = sha256(concatBytes(LABEL_TRANSCRIPT, eCPub, nonceC, eSPub, nonceS))
  const ikm = concatBytes(dhShared, psk)
  try {
    const c2s = hkdf(sha256, ikm, transcript, LABEL_C2S_KEY, 32)
    const s2c = hkdf(sha256, ikm, transcript, LABEL_S2C_KEY, 32)
    return { c2s, s2c }
  } finally {
    ikm.fill(0)
  }
}

/**
 * Perform the client side of the 1-RTT `SXSC\x01` handshake over `inner`
 * and return an encrypted `ByteDuplex` ready for `new ExecClient(duplex, ...)`.
 */
export async function createEncryptedDuplex(
  inner: ByteDuplex,
  pskInput: string | Uint8Array,
  options: EncryptedDuplexOptions = {}
): Promise<ByteDuplex> {
  const psk = parsePskBytes(pskInput)
  const timeoutMs = options.handshakeTimeoutMs ?? 10_000
  const subtle = globalThis.crypto.subtle

  try {
    const keyPair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits'
    ])
    const eCPub = new Uint8Array(await subtle.exportKey('raw', keyPair.publicKey))
    if (eCPub.byteLength !== SEPC_PUBKEY_LEN) {
      throw new Error(`Unexpected P-256 public key length: ${eCPub.byteLength}`)
    }

    const nonceC = new Uint8Array(SEPC_NONCE_LEN)
    globalThis.crypto.getRandomValues(nonceC)

    const initMac = hmac(sha256, psk, concatBytes(LABEL_INIT, eCPub, nonceC))
    const initMsg = concatBytes(SEPC_MAGIC, eCPub, nonceC, initMac)

    // Collect handshake response bytes AND keep buffering any trailing encrypted record bytes
    // until createRecordDuplex attaches its own listener (prevents async handshake-to-record gap).
    let hsBuf: Uint8Array = new Uint8Array(0)
    let hsDone = false
    const postHsChunks: Uint8Array[] = []
    let postHsClosed = false
    let postHsCloseReason: string | undefined
    let resolveResp!: (respBytes: Uint8Array) => void
    let rejectResp!: (err: Error) => void

    const respPromise = new Promise<Uint8Array>((resolve, reject) => {
      resolveResp = resolve
      rejectResp = reject
    })

    const unsubHsData = inner.onData((chunk) => {
      if (chunk.byteLength === 0) return
      if (hsDone) {
        postHsChunks.push(chunk)
        return
      }
      hsBuf = concatBytes(hsBuf, chunk)
      if (hsBuf.byteLength >= SEPC_HANDSHAKE_MSG_LEN) {
        hsDone = true
        const respBytes = hsBuf.subarray(0, SEPC_HANDSHAKE_MSG_LEN)
        const remainder = hsBuf.subarray(SEPC_HANDSHAKE_MSG_LEN)
        hsBuf = new Uint8Array(0)
        if (remainder.byteLength > 0) postHsChunks.push(remainder)
        resolveResp(respBytes)
      }
    })

    const unsubHsClose = inner.onClose((reason) => {
      postHsClosed = true
      postHsCloseReason = reason
      if (hsDone) return
      hsDone = true
      rejectResp(new Error(`Encrypted channel closed during handshake: ${reason ?? 'EOF'}`))
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (!hsDone) {
          hsDone = true
          reject(new Error(`Encrypted channel handshake timed out after ${timeoutMs}ms`))
        }
      }, timeoutMs)
    })

    try {
      let respBytes: Uint8Array
      try {
        await inner.write(initMsg)
        respBytes = await Promise.race([respPromise, timeoutPromise])
      } finally {
        if (timer) clearTimeout(timer)
      }

      if (!constantTimeEqual(respBytes.subarray(0, 5), SEPC_MAGIC)) {
        throw new Error('Invalid server encrypted channel magic')
      }
      const eSPub = respBytes.subarray(5, 5 + SEPC_PUBKEY_LEN)
      const nonceS = respBytes.subarray(5 + SEPC_PUBKEY_LEN, 5 + SEPC_PUBKEY_LEN + SEPC_NONCE_LEN)
      const serverMac = respBytes.subarray(5 + SEPC_PUBKEY_LEN + SEPC_NONCE_LEN)

      const expectedMac = hmac(sha256, psk, concatBytes(LABEL_RESP, eCPub, nonceC, eSPub, nonceS))
      if (!constantTimeEqual(serverMac, expectedMac)) {
        throw new Error('Encrypted channel server PSK authentication failed')
      }

      const serverPubKey = await subtle.importKey(
        'raw',
        eSPub as Uint8Array<ArrayBuffer>,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      )
      const dhShared = new Uint8Array(
        await subtle.deriveBits({ name: 'ECDH', public: serverPubKey }, keyPair.privateKey, 256)
      )
      let keys: { c2s: Uint8Array; s2c: Uint8Array }
      try {
        keys = deriveKeys(dhShared, psk, eCPub, nonceC, eSPub, nonceS)
      } finally {
        dhShared.fill(0)
      }

      // Attach record listeners BEFORE detaching handshake listeners so zero chunks are ever lost
      const duplex = createRecordDuplex(
        inner,
        keys.c2s,
        keys.s2c,
        postHsChunks.length > 0 ? concatBytes(...postHsChunks) : new Uint8Array(0),
        postHsClosed ? (postHsCloseReason ?? 'Underlying transport closed') : undefined
      )
      unsubHsData()
      unsubHsClose()
      return duplex
    } catch (err) {
      unsubHsData()
      unsubHsClose()
      throw err
    }
  } catch (err) {
    void inner.close()
    throw err
  } finally {
    psk.fill(0)
  }
}

function createRecordDuplex(
  inner: ByteDuplex,
  writeKey: Uint8Array,
  readKey: Uint8Array,
  initialRemainder: Uint8Array,
  initialCloseReason?: string
): ByteDuplex {
  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const closeListeners = new Set<(reason?: string) => void>()
  const earlyPlaintext: Uint8Array[] = []

  let writeSeq = 0n
  let readSeq = 0n
  let recvBuf: Uint8Array = new Uint8Array(0)
  let closed = false
  let closing = false
  let closeReason: string | undefined
  let writeChain: Promise<void> = Promise.resolve()

  const zeroizeKeys = (): void => {
    writeKey.fill(0)
    readKey.fill(0)
  }

  const failAndClose = (reason: string, closeInner = true): void => {
    if (closed) return
    closed = true
    closeReason = reason
    unsubData()
    unsubClose()
    zeroizeKeys()
    recvBuf = new Uint8Array(0)
    earlyPlaintext.length = 0
    for (const fn of closeListeners) {
      try {
        fn(reason)
      } catch {
        // ignore
      }
    }
    closeListeners.clear()
    dataListeners.clear()
    if (closeInner) {
      void inner.close()
    }
  }

  const emitPlaintext = (pt: Uint8Array): void => {
    if (pt.byteLength === 0) return
    if (dataListeners.size === 0) {
      earlyPlaintext.push(pt)
      return
    }
    for (const fn of dataListeners) {
      try {
        fn(pt)
      } catch {
        // ignore
      }
    }
  }

  const processIncoming = (chunk: Uint8Array): void => {
    if (closed || chunk.byteLength === 0) return
    recvBuf = recvBuf.byteLength === 0 ? chunk : concatBytes(recvBuf, chunk)

    while (!closed && recvBuf.byteLength >= SEPC_RECORD_HEADER_LEN) {
      const recType = recvBuf[0]
      const view = new DataView(recvBuf.buffer, recvBuf.byteOffset, recvBuf.byteLength)
      const ctLen = view.getUint32(1, false)

      if (
        (recType !== SEPC_RECORD_TYPE_DATA && recType !== SEPC_RECORD_TYPE_CLOSE) ||
        ctLen < SEPC_TAG_LEN ||
        ctLen > SEPC_MAX_RECORD_CIPHERTEXT
      ) {
        failAndClose(`Invalid encrypted record header: type=${recType} ctLen=${ctLen}`)
        return
      }

      const frameLen = SEPC_RECORD_HEADER_LEN + ctLen
      if (recvBuf.byteLength < frameLen) {
        return
      }

      if (readSeq >= MAX_SEQ) {
        failAndClose('Encrypted channel receive sequence counter exhausted')
        return
      }

      const ct = recvBuf.subarray(SEPC_RECORD_HEADER_LEN, frameLen)
      recvBuf = recvBuf.subarray(frameLen)

      const nonce = buildNonce(readSeq)
      const aad = buildAad(recType, ctLen, readSeq)
      let pt: Uint8Array
      try {
        pt = gcm(readKey, nonce, aad).decrypt(ct)
      } catch {
        failAndClose('AES-256-GCM authentication failed (tampered or corrupted record)')
        return
      }
      readSeq += 1n

      if (recType === SEPC_RECORD_TYPE_CLOSE) {
        failAndClose('Encrypted channel closed by peer', true)
        return
      }
      emitPlaintext(pt)
    }
  }

  const unsubData = inner.onData((chunk) => processIncoming(chunk))
  const unsubClose = inner.onClose((reason) => {
    failAndClose(reason ?? 'Underlying transport closed', false)
  })

  if (initialRemainder.byteLength > 0) {
    processIncoming(initialRemainder)
  }
  if (initialCloseReason !== undefined && !closed) {
    failAndClose(initialCloseReason, false)
  }

  const encryptRecord = (recType: number, plaintext: Uint8Array): Uint8Array => {
    if (closed) {
      throw new Error('Encrypted channel is closed')
    }
    if (writeSeq >= MAX_SEQ) {
      throw new Error('Encrypted channel write sequence counter exhausted')
    }
    const ctLen = plaintext.byteLength + SEPC_TAG_LEN
    const nonce = buildNonce(writeSeq)
    const aad = buildAad(recType, ctLen, writeSeq)
    const ct = gcm(writeKey, nonce, aad).encrypt(plaintext)
    writeSeq += 1n

    const out = new Uint8Array(SEPC_RECORD_HEADER_LEN + ct.byteLength)
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
    out[0] = recType
    view.setUint32(1, ct.byteLength, false)
    out.set(ct, SEPC_RECORD_HEADER_LEN)
    return out
  }

  return {
    write(chunk: Uint8Array): Promise<void> {
      if (closed || closing) {
        return Promise.reject(new Error('Encrypted channel is closed'))
      }
      if (chunk.byteLength === 0) return Promise.resolve()
      const task = writeChain.then(async () => {
        let offset = 0
        while (offset < chunk.byteLength) {
          if (closed || closing) {
            throw new Error('Encrypted channel is closed')
          }
          const end = Math.min(offset + SEPC_MAX_RECORD_PLAINTEXT, chunk.byteLength)
          const record = encryptRecord(SEPC_RECORD_TYPE_DATA, chunk.subarray(offset, end))
          offset = end
          await inner.write(record)
        }
      })
      writeChain = task.catch(() => undefined)
      return task
    },

    onData(listener) {
      if (closed) return () => {}
      dataListeners.add(listener)
      if (earlyPlaintext.length > 0) {
        const buffered = earlyPlaintext.splice(0)
        for (const pt of buffered) {
          try {
            listener(pt)
          } catch {
            // ignore
          }
        }
      }
      return () => {
        dataListeners.delete(listener)
      }
    },

    onClose(listener) {
      if (closed) {
        queueMicrotask(() => listener(closeReason))
        return () => {}
      }
      closeListeners.add(listener)
      return () => {
        closeListeners.delete(listener)
      }
    },

    async close(): Promise<void> {
      if (closed || closing) return
      closing = true
      try {
        await writeChain
        if (!closed) {
          const closeRec = encryptRecord(SEPC_RECORD_TYPE_CLOSE, new Uint8Array(0))
          await inner.write(closeRec)
        }
      } catch {
        // ignore if transport already broken
      } finally {
        failAndClose('Encrypted channel closed by client', true)
      }
    }
  }
}

/**
 * Server side of `SXSC\x01` handshake (for in-memory TS unit tests and future JS servers).
 */
export async function acceptEncryptedDuplex(
  inner: ByteDuplex,
  pskInput: string | Uint8Array,
  options: EncryptedDuplexOptions = {}
): Promise<ByteDuplex> {
  const psk = parsePskBytes(pskInput)
  const timeoutMs = options.handshakeTimeoutMs ?? 10_000
  const subtle = globalThis.crypto.subtle

  try {
    let hsBuf: Uint8Array = new Uint8Array(0)
    let hsDone = false
    const postHsChunks: Uint8Array[] = []
    let postHsClosed = false
    let postHsCloseReason: string | undefined
    let resolveInit!: (initBytes: Uint8Array) => void
    let rejectInit!: (err: Error) => void

    const initPromise = new Promise<Uint8Array>((resolve, reject) => {
      resolveInit = resolve
      rejectInit = reject
    })

    const unsubHsData = inner.onData((chunk) => {
      if (chunk.byteLength === 0) return
      if (hsDone) {
        postHsChunks.push(chunk)
        return
      }
      hsBuf = concatBytes(hsBuf, chunk)
      if (hsBuf.byteLength >= SEPC_HANDSHAKE_MSG_LEN) {
        hsDone = true
        const initBytes = hsBuf.subarray(0, SEPC_HANDSHAKE_MSG_LEN)
        const remainder = hsBuf.subarray(SEPC_HANDSHAKE_MSG_LEN)
        hsBuf = new Uint8Array(0)
        if (remainder.byteLength > 0) postHsChunks.push(remainder)
        resolveInit(initBytes)
      }
    })

    const unsubHsClose = inner.onClose((reason) => {
      postHsClosed = true
      postHsCloseReason = reason
      if (hsDone) return
      hsDone = true
      rejectInit(new Error(`Encrypted channel closed during server handshake: ${reason ?? 'EOF'}`))
    })

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (!hsDone) {
          hsDone = true
          reject(new Error(`Encrypted channel server handshake timed out after ${timeoutMs}ms`))
        }
      }, timeoutMs)
    })

    try {
      let initBytes: Uint8Array
      try {
        initBytes = await Promise.race([initPromise, timeoutPromise])
      } finally {
        if (timer) clearTimeout(timer)
      }

      if (!constantTimeEqual(initBytes.subarray(0, 5), SEPC_MAGIC)) {
        throw new Error('Invalid client encrypted channel magic')
      }
      const eCPub = initBytes.subarray(5, 5 + SEPC_PUBKEY_LEN)
      const nonceC = initBytes.subarray(5 + SEPC_PUBKEY_LEN, 5 + SEPC_PUBKEY_LEN + SEPC_NONCE_LEN)
      const clientMac = initBytes.subarray(5 + SEPC_PUBKEY_LEN + SEPC_NONCE_LEN)

      const expectedMac = hmac(sha256, psk, concatBytes(LABEL_INIT, eCPub, nonceC))
      if (!constantTimeEqual(clientMac, expectedMac)) {
        throw new Error('Encrypted channel client PSK authentication failed')
      }

      const clientPubKey = await subtle.importKey(
        'raw',
        eCPub as Uint8Array<ArrayBuffer>,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      )
      const keyPair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
        'deriveBits'
      ])
      const eSPub = new Uint8Array(await subtle.exportKey('raw', keyPair.publicKey))
      const nonceS = new Uint8Array(SEPC_NONCE_LEN)
      globalThis.crypto.getRandomValues(nonceS)

      const respMac = hmac(sha256, psk, concatBytes(LABEL_RESP, eCPub, nonceC, eSPub, nonceS))
      const respMsg = concatBytes(SEPC_MAGIC, eSPub, nonceS, respMac)
      await inner.write(respMsg)

      const dhShared = new Uint8Array(
        await subtle.deriveBits({ name: 'ECDH', public: clientPubKey }, keyPair.privateKey, 256)
      )
      let keys: { c2s: Uint8Array; s2c: Uint8Array }
      try {
        keys = deriveKeys(dhShared, psk, eCPub, nonceC, eSPub, nonceS)
      } finally {
        dhShared.fill(0)
      }

      // Server writes with s2c, reads with c2s; attach record listeners BEFORE detaching handshake listeners
      const duplex = createRecordDuplex(
        inner,
        keys.s2c,
        keys.c2s,
        postHsChunks.length > 0 ? concatBytes(...postHsChunks) : new Uint8Array(0),
        postHsClosed ? (postHsCloseReason ?? 'Underlying transport closed') : undefined
      )
      unsubHsData()
      unsubHsClose()
      return duplex
    } catch (err) {
      unsubHsData()
      unsubHsClose()
      throw err
    }
  } catch (err) {
    void inner.close()
    throw err
  } finally {
    psk.fill(0)
  }
}
