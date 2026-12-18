/**
 * iOS 工具安全门：真实共享 wrapper / Exec 工具 / SessionRedaction。
 * 记录型 SecurityContext 只用于精确观察 PEP 顺序；策略适用域另用真实共享引擎验证。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable'
import type { AclEntry } from '@shuvix/chat-protocol/sessionAcl'
import { pathAclView } from '@shuvix/chat-protocol/sessionAcl'
import {
  createExecRuntimeTools,
  createRedactionCrypto,
  createSecurityContext,
  egressDecisionOf,
  initShellParser,
  type EnforceOpts,
  type EnforceOutcome,
  type ExecRuntimeClient,
  type SecurityContext,
  type SecurityEnvironment,
  type SecurityObject,
  type SessionRedaction
} from '@shuvix/agent-runtime'
import { loadShellParserWasmFromNodeModules } from '../../../../../packages/agent-runtime/src/security/shell/nodeWasm'
import {
  makeHost,
  registerHostCleanup
} from '../../../../../packages/agent-runtime/src/durable/__tests__/support/host'
import { readIosBuiltinPolicyMd } from '../iosBuiltinRegistries'
import { createIosSecurityContext, wrapIosTool } from '../iosSecurity'
import { iosShellParser } from '../iosShellParser'

registerHostCleanup()

beforeAll(async () => {
  await initShellParser(loadShellParserWasmFromNodeModules())
})

beforeEach(() => {
  // WASM 字节加载是 iOS 宿主边界；分析仍使用上面初始化的真实共享 parser。
  vi.spyOn(iosShellParser, 'ensureReady').mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

const WORKSPACE = '/data/workspace'
const KEY = Uint8Array.from({ length: 32 }, (_, index) => 0x20 + index)
const API = { callId: 'call-1', taskId: 'task-1', conversationId: 7 } as never
const CONTEXT = { abortSignal: new AbortController().signal } as never
let nextSession = 0

function makeClient(): ExecRuntimeClient {
  const text = new TextEncoder().encode('old text\n')
  return {
    stat: vi.fn(async (path) => ({
      exists: true,
      is_dir: path === WORKSPACE || path.endsWith('/dir'),
      size: text.byteLength
    })),
    readdir: vi.fn(async () => []),
    readBytes: vi.fn(async (_path, offset, length) => ({
      data: text.subarray(offset, offset + length),
      eof: offset + length >= text.byteLength
    })),
    writeBytes: vi.fn(async () => undefined),
    rename: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    listFiles: vi.fn(async () => ({ files: [] })),
    grep: vi.fn(async () => ({ matches: [] })),
    execSpawn: vi.fn(async () => ({
      output: (async function* () {})(),
      kill: vi.fn(async () => undefined),
      waitExit: vi.fn(async () => ({ exit_code: 0 }))
    }))
  }
}

interface Rig {
  events: string[]
  redaction: SessionRedaction
  rawTools: Map<string, ToolRegistration>
  wrappedTools: Map<string, ToolRegistration>
  client: ExecRuntimeClient
  realPath: ReturnType<typeof vi.fn<(path: string) => Promise<string>>>
  enforceInvocation: ReturnType<typeof vi.fn<(opts: EnforceOpts) => Promise<EnforceOutcome>>>
  enforcePath: ReturnType<
    typeof vi.fn<(mode: 'read' | 'write', path: string, opts: EnforceOpts) => Promise<void>>
  >
  enforceCommand: ReturnType<
    typeof vi.fn<
      (
        object: { command: string; cwd?: string; sandboxed?: boolean },
        opts: EnforceOpts
      ) => Promise<EnforceOutcome>
    >
  >
  onPathError: ReturnType<typeof vi.fn<(message: string) => void>>
  execute(toolName: string, args: unknown): Promise<ToolExecutionResult>
}

async function makeRig(): Promise<Rig> {
  const id = `ios-security-${nextSession++}`
  const testHost = await makeHost({
    ephemeral: [id],
    redaction: createRedactionCrypto({ key: KEY })
  })
  const redaction = (await testHost.open(id)).redaction!
  const events: string[] = []
  const originalRestore = redaction.restoreJson.bind(redaction)
  vi.spyOn(redaction, 'restoreJson').mockImplementation(async (args, opts) => {
    events.push('restore')
    return await originalRestore(args, opts)
  })

  const enforceInvocation = vi.fn(async (_opts: EnforceOpts): Promise<EnforceOutcome> => {
    events.push('invocation')
    return { status: 'allowed' }
  })
  const enforcePath = vi.fn(
    async (mode: 'read' | 'write', path: string, _opts: EnforceOpts): Promise<void> => {
      events.push(`path:${mode}:${path}`)
    }
  )
  const enforceCommand = vi.fn(
    async (
      _object: { command: string; cwd?: string; sandboxed?: boolean },
      _opts: EnforceOpts
    ): Promise<EnforceOutcome> => {
      events.push('command')
      return { status: 'allowed' }
    }
  )
  const security = {
    enforceInvocation,
    enforcePath,
    enforceCommand
  } as unknown as SecurityContext
  const realPath = vi.fn(async (path: string): Promise<string> => {
    events.push(`realpath:${path}`)
    return path.replace('/links/', '/resolved/')
  })
  const onPathError = vi.fn<(message: string) => void>()
  const client = makeClient()
  const raw = createExecRuntimeTools({
    getClient: async () => {
      events.push('original')
      return client
    },
    defaultCwd: WORKSPACE
  })
  const wrapped = raw.map((tool) =>
    wrapIosTool(tool, {
      sessionId: id,
      workspaceDir: WORKSPACE,
      redaction: () => redaction,
      security: () => security,
      realPath,
      onRedactionError: vi.fn(),
      onPathError
    })
  )
  const wrappedTools = new Map(wrapped.map((tool) => [tool.name!, tool]))

  return {
    events,
    redaction,
    rawTools: new Map(raw.map((tool) => [tool.name!, tool])),
    wrappedTools,
    client,
    realPath,
    enforceInvocation,
    enforcePath,
    enforceCommand,
    onPathError,
    execute: async (toolName, args) =>
      (await wrappedTools.get(toolName)!.execute(args, API, CONTEXT)) as ToolExecutionResult
  }
}

const cases: Array<{
  name: string
  args: Record<string, unknown>
  middle: string[]
}> = [
  { name: 'bash', args: { command: 'echo ok', description: 'test' }, middle: ['command'] },
  {
    name: 'read',
    args: { path: 'file.txt' },
    middle: ['realpath:/data/workspace/file.txt', 'path:read:/data/workspace/file.txt']
  },
  {
    name: 'write',
    args: { path: 'file.txt', content: 'new text' },
    middle: ['realpath:/data/workspace/file.txt', 'path:write:/data/workspace/file.txt']
  },
  {
    name: 'edit',
    args: { path: 'file.txt', oldText: 'old', newText: 'new' },
    middle: ['realpath:/data/workspace/file.txt', 'path:write:/data/workspace/file.txt']
  },
  {
    name: 'ls',
    args: { path: '.' },
    middle: ['realpath:/data/workspace', 'path:read:/data/workspace']
  },
  {
    name: 'grep',
    args: { path: '.', pattern: 'old' },
    middle: ['realpath:/data/workspace', 'path:read:/data/workspace']
  },
  {
    name: 'glob',
    args: { path: '.', pattern: '*.ts' },
    middle: ['realpath:/data/workspace', 'path:read:/data/workspace']
  },
  {
    name: 'move',
    args: { from: 'from.txt', to: 'to.txt' },
    middle: [
      'realpath:/data/workspace/from.txt',
      'path:write:/data/workspace/from.txt',
      'realpath:/data/workspace/to.txt',
      'path:write:/data/workspace/to.txt'
    ]
  },
  {
    name: 'delete',
    args: { path: 'file.txt' },
    middle: ['realpath:/data/workspace/file.txt', 'path:write:/data/workspace/file.txt']
  }
]

describe('wrapIosTool · 九工具执行矩阵', () => {
  it.each(cases)('$name：restore → invocation → path/command → 原工具', async (testCase) => {
    const rig = await makeRig()
    const raw = rig.rawTools.get(testCase.name)!
    const wrapped = rig.wrappedTools.get(testCase.name)!

    const result = await rig.execute(testCase.name, testCase.args)

    expect(result.isError).not.toBe(true)
    expect(rig.events).toEqual(['restore', 'invocation', ...testCase.middle, 'original'])
    expect(rig.enforceInvocation.mock.calls[0][0]).toMatchObject({
      toolCallId: 'call-1',
      taskId: 'task-1',
      conversationId: 7,
      toolName: testCase.name,
      abortError: 'Aborted',
      onOther: 'return'
    })
    expect(rig.enforceInvocation.mock.calls[0][0].restored).toBeUndefined()
    // Object.create 保留工具元数据，只替换执行点。
    expect(Object.getPrototypeOf(wrapped)).toBe(raw)
    expect(wrapped).not.toBe(raw)
    expect(wrapped.name).toBe(raw.name)
    expect(wrapped.description).toBe(raw.description)
    expect(wrapped.parameters).toBe(raw.parameters)
    expect(wrapped.replay).toBe(raw.replay)
  })

  it('还原后的参数与 tool.restored 同到 invocation/path 门，原工具收到真值', async () => {
    const rig = await makeRig()
    const value = 'write-secret-🔐'
    const [masked] = await rig.redaction.maskComposerTexts([value], [{ value, category: 'SECRET' }])
    const placeholder = masked.match(/\{\{REDACTED_SECRET_[a-z2-7]{8}\}\}/)![0]
    const execute = vi.spyOn(rig.rawTools.get('write')!, 'execute')

    await rig.execute('write', { path: 'secret.txt', content: `prefix ${placeholder}` })

    expect(rig.enforceInvocation.mock.calls[0][0].restored).toEqual(['SECRET'])
    expect(rig.enforcePath.mock.calls[0][2].restored).toEqual(['SECRET'])
    expect(execute.mock.calls[0][0]).toEqual({
      path: 'secret.txt',
      content: `prefix ${value}`
    })
    const written = (rig.client.writeBytes as ReturnType<typeof vi.fn>).mock.calls[0][1]
    expect(new TextDecoder().decode(written as Uint8Array)).toBe(`prefix ${value}`)
  })

  it('bash 的 restored 到命令门，Unkernel 命令恒报 sandboxed=true', async () => {
    const rig = await makeRig()
    const value = 'command-secret'
    const [masked] = await rig.redaction.maskComposerTexts([value], [{ value, category: 'SECRET' }])
    const placeholder = masked.match(/\{\{REDACTED_SECRET_[a-z2-7]{8}\}\}/)![0]

    await rig.execute('bash', {
      command: `printf '%s' '${placeholder}'`,
      description: 'print restored value',
      cwd: 'subdir'
    })

    const command = rig.enforceCommand.mock.calls[0][0]
    const opts = rig.enforceCommand.mock.calls[0][1]
    expect(command.command).toContain(value)
    expect(command.command).not.toContain(placeholder)
    expect(command.cwd).toBe('/data/workspace/subdir')
    expect(command.sandboxed).toBe(true)
    expect(opts.restored).toEqual(['SECRET'])
  })

  it('realPath 先异步完成再判路径；path 用真实去处，requestedPath/displayPath 保留请求写法', async () => {
    const rig = await makeRig()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let reached!: () => void
    const reachedRealPath = new Promise<void>((resolve) => {
      reached = resolve
    })
    rig.realPath.mockImplementation(async (path: string) => {
      reached()
      await gate
      return path.replace('/links/', '/resolved/')
    })

    const running = rig.execute('read', { path: 'links/input.txt' })
    await reachedRealPath
    await Promise.resolve()
    expect(rig.enforcePath).not.toHaveBeenCalled()
    release()
    await running

    expect(rig.realPath).toHaveBeenCalledWith('/data/workspace/links/input.txt')
    expect(rig.enforcePath).toHaveBeenCalledWith(
      'read',
      '/data/workspace/resolved/input.txt',
      expect.objectContaining({
        displayPath: 'links/input.txt',
        requestedPath: '/data/workspace/links/input.txt',
        onOther: 'throw'
      })
    )
  })

  it('realPath 失败时记录诊断并按 requestedPath 判定，不直接执行原工具', async () => {
    const rig = await makeRig()
    rig.realPath.mockRejectedValue(new Error('realpath unavailable'))

    await rig.execute('write', { path: 'fallback.txt', content: 'value' })

    expect(rig.onPathError).toHaveBeenCalledWith(
      expect.stringContaining('cannot resolve /data/workspace/fallback.txt')
    )
    expect(rig.enforcePath).toHaveBeenCalledWith(
      'write',
      '/data/workspace/fallback.txt',
      expect.objectContaining({ requestedPath: '/data/workspace/fallback.txt' })
    )
    expect(rig.events.at(-1)).toBe('original')
  })

  it.each(['invocation', 'command'] as const)('%s feedback 不执行原工具', async (gate) => {
    const rig = await makeRig()
    const mock = gate === 'invocation' ? rig.enforceInvocation : rig.enforceCommand
    mock.mockResolvedValue({ status: 'feedback', text: `use another ${gate}` })

    const result = await rig.execute('bash', { command: 'echo no', description: 'test' })

    expect(result.isError).not.toBe(true)
    expect(result.output).toEqual([
      {
        type: 'text',
        text: `Tool was not executed. User responded with feedback instead:\nuse another ${gate}`
      }
    ])
    expect(rig.events).not.toContain('original')
    if (gate === 'invocation') expect(rig.enforceCommand).not.toHaveBeenCalled()
  })

  it.each(['invocation', 'command'] as const)('%s deny/throw 不执行原工具', async (gate) => {
    const rig = await makeRig()
    const mock = gate === 'invocation' ? rig.enforceInvocation : rig.enforceCommand
    mock.mockRejectedValue(new Error(`denied at ${gate}`))

    const result = await rig.execute('bash', { command: 'echo no', description: 'test' })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.output)).toContain(`denied at ${gate}`)
    expect(rig.events).not.toContain('original')
  })

  it('路径门拒绝时写工具没有副作用', async () => {
    const rig = await makeRig()
    rig.enforcePath.mockRejectedValue(new Error('path denied'))

    const result = await rig.execute('write', { path: 'denied.txt', content: 'no' })

    expect(result.isError).toBe(true)
    expect(rig.client.writeBytes).not.toHaveBeenCalled()
    expect(rig.events).not.toContain('original')
  })

  it('不可还原的参数在 invocation 之前阻止', async () => {
    const rig = await makeRig()
    const placeholder = '{{REDACTED_SECRET_aaaaaaaa}}'
    ;(await rig.redaction.table()).put(placeholder, { category: 'SECRET', rule: 'user' })

    const result = await rig.execute('write', { path: 'file.txt', content: placeholder })

    expect(result.isError).toBe(true)
    expect(rig.enforceInvocation).not.toHaveBeenCalled()
    expect(rig.events).toEqual(['restore'])
    expect(rig.client.writeBytes).not.toHaveBeenCalled()
  })
})

function aclEntry(target: string, access: 'read' | 'write'): AclEntry {
  return {
    id: `acl-${target}`,
    sessionId: 'policy-session',
    kind: 'path',
    target,
    access,
    source: access === 'write' && target === WORKSPACE ? 'workdir' : 'user',
    sourceKey: '',
    createdAt: 1,
    updatedAt: 1
  }
}

function realSecurity(host: SecurityEnvironment['host']): SecurityContext {
  const entries = [aclEntry(WORKSPACE, 'write'), aclEntry('/tmp', 'write')]
  if (host === 'ios') {
    return createIosSecurityContext({
      sessionId: 'policy-session',
      workspaceDir: WORKSPACE,
      language: () => 'en',
      aclEntries: () => entries,
      persistGrant: vi.fn(),
      requestUserInput: vi.fn(),
      isDirectory: async () => false,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    })
  }
  const paths = pathAclView(entries)
  return createSecurityContext(
    { kind: 'agent', sessionId: 'policy-session', agentKind: 'root', profileName: 'work' },
    { host, platform: host === 'desktop' ? 'darwin' : undefined, workspaceDir: WORKSPACE },
    {
      host,
      pathSep: '/',
      getVars: () => ({
        workspace: WORKSPACE,
        home: '/root',
        aclRead: paths.read,
        aclWrite: paths.write
      }),
      getLanguage: () => 'en',
      readBuiltinPolicyMd: readIosBuiltinPolicyMd,
      shellParser: iosShellParser,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    }
  )
}

function pathObject(path: string): SecurityObject {
  return { type: 'path', path, displayPath: path, requestedPath: path }
}

describe('共享安全引擎 · host 与 iOS 事实', () => {
  it('默认 workspace 与 /tmp 可读写；/root 私密读取及表外写入仍命中共享外部路径策略', () => {
    const security = realSecurity('ios')
    for (const path of ['/data/workspace/file.txt', '/tmp/result.txt']) {
      expect(security.evaluate('read', pathObject(path)).effect).toBe('allow')
      expect(security.evaluate('write', pathObject(path)).effect).toBe('allow')
    }
    expect(security.evaluate('read', pathObject('/root/.ssh/config'))).toMatchObject({
      effect: 'ask',
      winning: 'ask-on-external-path#0'
    })
    expect(security.evaluate('write', pathObject('/outside/file.txt'))).toMatchObject({
      effect: 'ask',
      winning: 'ask-on-external-path#1'
    })
  })

  it.each(['desktop', 'ios'] as const)(
    '%s 启用 ask-on-external-path 与 redact-sensitive；extension 同请求不适用',
    (host) => {
      const native = realSecurity(host)
      const extension = realSecurity('extension')

      expect(native.evaluate('write', pathObject('/outside/file.txt'))).toMatchObject({
        effect: 'ask',
        winning: 'ask-on-external-path#1'
      })
      expect(extension.evaluate('write', pathObject('/outside/file.txt')).effect).toBe('allow')

      const nativeDecision = egressDecisionOf(native, 'faux', 'faux-1')
      expect(nativeDecision.applies).toBe(true)
      expect(nativeDecision.disclose({ category: 'API_KEY', rule: 'test', value: 'secret' })).toBe(
        'redact'
      )

      const extensionDecision = egressDecisionOf(extension, 'faux', 'faux-1')
      expect(extensionDecision.applies).toBe(false)
      expect(
        extensionDecision.disclose({ category: 'API_KEY', rule: 'test', value: 'secret' })
      ).toBe('send')
    }
  )

  it('真实共享 ask-on-command 对 iOS sandboxed=true 放行、false 询问', () => {
    const security = realSecurity('ios')
    const command = {
      type: 'command',
      command: 'echo ok',
      channel: 'bash',
      unconfinedReason: ''
    }
    expect(security.evaluate('execute', { ...command, sandboxed: true }).effect).toBe('allow')
    expect(security.evaluate('execute', { ...command, sandboxed: false })).toMatchObject({
      effect: 'ask',
      winning: 'ask-on-command#0'
    })
  })
})
