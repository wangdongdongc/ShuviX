/**
 * iOS 原生宿主 PATH-01：项目路径在真实工具 / ACL / 安全上下文 / bash cwd / prompt / agent.init
 * 中一致生效；路径更新后同一已打开会话立即使用新路径；临时与仅有快照的会话保持自身路径。
 *
 * 真实 createIosWindowApi / ProjectDao（Node SQLite RPC 假后端）/ createSessionHost / Exec 工具 / 安全 wrapper /
 * 提示词块；只有模型、ExecClient、原生文件与 SQLite RPC 进程边界是替身。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionHost, SessionHostDeps } from '@shuvix/agent-runtime'
import type { ToolExecutionResult, ToolRegistration } from '@earendil-works/pi-durable'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import {
  deferred,
  migratePreviewFixtureSessions,
  NodeSqliteRpcHarness
} from './support/iosSqliteHarness'

const STATE_FILE = 'ios-state.json'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const hosts: SessionHost[] = []
  const sessionDeletes: string[] = []
  const securityEnvs: Array<{ host?: string; platform?: string; workspaceDir?: string }> = []
  const enforcedPaths: Array<{ mode: string; path: string }> = []
  const enforcedCommands: Array<{ command: string; cwd?: string; sandboxed?: boolean }> = []
  let status: SandboxStatus = { phase: 'idle' }

  const client = {
    realpath: vi.fn(async (path: string) => path),
    stat: vi.fn(async (_path: string) => ({ exists: true, is_dir: false, size: 4 })),
    readdir: vi.fn(async (_path: string) => [] as Array<{ name: string; is_dir: boolean }>),
    readBytes: vi.fn(async (_path: string, _offset: number, _length: number) => ({
      data: new TextEncoder().encode('text'),
      eof: true
    })),
    writeBytes: vi.fn(
      async (
        _path: string,
        _data: Uint8Array,
        _opts?: { createDirs?: boolean; atomic?: boolean }
      ) => undefined
    ),
    rename: vi.fn(async (_from: string, _to: string) => undefined),
    remove: vi.fn(async (_path: string) => undefined),
    listFiles: vi.fn(
      async (_opts: {
        cwd: string
        globs?: string[]
        sort_by_mtime?: boolean
        limit?: number
      }) => ({
        files: [] as Array<{ path: string }>
      })
    ),
    grep: vi.fn(
      async (_opts: {
        cwd: string
        pattern: string
        include?: string
        ignore_case?: boolean
        max_matches?: number
      }) => ({ matches: [] as Array<{ file: string; line: number; text: string }> })
    ),
    execSpawn: vi.fn(
      async (_opts: {
        argv: string[]
        cwd: string
        merge_stderr?: boolean
        stream_output?: boolean
        max_output_bytes?: number
        kill_on_disconnect?: boolean
      }) => ({
        output: (async function* () {})(),
        kill: vi.fn(async () => undefined),
        waitExit: vi.fn(async () => ({ exit_code: 0 }))
      })
    )
  }

  const driver = {
    getStatus: vi.fn(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running' }
      return client
    }),
    stop: vi.fn(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  return {
    files,
    hosts,
    sessionDeletes,
    securityEnvs,
    enforcedPaths,
    enforcedCommands,
    client,
    driver,
    write: vi.fn(),
    commandGate: undefined as
      | { match: (cwd?: string) => boolean; reached: () => void; wait: Promise<void> }
      | undefined,
    sessionDeps: undefined as SessionHostDeps | undefined,
    rpc: {
      open: vi.fn(),
      close: vi.fn(),
      exec: vi.fn(),
      run: vi.fn(),
      query: vi.fn(),
      exists: vi.fn(),
      delete: vi.fn(),
      reset: vi.fn(),
      getRedactionKey: vi.fn()
    },
    reset() {
      files.clear()
      hosts.length = 0
      sessionDeletes.length = 0
      securityEnvs.length = 0
      enforcedPaths.length = 0
      enforcedCommands.length = 0
      status = { phase: 'idle' }
      this.sessionDeps = undefined
      this.commandGate = undefined
      this.write.mockReset()
      this.write.mockImplementation(async (path: string, text: string) => {
        files.set(path, text)
      })
      this.client.realpath.mockImplementation(async (path: string) => path)
      for (const fn of Object.values(client)) fn.mockClear()
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => mocks.rpc
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined)
  }
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (path: string) => mocks.files.get(path) ?? null),
  writeHostText: mocks.write,
  removeHostFile: vi.fn(async (path: string) => {
    mocks.files.delete(path)
  })
}))

vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  const { fauxProvider } = await import('@earendil-works/pi-ai')
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      const faux = fauxProvider({
        provider: 'faux',
        models: [{ id: 'faux-1', reasoning: true, contextWindow: 32_768 }]
      })
      registry.mutable.setProvider(faux.provider)
      return registry
    }),
    createSecurityContext: vi.fn((...args: Parameters<typeof actual.createSecurityContext>) => {
      mocks.securityEnvs.push({
        ...(args[1] as { host?: string; platform?: string; workspaceDir?: string })
      })
      const context = actual.createSecurityContext(...args)
      const path = context.enforcePath.bind(context)
      vi.spyOn(context, 'enforcePath').mockImplementation(async (...pathArgs) => {
        mocks.enforcedPaths.push({ mode: pathArgs[0], path: pathArgs[1] })
        return await path(...pathArgs)
      })
      const command = context.enforceCommand.bind(context)
      vi.spyOn(context, 'enforceCommand').mockImplementation(async (...commandArgs) => {
        mocks.enforcedCommands.push({
          command: commandArgs[0].command,
          ...(commandArgs[0].cwd === undefined ? {} : { cwd: commandArgs[0].cwd }),
          ...(commandArgs[0].sandboxed === undefined ? {} : { sandboxed: commandArgs[0].sandboxed })
        })
        const gate = mocks.commandGate
        if (gate && gate.match(commandArgs[0].cwd)) {
          gate.reached()
          await gate.wait
        }
        return await command(...commandArgs)
      })
      return context
    }),
    createSessionHost: vi.fn((deps: SessionHostDeps) => {
      mocks.sessionDeps = deps
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      return host
    })
  }
})

let harness: NodeSqliteRpcHarness

function installNodeBackend(current: NodeSqliteRpcHarness): void {
  mocks.rpc.open.mockImplementation((options) => current.open(options))
  mocks.rpc.close.mockImplementation((options) => current.close(options))
  mocks.rpc.exec.mockImplementation((options) => current.exec(options))
  mocks.rpc.run.mockImplementation((options) => current.run(options))
  mocks.rpc.query.mockImplementation((options) => current.query(options))
  mocks.rpc.exists.mockImplementation((options) => current.exists(options))
  mocks.rpc.delete.mockImplementation((options) => current.delete(options))
  mocks.rpc.reset.mockImplementation(async () => undefined)
  mocks.rpc.getRedactionKey.mockResolvedValue({ keyBase64: btoa('\0'.repeat(32)) })
}

async function openAppDatabase(): Promise<import('../iosSqlite').IosSqliteDatabase> {
  const { openIosAppDatabase } = await import('../iosAppDatabase')
  return await openIosAppDatabase()
}

async function createApi(): Promise<ShuviXAPI> {
  const db = await openAppDatabase()
  await migratePreviewFixtureSessions(mocks.files, db)
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function seedState(): void {
  const now = 1000
  mocks.files.set(
    'ios-settings.json',
    JSON.stringify({
      'general.defaultProvider': 'faux',
      'general.defaultModel': 'faux-1'
    })
  )
  const session = (
    id: string,
    extra: Record<string, unknown>,
    settings: Record<string, unknown>
  ): Record<string, unknown> => ({
    id,
    title: id,
    projectId: null,
    parentId: null,
    storageKind: 'durable-sqlite-1',
    settings: { enabledTools: [], runtimeEnvId: 'ios-alpine', ...settings },
    createdAt: now,
    updatedAt: now,
    lastActiveAt: now,
    ...extra
  })
  const sessions = [
    session('member', { projectId: 'p1' }, { workingDirectory: '/work/proj' }),
    session('temp', {}, { workingDirectory: '/tmp/own' }),
    session('bot', {}, { bot: 'helper', workProject: 'p1', workingDirectory: '/old/snapshot' }),
    session('snap', {}, { workingDirectory: '/old/snapshot' })
  ]
  mocks.files.set('ios-sessions.json', JSON.stringify(sessions, null, 2))
  mocks.files.set(
    STATE_FILE,
    JSON.stringify({
      providers: [
        {
          id: 'faux',
          name: 'faux',
          displayName: 'Faux',
          apiKey: '',
          baseUrl: 'http://faux.invalid',
          apiProtocol: 'openai-completions',
          metadata: '{}',
          isBuiltin: 0,
          isEnabled: 1,
          sortOrder: 0,
          createdAt: now,
          updatedAt: now
        }
      ],
      models: [
        {
          id: 'faux:faux-1',
          providerId: 'faux',
          modelId: 'faux-1',
          isEnabled: 1,
          sortOrder: 0,
          capabilities: '{}'
        }
      ],
      oauthRecords: {},
      unreadSessionIds: [],
      aclEntries: []
    })
  )
}

async function seedProject(): Promise<void> {
  const db = await openAppDatabase()
  await db.run(
    'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    'p1',
    'P1',
    '/work/proj',
    'PROJ PROMPT',
    '{}',
    0,
    1000,
    1000
  )
  await db.run(
    'INSERT INTO sessions (id, title, projectId, settings, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
    'sql-member',
    'member',
    'p1',
    JSON.stringify({ workingDirectory: '/work/proj' }),
    1000,
    1000
  )
}

function execute(
  tool: ToolRegistration,
  args: unknown,
  callId: string
): Promise<ToolExecutionResult> {
  return tool.execute(args, { callId } as never, {} as never) as Promise<ToolExecutionResult>
}

beforeEach(async () => {
  vi.resetModules()
  mocks.reset()
  const { initShellParser } = await import('@shuvix/agent-runtime')
  const { loadShellParserWasmFromNodeModules } =
    await import('../../../../../packages/agent-runtime/src/security/shell/nodeWasm')
  await initShellParser(loadShellParserWasmFromNodeModules())
  const { iosShellParser } = await import('../iosShellParser')
  vi.spyOn(iosShellParser, 'ensureReady').mockResolvedValue(undefined)
  for (const method of Object.values(mocks.rpc)) method.mockReset()
  harness = await NodeSqliteRpcHarness.create()
  installNodeBackend(harness)
  seedState()
  await seedProject()
})

afterEach(async () => {
  for (const host of [...mocks.hosts]) await host.closeAll()
  await harness.dispose()
  vi.restoreAllMocks()
})

describe('iOS native project path · 真实执行一致性（PATH-01）', () => {
  async function toolFor(sessionId: string, name: string): Promise<ToolRegistration> {
    const tools = await mocks.sessionDeps!.toolHost.buildBuiltinTools({
      sessionId,
      sandboxed: true
    })
    const tool = tools.find((candidate) => candidate.name === name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool
  }

  it('成员会话在 agent.init / resolveAgentConfig / prompt / ACL / 工具 cwd / 安全上下文使用项目路径；路径更新后同一会话立即生效；临时与快照会话保持自身路径', async () => {
    const api = await createApi()
    for (const id of ['member', 'temp', 'snap']) {
      await api.agent.getInfo(id, { ensure: true })
    }

    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/proj')
    expect((await api.agent.init({ sessionId: 'member' }))?.workingDirectory).toBe('/work/proj')
    expect(
      (await api.session.listAcl('member')).some(
        (entry) => entry.source === 'workdir' && entry.target === '/work/proj'
      )
    ).toBe(true)
    const initialConfig = await mocks.sessionDeps!.resolveAgentConfig('member')
    expect(initialConfig.cwd).toBe('/work/proj')
    const initialPrompt = await mocks.sessionDeps!.promptBlocks!({
      sessionId: 'member',
      kind: 'root',
      cwd: initialConfig.cwd ?? '',
      toolNames: []
    })
    expect(await mocks.sessionDeps!.promptHost!.resolveProjectPrompt!('member')).toContain(
      'PROJ PROMPT'
    )
    expect(initialPrompt.environment).toContain('/work/proj')

    const readTool = await toolFor('member', 'read')
    const writeTool = await toolFor('member', 'write')
    const lsTool = await toolFor('member', 'ls')
    const grepTool = await toolFor('member', 'grep')
    const globTool = await toolFor('member', 'glob')
    const bashTool = await toolFor('member', 'bash')
    mocks.client.stat.mockClear()
    mocks.client.writeBytes.mockClear()
    mocks.client.listFiles.mockClear()
    mocks.client.grep.mockClear()
    mocks.client.execSpawn.mockClear()

    await execute(readTool, { path: 'notes.md' }, 'read-1')
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/work/proj/notes.md')
    await execute(writeTool, { path: 'out.txt', content: 'x' }, 'write-1')
    expect(mocks.client.writeBytes.mock.calls.at(-1)?.[0]).toBe('/work/proj/out.txt')
    await execute(lsTool, {}, 'ls-1')
    expect(mocks.client.listFiles.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj')
    await execute(lsTool, { path: 'sub' }, 'ls-rel')
    expect(mocks.client.listFiles.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj/sub')
    await execute(grepTool, { pattern: 'x' }, 'grep-1')
    expect(mocks.client.grep.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj')
    await execute(globTool, { pattern: '*.ts' }, 'glob-1')
    expect(mocks.client.listFiles.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj')
    const bashDefault = await execute(bashTool, { command: 'pwd', description: 'pwd' }, 'bash-1')
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj')
    expect((bashDefault.details as { cwd?: string } | undefined)?.cwd).toBe('/work/proj')
    const bashRelative = await execute(
      bashTool,
      { command: 'pwd', description: 'pwd rel', cwd: 'sub' },
      'bash-rel'
    )
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj/sub')
    expect((bashRelative.details as { cwd?: string } | undefined)?.cwd).toBe('/work/proj/sub')
    expect(mocks.enforcedPaths.some((entry) => entry.path === '/work/proj/notes.md')).toBe(true)
    expect(mocks.enforcedPaths.some((entry) => entry.path === '/work/proj/out.txt')).toBe(true)
    expect(mocks.enforcedCommands.some((entry) => entry.cwd === '/work/proj')).toBe(true)
    expect(mocks.enforcedCommands.some((entry) => entry.cwd === '/work/proj/sub')).toBe(true)
    expect(mocks.securityEnvs.at(-1)?.workspaceDir).toBe('/work/proj')

    // 临时 / 快照会话保持自身路径
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    expect((await mocks.sessionDeps!.resolveAgentConfig('temp')).cwd).toBe('/tmp/own')
    expect((await api.session.getById('snap'))?.workingDirectory).toBe('/old/snapshot')
    expect((await mocks.sessionDeps!.resolveAgentConfig('snap')).cwd).toBe('/old/snapshot')
    const tempRead = await toolFor('temp', 'read')
    mocks.client.stat.mockClear()
    await execute(tempRead, { path: 'temp.txt' }, 'temp-read')
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/tmp/own/temp.txt')

    const memberBefore = JSON.stringify(
      harness.readRows('shuvix.db', "SELECT settings FROM sessions WHERE id = 'member'")[0]
        ?.settings
    )

    // 路径更新：同一已打开会话立即使用新路径
    mocks.rpc.run.mockClear()
    mocks.rpc.exec.mockClear()
    await api.project.update({ id: 'p1', path: '/work/proj2' })
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/proj2')
    expect((await api.agent.init({ sessionId: 'member' }))?.workingDirectory).toBe('/work/proj2')
    expect(
      (await api.session.listAcl('member')).some(
        (entry) => entry.source === 'workdir' && entry.target === '/work/proj2'
      )
    ).toBe(true)
    const afterConfig = await mocks.sessionDeps!.resolveAgentConfig('member')
    expect(afterConfig.cwd).toBe('/work/proj2')
    const afterPrompt = await mocks.sessionDeps!.promptBlocks!({
      sessionId: 'member',
      kind: 'root',
      cwd: afterConfig.cwd ?? '',
      toolNames: []
    })
    expect(afterPrompt.environment).toContain('/work/proj2')

    mocks.client.stat.mockClear()
    mocks.client.writeBytes.mockClear()
    mocks.client.listFiles.mockClear()
    mocks.client.grep.mockClear()
    mocks.client.execSpawn.mockClear()
    mocks.enforcedPaths.length = 0
    mocks.enforcedCommands.length = 0
    mocks.securityEnvs.length = 0
    await execute(readTool, { path: 'after.md' }, 'after-read')
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/work/proj2/after.md')
    await execute(writeTool, { path: 'after.txt', content: 'x' }, 'after-write')
    expect(mocks.client.writeBytes.mock.calls.at(-1)?.[0]).toBe('/work/proj2/after.txt')
    await execute(lsTool, {}, 'after-ls')
    expect(mocks.client.listFiles.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj2')
    await execute(grepTool, { pattern: 'x' }, 'after-grep')
    expect(mocks.client.grep.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj2')
    await execute(globTool, { pattern: '*.md' }, 'after-glob')
    expect(mocks.client.listFiles.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj2')
    await execute(bashTool, { command: 'pwd', description: 'after' }, 'after-bash')
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj2')
    expect(mocks.enforcedPaths.some((entry) => entry.path === '/work/proj2/after.md')).toBe(true)
    expect(mocks.enforcedCommands.some((entry) => entry.cwd === '/work/proj2')).toBe(true)
    expect(mocks.securityEnvs.at(-1)?.workspaceDir).toBe('/work/proj2')

    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    expect((await api.session.getById('snap'))?.workingDirectory).toBe('/old/snapshot')
    mocks.client.stat.mockClear()
    await execute(tempRead, { path: 'still-temp.txt' }, 'temp-read-2')
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/tmp/own/still-temp.txt')

    expect(
      JSON.stringify(
        harness.readRows('shuvix.db', "SELECT settings FROM sessions WHERE id = 'member'")[0]
          ?.settings
      )
    ).toBe(memberBefore)

    // 项目路径更新只刷新 bot 引用快照，不改写成员会话行
    const sessionUpdates = mocks.rpc.run.mock.calls.filter(([options]) =>
      String(options.sql).startsWith('UPDATE sessions')
    )
    expect(sessionUpdates.length).toBeGreaterThan(0)
    expect(
      sessionUpdates.every(([options]) => {
        const values = (options.values ?? []) as unknown[]
        return !values.includes('member') && !values.includes('sql-member')
      })
    ).toBe(true)
    expect(
      harness.readRows(
        'shuvix.db',
        "SELECT id, projectId, settings, updatedAt FROM sessions WHERE id = 'sql-member'"
      )
    ).toEqual([
      {
        id: 'sql-member',
        projectId: 'p1',
        settings: JSON.stringify({ workingDirectory: '/work/proj' }),
        updatedAt: 1000n
      }
    ])
  })
})

describe('iOS native project path · 同调用快照与路径更新可见性（PATH-SNAP-02 / PATH-IOS-C2）', () => {
  async function toolFor(sessionId: string, name: string): Promise<ToolRegistration> {
    const tools = await mocks.sessionDeps!.toolHost.buildBuiltinTools({
      sessionId,
      sandboxed: true
    })
    const tool = tools.find((candidate) => candidate.name === name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool
  }

  async function isSettled(promise: Promise<unknown>): Promise<boolean> {
    let settled = false
    void promise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    await Promise.resolve()
    await Promise.resolve()
    return settled
  }

  function subscribeProjectEvents(api: ShuviXAPI): { events: string[]; off: () => void } {
    const events: string[] = []
    const off = api.events.subscribe((event) => {
      if (event.type === 'project.changed') events.push(event.type)
    })
    return { events, off }
  }

  it('PATH-SNAP-02 工具调用挂起期间 project.update 改路径：本次调用（read/bash）授权与实际执行全用旧目录；下次独立调用用新目录', async () => {
    const api = await createApi()
    const readTool = await toolFor('member', 'read')
    const bashTool = await toolFor('member', 'bash')

    // read：realpath 挂起期间把 p1 路径改为 /work/proj2
    const readStarted = deferred<void>()
    const readGate = deferred<void>()
    let gated = false
    mocks.client.realpath.mockImplementation(async (path: string) => {
      if (!gated && path === '/work/proj/notes.md') {
        gated = true
        readStarted.resolve()
        await readGate.promise
      }
      return path
    })
    mocks.client.stat.mockClear()
    mocks.client.readBytes.mockClear()
    mocks.enforcedPaths.length = 0
    mocks.securityEnvs.length = 0
    const reading = execute(readTool, { path: 'notes.md' }, 'snap-read')
    await readStarted.promise
    await expect(api.project.update({ id: 'p1', path: '/work/proj2' })).resolves.toEqual({
      success: true
    })
    readGate.resolve()
    const readResult = await reading
    expect(readResult.isError).not.toBe(true)
    expect(mocks.securityEnvs.every((env) => env.workspaceDir === '/work/proj')).toBe(true)
    expect(mocks.enforcedPaths).toContainEqual({ mode: 'read', path: '/work/proj/notes.md' })
    expect(mocks.enforcedPaths.some((entry) => entry.path.startsWith('/work/proj2'))).toBe(false)
    expect(mocks.client.realpath.mock.calls.map(([path]) => path)).toContain('/work/proj/notes.md')
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/work/proj/notes.md')
    expect(mocks.client.readBytes.mock.calls.at(-1)?.[0]).toBe('/work/proj/notes.md')

    // 下一次独立调用使用新目录
    mocks.client.stat.mockClear()
    mocks.enforcedPaths.length = 0
    mocks.securityEnvs.length = 0
    await execute(readTool, { path: 'after.md' }, 'snap-read-2')
    expect(mocks.securityEnvs.at(-1)?.workspaceDir).toBe('/work/proj2')
    expect(mocks.enforcedPaths).toContainEqual({ mode: 'read', path: '/work/proj2/after.md' })
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/work/proj2/after.md')

    // bash：enforceCommand 挂起期间改为 /work/proj3
    const bashReached = deferred<void>()
    const bashGate = deferred<void>()
    mocks.commandGate = {
      match: (cwd) => cwd === '/work/proj2/sub',
      reached: () => bashReached.resolve(),
      wait: bashGate.promise
    }
    mocks.enforcedCommands.length = 0
    mocks.securityEnvs.length = 0
    mocks.client.execSpawn.mockClear()
    const bashing = execute(
      bashTool,
      { command: 'pwd', description: 'snap', cwd: 'sub' },
      'snap-bash'
    )
    await bashReached.promise
    await expect(api.project.update({ id: 'p1', path: '/work/proj3' })).resolves.toEqual({
      success: true
    })
    bashGate.resolve()
    const bashResult = await bashing
    mocks.commandGate = undefined
    expect(bashResult.isError).not.toBe(true)
    expect(mocks.securityEnvs.every((env) => env.workspaceDir === '/work/proj2')).toBe(true)
    expect(mocks.enforcedCommands).toContainEqual(
      expect.objectContaining({ cwd: '/work/proj2/sub' })
    )
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj2/sub')
    expect((bashResult.details as { cwd?: string } | undefined)?.cwd).toBe('/work/proj2/sub')

    // 下一次独立 bash 使用新目录
    mocks.enforcedCommands.length = 0
    mocks.client.execSpawn.mockClear()
    const nextBash = await execute(bashTool, { command: 'pwd', description: 'next' }, 'snap-bash-2')
    expect(mocks.enforcedCommands).toContainEqual(expect.objectContaining({ cwd: '/work/proj3' }))
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj3')
    expect((nextBash.details as { cwd?: string } | undefined)?.cwd).toBe('/work/proj3')
  })

  it('PATH-IOS-C2a 宿主快照写挂起期间：项目/成员显示目录/ACL/实际工具/execSpawn/details.cwd 全保持旧路径，0 事件；成功后同会话切新路径且恰 1 事件', async () => {
    const api = await createApi()
    const readTool = await toolFor('member', 'read')
    const writeTool = await toolFor('member', 'write')
    const bashTool = await toolFor('member', 'bash')
    const { events, off } = subscribeProjectEvents(api)
    const started = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    mocks.rpc.run.mockImplementation(async (options: { sql: string; values: unknown[] }) => {
      if (
        !gated &&
        options.sql.startsWith('UPDATE sessions SET settings = json_set') &&
        options.values.includes('/work/proj2')
      ) {
        gated = true
        started.resolve()
        await gate.promise
      }
      return await harness.run(options as never)
    })

    const updating = api.project.update({ id: 'p1', path: '/work/proj2' })
    await started.promise
    expect(await isSettled(updating)).toBe(false)
    expect(events).toEqual([])
    expect((await api.project.getById('p1'))?.path).toBe('/work/proj')
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/proj')
    expect(
      (await api.session.listAcl('member')).some(
        (entry) => entry.source === 'workdir' && entry.target === '/work/proj'
      )
    ).toBe(true)
    expect(
      (await api.session.listAcl('member')).some(
        (entry) => entry.source === 'workdir' && entry.target === '/work/proj2'
      )
    ).toBe(false)
    // 挂起中的 bot workProject 快照也不暴露未定新路径（workingDirectory 与 settings 两处都旧）
    const botDuringPending = await api.session.getById('bot')
    expect(botDuringPending?.workingDirectory).toBe('/old/snapshot')
    expect(botDuringPending?.settings.workingDirectory).toBe('/old/snapshot')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')

    mocks.client.stat.mockClear()
    mocks.client.writeBytes.mockClear()
    mocks.client.execSpawn.mockClear()
    mocks.enforcedPaths.length = 0
    mocks.enforcedCommands.length = 0
    mocks.securityEnvs.length = 0
    await execute(readTool, { path: 'notes.md' }, 'c2-read')
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/work/proj/notes.md')
    await execute(writeTool, { path: 'out.txt', content: 'x' }, 'c2-write')
    expect(mocks.client.writeBytes.mock.calls.at(-1)?.[0]).toBe('/work/proj/out.txt')
    const bashDefault = await execute(bashTool, { command: 'pwd', description: 'c2' }, 'c2-bash')
    const bashRelative = await execute(
      bashTool,
      { command: 'pwd', description: 'c2 rel', cwd: 'sub' },
      'c2-bash-rel'
    )
    expect(mocks.enforcedPaths).toContainEqual({ mode: 'read', path: '/work/proj/notes.md' })
    expect(mocks.enforcedPaths).toContainEqual({ mode: 'write', path: '/work/proj/out.txt' })
    expect(mocks.enforcedCommands).toContainEqual(expect.objectContaining({ cwd: '/work/proj' }))
    expect(mocks.enforcedCommands).toContainEqual(
      expect.objectContaining({ cwd: '/work/proj/sub' })
    )
    expect(mocks.securityEnvs.every((env) => env.workspaceDir === '/work/proj')).toBe(true)
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj/sub')
    expect((bashDefault.details as { cwd?: string } | undefined)?.cwd).toBe('/work/proj')
    expect((bashRelative.details as { cwd?: string } | undefined)?.cwd).toBe('/work/proj/sub')
    expect(events).toEqual([])

    gate.resolve()
    await expect(updating).resolves.toEqual({ success: true })
    expect(events).toEqual(['project.changed'])
    expect((await api.project.getById('p1'))?.path).toBe('/work/proj2')
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/proj2')
    expect(
      (await api.session.listAcl('member')).some(
        (entry) => entry.source === 'workdir' && entry.target === '/work/proj2'
      )
    ).toBe(true)
    const botAfterUpdate = await api.session.getById('bot')
    expect(botAfterUpdate?.workingDirectory).toBe('/work/proj2')
    expect(botAfterUpdate?.settings.workingDirectory).toBe('/work/proj2')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')

    mocks.client.stat.mockClear()
    mocks.enforcedPaths.length = 0
    mocks.enforcedCommands.length = 0
    mocks.securityEnvs.length = 0
    await execute(readTool, { path: 'after.md' }, 'c2-after-read')
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/work/proj2/after.md')
    const afterBash = await execute(
      bashTool,
      { command: 'pwd', description: 'after' },
      'c2-after-bash'
    )
    expect(mocks.enforcedPaths).toContainEqual({ mode: 'read', path: '/work/proj2/after.md' })
    expect(mocks.enforcedCommands).toContainEqual(expect.objectContaining({ cwd: '/work/proj2' }))
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj2')
    expect((afterBash.details as { cwd?: string } | undefined)?.cwd).toBe('/work/proj2')
    expect(mocks.securityEnvs.at(-1)?.workspaceDir).toBe('/work/proj2')
    off()
  })

  it('PATH-IOS-C2b 宿主快照写失败：拒绝原始错误、0 事件、项目/成员/ACL/工具全保持旧路径；重试成功后同一会话与已构建工具切到新路径', async () => {
    const api = await createApi()
    const readTool = await toolFor('member', 'read')
    const writeTool = await toolFor('member', 'write')
    const bashTool = await toolFor('member', 'bash')
    const { events, off } = subscribeProjectEvents(api)
    const failure = new Error('session snapshot write failed')
    const started = deferred<void>()
    const gate = deferred<void>()
    let gated = false
    let failWrites = true
    mocks.rpc.run.mockImplementation(async (options: { sql: string; values: unknown[] }) => {
      if (
        options.sql.startsWith('UPDATE sessions SET settings = json_set') &&
        options.values.includes('/work/proj2')
      ) {
        if (!gated) {
          gated = true
          started.resolve()
          await gate.promise
        }
        if (failWrites) throw failure
      }
      return await harness.run(options as never)
    })
    const stateBefore = mocks.files.get(STATE_FILE)

    const updating = api.project.update({ id: 'p1', path: '/work/proj2' })
    await started.promise
    expect(await isSettled(updating)).toBe(false)
    expect(events).toEqual([])
    expect((await api.project.getById('p1'))?.path).toBe('/work/proj')
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/proj')
    expect(
      (await api.session.listAcl('member')).some(
        (entry) => entry.source === 'workdir' && entry.target === '/work/proj'
      )
    ).toBe(true)
    const botDuringFail = await api.session.getById('bot')
    expect(botDuringFail?.workingDirectory).toBe('/old/snapshot')
    expect(botDuringFail?.settings.workingDirectory).toBe('/old/snapshot')
    mocks.client.stat.mockClear()
    mocks.enforcedPaths.length = 0
    mocks.securityEnvs.length = 0
    await execute(readTool, { path: 'during-fail.md' }, 'c2b-during-read')
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/work/proj/during-fail.md')
    expect(mocks.enforcedPaths).toContainEqual({
      mode: 'read',
      path: '/work/proj/during-fail.md'
    })
    expect(mocks.securityEnvs.at(-1)?.workspaceDir).toBe('/work/proj')

    gate.resolve()
    await expect(updating).rejects.toBe(failure)
    expect(events).toEqual([])
    expect(mocks.files.get(STATE_FILE)).toBe(stateBefore)
    expect((await api.project.getById('p1'))?.path).toBe('/work/proj')
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/proj')
    expect(
      (await api.session.listAcl('member')).some(
        (entry) => entry.source === 'workdir' && entry.target === '/work/proj'
      )
    ).toBe(true)
    const botAfterFail = await api.session.getById('bot')
    expect(botAfterFail?.workingDirectory).toBe('/old/snapshot')
    expect(botAfterFail?.settings.workingDirectory).toBe('/old/snapshot')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    mocks.client.stat.mockClear()
    await execute(readTool, { path: 'after-fail.md' }, 'c2b-after-fail-read')
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/work/proj/after-fail.md')

    // 重试成功：同一成员会话与之前构建好的工具对象都切到新路径
    failWrites = false
    await expect(api.project.update({ id: 'p1', path: '/work/proj2' })).resolves.toEqual({
      success: true
    })
    expect(events).toEqual(['project.changed'])
    expect((await api.project.getById('p1'))?.path).toBe('/work/proj2')
    expect((await api.session.getById('member'))?.workingDirectory).toBe('/work/proj2')
    expect(
      (await api.session.listAcl('member')).some(
        (entry) => entry.source === 'workdir' && entry.target === '/work/proj2'
      )
    ).toBe(true)
    const botAfterRetry = await api.session.getById('bot')
    expect(botAfterRetry?.workingDirectory).toBe('/work/proj2')
    expect(botAfterRetry?.settings.workingDirectory).toBe('/work/proj2')
    expect((await api.session.getById('temp'))?.workingDirectory).toBe('/tmp/own')
    expect((await api.session.getById('snap'))?.workingDirectory).toBe('/old/snapshot')

    mocks.client.stat.mockClear()
    mocks.client.writeBytes.mockClear()
    mocks.enforcedPaths.length = 0
    mocks.enforcedCommands.length = 0
    mocks.securityEnvs.length = 0
    await execute(readTool, { path: 'retry-read.md' }, 'c2b-retry-read')
    expect(mocks.client.stat.mock.calls.at(-1)?.[0]).toBe('/work/proj2/retry-read.md')
    await execute(writeTool, { path: 'retry-write.txt', content: 'x' }, 'c2b-retry-write')
    expect(mocks.client.writeBytes.mock.calls.at(-1)?.[0]).toBe('/work/proj2/retry-write.txt')
    const retryBash = await execute(
      bashTool,
      { command: 'pwd', description: 'retry' },
      'c2b-retry-bash'
    )
    expect(mocks.enforcedPaths).toContainEqual({
      mode: 'read',
      path: '/work/proj2/retry-read.md'
    })
    expect(mocks.enforcedCommands).toContainEqual(expect.objectContaining({ cwd: '/work/proj2' }))
    expect(mocks.client.execSpawn.mock.calls.at(-1)?.[0]?.cwd).toBe('/work/proj2')
    expect((retryBash.details as { cwd?: string } | undefined)?.cwd).toBe('/work/proj2')
    expect(mocks.securityEnvs.every((env) => env.workspaceDir === '/work/proj2')).toBe(true)
    off()
  })
})
