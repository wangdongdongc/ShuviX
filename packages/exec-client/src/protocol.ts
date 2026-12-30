/**
 * SEP v1 (ShuviX Execution Protocol) binary wire framing and error types.
 * Pure Web/ES2022 implementation — zero node:* imports (shared by Desktop & iOS).
 */

export const SEP_MAGIC_0 = 0x53 // 'S'
export const SEP_MAGIC_1 = 0x58 // 'X'
export const SEP_PROTOCOL_VERSION = 1
export const SEP_HEADER_AFTER_LEN = 13
export const SEP_DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024
export const SEP_INITIAL_STREAM_CREDIT = 256 * 1024

export const SEP_FLAG_END_STREAM = 0x01
export const SEP_FLAG_HAS_BINARY = 0x02

export const enum SepFrameKind {
  Req = 0x01,
  ResOk = 0x02,
  ResErr = 0x03,
  StreamData = 0x04,
  StreamEnd = 0x05,
  Cancel = 0x06,
  Credit = 0x07,
  Notify = 0x08,
  Ping = 0x09,
  Pong = 0x0a
}

export type SepErrorCode =
  | 'ENOENT'
  | 'EACCES'
  | 'EPERM'
  | 'EISDIR'
  | 'ENOTDIR'
  | 'EEXIST'
  | 'ENOTEMPTY'
  | 'EXDEV'
  | 'EINVAL'
  | 'EFBIG'
  | 'EIO'
  | 'ECONFLICT'
  | 'EEDIT_NOT_FOUND'
  | 'EEDIT_MULTIPLE'
  | 'EEDIT_NOOP'
  | 'REGEX_INVALID'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'AUTH_FAILED'
  | 'TRANSPORT_CLOSED'
  | 'UNSUPPORTED'
  | 'INTERNAL'

export interface SepErrorPayload {
  code: SepErrorCode | string
  message: string
  os_errno?: number
  retryable?: boolean
}

export class SepError extends Error {
  readonly code: string
  readonly osErrno?: number
  readonly retryable?: boolean

  constructor(payload: SepErrorPayload) {
    super(payload.message)
    this.name = 'SepError'
    this.code = payload.code
    this.osErrno = payload.os_errno
    this.retryable = payload.retryable
  }
}

export interface SepFrame {
  kind: SepFrameKind
  flags: number
  streamId: number
  meta: Uint8Array
  body: Uint8Array
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export function encodeJsonMeta(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value))
}

export function decodeJsonMeta<T = Record<string, unknown>>(bytes: Uint8Array): T {
  if (bytes.byteLength === 0) return {} as T
  return JSON.parse(textDecoder.decode(bytes)) as T
}

export function encodeFrame(frame: {
  kind: SepFrameKind
  flags?: number
  streamId: number
  meta?: Uint8Array
  body?: Uint8Array
}): Uint8Array {
  const meta = frame.meta ?? EMPTY_BYTES
  const body = frame.body ?? EMPTY_BYTES
  let flags = frame.flags ?? 0
  if (body.byteLength > 0) flags |= SEP_FLAG_HAS_BINARY

  const total = SEP_HEADER_AFTER_LEN + meta.byteLength + body.byteLength
  const out = new Uint8Array(4 + total)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)

  view.setUint32(0, total, false)
  out[4] = SEP_MAGIC_0
  out[5] = SEP_MAGIC_1
  out[6] = SEP_PROTOCOL_VERSION
  out[7] = frame.kind
  out[8] = flags
  view.setUint32(9, frame.streamId >>> 0, false)
  view.setUint32(13, meta.byteLength >>> 0, false)

  if (meta.byteLength > 0) out.set(meta, 17)
  if (body.byteLength > 0) out.set(body, 17 + meta.byteLength)
  return out
}

const EMPTY_BYTES = new Uint8Array(0)

/** Incremental binary frame decoder handling arbitrary chunk boundaries. */
export class SepFrameDecoder {
  private buf: Uint8Array = EMPTY_BYTES
  private maxFrameBytes: number

  constructor(maxFrameBytes = SEP_DEFAULT_MAX_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes
  }

  setMaxFrameBytes(maxBytes: number): void {
    this.maxFrameBytes = maxBytes
  }

  push(chunk: Uint8Array): SepFrame[] {
    if (chunk.byteLength === 0) return []
    if (this.buf.byteLength === 0) {
      this.buf = chunk
    } else {
      const merged = new Uint8Array(this.buf.byteLength + chunk.byteLength)
      merged.set(this.buf, 0)
      merged.set(chunk, this.buf.byteLength)
      this.buf = merged
    }

    const frames: SepFrame[] = []
    let offset = 0

    while (this.buf.byteLength - offset >= 4) {
      const view = new DataView(this.buf.buffer, this.buf.byteOffset + offset, 4)
      const total = view.getUint32(0, false)
      if (total < SEP_HEADER_AFTER_LEN || total > this.maxFrameBytes) {
        throw new SepError({
          code: 'EINVAL',
          message: `Invalid SEP frame length: ${total}`
        })
      }
      if (this.buf.byteLength - offset < 4 + total) {
        break
      }

      const hdrOff = offset + 4
      if (this.buf[hdrOff] !== SEP_MAGIC_0 || this.buf[hdrOff + 1] !== SEP_MAGIC_1) {
        throw new SepError({
          code: 'EINVAL',
          message: `Invalid SEP magic bytes: 0x${this.buf[hdrOff].toString(16)} 0x${this.buf[hdrOff + 1].toString(16)}`
        })
      }
      const version = this.buf[hdrOff + 2]
      if (version !== SEP_PROTOCOL_VERSION) {
        throw new SepError({
          code: 'EINVAL',
          message: `Unsupported SEP protocol version: ${version}`
        })
      }

      const rawKind = this.buf[hdrOff + 3]
      if (rawKind < SepFrameKind.Req || rawKind > SepFrameKind.Pong) {
        throw new SepError({
          code: 'EINVAL',
          message: `Unknown SEP frame kind: 0x${rawKind.toString(16)}`
        })
      }
      const kind = rawKind as SepFrameKind
      const flags = this.buf[hdrOff + 4]
      const hdrView = new DataView(this.buf.buffer, this.buf.byteOffset + hdrOff + 5, 8)
      const streamId = hdrView.getUint32(0, false)
      const metaLen = hdrView.getUint32(4, false)

      const remaining = total - SEP_HEADER_AFTER_LEN
      if (metaLen > remaining) {
        throw new SepError({
          code: 'EINVAL',
          message: `SEP metaLen (${metaLen}) exceeds frame payload (${remaining})`
        })
      }

      const metaStart = hdrOff + SEP_HEADER_AFTER_LEN
      const bodyStart = metaStart + metaLen
      const frameEnd = hdrOff + total

      frames.push({
        kind,
        flags,
        streamId,
        meta: this.buf.slice(metaStart, bodyStart),
        body: this.buf.slice(bodyStart, frameEnd)
      })
      offset = frameEnd
    }

    if (offset > 0) {
      this.buf = offset >= this.buf.byteLength ? EMPTY_BYTES : this.buf.slice(offset)
    }
    return frames
  }
}

export interface NetHttpParams {
  url: string
  method?: string
  headers?: Record<string, string>
  timeout_ms?: number
  max_bytes?: number
}

export interface NetHttpResult {
  status: number
  statusText: string
  url: string
  method: string
  headers: Record<string, string>
}
