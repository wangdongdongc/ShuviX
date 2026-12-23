import { describe, expect, it, vi } from 'vitest'
import { resolveBuiltinToolPresentations } from '@shuvix/chat-protocol/builtinToolPresentations'
import {
  DEFAULT_HOST_CAPABILITIES,
  getHostCapabilities,
  IOS_HOST_CAPABILITIES
} from '@shuvix/chat-protocol/hostCapabilities'
import zhLocale from '@shuvix/chat-protocol/i18n/locales/zh.json'
import { createExecRuntimeTools, type ExecRuntimeClient } from '../../tools/execRuntimeTools'
import {
  buildMultimodalUserInput,
  getSessionContextStatus,
  rollbackSessionMessage
} from '../coreSessionOps'
import type { SessionHost } from '../../durable/sessionHost'

function lookupZh(key: string): string {
  let cur: unknown = zhLocale
  for (const part of key.split('.')) {
    if (!cur || typeof cur !== 'object') return key
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === 'string' ? cur : key
}

function makeMockClient(overrides: Partial<ExecRuntimeClient> = {}): ExecRuntimeClient {
  const files = new Map<string, Uint8Array>()
  return {
    stat: vi.fn(async (p) => {
      const data = files.get(p)
      return data
        ? { exists: true, is_dir: false, size: data.byteLength }
        : { exists: false, is_dir: false, size: 0 }
    }),
    readdir: vi.fn(async () => []),
    readBytes: vi.fn(async (p, off, len) => {
      const data = files.get(p) ?? new Uint8Array()
      const slice = data.subarray(off, off + len)
      return { data: slice, eof: off + slice.byteLength >= data.byteLength }
    }),
    writeBytes: vi.fn(async (p, data) => {
      files.set(p, data)
    }),
    rename: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    listFiles: vi.fn(async () => ({ files: [] })),
    grep: vi.fn(async () => ({ matches: [] })),
    execSpawn: vi.fn(async () => ({
      output: (async function* () {
        yield new TextEncoder().encode('hello\n')
      })(),
      kill: vi.fn(async () => undefined),
      waitExit: vi.fn(async () => ({ exit_code: 0 }))
    })),
    ...overrides
  }
}

describe('Shared Host Conformance Suite', () => {
  it('HC-01 resolveBuiltinToolPresentations resolves localized bash terminal & highlight config', () => {
    const map = resolveBuiltinToolPresentations(lookupZh)
    expect(map.bash?.label).toBe('命令')
    expect(map.bash?.icon).toBe('Terminal')
    expect(map.bash?.detailView).toBe('terminal')
    expect(map.bash?.formItems?.[0]?.renderer).toEqual({
      type: 'code',
      language: 'bash',
      wrap: true,
      lineNumbers: true
    })
    for (const name of ['read', 'write', 'edit', 'ls', 'grep', 'glob', 'move', 'delete']) {
      expect(map[name]?.label).toBeTruthy()
      expect(map[name]?.label).not.toBe(name)
    }
  })

  it('HC-02 HostCapabilities defaults all true on desktop and disables desktop-only domains on iOS', () => {
    const def = getHostCapabilities()
    expect(def).toEqual(DEFAULT_HOST_CAPABILITIES)
    expect(Object.values(def).every(Boolean)).toBe(true)

    const ios = getHostCapabilities(IOS_HOST_CAPABILITIES)
    expect(ios.browserView).toBe(false)
    expect(ios.mcpExternal).toBe(true)
    expect(ios.mcpStdio).toBe(false)
    expect(ios.projectExtensions).toBe(true)
    expect(ios.networkServer).toBe(false)
    expect(ios.widgets).toBe(false)
  })

  it('HC-03 createExecRuntimeTools registers 9 tools with replay:safe on read-only tools', () => {
    const tools = createExecRuntimeTools({
      getClient: async () => makeMockClient(),
      defaultCwd: '/data/workspace'
    })
    const byName = new Map(tools.map((t) => [t.name, t]))
    expect(tools).toHaveLength(9)
    for (const ro of ['read', 'ls', 'grep', 'glob']) {
      expect(byName.get(ro)?.replay).toBe('safe')
    }
    expect(byName.get('bash')?.replay).toBeUndefined()
  })

  it('HC-04 bash returns TerminalView details and honors abortSignal with SIGKILL', async () => {
    const killSpy = vi.fn(async () => undefined)
    const client = makeMockClient({
      execSpawn: vi.fn(async () => ({
        output: (async function* () {
          yield new TextEncoder().encode('ok-output')
        })(),
        kill: killSpy,
        waitExit: vi.fn(async () => ({ exit_code: 0 }))
      }))
    })
    const tools = createExecRuntimeTools({
      getClient: async () => client,
      defaultCwd: '/data/workspace'
    })
    const bash = tools.find((t) => t.name === 'bash')!
    const okRes = (await bash.execute(
      { command: 'echo ok', description: 'test' },
      {} as never,
      {} as never
    )) as { output: Array<{ text: string }>; details: Record<string, unknown>; isError?: boolean }
    expect(okRes.isError).toBeUndefined()
    expect(okRes.details).toEqual({
      type: 'bash',
      exitCode: 0,
      cwd: '/data/workspace',
      truncated: false
    })

    // Abort mid-command must send SIGKILL and throw abort error
    const ac = new AbortController()
    const hangingClient = makeMockClient({
      execSpawn: vi.fn(async () => ({
        output: {
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise<IteratorResult<Uint8Array>>(() => {})
          })
        },
        kill: killSpy,
        waitExit: vi.fn(() => new Promise<{ exit_code: number | null }>(() => {}))
      }))
    })
    const bashHang = createExecRuntimeTools({
      getClient: async () => hangingClient,
      defaultCwd: '/data/workspace'
    }).find((t) => t.name === 'bash')!

    const p = bashHang.execute(
      { command: 'sleep 999', description: 'hang' },
      {} as never,
      { abortSignal: ac.signal } as never
    )
    setTimeout(() => ac.abort(), 20)
    await expect(p).rejects.toThrow('Operation aborted')
    expect(killSpy).toHaveBeenCalledWith('SIGKILL', true)
  })

  it('HC-05 read rejects binary files and edit checks uniqueness + emits Unified Diff', async () => {
    const client = makeMockClient()
    await client.writeBytes('/data/workspace/bin.dat', new Uint8Array([0x7f, 0x45, 0x00, 0x46]))
    await client.writeBytes(
      '/data/workspace/app.txt',
      new TextEncoder().encode('alpha\nbeta\nalpha\n')
    )
    const tools = createExecRuntimeTools({
      getClient: async () => client,
      defaultCwd: '/data/workspace'
    })
    const readTool = tools.find((t) => t.name === 'read')!
    const editTool = tools.find((t) => t.name === 'edit')!

    const binRes = (await readTool.execute({ path: 'bin.dat' }, {} as never, {} as never)) as {
      isError?: boolean
      output: Array<{ text: string }>
    }
    expect(binRes.isError).toBe(true)
    expect(binRes.output[0].text).toContain('Binary file')

    // Ambiguous edit must fail safely
    const ambigRes = (await editTool.execute(
      { path: 'app.txt', oldText: 'alpha', newText: 'gamma' },
      {} as never,
      {} as never
    )) as { isError?: boolean; output: Array<{ text: string }> }
    expect(ambigRes.isError).toBe(true)
    expect(ambigRes.output[0].text).toContain('multiple locations')

    // Unique edit succeeds with unified diff details
    const okEdit = (await editTool.execute(
      { path: 'app.txt', oldText: 'beta', newText: 'BETA' },
      {} as never,
      {} as never
    )) as { isError?: boolean; details?: { diff?: string } }
    expect(okEdit.isError).toBeUndefined()
    expect(okEdit.details?.diff).toContain('-beta')
    expect(okEdit.details?.diff).toContain('+BETA')
  })

  it('HC-06 coreSessionOps handles multimodal inputs, strict rollback IDs, and safe contextStatus fallback', async () => {
    expect(buildMultimodalUserInput('hi')).toBe('hi')
    expect(buildMultimodalUserInput('look', [{ data: 'AAA=', mimeType: 'image/png' }])).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', data: 'AAA=', mimeType: 'image/png' }
    ])

    const peek = vi.fn(async () => undefined)
    const fakeHost = { peek } as unknown as SessionHost
    expect(await rollbackSessionMessage(fakeHost, 's1', '0')).toEqual({ success: false })
    expect(await rollbackSessionMessage(fakeHost, 's1', '-3')).toEqual({ success: false })
    expect(await rollbackSessionMessage(fakeHost, 's1', '1.5')).toEqual({ success: false })
    expect(await rollbackSessionMessage(fakeHost, 's1', 'abc')).toEqual({ success: false })
    expect(peek).not.toHaveBeenCalled()

    const ctx = await getSessionContextStatus(fakeHost, 's1', 9)
    expect(ctx.toolCount).toBe(9)
    expect(ctx.systemPrompt).toEqual({ frozen: false, stale: [] })
  })
})
