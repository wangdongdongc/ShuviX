import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SEP_DEFAULT_MAX_FRAME_BYTES,
  SEP_FLAG_END_STREAM,
  SEP_FLAG_HAS_BINARY,
  SEP_HEADER_AFTER_LEN,
  SEP_MAGIC_0,
  SEP_MAGIC_1,
  SEP_PROTOCOL_VERSION,
  SepError,
  SepFrameDecoder,
  SepFrameKind,
  decodeJsonMeta,
  encodeFrame,
  encodeJsonMeta,
  type SepFrame
} from '../protocol'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function collectProductionSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectProductionSourceFiles(full))
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.spec.ts')
    ) {
      out.push(full)
    }
  }
  return out
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const BARE_NODE_BUILTINS = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib'
])

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.byteLength
  }
  return out
}

function expectSepError(fn: () => unknown, expectedCode: string): SepError {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(SepError)
    const sep = err as SepError
    expect(sep.code).toBe(expectedCode)
    return sep
  }
  throw new Error(`Expected SepError(${expectedCode}) to be thrown`)
}

describe('ENV: @shuvix/exec-client 宿主无关约束', () => {
  it('ENV-01 生产源码不含任何 node:*、bare Node 内置模块导入或 Buffer/process 运行时依赖', () => {
    const srcRoot = resolve(__dirname, '..')
    const files = collectProductionSourceFiles(srcRoot)
    expect(files.length).toBeGreaterThanOrEqual(5)

    const importSpecRe =
      /(?:from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\))/g

    for (const file of files) {
      const raw = readFileSync(file, 'utf8')
      const stripped = stripComments(raw)

      for (const match of stripped.matchAll(importSpecRe)) {
        const spec = match[1] ?? match[2] ?? match[3] ?? ''
        expect(spec.startsWith('node:'), `${file} must not import "${spec}"`).toBe(false)
        const basePkg = spec.split('/')[0]
        expect(
          BARE_NODE_BUILTINS.has(basePkg),
          `${file} must not import bare builtin "${spec}"`
        ).toBe(false)
      }

      expect(/\bBuffer\./.test(stripped), `${file} must not reference Buffer.*`).toBe(false)
      expect(/\bprocess\./.test(stripped), `${file} must not reference process.*`).toBe(false)
    }
  })
})

describe('FRM: SEP v1 线帧编解码', () => {
  it('FRM-01 17 字节大端头字段与 Total === 13 + M + B 精确匹配', () => {
    const meta = encodeJsonMeta({ method: 'fs.stat', params: { path: '/tmp' } })
    const body = new Uint8Array([0x00, 0x7f, 0x80, 0xff])
    const streamId = 0x01020304

    const wire = encodeFrame({
      kind: SepFrameKind.Req,
      flags: SEP_FLAG_END_STREAM,
      streamId,
      meta,
      body
    })

    const expectedTotal = SEP_HEADER_AFTER_LEN + meta.byteLength + body.byteLength
    expect(wire.byteLength).toBe(4 + expectedTotal)

    const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength)
    // Bytes 0..3: Total (u32 BE)
    expect(view.getUint32(0, false)).toBe(expectedTotal)
    // Bytes 4..5: Magic "SX"
    expect(wire[4]).toBe(SEP_MAGIC_0)
    expect(wire[5]).toBe(SEP_MAGIC_1)
    // Byte 6: Version = 1
    expect(wire[6]).toBe(SEP_PROTOCOL_VERSION)
    // Byte 7: FrameKind
    expect(wire[7]).toBe(SepFrameKind.Req)
    // Byte 8: Flags (END_STREAM | auto HAS_BINARY)
    expect(wire[8]).toBe(SEP_FLAG_END_STREAM | SEP_FLAG_HAS_BINARY)
    // Bytes 9..12: StreamID (u32 BE)
    expect(Array.from(wire.slice(9, 13))).toEqual([0x01, 0x02, 0x03, 0x04])
    expect(view.getUint32(9, false)).toBe(streamId)
    // Bytes 13..16: MetaLen (u32 BE)
    expect(view.getUint32(13, false)).toBe(meta.byteLength)
    // Payload: meta then body
    expect(Array.from(wire.slice(17, 17 + meta.byteLength))).toEqual(Array.from(meta))
    expect(Array.from(wire.slice(17 + meta.byteLength))).toEqual(Array.from(body))
  })

  it('FRM-02 全部 10 种 SepFrameKind 与标志位（HAS_BINARY / END_STREAM）往返一致', () => {
    const allKinds: SepFrameKind[] = [
      SepFrameKind.Req,
      SepFrameKind.ResOk,
      SepFrameKind.ResErr,
      SepFrameKind.StreamData,
      SepFrameKind.StreamEnd,
      SepFrameKind.Cancel,
      SepFrameKind.Credit,
      SepFrameKind.Notify,
      SepFrameKind.Ping,
      SepFrameKind.Pong
    ]

    const decoder = new SepFrameDecoder()
    for (let i = 0; i < allKinds.length; i++) {
      const kind = allKinds[i]
      const meta = encodeJsonMeta({ idx: i })

      // 无 body 不置 SEP_FLAG_HAS_BINARY
      const wireNoBody = encodeFrame({ kind, streamId: i + 1, meta })
      const [decodedNoBody] = decoder.push(wireNoBody)
      expect(decodedNoBody.kind).toBe(kind)
      expect(decodedNoBody.flags & SEP_FLAG_HAS_BINARY).toBe(0)
      expect(decodedNoBody.body.byteLength).toBe(0)
      expect(decodeJsonMeta<{ idx: number }>(decodedNoBody.meta)).toEqual({ idx: i })

      // 有 body 自动置 SEP_FLAG_HAS_BINARY，并保留 SEP_FLAG_END_STREAM
      const body = new Uint8Array([i, 0xaa, 0x55])
      const wireWithBody = encodeFrame({
        kind,
        flags: SEP_FLAG_END_STREAM,
        streamId: i + 100,
        meta,
        body
      })
      const [decodedWithBody] = decoder.push(wireWithBody)
      expect(decodedWithBody.kind).toBe(kind)
      expect(decodedWithBody.flags).toBe(SEP_FLAG_END_STREAM | SEP_FLAG_HAS_BINARY)
      expect(Array.from(decodedWithBody.body)).toEqual([i, 0xaa, 0x55])
    }

    // 仅设置 END_STREAM 且无 body 时不自动加 HAS_BINARY
    const endOnly = encodeFrame({
      kind: SepFrameKind.StreamEnd,
      flags: SEP_FLAG_END_STREAM,
      streamId: 7
    })
    const [decodedEndOnly] = decoder.push(endOnly)
    expect(decodedEndOnly.flags).toBe(SEP_FLAG_END_STREAM)
  })

  it('FRM-03 StreamID 边界值（0 / 1 / 0x7FFFFFFF / 0xFFFFFFFF）与多字节 UTF-8 Meta 长度准确', () => {
    const decoder = new SepFrameDecoder()
    const streamIds = [0, 1, 0x7fff_ffff, 0xffff_ffff]
    const payload = { text: '你好世界🚀ShuviX𠀋', nested: { ok: true } }
    const metaBytes = encodeJsonMeta(payload)
    const rawJsonStr = JSON.stringify(payload)
    // 多字节 UTF-8 字节长必然大于 JS UTF-16 code unit 长度
    expect(metaBytes.byteLength).toBeGreaterThan(rawJsonStr.length)

    for (const streamId of streamIds) {
      const wire = encodeFrame({
        kind: SepFrameKind.Notify,
        streamId,
        meta: metaBytes
      })
      const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength)
      expect(view.getUint32(9, false)).toBe(streamId)
      expect(view.getUint32(13, false)).toBe(metaBytes.byteLength)

      const frames = decoder.push(wire)
      expect(frames).toHaveLength(1)
      expect(frames[0].streamId).toBe(streamId)
      expect(decodeJsonMeta<typeof payload>(frames[0].meta)).toEqual(payload)
    }
  })

  it('FRM-04 空 Meta 与空 Body 帧往返，且 decodeJsonMeta(empty) 返回 {}', () => {
    const wire = encodeFrame({
      kind: SepFrameKind.Ping,
      streamId: 0
    })
    expect(wire.byteLength).toBe(4 + SEP_HEADER_AFTER_LEN)

    const decoder = new SepFrameDecoder()
    const frames = decoder.push(wire)
    expect(frames).toHaveLength(1)
    expect(frames[0].kind).toBe(SepFrameKind.Ping)
    expect(frames[0].meta.byteLength).toBe(0)
    expect(frames[0].body.byteLength).toBe(0)
    expect(decodeJsonMeta(frames[0].meta)).toEqual({})
    expect(decodeJsonMeta(new Uint8Array(0))).toEqual({})
  })

  it('FRM-05 任意分片重装（逐字节、4B 长度头中间、17B 头中间、Meta/Body 边界、夹杂空 chunk）', () => {
    const meta = encodeJsonMeta({ method: 'fs.write_bytes', path: '/a/b' })
    const body = textEncoder.encode('hello-binary-payload-\u0000-end')
    const wire = encodeFrame({
      kind: SepFrameKind.Req,
      streamId: 42,
      meta,
      body
    })

    const assertReassembled = (chunks: Uint8Array[]): void => {
      const decoder = new SepFrameDecoder()
      const collected: SepFrame[] = []
      for (const c of chunks) {
        collected.push(...decoder.push(c))
      }
      expect(collected).toHaveLength(1)
      expect(collected[0].kind).toBe(SepFrameKind.Req)
      expect(collected[0].streamId).toBe(42)
      expect(decodeJsonMeta(collected[0].meta)).toEqual({
        method: 'fs.write_bytes',
        path: '/a/b'
      })
      expect(textDecoder.decode(collected[0].body)).toBe('hello-binary-payload-\u0000-end')
    }

    // 1. 逐字节投喂（中间穿插空 chunk）
    const oneByteChunks: Uint8Array[] = [new Uint8Array(0)]
    for (let i = 0; i < wire.byteLength; i++) {
      oneByteChunks.push(wire.slice(i, i + 1))
      if (i % 7 === 0) oneByteChunks.push(new Uint8Array(0))
    }
    assertReassembled(oneByteChunks)

    // 2. 在 4 字节长度头中间切分（2 + rest）
    assertReassembled([wire.slice(0, 2), new Uint8Array(0), wire.slice(2)])

    // 3. 在 17 字节头中间切分（10 + rest）
    assertReassembled([wire.slice(0, 10), wire.slice(10)])

    // 4. 在 Meta / Body 精确边界切分
    const boundary = 17 + meta.byteLength
    assertReassembled([wire.slice(0, boundary), new Uint8Array(0), wire.slice(boundary)])
  })

  it('FRM-06 粘包拆帧：单次 push 含多帧 + 尾部半帧，补齐后无跨帧缓冲污染', () => {
    const f1 = encodeFrame({
      kind: SepFrameKind.ResOk,
      streamId: 1,
      meta: encodeJsonMeta({ n: 1 }),
      body: new Uint8Array([1, 2, 3])
    })
    const f2 = encodeFrame({
      kind: SepFrameKind.StreamData,
      streamId: 2,
      meta: encodeJsonMeta({ seq: 0 }),
      body: new Uint8Array([4, 5, 6, 7])
    })
    const f3 = encodeFrame({
      kind: SepFrameKind.StreamEnd,
      flags: SEP_FLAG_END_STREAM,
      streamId: 2,
      meta: encodeJsonMeta({ result: { total_bytes: 4 } })
    })

    const splitPoint = Math.floor(f3.byteLength / 2)
    const firstChunk = concatBytes(f1, f2, f3.slice(0, splitPoint))
    const secondChunk = f3.slice(splitPoint)

    const decoder = new SepFrameDecoder()
    const batch1 = decoder.push(firstChunk)
    expect(batch1).toHaveLength(2)

    // 篡改原输入 buffer 不应影响已产出的帧
    firstChunk.fill(0xee)

    expect(batch1[0].streamId).toBe(1)
    expect(decodeJsonMeta(batch1[0].meta)).toEqual({ n: 1 })
    expect(Array.from(batch1[0].body)).toEqual([1, 2, 3])

    expect(batch1[1].streamId).toBe(2)
    expect(decodeJsonMeta(batch1[1].meta)).toEqual({ seq: 0 })
    expect(Array.from(batch1[1].body)).toEqual([4, 5, 6, 7])

    const batch2 = decoder.push(secondChunk)
    expect(batch2).toHaveLength(1)
    expect(batch2[0].kind).toBe(SepFrameKind.StreamEnd)
    expect(batch2[0].flags).toBe(SEP_FLAG_END_STREAM)
    expect(batch2[0].streamId).toBe(2)
    expect(decodeJsonMeta(batch2[0].meta)).toEqual({ result: { total_bytes: 4 } })
  })

  it('FRM-07 非法帧 Fail-Closed（Total<13、超限、setMaxFrameBytes 生效、错 Magic、错 Version、MetaLen 越界）', () => {
    // 1. Total < 13
    for (const badLen of [0, 4, 12]) {
      const buf = new Uint8Array(17)
      new DataView(buf.buffer).setUint32(0, badLen, false)
      expectSepError(() => new SepFrameDecoder().push(buf), 'EINVAL')
    }

    // 2. Total > default maxFrameBytes
    {
      const buf = new Uint8Array(4)
      new DataView(buf.buffer).setUint32(0, SEP_DEFAULT_MAX_FRAME_BYTES + 1, false)
      expectSepError(() => new SepFrameDecoder().push(buf), 'EINVAL')
    }

    // 3. setMaxFrameBytes 调小后立即生效
    {
      const decoder = new SepFrameDecoder()
      decoder.setMaxFrameBytes(32)
      const okWire = encodeFrame({
        kind: SepFrameKind.Req,
        streamId: 1,
        body: new Uint8Array(19) // total = 13 + 19 = 32
      })
      expect(decoder.push(okWire)).toHaveLength(1)

      const tooBigWire = encodeFrame({
        kind: SepFrameKind.Req,
        streamId: 2,
        body: new Uint8Array(20) // total = 13 + 20 = 33 > 32
      })
      expectSepError(() => decoder.push(tooBigWire), 'EINVAL')
    }

    // 4. Magic != "SX"
    {
      const wire = encodeFrame({ kind: SepFrameKind.Ping, streamId: 0 })
      wire[4] = 0x58 // 'X'
      wire[5] = 0x59 // 'Y'
      expectSepError(() => new SepFrameDecoder().push(wire), 'EINVAL')
    }

    // 5. Version != 1
    for (const badVer of [0, 2, 255]) {
      const wire = encodeFrame({ kind: SepFrameKind.Ping, streamId: 0 })
      wire[6] = badVer
      expectSepError(() => new SepFrameDecoder().push(wire), 'EINVAL')
    }

    // 6. MetaLen > Total - 13
    {
      const wire = encodeFrame({
        kind: SepFrameKind.Req,
        streamId: 1,
        meta: encodeJsonMeta({ a: 1 })
      })
      const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength)
      const total = view.getUint32(0, false)
      view.setUint32(13, total - SEP_HEADER_AFTER_LEN + 1, false)
      expectSepError(() => new SepFrameDecoder().push(wire), 'EINVAL')
    }
  })

  it('FRM-08 未知 FrameKind（0x00 / 0x0B / 0xFF）抛出 SepError(EINVAL)', () => {
    for (const badKind of [0x00, 0x0b, 0xff]) {
      const wire = encodeFrame({ kind: SepFrameKind.Ping, streamId: 0 })
      wire[7] = badKind
      expectSepError(() => new SepFrameDecoder().push(wire), 'EINVAL')
    }
  })

  it('FRM-09 SepError 正确保留 name、Error 原型、code、message、osErrno 与 retryable', () => {
    const full = new SepError({
      code: 'EACCES',
      message: 'permission denied',
      os_errno: 13,
      retryable: true
    })
    expect(full).toBeInstanceOf(Error)
    expect(full).toBeInstanceOf(SepError)
    expect(full.name).toBe('SepError')
    expect(full.code).toBe('EACCES')
    expect(full.message).toBe('permission denied')
    expect(full.osErrno).toBe(13)
    expect(full.retryable).toBe(true)

    const minimal = new SepError({ code: 'ENOENT', message: 'not found' })
    expect(minimal.code).toBe('ENOENT')
    expect(minimal.osErrno).toBeUndefined()
    expect(minimal.retryable).toBeUndefined()
  })
})
