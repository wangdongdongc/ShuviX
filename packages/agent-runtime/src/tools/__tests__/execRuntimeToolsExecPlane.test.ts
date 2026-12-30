import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import {
  BASH_LOG_TAIL_BYTES,
  createExecRuntimeTools,
  type ExecRuntimeClient
} from '../execRuntimeTools'

const enc = new TextEncoder()
const dec = new TextDecoder()
const MAX_READ_BYTES = 2 * 1024 * 1024
const CHUNK_BYTES = 256 * 1024
const DEFAULT_CWD = '/data/workspace'

type SpawnOpts = Parameters<ExecRuntimeClient['execSpawn']>[0]
type SpawnHandle = Awaited<ReturnType<ExecRuntimeClient['execSpawn']>>
type ReadTextResult = Awaited<ReturnType<NonNullable<ExecRuntimeClient['readText']>>>
type ToolResult = {
  output: Array<{ type: 'text'; text: string }>
  details?: unknown
  isError?: boolean
}

function makeModeAHandle(
  exit: { exit_code: number | null; log_bytes?: number } = { exit_code: 0, log_bytes: 0 }
): SpawnHandle {
  return {
    kill: vi.fn(async (_signal?: string, _processGroup?: boolean) => undefined),
    waitExit: vi.fn(async () => exit)
  }
}

async function* byteStream(chunks: string[]): AsyncIterable<Uint8Array> {
  for (const chunk of chunks) yield enc.encode(chunk)
}

interface FakeHarnessOptions {
  defaultCwd?: string
  getDefaultCwd?: () => string
  info?: { temp_dir?: string | null }
}

interface FakeHarness {
  client: ExecRuntimeClient
  tools: ToolRegistration[]
  onFileChange: Mock
  onLog: Mock
  stat: Mock
  readdir: Mock
  readBytes: Mock
  writeBytes: Mock
  rename: Mock
  remove: Mock
  execSpawn: Mock
}

function makeHarness(harnessOpts: FakeHarnessOptions = {}): FakeHarness {
  const stat = vi.fn(async (_path: string) => ({ exists: true, is_dir: false, size: 0 }))
  const readdir = vi.fn(async (_path: string) => [] as Array<{ name: string; is_dir: boolean }>)
  const readBytes = vi.fn(async (_path: string, _offset: number, _length: number) => ({
    data: new Uint8Array(0),
    eof: true
  }))
  const writeBytes = vi.fn(
    async (_path: string, _data: Uint8Array, _opts?: { createDirs?: boolean; atomic?: boolean }) =>
      undefined
  )
  const rename = vi.fn(async (_from: string, _to: string) => undefined)
  const remove = vi.fn(async (_path: string) => undefined)
  const listFiles = vi.fn(async (_opts: { cwd: string; globs?: string[]; limit?: number }) => ({
    files: [] as Array<{ path: string }>
  }))
  const grep = vi.fn(async (_opts: { cwd: string; pattern: string }) => ({
    matches: [] as Array<{ file: string; line: number; text: string }>
  }))
  const execSpawn = vi.fn(async (_opts: SpawnOpts): Promise<SpawnHandle> => makeModeAHandle())

  const client: ExecRuntimeClient = {
    stat,
    readdir,
    readBytes,
    writeBytes,
    rename,
    remove,
    listFiles,
    grep,
    execSpawn,
    ...(harnessOpts.info !== undefined ? { info: harnessOpts.info } : {})
  }
  const onFileChange = vi.fn()
  const onLog = vi.fn()
  const tools = createExecRuntimeTools({
    getClient: async () => client,
    defaultCwd: harnessOpts.defaultCwd ?? DEFAULT_CWD,
    ...(harnessOpts.getDefaultCwd ? { getDefaultCwd: harnessOpts.getDefaultCwd } : {}),
    onFileChange,
    onLog
  })

  return {
    client,
    tools,
    onFileChange,
    onLog,
    stat,
    readdir,
    readBytes,
    writeBytes,
    rename,
    remove,
    execSpawn
  }
}

function toolByName(tools: ToolRegistration[], name: string): ToolRegistration {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`Tool not found: ${name}`)
  return tool
}

async function runTool(
  tools: ToolRegistration[],
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ToolResult> {
  const tool = toolByName(tools, name)
  const context = signal ? { abortSignal: signal } : {}
  const result = await tool.execute(args as never, {} as never, context as never)
  return result as unknown as ToolResult
}

function textOf(result: ToolResult): string {
  return result.output.map((block) => block.text).join('')
}

function expectNoErrorLog(onLog: Mock): void {
  expect(onLog.mock.calls.some(([level]) => level === 'error')).toBe(false)
}

function nativeReadResult(overrides: Partial<ReadTextResult> = {}): ReadTextResult {
  return {
    kind: 'text',
    file_size: 10,
    lines: ['only'],
    offset: 1,
    total_lines: 1,
    has_more_lines: false,
    truncated_by_bytes: false,
    ...overrides
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createExecRuntimeTools execution-plane read/edit/bash', () => {
  it('ERT-READ-01: native readText receives exact offset/limit/maxBytes and renders numbered summary', async () => {
    const h = makeHarness()
    const readText = vi.fn<NonNullable<ExecRuntimeClient['readText']>>(async () =>
      nativeReadResult({
        file_size: 30,
        lines: ['B', 'C'],
        offset: 2,
        total_lines: 4,
        has_more_lines: true
      })
    )
    h.client.readText = readText

    const res = await runTool(h.tools, 'read', { path: 'docs/a.txt', offset: 2, limit: 2 })
    const target = '/data/workspace/docs/a.txt'

    expect(h.stat).toHaveBeenCalledTimes(1)
    expect(h.stat).toHaveBeenCalledWith(target)
    expect(readText).toHaveBeenCalledTimes(1)
    expect(readText.mock.calls[0]?.[1]).toEqual({
      offset: 2,
      limit: 2,
      maxBytes: MAX_READ_BYTES
    })
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.writeBytes).not.toHaveBeenCalled()
    expect(textOf(res)).toBe('2: B\n3: C\n[Showing lines 2-3 of 4]')
    expect(res.isError).toBeUndefined()
  })

  it('ERT-READ-02: native readText defaults limit 500 and clamps offset 0 to 1', async () => {
    const h = makeHarness()
    const readText = vi.fn<NonNullable<ExecRuntimeClient['readText']>>(async () =>
      nativeReadResult({ lines: ['only'] })
    )
    h.client.readText = readText
    const target = '/data/workspace/a.txt'

    const first = await runTool(h.tools, 'read', { path: 'a.txt' })
    const second = await runTool(h.tools, 'read', { path: 'a.txt', offset: 0, limit: 10 })

    expect(readText.mock.calls[0]).toEqual([
      target,
      { offset: 1, limit: 500, maxBytes: MAX_READ_BYTES }
    ])
    expect(readText.mock.calls[1]?.[1]).toEqual({
      offset: 1,
      limit: 10,
      maxBytes: MAX_READ_BYTES
    })
    expect(textOf(first)).toBe('1: only')
    expect(textOf(second)).toBe('1: only')
  })

  it('ERT-READ-03: native readText summary omits missing total and marks byte cap', async () => {
    const h = makeHarness()
    const line = 'x'.repeat(10)
    const readText = vi
      .fn<NonNullable<ExecRuntimeClient['readText']>>()
      .mockResolvedValueOnce(
        nativeReadResult({
          lines: [line],
          offset: 1,
          total_lines: undefined,
          truncated_by_bytes: true,
          has_more_lines: true
        })
      )
      .mockResolvedValueOnce(
        nativeReadResult({
          lines: ['L1', 'L2'],
          offset: 1,
          total_lines: undefined,
          truncated_by_bytes: false,
          has_more_lines: true
        })
      )
    h.client.readText = readText

    const a = await runTool(h.tools, 'read', { path: 'a.txt' })
    const b = await runTool(h.tools, 'read', { path: 'b.txt' })

    expect(textOf(a)).toBe(`1: ${line}\n[Showing lines 1-1 (byte cap reached)]`)
    expect(textOf(a)).not.toContain('undefined')
    expect(textOf(a)).not.toContain(' of ')
    expect(textOf(b)).toBe('1: L1\n2: L2\n[Showing lines 1-2]')
    expect(textOf(b)).not.toContain('undefined')
    expect(textOf(b)).not.toContain(' of ')
  })

  it('ERT-READ-04: native readText infers remaining lines from total_lines even when has_more_lines is false', async () => {
    const h = makeHarness()
    h.client.readText = vi.fn(async () =>
      nativeReadResult({
        lines: ['L3'],
        offset: 3,
        total_lines: 10,
        has_more_lines: false,
        truncated_by_bytes: false
      })
    )

    const res = await runTool(h.tools, 'read', { path: 'a.txt', offset: 3 })
    expect(textOf(res)).toBe('3: L3\n[Showing lines 3-3 of 10]')
    expect(h.readBytes).not.toHaveBeenCalled()
  })

  it('ERT-READ-05: native readText binary result uses execution-reported file_size', async () => {
    const h = makeHarness()
    h.stat.mockResolvedValue({ exists: true, is_dir: false, size: 999 })
    h.client.readText = vi.fn(async () =>
      nativeReadResult({ kind: 'binary', file_size: 12345, lines: undefined })
    )
    const target = `${DEFAULT_CWD}/blob.bin`

    const res = await runTool(h.tools, 'read', { path: 'blob.bin' })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toBe(`Binary file (12345 bytes): ${target} — cannot display as UTF-8 text.`)
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.writeBytes).not.toHaveBeenCalled()
    expect(h.onFileChange).not.toHaveBeenCalled()
  })

  it('ERT-READ-06: missing file short-circuits before readText/readBytes/readdir', async () => {
    const h = makeHarness()
    const readText = vi.fn<NonNullable<ExecRuntimeClient['readText']>>()
    h.client.readText = readText
    h.stat.mockResolvedValue({ exists: false })

    const res = await runTool(h.tools, 'read', { path: 'missing.txt' })
    expect(textOf(res)).toBe('File not found: /data/workspace/missing.txt')
    expect(readText).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.readdir).not.toHaveBeenCalled()
  })

  it('ERT-READ-07: directory listing is sorted with trailing slash for dirs and handles empty dirs', async () => {
    const h = makeHarness()
    const readText = vi.fn<NonNullable<ExecRuntimeClient['readText']>>()
    h.client.readText = readText
    h.stat.mockResolvedValue({ exists: true, is_dir: true, size: 0 })
    h.readdir
      .mockResolvedValueOnce([
        { name: 'b.txt', is_dir: false },
        { name: 'dir1', is_dir: true },
        { name: 'a.txt', is_dir: false }
      ])
      .mockResolvedValueOnce([])

    const populated = await runTool(h.tools, 'read', { path: 'dir' })
    const empty = await runTool(h.tools, 'read', { path: 'empty' })

    expect(textOf(populated)).toBe('a.txt\nb.txt\ndir1/')
    expect(textOf(empty)).toBe('(empty directory)')
    expect(readText).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
  })

  it('ERT-READ-08: forwards live abortSignal to readText and rejects pre-aborted calls', async () => {
    const h = makeHarness()
    const readText = vi.fn<NonNullable<ExecRuntimeClient['readText']>>(async () =>
      nativeReadResult()
    )
    h.client.readText = readText
    const ac = new AbortController()

    await runTool(h.tools, 'read', { path: 'a.txt' }, ac.signal)
    expect(readText.mock.calls[0]?.[1]?.signal).toBe(ac.signal)

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(runTool(h.tools, 'read', { path: 'a.txt' }, preAborted.signal)).rejects.toThrow(
      /aborted/i
    )
    expect(readText).toHaveBeenCalledTimes(1)
  })

  it('ERT-READ-09: readBytes fallback slices requested line window', async () => {
    const h = makeHarness()
    h.readBytes.mockResolvedValue({ data: enc.encode('L1\nL2\nL3\nL4\nL5'), eof: true })
    const target = `${DEFAULT_CWD}/f.txt`

    const res = await runTool(h.tools, 'read', { path: 'f.txt', offset: 2, limit: 2 })
    expect(h.readBytes).toHaveBeenCalledTimes(1)
    expect(h.readBytes).toHaveBeenCalledWith(target, 0, CHUNK_BYTES)
    expect(textOf(res)).toBe('2: L2\n3: L3\n[Showing lines 2-3 of 5]')
  })

  it('ERT-READ-10: readBytes fallback stops at exactly 2 MiB after 8 chunks', async () => {
    const h = makeHarness()
    const chunk = enc.encode('a'.repeat(CHUNK_BYTES))
    h.readBytes.mockImplementation(async () => ({ data: chunk, eof: false }))

    const res = await runTool(h.tools, 'read', { path: 'huge.txt' })
    expect(h.readBytes).toHaveBeenCalledTimes(8)
    expect(h.readBytes.mock.calls[7]).toEqual([
      `${DEFAULT_CWD}/huge.txt`,
      7 * CHUNK_BYTES,
      CHUNK_BYTES
    ])
    expect(textOf(res)).toContain('2 MiB cap reached)')
    expect(h.writeBytes).not.toHaveBeenCalled()
  })

  it('ERT-READ-11: readBytes fallback detects NUL bytes as binary', async () => {
    const h = makeHarness()
    h.stat.mockResolvedValue({ exists: true, is_dir: false, size: 4096 })
    h.readBytes.mockResolvedValue({ data: new Uint8Array([0x41, 0x00, 0x42]), eof: true })
    const target = `${DEFAULT_CWD}/binary.dat`

    const res = await runTool(h.tools, 'read', { path: 'binary.dat' })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toBe(`Binary file (4096 bytes): ${target} — cannot display as UTF-8 text.`)
    expect(h.readBytes).toHaveBeenCalledTimes(1)
  })

  it('ERT-EDIT-01: native editText delegates without dryRun/signal and reports diff and file change', async () => {
    const h = makeHarness()
    const editText = vi.fn<NonNullable<ExecRuntimeClient['editText']>>(async () => ({
      diff: '--- real diff ---'
    }))
    h.client.editText = editText
    const target = `${DEFAULT_CWD}/src/a.ts`

    const res = await runTool(h.tools, 'edit', {
      path: 'src/a.ts',
      oldText: 'const a = 1',
      newText: 'const a = 2'
    })

    expect(editText).toHaveBeenCalledTimes(1)
    expect(editText).toHaveBeenCalledWith(target, {
      oldText: 'const a = 1',
      newText: 'const a = 2'
    })
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.writeBytes).not.toHaveBeenCalled()
    expect(res.details).toEqual({ diff: '--- real diff ---' })
    expect(textOf(res)).toBe(`Updated ${target}`)
    expect(h.onFileChange).toHaveBeenCalledTimes(1)
    expect(h.onFileChange).toHaveBeenCalledWith({ portPath: target, kind: 'edit' })
  })

  it('ERT-EDIT-02: native editText empty diff falls back to synthesized unified diff', async () => {
    const h = makeHarness()
    h.client.editText = vi.fn(async () => ({ diff: '' }))

    const res = await runTool(h.tools, 'edit', { path: 'a.txt', oldText: 'old', newText: 'new' })
    const diff = (res.details as { diff: string }).diff

    expect(typeof diff).toBe('string')
    expect(diff.length).toBeGreaterThan(0)
    expect(diff).toContain('-old')
    expect(diff).toContain('+new')
    expect(diff).toContain('@@')
    expect(h.onFileChange).toHaveBeenCalledTimes(1)
  })

  it('ERT-EDIT-03: native editText rejects stat size strictly above 2 MiB before editText', async () => {
    const h = makeHarness()
    const editText = vi.fn<NonNullable<ExecRuntimeClient['editText']>>()
    h.client.editText = editText
    h.stat.mockResolvedValue({ exists: true, is_dir: false, size: MAX_READ_BYTES + 1 })
    const target = `${DEFAULT_CWD}/huge.txt`

    const res = await runTool(h.tools, 'edit', { path: 'huge.txt', oldText: 'a', newText: 'b' })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toBe(`File too large to edit (>2 MiB): ${target}`)
    expect(editText).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.writeBytes).not.toHaveBeenCalled()
    expect(h.onFileChange).not.toHaveBeenCalled()
    expectNoErrorLog(h.onLog)
  })

  it('ERT-EDIT-04: native editText allows stat size exactly equal to 2 MiB', async () => {
    const h = makeHarness()
    const editText = vi.fn<NonNullable<ExecRuntimeClient['editText']>>(async () => ({ diff: 'ok' }))
    h.client.editText = editText
    h.stat.mockResolvedValue({ exists: true, is_dir: false, size: MAX_READ_BYTES })

    const res = await runTool(h.tools, 'edit', { path: 'exact.txt', oldText: 'a', newText: 'b' })
    expect(res.isError).toBeUndefined()
    expect(editText).toHaveBeenCalledTimes(1)
    expect(h.onFileChange).toHaveBeenCalledTimes(1)
  })

  it.each([
    { code: 'EEDIT_NOT_FOUND', suffix: 'oldText not found' },
    { code: 'EEDIT_MULTIPLE', suffix: 'multiple locations' },
    { code: 'EFBIG', suffix: 'file too large' }
  ])('ERT-EDIT-05: maps $code ($suffix) to exact user-facing error', async ({ code }) => {
    const h = makeHarness()
    const editText = vi.fn<NonNullable<ExecRuntimeClient['editText']>>(async () => {
      throw Object.assign(new Error(`native failure ${code}`), { code })
    })
    h.client.editText = editText
    const target = `${DEFAULT_CWD}/a.txt`

    const res = await runTool(h.tools, 'edit', { path: 'a.txt', oldText: 'old', newText: 'new' })
    const expected =
      code === 'EEDIT_NOT_FOUND'
        ? `oldText not found in ${target}`
        : code === 'EEDIT_MULTIPLE'
          ? `oldText matches multiple locations in ${target}; provide more surrounding context.`
          : `File too large to edit (>2 MiB): ${target}`

    expect(res.isError).toBe(true)
    expect(textOf(res)).toBe(expected)
    expect(h.onFileChange).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.writeBytes).not.toHaveBeenCalled()
    expectNoErrorLog(h.onLog)
  })

  it('ERT-EDIT-06: EINVAL oldText-is-empty skips error log while other EINVAL uses runTool fallback log', async () => {
    const emptyHarness = makeHarness()
    emptyHarness.client.editText = vi.fn(async () => {
      throw Object.assign(new Error('fs.edit_text: oldText is empty'), { code: 'EINVAL' })
    })
    const emptyRes = await runTool(emptyHarness.tools, 'edit', {
      path: 'a.txt',
      oldText: '',
      newText: 'x'
    })
    expect(emptyRes.isError).toBe(true)
    expect(textOf(emptyRes)).toBe('fs.edit_text: oldText is empty')
    expectNoErrorLog(emptyHarness.onLog)

    const otherHarness = makeHarness()
    otherHarness.client.editText = vi.fn(async () => {
      throw Object.assign(new Error('some other invalid arg'), { code: 'EINVAL' })
    })
    const otherRes = await runTool(otherHarness.tools, 'edit', {
      path: 'a.txt',
      oldText: 'a',
      newText: 'b'
    })
    expect(otherRes.isError).toBe(true)
    expect(textOf(otherRes)).toBe('some other invalid arg')
    expect(otherHarness.onLog).toHaveBeenCalledTimes(1)
    expect(otherHarness.onLog).toHaveBeenCalledWith('error', 'edit', 'some other invalid arg')
  })

  it('ERT-EDIT-07: unexpected Error or string rejection resolves as isError without throwing', async () => {
    const errorHarness = makeHarness()
    errorHarness.client.editText = vi.fn(async () => {
      throw new Error('SEP connection lost')
    })
    const errorRes = await runTool(errorHarness.tools, 'edit', {
      path: 'a.txt',
      oldText: 'a',
      newText: 'b'
    })
    expect(errorRes.isError).toBe(true)
    expect(textOf(errorRes)).toBe('SEP connection lost')
    expect(errorHarness.onLog).toHaveBeenCalledTimes(1)
    expect(errorHarness.onLog).toHaveBeenCalledWith('error', 'edit', 'SEP connection lost')
    expect(errorHarness.onFileChange).not.toHaveBeenCalled()
    expect(errorHarness.writeBytes).not.toHaveBeenCalled()

    const stringHarness = makeHarness()
    stringHarness.client.editText = vi.fn(() => Promise.reject('plain string failure'))
    const stringRes = await runTool(stringHarness.tools, 'edit', {
      path: 'a.txt',
      oldText: 'a',
      newText: 'b'
    })
    expect(stringRes.isError).toBe(true)
    expect(textOf(stringRes)).toBe('plain string failure')
    expect(stringHarness.onLog).toHaveBeenCalledWith('error', 'edit', 'plain string failure')
    expect(stringHarness.onFileChange).not.toHaveBeenCalled()
    expect(stringHarness.writeBytes).not.toHaveBeenCalled()
  })

  it('ERT-EDIT-08: pre-aborted signal rejects with Operation aborted and performs no edits', async () => {
    const h = makeHarness()
    const editText = vi.fn<NonNullable<ExecRuntimeClient['editText']>>()
    h.client.editText = editText
    const ac = new AbortController()
    ac.abort()

    await expect(
      runTool(h.tools, 'edit', { path: 'a.txt', oldText: 'a', newText: 'b' }, ac.signal)
    ).rejects.toThrow('Operation aborted')
    expect(editText).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.writeBytes).not.toHaveBeenCalled()
    expect(h.onFileChange).not.toHaveBeenCalled()
  })

  it('ERT-EDIT-09: fallback edit reports oldText not found without writing', async () => {
    const h = makeHarness()
    h.readBytes.mockResolvedValue({ data: enc.encode('alpha\nbeta'), eof: true })
    const target = `${DEFAULT_CWD}/f.txt`

    const res = await runTool(h.tools, 'edit', {
      path: 'f.txt',
      oldText: 'gamma',
      newText: 'delta'
    })
    expect(textOf(res)).toBe(`oldText not found in ${target}`)
    expect(res.isError).toBe(true)
    expect(h.writeBytes).not.toHaveBeenCalled()
    expect(h.onFileChange).not.toHaveBeenCalled()
  })

  it('ERT-EDIT-10: fallback edit reads at most 8 chunks then rejects >2 MiB', async () => {
    const h = makeHarness()
    const chunk = enc.encode('a'.repeat(CHUNK_BYTES))
    h.readBytes.mockImplementation(async () => ({ data: chunk, eof: false }))
    const target = `${DEFAULT_CWD}/f.txt`

    const res = await runTool(h.tools, 'edit', { path: 'f.txt', oldText: 'a', newText: 'b' })
    expect(h.readBytes).toHaveBeenCalledTimes(8)
    expect(res.isError).toBe(true)
    expect(textOf(res)).toBe(`File too large to edit (>2 MiB): ${target}`)
    expect(h.writeBytes).not.toHaveBeenCalled()
    expect(h.onFileChange).not.toHaveBeenCalled()
  })

  it('ERT-EDIT-11: fallback edit atomically writes replaced content and fires onFileChange', async () => {
    const h = makeHarness()
    h.readBytes.mockResolvedValue({ data: enc.encode('foo=1\nbar=2'), eof: true })
    const target = `${DEFAULT_CWD}/f.txt`

    const res = await runTool(h.tools, 'edit', {
      path: 'f.txt',
      oldText: 'foo=1',
      newText: 'foo=9'
    })
    expect(h.writeBytes).toHaveBeenCalledTimes(1)
    expect(dec.decode(h.writeBytes.mock.calls[0]?.[1])).toBe('foo=9\nbar=2')
    expect(h.writeBytes.mock.calls[0]?.[2]).toEqual({ createDirs: true, atomic: true })
    expect(textOf(res)).toBe(`Updated ${target}`)
    expect(h.onFileChange).toHaveBeenCalledTimes(1)
    expect(h.onFileChange).toHaveBeenCalledWith({ portPath: target, kind: 'edit' })
  })

  it('ERT-BASH-01: Mode A spawns with normalized log_path, reads tail once, then removes log', async () => {
    const h = makeHarness({ info: { temp_dir: '/var/tmp/ios-host/' } })
    const events: string[] = []
    const handle = makeModeAHandle({ exit_code: 0, log_bytes: 14 })
    h.execSpawn.mockResolvedValue(handle)
    h.readBytes.mockImplementation(async () => {
      events.push('readBytes')
      return { data: enc.encode('hello\nworld\n'), eof: true }
    })
    h.remove.mockImplementation(async () => {
      events.push('remove')
      return undefined
    })

    const res = await runTool(h.tools, 'bash', { command: 'echo hello', description: 'say hello' })

    expect(BASH_LOG_TAIL_BYTES).toBe(64 * 1024)
    expect(h.execSpawn).toHaveBeenCalledTimes(1)
    expect(h.execSpawn.mock.calls[0]?.[0]).toEqual({
      argv: ['/bin/sh', '-c', 'echo hello'],
      cwd: DEFAULT_CWD,
      merge_stderr: true,
      stream_output: false,
      log_path: expect.stringMatching(/^\/var\/tmp\/ios-host\/shuvix-exec-tools\/bash-.+\.log$/),
      kill_on_disconnect: true
    })
    const logPath = h.execSpawn.mock.calls[0]![0].log_path!
    expect(h.readBytes).toHaveBeenCalledTimes(1)
    expect(h.readBytes).toHaveBeenCalledWith(logPath, 0, 14)
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith(logPath)
    expect(events).toEqual(['readBytes', 'remove'])
    expect(res.details).toEqual({
      type: 'bash',
      exitCode: 0,
      cwd: DEFAULT_CWD,
      truncated: false
    })
  })

  it('ERT-BASH-02: Mode A reads only last 64 KiB, drops partial head line, marks truncated', async () => {
    const h = makeHarness()
    const size = BASH_LOG_TAIL_BYTES + 500
    h.execSpawn.mockResolvedValue(makeModeAHandle({ exit_code: 0, log_bytes: size }))
    h.readBytes.mockResolvedValue({
      data: enc.encode('PARTIAL_HEAD_LINE\n' + 'm'.repeat(200) + '\nFINAL_TAIL_SENTINEL\n'),
      eof: true
    })

    const res = await runTool(h.tools, 'bash', { command: 'big', description: 'big output' })
    const logPath = h.execSpawn.mock.calls[0]![0].log_path!

    expect(h.readBytes).toHaveBeenCalledWith(logPath, 500, BASH_LOG_TAIL_BYTES)
    expect(res.details).toEqual({
      type: 'bash',
      exitCode: 0,
      cwd: DEFAULT_CWD,
      truncated: true
    })
    expect(textOf(res)).toContain('FINAL_TAIL_SENTINEL')
    expect(textOf(res)).toContain('[Output truncated to last 65536 bytes]')
    expect(textOf(res)).not.toContain('PARTIAL_HEAD_LINE')
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith(logPath)
  })

  it('ERT-BASH-03: empty log_bytes or missing stat skips readBytes and reports no output', async () => {
    const a = makeHarness()
    a.execSpawn.mockResolvedValue(makeModeAHandle({ exit_code: 0, log_bytes: 0 }))
    const resA = await runTool(a.tools, 'bash', { command: 'true', description: 'noop' })
    expect(a.readBytes).not.toHaveBeenCalled()
    expect(textOf(resA)).toBe('(exit 0, no output)')
    expect((resA.details as { truncated: boolean }).truncated).toBe(false)
    expect(a.remove).toHaveBeenCalledTimes(1)

    const b = makeHarness()
    b.execSpawn.mockResolvedValue(makeModeAHandle({ exit_code: 0, log_bytes: undefined }))
    b.stat.mockResolvedValue({ exists: false })
    const resB = await runTool(b.tools, 'bash', { command: 'true', description: 'noop' })
    expect(b.readBytes).not.toHaveBeenCalled()
    expect(textOf(resB)).toBe('(exit 0, no output)')
    expect((resB.details as { truncated: boolean }).truncated).toBe(false)
    expect(b.remove).toHaveBeenCalledTimes(1)
  })

  it('ERT-BASH-04: missing log_bytes falls back to stat and tolerates stat failure or missing file', async () => {
    const a = makeHarness()
    a.execSpawn.mockResolvedValue(makeModeAHandle({ exit_code: 0, log_bytes: undefined }))
    a.stat.mockResolvedValue({ exists: true, is_dir: false, size: 6 })
    a.readBytes.mockResolvedValue({ data: enc.encode('abcdef'), eof: true })
    const resA = await runTool(a.tools, 'bash', { command: 'cmd', description: 'cmd' })
    const logPathA = a.execSpawn.mock.calls[0]![0].log_path!
    expect(a.readBytes).toHaveBeenCalledWith(logPathA, 0, 6)
    expect(resA.isError).toBeUndefined()
    expect(a.remove).toHaveBeenCalledTimes(1)

    const b = makeHarness()
    b.execSpawn.mockResolvedValue(makeModeAHandle({ exit_code: 0, log_bytes: undefined }))
    b.stat.mockRejectedValue(new Error('stat failed'))
    const resB = await runTool(b.tools, 'bash', { command: 'cmd', description: 'cmd' })
    expect(b.readBytes).not.toHaveBeenCalled()
    expect(resB.isError).toBeUndefined()
    expect(b.remove).toHaveBeenCalledTimes(1)

    const c = makeHarness()
    c.execSpawn.mockResolvedValue(makeModeAHandle({ exit_code: 0, log_bytes: undefined }))
    c.stat.mockResolvedValue({ exists: false })
    const resC = await runTool(c.tools, 'bash', { command: 'cmd', description: 'cmd' })
    expect(c.readBytes).not.toHaveBeenCalled()
    expect(resC.isError).toBeUndefined()
    expect(c.remove).toHaveBeenCalledTimes(1)
  })

  it('ERT-BASH-05: Mode A tolerates readBytes failure and remove failure independently', async () => {
    const a = makeHarness()
    a.execSpawn.mockResolvedValue(makeModeAHandle({ exit_code: 0, log_bytes: 4 }))
    a.readBytes.mockRejectedValue(new Error('fs.read_bytes failed'))
    const resA = await runTool(a.tools, 'bash', { command: 'cmd', description: 'cmd' })
    expect(resA.isError).toBeUndefined()
    expect(textOf(resA)).toBe('(exit 0, no output)')
    expect(a.remove).toHaveBeenCalledTimes(1)

    const b = makeHarness()
    b.execSpawn.mockResolvedValue(makeModeAHandle({ exit_code: 0, log_bytes: 3 }))
    b.readBytes.mockResolvedValue({ data: enc.encode('ok\n'), eof: true })
    b.remove.mockRejectedValue(new Error('EPERM'))
    const resB = await runTool(b.tools, 'bash', { command: 'cmd', description: 'cmd' })
    expect(resB.isError).toBeUndefined()
    expect(textOf(resB)).toContain('ok')
    expect((resB.details as { exitCode: number }).exitCode).toBe(0)
  })

  it('ERT-BASH-06: non-zero exit and null exit_code map to isError and exitCode -1', async () => {
    const a = makeHarness()
    a.execSpawn.mockResolvedValue(makeModeAHandle({ exit_code: 7, log_bytes: 4 }))
    a.readBytes.mockResolvedValue({ data: enc.encode('err\n'), eof: true })
    const resA = await runTool(a.tools, 'bash', { command: 'fail', description: 'fail' })
    expect(resA.isError).toBe(true)
    expect((resA.details as { exitCode: number }).exitCode).toBe(7)
    expect(textOf(resA)).toContain('err')
    expect(a.remove).toHaveBeenCalledTimes(1)

    const b = makeHarness()
    b.execSpawn.mockResolvedValue(makeModeAHandle({ exit_code: null, log_bytes: 0 }))
    const resB = await runTool(b.tools, 'bash', { command: 'killed', description: 'killed' })
    expect((resB.details as { exitCode: number }).exitCode).toBe(-1)
    expect(textOf(resB)).toBe('(exit -1, no output)')
    expect(resB.isError).toBe(true)
    expect(b.remove).toHaveBeenCalledTimes(1)
  })

  it('ERT-BASH-07: missing or empty temp_dir falls back to /tmp with unique log paths', async () => {
    const h = makeHarness()
    await runTool(h.tools, 'bash', { command: 'one', description: 'one' })
    Object.assign(h.client, { info: { temp_dir: '' } })
    await runTool(h.tools, 'bash', { command: 'two', description: 'two' })

    const p0 = h.execSpawn.mock.calls[0]![0].log_path!
    const p1 = h.execSpawn.mock.calls[1]![0].log_path!
    for (const p of [p0, p1]) {
      expect(p.startsWith('/tmp/shuvix-exec-tools/')).toBe(true)
      expect(p.endsWith('.log')).toBe(true)
    }
    expect(p0).not.toBe(p1)
    expect(h.remove).toHaveBeenNthCalledWith(1, p0)
    expect(h.remove).toHaveBeenNthCalledWith(2, p1)
  })

  it('ERT-BASH-08: execSpawn rejection on log_path falls back once to 512 KiB stream mode', async () => {
    const h = makeHarness()
    h.execSpawn
      .mockRejectedValueOnce(new Error('EINVAL unknown field log_path'))
      .mockResolvedValueOnce({
        output: byteStream(['fallback-line\n']),
        kill: vi.fn(async () => undefined),
        waitExit: vi.fn(async () => ({ exit_code: 0 }))
      })

    const res = await runTool(h.tools, 'bash', { command: 'echo', description: 'echo' })
    expect(h.execSpawn).toHaveBeenCalledTimes(2)
    const second = h.execSpawn.mock.calls[1]![0]
    expect(second).not.toHaveProperty('log_path')
    expect(second).toMatchObject({
      stream_output: true,
      max_output_bytes: 512 * 1024,
      kill_on_disconnect: true
    })
    expect(h.stat).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.remove).not.toHaveBeenCalled()
    expect(textOf(res)).toContain('fallback-line')
    expect(res.details).toEqual({
      type: 'bash',
      exitCode: 0,
      cwd: DEFAULT_CWD,
      truncated: false
    })
  })

  it('ERT-BASH-09: handle exposing output stream uses stream text and never touches log file', async () => {
    const h = makeHarness()
    h.execSpawn.mockResolvedValue({
      output: byteStream(['streamed-1', 'streamed-2']),
      kill: vi.fn(async () => undefined),
      waitExit: vi.fn(async () => ({ exit_code: 0, log_bytes: 999 }))
    })

    const res = await runTool(h.tools, 'bash', { command: 'stream', description: 'stream' })
    expect(h.execSpawn).toHaveBeenCalledTimes(1)
    expect(h.stat).not.toHaveBeenCalled()
    expect(h.readBytes).not.toHaveBeenCalled()
    expect(h.remove).not.toHaveBeenCalled()
    expect(textOf(res)).toContain('streamed-1')
    expect(textOf(res)).toContain('streamed-2')
    expect((res.details as { truncated: boolean }).truncated).toBe(false)
  })

  it('ERT-BASH-10: abort sends SIGKILL to process group immediately, then rejects after 500ms grace', async () => {
    vi.useFakeTimers()
    const h = makeHarness()
    const kill = vi.fn(async () => undefined)
    h.execSpawn.mockResolvedValue({
      kill,
      waitExit: vi.fn(() => new Promise<never>(() => {}))
    })
    const ac = new AbortController()

    const p = runTool(h.tools, 'bash', { command: 'sleep 99', description: 'sleep' }, ac.signal)
    void p.catch(() => undefined)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.execSpawn).toHaveBeenCalledTimes(1)

    ac.abort()
    expect(kill).toHaveBeenCalledTimes(1)
    expect(kill).toHaveBeenCalledWith('SIGKILL', true)

    await vi.advanceTimersByTimeAsync(500)
    await expect(p).rejects.toThrow('Operation aborted')
    const logPath = h.execSpawn.mock.calls[0]![0].log_path!
    expect(h.remove).toHaveBeenCalledTimes(1)
    expect(h.remove).toHaveBeenCalledWith(logPath)
    expectNoErrorLog(h.onLog)
  })

  it('ERT-BASH-11: timeout clamps to minimum 5s then resolves exitCode 124 timed-out result', async () => {
    vi.useFakeTimers()
    const h = makeHarness()
    const kill = vi.fn(async () => undefined)
    h.execSpawn.mockResolvedValue({
      kill,
      waitExit: vi.fn(() => new Promise<never>(() => {}))
    })
    h.stat.mockResolvedValue({ exists: false })

    const p = runTool(h.tools, 'bash', {
      command: 'sleep 99',
      description: 'sleep',
      timeout: 1
    })
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.execSpawn).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3999)
    expect(kill).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(kill).toHaveBeenCalledTimes(1)
    expect(kill).toHaveBeenCalledWith('SIGKILL', true)

    await vi.advanceTimersByTimeAsync(500)
    const res = await p
    expect(res.isError).toBe(true)
    expect(res.details).toEqual({
      type: 'bash',
      exitCode: 124,
      cwd: DEFAULT_CWD,
      truncated: false
    })
    expect(textOf(res)).toContain('timed out')
    expect(h.remove).toHaveBeenCalledTimes(1)
  })

  it('ERT-BASH-12: real exit code 137 wins over 124 after timeout kill when process exits within grace', async () => {
    vi.useFakeTimers()
    const h = makeHarness()
    let resolveExit!: (ev: { exit_code: number | null; log_bytes?: number }) => void
    const exitPromise = new Promise<{ exit_code: number | null; log_bytes?: number }>((resolve) => {
      resolveExit = resolve
    })
    const kill = vi.fn(async () => {
      resolveExit({ exit_code: 137, log_bytes: 0 })
    })
    h.execSpawn.mockResolvedValue({ kill, waitExit: vi.fn(() => exitPromise) })

    const p = runTool(h.tools, 'bash', {
      command: 'sleep 99',
      description: 'sleep',
      timeout: 5
    })
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)

    await vi.advanceTimersByTimeAsync(5000)
    await vi.advanceTimersByTimeAsync(10)
    const res = await p

    expect((res.details as { exitCode: number }).exitCode).toBe(137)
    expect(res.isError).toBe(true)
    expect(textOf(res)).toContain('timed out after 5s')
    expect(h.remove).toHaveBeenCalledTimes(1)
  })

  it('ERT-BASH-13: cwd resolves against getDefaultCwd() rather than static defaultCwd', async () => {
    const h = makeHarness({ defaultCwd: '/ws', getDefaultCwd: () => '/ws/project-b' })

    const res = await runTool(h.tools, 'bash', {
      command: 'pwd',
      description: 'pwd',
      cwd: 'sub'
    })
    expect(h.execSpawn.mock.calls[0]?.[0].cwd).toBe('/ws/project-b/sub')
    expect(res.details).toEqual({
      type: 'bash',
      exitCode: 0,
      cwd: '/ws/project-b/sub',
      truncated: false
    })
  })
})
