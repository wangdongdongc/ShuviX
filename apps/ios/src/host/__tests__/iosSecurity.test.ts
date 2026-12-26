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
  parsePolicyDefinitionFile,
  type EnforceOpts,
  type EnforceOutcome,
  type ExecRuntimeClient,
  type SecurityContext,
  type SecurityEnvironment,
  type SecurityObject,
  type SessionRedaction,
  type UserPolicyFile
} from '@shuvix/agent-runtime'
import { loadShellParserWasmFromNodeModules } from '../../../../../packages/agent-runtime/src/security/shell/nodeWasm'
import {
  makeHost,
  registerHostCleanup
} from '../../../../../packages/agent-runtime/src/durable/__tests__/support/host'
import { createWorkspacePathMapper } from '@shuvix/chat-protocol/sessionWorkspace'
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
  /** 每次传给 `deps.security(workspaceDir)` 的工作目录（安全上下文与 ACL 输入） */
  securityWorkspaces: string[]
  execute(toolName: string, args: unknown): Promise<ToolExecutionResult>
}

async function makeRig(
  options: { workspace?: () => string; defaultCwd?: string } = {}
): Promise<Rig> {
  const id = `ios-security-${nextSession++}`
  const workspace = options.workspace ?? (() => WORKSPACE)
  const defaultCwd = options.defaultCwd ?? WORKSPACE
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
  const securityWorkspaces: string[] = []
  const securityFor = (workspaceDir: string): SecurityContext => {
    securityWorkspaces.push(workspaceDir)
    return security
  }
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
    defaultCwd,
    getDefaultCwd: workspace
  })
  const wrapped = raw.map((tool) =>
    wrapIosTool(tool, {
      sessionId: id,
      workspaceDir: workspace,
      redaction: () => redaction,
      security: securityFor,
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
    securityWorkspaces,
    execute: async (toolName, args) =>
      (await wrappedTools.get(toolName)!.execute(args, API, CONTEXT)) as ToolExecutionResult
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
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
      path: '/data/workspace/secret.txt',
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

describe('wrapIosTool · 单次调用工作目录快照（PATH-SNAP-01）', () => {
  it('PATH-SNAP-01 realPath/exact 门挂起期间切换工作目录：本次调用安全上下文/门/原工具/execSpawn/details.cwd 全用旧目录；下一次独立调用用新目录', async () => {
    let workspace = '/old/root'
    const rig = await makeRig({ workspace: () => workspace, defaultCwd: '/old/root' })
    const stat = rig.client.stat as ReturnType<typeof vi.fn>
    const readBytes = rig.client.readBytes as ReturnType<typeof vi.fn>
    const writeBytes = rig.client.writeBytes as ReturnType<typeof vi.fn>
    const execSpawn = rig.client.execSpawn as ReturnType<typeof vi.fn>

    // read：realPath 处挂起，期间切到 /new/root
    const originalRealPath = rig.realPath.getMockImplementation()!
    const readReached = deferred()
    const readGate = deferred()
    rig.realPath.mockImplementation(async (path: string) => {
      if (path === '/old/root/notes.md') {
        readReached.resolve()
        await readGate.promise
      }
      return path.replace('/links/', '/resolved/')
    })
    const reading = rig.execute('read', { path: 'notes.md' })
    await readReached.promise
    workspace = '/new/root'
    readGate.resolve()
    const readResult = await reading
    expect(readResult.isError).not.toBe(true)
    expect(rig.securityWorkspaces).toEqual(['/old/root'])
    expect(rig.realPath).toHaveBeenCalledWith('/old/root/notes.md')
    expect(rig.enforcePath).toHaveBeenCalledWith(
      'read',
      '/old/root/notes.md',
      expect.objectContaining({ requestedPath: '/old/root/notes.md' })
    )
    expect(stat.mock.calls.at(-1)?.[0]).toBe('/old/root/notes.md')
    expect(readBytes.mock.calls.at(-1)?.[0]).toBe('/old/root/notes.md')

    // write：enforcePath 处挂起，期间切到 /new/root
    workspace = '/old/root'
    rig.realPath.mockImplementation(originalRealPath)
    rig.securityWorkspaces.length = 0
    rig.enforcePath.mockClear()
    const writeReached = deferred()
    const writeGate = deferred()
    rig.enforcePath.mockImplementationOnce(
      async (mode: 'read' | 'write', path: string, _opts: EnforceOpts): Promise<void> => {
        expect(mode).toBe('write')
        expect(path).toBe('/old/root/out.txt')
        writeReached.resolve()
        await writeGate.promise
      }
    )
    const writing = rig.execute('write', { path: 'out.txt', content: 'value' })
    await writeReached.promise
    workspace = '/new/root'
    writeGate.resolve()
    const writeResult = await writing
    expect(writeResult.isError).not.toBe(true)
    expect(rig.securityWorkspaces).toEqual(['/old/root'])
    expect(rig.realPath).toHaveBeenCalledWith('/old/root/out.txt')
    expect(rig.enforcePath).toHaveBeenCalledWith(
      'write',
      '/old/root/out.txt',
      expect.objectContaining({ requestedPath: '/old/root/out.txt' })
    )
    expect(writeBytes.mock.calls.at(-1)?.[0]).toBe('/old/root/out.txt')

    // bash 默认 cwd：enforceCommand 处挂起，期间切到 /new/root
    workspace = '/old/root'
    rig.securityWorkspaces.length = 0
    rig.enforceCommand.mockClear()
    rig.enforcePath.mockImplementation(
      async (mode: 'read' | 'write', path: string, _opts: EnforceOpts): Promise<void> => {
        rig.events.push(`path:${mode}:${path}`)
      }
    )
    const bashReached = deferred()
    const bashGate = deferred()
    rig.enforceCommand.mockImplementationOnce(
      async (
        _object: { command: string; cwd?: string; sandboxed?: boolean },
        _opts: EnforceOpts
      ): Promise<EnforceOutcome> => {
        bashReached.resolve()
        await bashGate.promise
        return { status: 'allowed' }
      }
    )
    const bashing = rig.execute('bash', { command: 'pwd', description: 'pwd' })
    await bashReached.promise
    workspace = '/new/root'
    bashGate.resolve()
    const bashResult = await bashing
    expect(bashResult.isError).not.toBe(true)
    expect(rig.securityWorkspaces).toEqual(['/old/root'])
    expect(rig.enforceCommand.mock.calls.at(-1)?.[0]).toMatchObject({ cwd: '/old/root' })
    expect(execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/old/root')
    expect((bashResult.details as { cwd?: string } | undefined)?.cwd).toBe('/old/root')

    // bash 相对 cwd：同样固定旧目录
    workspace = '/old/root'
    rig.securityWorkspaces.length = 0
    const relReached = deferred()
    const relGate = deferred()
    rig.enforceCommand.mockImplementationOnce(
      async (
        _object: { command: string; cwd?: string; sandboxed?: boolean },
        _opts: EnforceOpts
      ): Promise<EnforceOutcome> => {
        relReached.resolve()
        await relGate.promise
        return { status: 'allowed' }
      }
    )
    const relBashing = rig.execute('bash', {
      command: 'pwd',
      description: 'rel',
      cwd: 'sub'
    })
    await relReached.promise
    workspace = '/new/root'
    relGate.resolve()
    const relResult = await relBashing
    expect(relResult.isError).not.toBe(true)
    expect(rig.securityWorkspaces).toEqual(['/old/root'])
    expect(rig.enforceCommand.mock.calls.at(-1)?.[0]).toMatchObject({ cwd: '/old/root/sub' })
    expect(execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/old/root/sub')
    expect((relResult.details as { cwd?: string } | undefined)?.cwd).toBe('/old/root/sub')

    // 第二次独立调用（workspace 已切到 /new/root）：授权与执行全用新目录
    rig.realPath.mockClear()
    rig.enforcePath.mockClear()
    rig.enforceCommand.mockClear()
    rig.securityWorkspaces.length = 0
    stat.mockClear()
    readBytes.mockClear()
    writeBytes.mockClear()
    execSpawn.mockClear()

    await rig.execute('read', { path: 'after.md' })
    expect(rig.securityWorkspaces).toEqual(['/new/root'])
    expect(rig.realPath).toHaveBeenCalledWith('/new/root/after.md')
    expect(rig.enforcePath).toHaveBeenCalledWith(
      'read',
      '/new/root/after.md',
      expect.objectContaining({ requestedPath: '/new/root/after.md' })
    )
    expect(stat.mock.calls.at(-1)?.[0]).toBe('/new/root/after.md')

    await rig.execute('write', { path: 'after.txt', content: 'x' })
    expect(rig.securityWorkspaces).toEqual(['/new/root', '/new/root'])
    expect(writeBytes.mock.calls.at(-1)?.[0]).toBe('/new/root/after.txt')

    const newBash = await rig.execute('bash', { command: 'pwd', description: 'new' })
    expect(rig.enforceCommand.mock.calls.at(-1)?.[0]).toMatchObject({ cwd: '/new/root' })
    expect(execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/new/root')
    expect((newBash.details as { cwd?: string } | undefined)?.cwd).toBe('/new/root')

    const newRel = await rig.execute('bash', {
      command: 'pwd',
      description: 'new rel',
      cwd: 'sub'
    })
    expect(rig.enforceCommand.mock.calls.at(-1)?.[0]).toMatchObject({ cwd: '/new/root/sub' })
    expect(execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/new/root/sub')
    expect((newRel.details as { cwd?: string } | undefined)?.cwd).toBe('/new/root/sub')

    // 无新旧混合：所有安全上下文与工具目标都只落在新目录
    expect(rig.securityWorkspaces.every((dir) => dir === '/new/root')).toBe(true)
    const allPaths = [
      ...rig.realPath.mock.calls.map(([path]) => path),
      ...rig.enforcePath.mock.calls.map(([, path]) => path),
      ...rig.enforceCommand.mock.calls.map(([obj]) => obj.cwd),
      ...stat.mock.calls.map(([path]) => path),
      ...writeBytes.mock.calls.map(([path]) => path),
      ...execSpawn.mock.calls.map(([opts]) => opts.cwd)
    ]
    expect(allPaths.every((path) => !String(path).startsWith('/old/root'))).toBe(true)
    expect(allPaths.every((path) => String(path).startsWith('/new/root'))).toBe(true)
  })
})

describe('wrapIosTool · mapGuestPath 宿主映射与策略判定（IOS-WS-07）', () => {
  it('IOS-WS-07 Guest 相对路径映射回宿主路径过 ACL 放行，越出挂载点 /etc/passwd 仍触发外部路径策略，原工具参数保持 Guest 路径', async () => {
    const id = `ios-security-guest-map-${nextSession++}`
    const hostWorkspace = '/var/mobile/Documents/Projects/demo'
    const guestWorkspace = '/workspace/proj-demo'
    const mapper = createWorkspacePathMapper(hostWorkspace, guestWorkspace)

    const testHost = await makeHost({
      ephemeral: [id],
      redaction: createRedactionCrypto({ key: KEY })
    })
    const redaction = (await testHost.open(id)).redaction!
    const requestUserInput = vi.fn(async () => ({
      kind: 'ask' as const,
      allowed: false
    }))

    const securityWorkspaces: string[] = []
    const securityFor = (workspaceDir: string): SecurityContext => {
      securityWorkspaces.push(workspaceDir)
      return createIosSecurityContext({
        sessionId: id,
        workspaceDir,
        language: () => 'en',
        aclEntries: () => [
          {
            id: 'acl-workdir',
            sessionId: id,
            kind: 'path',
            target: hostWorkspace,
            access: 'write',
            source: 'workdir',
            sourceKey: 'workdir',
            createdAt: 1,
            updatedAt: 1
          }
        ],
        persistGrant: vi.fn(),
        requestUserInput,
        isDirectory: async () => false,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      })
    }

    const client = makeClient()
    const rawTools = createExecRuntimeTools({
      getClient: async () => client,
      defaultCwd: guestWorkspace,
      getDefaultCwd: () => guestWorkspace
    })
    const rawWrite = rawTools.find((t) => t.name === 'write')!
    const rawWriteSpy = vi.spyOn(rawWrite, 'execute')
    const rawRead = rawTools.find((t) => t.name === 'read')!
    const rawReadSpy = vi.spyOn(rawRead, 'execute')

    const wrapperDeps = {
      sessionId: id,
      workspaceDir: () => guestWorkspace,
      mapGuestPath: mapper.toHost,
      redaction: () => redaction,
      security: securityFor,
      realPath: async (p: string) => p,
      onRedactionError: vi.fn(),
      onPathError: vi.fn()
    }
    const wrappedWrite = wrapIosTool(rawWrite, wrapperDeps)
    const wrappedRead = wrapIosTool(rawRead, wrapperDeps)

    // 1. Guest 相对路径映射回宿主路径命中 workdir ACL 自动放行，原工具参数保持 Guest 路径
    const okWriteRes = (await wrappedWrite.execute(
      { path: 'src/index.ts', content: 'hello' },
      API,
      CONTEXT
    )) as ToolExecutionResult
    expect(okWriteRes.isError).not.toBe(true)
    expect(requestUserInput).not.toHaveBeenCalled()
    expect(securityWorkspaces).toEqual([hostWorkspace])
    expect(rawWriteSpy).toHaveBeenCalledTimes(1)
    expect(rawWriteSpy.mock.calls[0][0]).toEqual({
      path: `${guestWorkspace}/src/index.ts`,
      content: 'hello'
    })
    expect((client.writeBytes as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]).toBe(
      `${guestWorkspace}/src/index.ts`
    )

    const okReadRes = (await wrappedRead.execute(
      { path: 'src/index.ts' },
      API,
      CONTEXT
    )) as ToolExecutionResult
    expect(okReadRes.isError).not.toBe(true)
    expect(requestUserInput).not.toHaveBeenCalled()
    expect(rawReadSpy).toHaveBeenCalledTimes(1)
    expect(rawReadSpy.mock.calls[0][0]).toEqual({ path: `${guestWorkspace}/src/index.ts` })

    // 2. 越出挂载点的路径 `/etc/passwd`（写）仍触发 ask-on-external-path 策略询问，原工具不执行
    rawWriteSpy.mockClear()
    const extWriteRes = (await wrappedWrite.execute(
      { path: '/etc/passwd', content: 'x' },
      API,
      CONTEXT
    )) as ToolExecutionResult
    expect(requestUserInput).toHaveBeenCalledTimes(1)
    expect(rawWriteSpy).not.toHaveBeenCalled()
    expect(extWriteRes.isError).toBe(true)
  })
})

describe('createIosSecurityContext · hostPaths CEL 路径变量（IOS-SEC-01..02）', () => {
  const HOST_PATH_VAR_NAMES = [
    'skillsDirs',
    'botsDir',
    'shuvixConfigDirs',
    'builtinKnowledgeDir',
    'sessionArtifactsDir',
    'dailyDir',
    'trackingDir'
  ] as const

  function makeVarPolicy(varName: (typeof HOST_PATH_VAR_NAMES)[number]): UserPolicyFile {
    const policyName = `deny-${varName}`
    const raw = [
      '---',
      'shuvix: policy v1',
      `name: ${policyName}`,
      'description: test host path variable',
      'shuvix-policy-scope:',
      '  subject.kind: [agent]',
      '  object.type: [path]',
      '  env.host: [ios]',
      'shuvix-policy-rules:',
      '  - effect: deny',
      '    action: [read]',
      `    match: 'inDir(object.path, vars.${varName})'`,
      `    prompt: matched ${varName}`,
      '---',
      ''
    ].join('\n')
    const parsed = parsePolicyDefinitionFile(raw, policyName)
    expect(parsed, policyName).not.toBeNull()
    return { ...parsed!, fileName: `${policyName}.md` }
  }

  const allSevenVarPolicies = HOST_PATH_VAR_NAMES.map(makeVarPolicy)

  it('IOS-SEC-01 传入完整 hostPaths 时 7 个 CEL 路径变量在真实 CEL 引擎中准确命中 inDir 并排除目录外路径', () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const security = createIosSecurityContext({
      sessionId: 'sec-host-paths-full',
      workspaceDir: WORKSPACE,
      hostPaths: {
        skillsDirs: ['/host/skills/default', '/host/skills/ext'],
        botsDir: '/host/bots',
        shuvixConfigDirs: ['/host/shuvix-cfg', '/host/shuvix-alt'],
        builtinKnowledgeDir: '/host/builtin-kb/shuvix',
        sessionArtifactsDir: '/host/artifacts/sess-1',
        dailyDir: '/host/daily',
        trackingDir: '/host/tracking'
      },
      language: () => 'en',
      aclEntries: () => [],
      persistGrant: vi.fn(),
      requestUserInput: vi.fn(),
      isDirectory: async () => false,
      getUserPolicies: () => allSevenVarPolicies,
      logger
    })

    const expectedHits: Array<[string, string]> = [
      ['/host/skills/default/drawing/SKILL.md', 'deny-skillsDirs#0'],
      ['/host/skills/ext/custom/SKILL.md', 'deny-skillsDirs#0'],
      ['/host/bots/helper.md', 'deny-botsDir#0'],
      ['/host/shuvix-cfg/settings.json', 'deny-shuvixConfigDirs#0'],
      ['/host/shuvix-alt/hooks/a.md', 'deny-shuvixConfigDirs#0'],
      ['/host/builtin-kb/shuvix/en/guide.md', 'deny-builtinKnowledgeDir#0'],
      ['/host/artifacts/sess-1/diagram.svg', 'deny-sessionArtifactsDir#0'],
      ['/host/daily/2026-12-26.md', 'deny-dailyDir#0'],
      ['/host/tracking/release.md', 'deny-trackingDir#0']
    ]

    for (const [targetPath, expectedRule] of expectedHits) {
      expect(security.evaluate('read', pathObject(targetPath)), targetPath).toMatchObject({
        effect: 'deny',
        winning: expectedRule
      })
    }

    // 目录外路径（含同前缀兄弟目录）不应被任何变量误命中
    const outsidePaths = [
      '/host/skills/other/SKILL.md',
      '/host/bots-other/helper.md',
      '/host/shuvix-cfg-backup/settings.json',
      '/host/builtin-kb/other/guide.md',
      '/host/artifacts/sess-2/diagram.svg',
      '/host/daily-archive/2026-12-26.md',
      '/host/tracking2/release.md',
      '/opt/unrelated/file.txt'
    ]
    for (const outside of outsidePaths) {
      expect(security.evaluate('read', pathObject(outside)).effect, outside).toBe('allow')
    }
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('IOS-SEC-02 省略 hostPaths 或仅传部分字段时向后兼容，未传字段 inDir 恒不命中且无缺键报错', () => {
    // 1. 完全省略 hostPaths
    const loggerOmitted = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const omittedSecurity = createIosSecurityContext({
      sessionId: 'sec-host-paths-omitted',
      workspaceDir: WORKSPACE,
      language: () => 'en',
      aclEntries: () => [],
      persistGrant: vi.fn(),
      requestUserInput: vi.fn(),
      isDirectory: async () => false,
      getUserPolicies: () => allSevenVarPolicies,
      logger: loggerOmitted
    })

    for (const candidate of [
      '/host/skills/default/a.md',
      '/host/bots/b.md',
      '/host/daily/2026-12-26.md',
      '/host/tracking/t.md',
      '/any/path/file.txt'
    ]) {
      expect(omittedSecurity.evaluate('read', pathObject(candidate)).effect, candidate).toBe(
        'allow'
      )
    }
    expect(loggerOmitted.warn).not.toHaveBeenCalled()
    expect(loggerOmitted.error).not.toHaveBeenCalled()

    // 2. 仅传部分字段（skillsDirs + dailyDir）
    const loggerPartial = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const partialSecurity = createIosSecurityContext({
      sessionId: 'sec-host-paths-partial',
      workspaceDir: WORKSPACE,
      hostPaths: {
        skillsDirs: ['/host/skills/only'],
        dailyDir: '/host/daily'
      },
      language: () => 'en',
      aclEntries: () => [],
      persistGrant: vi.fn(),
      requestUserInput: vi.fn(),
      isDirectory: async () => false,
      getUserPolicies: () => allSevenVarPolicies,
      logger: loggerPartial
    })

    expect(partialSecurity.evaluate('read', pathObject('/host/skills/only/a.md'))).toMatchObject({
      effect: 'deny',
      winning: 'deny-skillsDirs#0'
    })
    expect(partialSecurity.evaluate('read', pathObject('/host/daily/2026-12-26.md'))).toMatchObject(
      {
        effect: 'deny',
        winning: 'deny-dailyDir#0'
      }
    )
    // 未传字段（botsDir / trackingDir / builtinKnowledgeDir / sessionArtifactsDir / shuvixConfigDirs）不命中且无报错
    for (const unsetPath of [
      '/host/bots/a.md',
      '/host/tracking/t.md',
      '/host/builtin-kb/en/g.md',
      '/host/artifacts/s1/a.svg',
      '/host/shuvix-cfg/a.json'
    ]) {
      expect(partialSecurity.evaluate('read', pathObject(unsetPath)).effect, unsetPath).toBe(
        'allow'
      )
    }
    expect(loggerPartial.warn).not.toHaveBeenCalled()
    expect(loggerPartial.error).not.toHaveBeenCalled()
  })
})
