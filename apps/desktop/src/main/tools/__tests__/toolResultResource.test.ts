/**
 * TR-SEC-01, TR-SEC-03 ~ TR-SEC-06 —— `ToolResultProvider` 与工具层访问/跨会话安全隔离单测。
 */
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { parseResourceUri } from '@shuvix/chat-protocol/resourceUri'
import { SepError, type ExecClient } from '@shuvix/exec-client'
import { createFileToolSuite, type FileToolDeps } from '@shuvix/agent-runtime'
import {
  executeTool,
  failureText,
  resultText
} from '@shuvix/agent-runtime/tools/testing/invokeTool'

const ROOT = mkdtempSync(join(tmpdir(), 'shuvix-tr-sec-'))
const SESSION_ID = 'sess-tr-self'
const OTHER_SESSION_ID = 'sess-tr-other'
const encoder = new TextEncoder()

interface FakeExecClientHandle {
  client: ExecClient
  files: Map<string, Uint8Array>
  stat: ReturnType<typeof vi.fn>
  readStream: ReturnType<typeof vi.fn>
  readdir: ReturnType<typeof vi.fn>
  grep: ReturnType<typeof vi.fn>
  writeBytes: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
}

function makeFakeExecClient(
  opts: {
    initialFiles?: Record<string, string>
    throwOnStat?: (path: string) => Error | null
  } = {}
): FakeExecClientHandle {
  const files = new Map<string, Uint8Array>()
  for (const [k, v] of Object.entries(opts.initialFiles ?? {})) {
    files.set(k, encoder.encode(v))
  }

  const stat = vi.fn(async (path: string) => {
    const injected = opts.throwOnStat?.(path)
    if (injected) throw injected
    if (files.has(path)) {
      const buf = files.get(path)!
      return { exists: true, is_file: true, is_dir: false, size: buf.byteLength, mtime_ms: 1000 }
    }
    const prefix = `${path.replace(/\/+$/, '')}/`
    for (const k of files.keys()) {
      if (k.startsWith(prefix)) {
        return { exists: true, is_file: false, is_dir: true, size: 0, mtime_ms: 1000 }
      }
    }
    return { exists: false }
  })

  const readStream = vi.fn(async function* (path: string): AsyncIterable<Uint8Array> {
    const buf = files.get(path)
    if (!buf) {
      throw new SepError({ code: 'ENOENT', message: `No such file: /var/execd/secret/${path}` })
    }
    yield buf
  })

  const readdir = vi.fn(async (path: string) => {
    const prefix = `${path.replace(/\/+$/, '')}/`
    const names = new Set<string>()
    for (const k of files.keys()) {
      if (!k.startsWith(prefix)) continue
      const rest = k.slice(prefix.length)
      const first = rest.split('/')[0]
      if (first) names.add(first)
    }
    if (names.size === 0) {
      throw new SepError({ code: 'ENOENT', message: `No such dir: /var/execd/secret/${path}` })
    }
    return [...names].map((name) => ({
      name,
      is_dir: false,
      is_file: true,
      is_symlink: false
    }))
  })

  const grep = vi.fn(
    async (params: {
      cwd: string
      target?: string
      pattern: string
      include?: string
      max_matches?: number
    }) => {
      const prefix = `${params.cwd.replace(/\/+$/, '')}/`
      const rx = new RegExp(params.pattern)
      const matches: Array<{ file: string; line: number; text: string }> = []
      for (const [k, buf] of files.entries()) {
        if (!k.startsWith(prefix)) continue
        const rel = k.slice(prefix.length)
        if (params.target && rel !== params.target) continue
        if (params.include && params.include === '*.log' && !rel.endsWith('.log')) continue
        const lines = new TextDecoder().decode(buf).split('\n')
        lines.forEach((line, idx) => {
          if (rx.test(line)) {
            matches.push({ file: rel, line: idx + 1, text: line })
          }
        })
      }
      return { matches: matches.slice(0, params.max_matches ?? 100), truncated: false }
    }
  )

  const writeBytes = vi.fn(async () => ({ bytes_written: 0, mtime_ms: 0 }))
  const remove = vi.fn(async () => undefined)

  const client = {
    stat,
    readStream,
    readdir,
    grep,
    writeBytes,
    remove
  } as unknown as ExecClient

  return { client, files, stat, readStream, readdir, grep, writeBytes, remove }
}

const clientsBySession = new Map<string, FakeExecClientHandle>()
const mockResolveSessionExecEnv = vi.fn(async (sessionId: string) => {
  const handle = clientsBySession.get(sessionId)
  if (!handle) throw new Error(`No fake ExecClient registered for session ${sessionId}`)
  return {
    envId: `env-${sessionId}`,
    kind: 'remote',
    workspaceMode: 'native',
    isolated: true,
    isRemote: true,
    client: handle.client,
    sysInfo: { shell: '/bin/sh' },
    mapHostPath: (p: string) => p,
    mapGuestPath: (p: string) => p
  }
})

const mockEnforceResource = vi.fn(
  async (_mode: string, _facts: unknown, _opts: unknown): Promise<void> => {}
)

vi.mock('../../services/sessionExecEnv', () => ({
  resolveSessionExecEnv: (sid: string) => mockResolveSessionExecEnv(sid)
}))

vi.mock('../../services/toolContext', () => ({
  resolveProjectConfig: () => ({ workingDirectory: ROOT, referenceDirs: [] }),
  assertReadAllowed: vi.fn(async () => {
    throw new Error('assertReadAllowed must not be called for shuvix:// URIs')
  }),
  getDesktopSecurityContext: () => ({
    enforceResource: mockEnforceResource
  }),
  TOOL_ABORTED: 'Aborted'
}))

vi.mock('../../services/toolRegistry', () => ({
  registerBuiltinTool: () => {}
}))

vi.mock('../../i18n', () => ({
  t: (key: string) => key
}))

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

vi.mock('electron', () => ({
  app: { getPath: () => ROOT, isPackaged: false, getVersion: () => '9.9.9' }
}))

vi.mock('../../utils/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/paths')>()
  return {
    ...actual,
    getToolResultsBase: () => join(ROOT, 'local_tool_results'),
    getSessionArtifactsDir: (sid: string) => join(ROOT, 'artifacts', sid),
    isSafeSessionId: (sid: string) => /^[A-Za-z0-9_-]+$/.test(sid)
  }
})

import { getDesktopResourceGateway } from '../../services/resourceWiring'
import { ListTool } from '../ls'
import { GrepTool } from '../grep'
import { GlobTool } from '../glob'
import type { ToolContext } from '../../services/toolContext'

let callSeq = 0
const nextId = (): string => `tr-sec-${++callSeq}`

function makeFileTools(sessionId: string): ReturnType<typeof createFileToolSuite> {
  const deps: FileToolDeps = {
    port: {
      stat: async () => {
        throw new Error('local fs.stat must not be called for shuvix://tool-result')
      },
      readTextLines: () => {
        throw new Error('local fs.readTextLines must not be called for shuvix://tool-result')
      },
      readFile: async () => {
        throw new Error('local fs.readFile must not be called for shuvix://tool-result')
      },
      readBytes: async () => {
        throw new Error('local fs.readBytes must not be called for shuvix://tool-result')
      },
      writeFile: async () => {
        throw new Error('local fs.writeFile must not be called for shuvix://tool-result')
      },
      readdir: async () => {
        throw new Error('local fs.readdir must not be called for shuvix://tool-result')
      }
    },
    resolvePath: (p) => p,
    guards: {
      hasReadTime: () => true,
      assertNotModifiedSinceRead: async () => {},
      recordRead: () => {},
      withFileLock: async (_path, fn) => await fn()
    },
    security: {
      enforcePath: vi.fn(async () => {
        throw new Error('enforcePath must not be called for shuvix://tool-result')
      }),
      enforceResource: mockEnforceResource
    } as unknown as FileToolDeps['security'],
    resources: getDesktopResourceGateway(sessionId),
    abortError: 'Aborted',
    labels: { read: 'Read', write: 'Write', edit: 'Edit', delete: 'Delete', move: 'Move' },
    descriptions: { read: 'Read', write: 'Write', edit: 'Edit', delete: 'Delete', move: 'Move' }
  }
  return createFileToolSuite(deps)
}

beforeEach(() => {
  clientsBySession.clear()
  mockResolveSessionExecEnv.mockClear()
  mockEnforceResource.mockReset()
  mockEnforceResource.mockResolvedValue(undefined)
})

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

describe('TR-SEC: ToolResultProvider 与跨会话安全隔离', () => {
  it('TR-SEC-01: ToolResultProvider.describe 产出准确安全事实且不泄露物理路径；非法 sessionId 返回 null', async () => {
    const gw = getDesktopResourceGateway(SESSION_ID)

    // 当前会话 0 段、1 段、显式 2 段
    const rootFacts = await gw.describe(parseResourceUri('shuvix://tool-result')!)
    expect(rootFacts).toEqual({
      kind: 'tool-result',
      uri: `shuvix://tool-result/${SESSION_ID}`,
      target: SESSION_ID,
      readonly: true,
      owned: true,
      enabled: true,
      displayLabel: `tool results (${SESSION_ID})`
    })

    const ownOneSeg = await gw.describe(parseResourceUri('shuvix://tool-result/a.log')!)
    expect(ownOneSeg).toEqual({
      kind: 'tool-result',
      uri: `shuvix://tool-result/${SESSION_ID}/a.log`,
      target: SESSION_ID,
      relPath: 'a.log',
      readonly: true,
      owned: true,
      enabled: true,
      displayLabel: 'tool result a.log'
    })

    const ownTwoSeg = await gw.describe(
      parseResourceUri(`shuvix://tool-result/${SESSION_ID}/a.log`)!
    )
    expect(ownTwoSeg).toEqual(ownOneSeg)

    // 跨会话
    const crossFacts = await gw.describe(
      parseResourceUri(`shuvix://tool-result/${OTHER_SESSION_ID}/a.log`)!
    )
    expect(crossFacts).toEqual({
      kind: 'tool-result',
      uri: `shuvix://tool-result/${OTHER_SESSION_ID}/a.log`,
      target: OTHER_SESSION_ID,
      relPath: 'a.log',
      readonly: true,
      owned: false,
      enabled: false,
      displayLabel: 'tool result a.log'
    })
    expect(crossFacts!.displayLabel).not.toMatch(/\/Users\/|\/tmp\/|\/var\/|tool_results/)

    // 非法 sessionId（当前会话 id 非法，或显式目标 sessionId 非法）返回 null
    const badGw = getDesktopResourceGateway('../bad-session')
    expect(await badGw.describe(parseResourceUri('shuvix://tool-result')!)).toBeNull()
    expect(await badGw.describe(parseResourceUri('shuvix://tool-result/a.log')!)).toBeNull()
    expect(await gw.describe(parseResourceUri('shuvix://tool-result/bad$id/a.log')!)).toBeNull()
  })

  it('TR-SEC-03: 只读写入拒绝 — write / edit / delete / move 操作 shuvix://tool-result/... 一律拒绝且不触发执行面写删', async () => {
    const selfExec = makeFakeExecClient({
      initialFiles: {
        [`shuvix://tool-result/${SESSION_ID}/a.log`]: 'hello world\n'
      }
    })
    clientsBySession.set(SESSION_ID, selfExec)

    const suite = makeFileTools(SESSION_ID)

    expect(
      await failureText(
        executeTool(suite.write, nextId(), {
          path: 'shuvix://tool-result/a.log',
          content: 'hacked'
        })
      )
    ).toMatch(/read-only|cannot modify/i)

    expect(
      await failureText(
        executeTool(suite.edit, nextId(), {
          path: 'shuvix://tool-result/a.log',
          oldText: 'hello',
          newText: 'hacked'
        })
      )
    ).toMatch(/read-only|cannot modify/i)

    expect(
      await failureText(
        executeTool(suite.delete, nextId(), {
          path: 'shuvix://tool-result/a.log'
        })
      )
    ).toMatch(/read-only|not supported|cannot modify/i)

    expect(
      await failureText(
        executeTool(suite.move, nextId(), {
          from: 'shuvix://tool-result/a.log',
          to: 'shuvix://tool-result/b.log'
        })
      )
    ).toMatch(/read-only|not supported|cannot modify/i)

    expect(selfExec.writeBytes).not.toHaveBeenCalled()
    expect(selfExec.remove).not.toHaveBeenCalled()
  })

  it('TR-SEC-04: 本会话 read / ls / grep / glob 路由到会话 ExecClient（过滤隐藏与 .invocation.txt、不触碰控制面目录）', async () => {
    const selfExec = makeFakeExecClient({
      initialFiles: {
        [`shuvix://tool-result/${SESSION_ID}/a.log`]: 'line1\nneedle-self\nline3\nline4\n',
        [`shuvix://tool-result/${SESSION_ID}/b.txt`]: 'plain text\n',
        [`shuvix://tool-result/${SESSION_ID}/.hidden`]: 'secret\n',
        [`shuvix://tool-result/${SESSION_ID}/call_1.invocation.txt`]: 'cd /tmp\n'
      }
    })
    const otherExec = makeFakeExecClient({
      initialFiles: {
        [`shuvix://tool-result/${OTHER_SESSION_ID}/other.log`]: 'needle-other\n'
      }
    })
    clientsBySession.set(SESSION_ID, selfExec)
    clientsBySession.set(OTHER_SESSION_ID, otherExec)

    const suite = makeFileTools(SESSION_ID)
    const ctx: ToolContext = { sessionId: SESSION_ID }
    const lsTool = new ListTool(ctx)
    const grepTool = new GrepTool(ctx)
    const globTool = new GlobTool(ctx)

    // 1. read with offset & limit
    const readRes = await executeTool(suite.read, nextId(), {
      path: 'shuvix://tool-result/a.log',
      offset: 2,
      limit: 2
    })
    expect(readRes.isError).toBeFalsy()
    const readOut = resultText(readRes)
    expect(readOut).toContain('needle-self')
    expect(readOut).toContain('line3')
    expect(readOut).not.toContain('line1')
    expect(readOut).not.toContain('line4')
    expect(selfExec.readStream).toHaveBeenCalledWith(`shuvix://tool-result/${SESSION_ID}/a.log`)

    // 2. ls 过滤隐藏文件与 .invocation.txt
    const lsRes = await executeTool(lsTool, nextId(), { path: 'shuvix://tool-result' })
    expect(lsRes.isError).toBeFalsy()
    const lsOut = resultText(lsRes)
    expect(lsOut).toContain('a.log')
    expect(lsOut).toContain('b.txt')
    expect(lsOut).not.toContain('.hidden')
    expect(lsOut).not.toContain('.invocation.txt')

    // 3. ls 空目录返回空列表（不抛错）
    const emptyExec = makeFakeExecClient()
    clientsBySession.set('sess-empty', emptyExec)
    const emptyLs = await executeTool(new ListTool({ sessionId: 'sess-empty' }), nextId(), {
      path: 'shuvix://tool-result'
    })
    expect(emptyLs.isError).toBeFalsy()
    expect(resultText(emptyLs)).toContain('(no files)')

    // 4. grep 本会话返回 shuvix://tool-result/<file>，跨会话返回 shuvix://tool-result/<otherSid>/<file>
    const grepSelf = await executeTool(grepTool, nextId(), {
      path: 'shuvix://tool-result',
      pattern: 'needle-'
    })
    expect(grepSelf.isError).toBeFalsy()
    expect(resultText(grepSelf)).toContain('shuvix://tool-result/a.log')

    const gw = getDesktopResourceGateway(SESSION_ID)
    const crossGrep = await gw.grep(
      parseResourceUri(`shuvix://tool-result/${OTHER_SESSION_ID}/other.log`)!,
      { pattern: 'needle-', limit: 10 }
    )
    expect(crossGrep.matches).toHaveLength(1)
    expect(crossGrep.matches[0].uri).toBe(`shuvix://tool-result/${OTHER_SESSION_ID}/other.log`)

    // 5. glob 匹配 *.log
    const globRes = await executeTool(globTool, nextId(), {
      path: 'shuvix://tool-result',
      pattern: '*.log'
    })
    expect(globRes.isError).toBeFalsy()
    const globOut = resultText(globRes)
    expect(globOut).toContain('a.log')
    expect(globOut).not.toContain('b.txt')

    // 控制面本地 tool_results 目录从未被触碰
    expect(existsSync(join(ROOT, 'local_tool_results'))).toBe(false)
  })

  it('TR-SEC-05: 跨会话按目标会话解析 ExecClient；缺失文件报 Resource not found 且底层物理路径经 ResourceRegistry 脱敏', async () => {
    const selfExec = makeFakeExecClient()
    const otherExec = makeFakeExecClient({
      initialFiles: {
        [`shuvix://tool-result/${OTHER_SESSION_ID}/remote.log`]: 'from-other-execd\n'
      },
      throwOnStat: (p) =>
        p.endsWith('/boom.log')
          ? Object.assign(
              new Error('EIO: failed reading /var/private/execd-host/tool_results/boom.log'),
              { code: 'EIO' }
            )
          : null
    })
    clientsBySession.set(SESSION_ID, selfExec)
    clientsBySession.set(OTHER_SESSION_ID, otherExec)

    const suite = makeFileTools(SESSION_ID)

    // 1. 跨会话读取走 OTHER_SESSION_ID 对应的 ExecClient，不走 SESSION_ID 的
    const crossRead = await executeTool(suite.read, nextId(), {
      path: `shuvix://tool-result/${OTHER_SESSION_ID}/remote.log`
    })
    expect(crossRead.isError).toBeFalsy()
    expect(resultText(crossRead)).toContain('from-other-execd')
    expect(mockResolveSessionExecEnv).toHaveBeenCalledWith(OTHER_SESSION_ID)
    expect(selfExec.readStream).not.toHaveBeenCalled()
    expect(otherExec.readStream).toHaveBeenCalledWith(
      `shuvix://tool-result/${OTHER_SESSION_ID}/remote.log`
    )

    // 2. 不存在文件明确报 Resource not found: shuvix://tool-result/...
    expect(
      await failureText(
        executeTool(suite.read, nextId(), {
          path: 'shuvix://tool-result/missing.log'
        })
      )
    ).toBe('Resource not found: shuvix://tool-result/missing.log')

    // 3. 底层含物理路径的错误经 ResourceRegistry 脱敏
    const errText = await failureText(
      executeTool(suite.read, nextId(), {
        path: `shuvix://tool-result/${OTHER_SESSION_ID}/boom.log`
      })
    )
    expect(errText).toContain(`shuvix://tool-result/${OTHER_SESSION_ID}/boom.log`)
    expect(errText).not.toContain('/var/private/execd-host')
  })

  it('TR-SEC-06: 跨会话不存在文件无存在性侧信道 — 先触发 enforceResource(owned: false)，拒绝时不调用 stat/readStream', async () => {
    const otherExec = makeFakeExecClient() // nonexistent.log 不存在
    clientsBySession.set(OTHER_SESSION_ID, otherExec)

    mockEnforceResource.mockRejectedValueOnce(
      new Error('User denied access to tool result nonexistent.log')
    )

    const suite = makeFileTools(SESSION_ID)
    const errText = await failureText(
      executeTool(suite.read, nextId(), {
        path: `shuvix://tool-result/${OTHER_SESSION_ID}/nonexistent.log`
      })
    )

    expect(errText).toContain('User denied access')
    expect(errText).not.toMatch(/not found|ENOENT/i)

    expect(mockEnforceResource).toHaveBeenCalledTimes(1)
    expect(mockEnforceResource).toHaveBeenCalledWith(
      'read',
      expect.objectContaining({
        kind: 'tool-result',
        target: OTHER_SESSION_ID,
        owned: false,
        enabled: false
      }),
      expect.anything()
    )
    // 拒绝时严禁探测执行面文件存在性
    expect(otherExec.stat).not.toHaveBeenCalled()
    expect(otherExec.readStream).not.toHaveBeenCalled()
  })
})
