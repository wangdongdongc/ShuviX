/**
 * iOS 工作目录、9p 强制挂载、宿主直连文件 API 与临时区生命周期单测（IOS-WS-03..IOS-WS-06）：
 *
 *   - IOS-WS-03：项目/临时会话工具执行前强制 9p 挂载 + fail-closed（mountWorkspace 返回空/抛错阻断执行）
 *   - IOS-WS-04：terminal.create 按 cwd / sessionId / projectId / 缺省强制挂载 + fail-closed
 *   - IOS-WS-05：files.scan / files.scanDir / files.read（含 Guest→宿主映射）与
 *                fs.listDirectories / fs.createDirectory（含越界 EACCES、非法名 EINVAL、无 mkdir ENOSYS）
 *                全部直连 iosHostExecdDriver，零 Unkernel 启动
 *   - IOS-WS-06：临时对话工作区生命周期（创建、子会话继承、引用计数清理 + unmountWorkspace + remove）
 *                与 bot 会话 workProject 快照一致性
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionHost, SessionHostDeps } from '@shuvix/agent-runtime'
import { invokeTool } from '@shuvix/agent-runtime/tools/testing/invokeTool'
import type { PtyHandle } from '@shuvix/exec-client'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'
import {
  makeProject,
  makeState,
  writeProjectsFile,
  writeStateFile
} from './support/iosProjectFixtures'

const WORKSPACE_PATHS = {
  documentsPath: '/documents',
  shuvixPath: '/documents/shuvix',
  projectsPath: '/documents/Projects',
  tempWorkspacesPath: '/temp_workspace'
} as const

function createFakePtyHandle(ptyId: number): PtyHandle {
  return {
    ptyId,
    pid: 2000 + ptyId,
    write: vi.fn(async () => undefined),
    resize: vi.fn(async () => undefined),
    kill: vi.fn(async () => true),
    onData: () => () => undefined,
    onExit: () => () => undefined
  }
}

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const hosts: SessionHost[] = []
  let status: SandboxStatus = { phase: 'idle', mountedProjects: [] }
  let nextPtyId = 1

  const unkernelClient = {
    stat: vi.fn(async () => ({ exists: true, is_dir: false, size: 5 })),
    readdir: vi.fn(async () => []),
    readBytes: vi.fn(async () => ({ data: new TextEncoder().encode('hello'), eof: true })),
    writeBytes: vi.fn(async () => undefined),
    rename: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    listFiles: vi.fn(async () => ({ files: [], truncated: false })),
    grep: vi.fn(async () => ({ matches: [] })),
    realpath: vi.fn(async (p: string) => p),
    ptyOpen: vi.fn(async () => createFakePtyHandle(nextPtyId++)),
    execSpawn: vi.fn(async () => ({
      output: (async function* () {})(),
      kill: vi.fn(async () => undefined),
      waitExit: vi.fn(async () => ({ exit_code: 0 }))
    }))
  }

  const hostClient: {
    stat: ReturnType<typeof vi.fn>
    readdir: ReturnType<typeof vi.fn>
    readBytes: ReturnType<typeof vi.fn>
    writeBytes: ReturnType<typeof vi.fn>
    listFiles: ReturnType<typeof vi.fn>
    mkdir?: ReturnType<typeof vi.fn>
    realpath: ReturnType<typeof vi.fn>
    remove: ReturnType<typeof vi.fn>
  } = {
    stat: vi.fn(async () => ({ exists: true, is_dir: true, size: 0 })),
    readdir: vi.fn(async () => []),
    readBytes: vi.fn(async () => ({ data: new TextEncoder().encode('host-content'), eof: true })),
    writeBytes: vi.fn(async () => undefined),
    listFiles: vi.fn(async () => ({ files: [], truncated: false })),
    mkdir: vi.fn(async () => undefined),
    realpath: vi.fn(async (p: string) => p),
    remove: vi.fn(async () => undefined)
  }

  const hostDriver = {
    ensureClient: vi.fn(async () => hostClient)
  }

  const unkernelDriver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running', mountedProjects: status.mountedProjects }
      return unkernelClient
    }),
    mountWorkspace: vi.fn<(key: string, hostPath: string, opts?: unknown) => Promise<string>>(
      async (key) => `/workspace/${key}`
    ),
    unmountWorkspace: vi.fn<(key: string) => Promise<void>>(async () => undefined),
    stop: vi.fn(async () => {
      status = { phase: 'idle', mountedProjects: [] }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  return {
    files,
    hosts,
    sessionDeps: undefined as SessionHostDeps | undefined,
    unkernelClient,
    hostClient,
    hostDriver,
    unkernelDriver,
    reset() {
      files.clear()
      hosts.length = 0
      this.sessionDeps = undefined
      status = { phase: 'idle', mountedProjects: [] }
      nextPtyId = 1

      unkernelClient.stat.mockReset().mockResolvedValue({ exists: true, is_dir: false, size: 5 })
      unkernelClient.readdir.mockReset().mockResolvedValue([])
      unkernelClient.readBytes
        .mockReset()
        .mockResolvedValue({ data: new TextEncoder().encode('hello'), eof: true })
      unkernelClient.writeBytes.mockReset().mockResolvedValue(undefined)
      unkernelClient.rename.mockReset().mockResolvedValue(undefined)
      unkernelClient.remove.mockReset().mockResolvedValue(undefined)
      unkernelClient.listFiles.mockReset().mockResolvedValue({ files: [], truncated: false })
      unkernelClient.grep.mockReset().mockResolvedValue({ matches: [] })
      unkernelClient.realpath.mockReset().mockImplementation(async (p: string) => p)
      unkernelClient.ptyOpen
        .mockReset()
        .mockImplementation(async () => createFakePtyHandle(nextPtyId++))

      hostClient.stat.mockReset().mockResolvedValue({ exists: true, is_dir: true, size: 0 })
      hostClient.readdir.mockReset().mockResolvedValue([])
      hostClient.readBytes
        .mockReset()
        .mockResolvedValue({ data: new TextEncoder().encode('host-content'), eof: true })
      hostClient.writeBytes.mockReset().mockResolvedValue(undefined)
      hostClient.listFiles.mockReset().mockResolvedValue({ files: [], truncated: false })
      hostClient.mkdir = vi.fn(async () => undefined)
      hostClient.realpath.mockReset().mockImplementation(async (p: string) => p)
      hostClient.remove.mockReset().mockResolvedValue(undefined)

      hostDriver.ensureClient.mockReset().mockResolvedValue(hostClient)
      unkernelDriver.getStatus.mockClear()
      unkernelDriver.ensureClient.mockReset().mockImplementation(async () => {
        status = { phase: 'running', mountedProjects: status.mountedProjects }
        return unkernelClient
      })
      unkernelDriver.mountWorkspace
        .mockReset()
        .mockImplementation(async (key: string) => `/workspace/${key}`)
      unkernelDriver.unmountWorkspace.mockReset().mockResolvedValue(undefined)
      unkernelDriver.stop.mockClear()
      unkernelDriver.sync.mockClear()
      unkernelDriver.onStatusChange.mockClear()
      unkernelDriver.onLog.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({})
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined)
  }
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.unkernelDriver
}))

vi.mock('../iosHostExecdDriver', () => ({
  iosHostExecdDriver: mocks.hostDriver,
  readNativeShuvixBasePath: vi.fn(async () => WORKSPACE_PATHS.shuvixPath),
  readNativeWorkspacePaths: vi.fn(async () => ({ ...WORKSPACE_PATHS }))
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (relPath: string) => mocks.files.get(relPath) ?? null),
  writeHostText: vi.fn(async (relPath: string, text: string) => {
    mocks.files.set(relPath, text)
  }),
  removeHostFile: vi.fn(async (relPath: string) => {
    mocks.files.delete(relPath)
  })
}))

vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))
vi.mock('../iosSqlite', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../iosSqlite')>()),
  resetIosSqliteConnections: vi.fn()
}))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      vi.spyOn(registry.models, 'getModels').mockReturnValue([])
      return registry
    }),
    createSessionHost: vi.fn((deps: Parameters<typeof actual.createSessionHost>[0]) => {
      mocks.sessionDeps = deps
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      return host
    })
  }
})

async function bootApi(projects: Array<{ id: string; path: string }> = []): Promise<ShuviXAPI> {
  writeProjectsFile(
    mocks.files,
    projects.map((p) => makeProject({ id: p.id, name: p.id, path: p.path }))
  )
  writeStateFile(mocks.files, makeState({ sessions: [] }))
  const { createIosWindowApi } = await import('../iosApiBridge')
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

beforeEach(() => {
  vi.resetModules()
  mocks.reset()
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const host of [...mocks.hosts]) {
    await host.closeAll().catch(() => undefined)
  }
})

describe('iOS 工作区挂载与宿主直连文件契约（IOS-WS-03..IOS-WS-06）', () => {
  it('IOS-WS-03 普通项目与临时会话工具执行前强制 9p 挂载；mountWorkspace 返回空或抛错时 fail-closed 阻断执行', async () => {
    const api = await bootApi([{ id: 'proj-a', path: '/documents/Projects/proj-a' }])
    const projSession = await api.session.create({ projectId: 'proj-a', title: 'Proj Session' })
    const tempSession = await api.session.create({ title: 'Temp Session' })

    // 1. 项目会话执行 read -> 先 9p 挂载 proj-a，再在 /workspace/proj-a 下读文件
    const projTools = await mocks.sessionDeps!.toolHost.buildBuiltinTools({
      sessionId: projSession.id,
      sandboxed: true
    })
    const projRead = projTools.find((t) => t.name === 'read')!
    const projRes = await invokeTool(projRead, { path: 'README.md' })
    expect(projRes.result.isError).not.toBe(true)
    expect(mocks.unkernelDriver.mountWorkspace).toHaveBeenCalledWith(
      'proj-a',
      '/documents/Projects/proj-a',
      expect.objectContaining({ getHostClient: expect.any(Function) })
    )
    expect(mocks.unkernelClient.stat).toHaveBeenCalledWith('/workspace/proj-a/README.md')

    // 2. 临时会话执行 read -> 先 9p 挂载 session-<id> 到宿主临时目录
    mocks.unkernelDriver.mountWorkspace.mockClear()
    mocks.unkernelClient.stat.mockClear()
    const tempTools = await mocks.sessionDeps!.toolHost.buildBuiltinTools({
      sessionId: tempSession.id,
      sandboxed: true
    })
    const tempRead = tempTools.find((t) => t.name === 'read')!
    const tempRes = await invokeTool(tempRead, { path: 'note.txt' })
    expect(tempRes.result.isError).not.toBe(true)
    expect(mocks.unkernelDriver.mountWorkspace).toHaveBeenCalledWith(
      `session-${tempSession.id}`,
      `/temp_workspace/${tempSession.id}`,
      expect.objectContaining({ getHostClient: expect.any(Function) })
    )
    expect(mocks.unkernelClient.stat).toHaveBeenCalledWith(
      `/workspace/session-${tempSession.id}/note.txt`
    )

    // 3. Fail-closed：mountWorkspace 返回空字符串 -> 阻断执行，不调用 unkernelClient.stat/readBytes
    mocks.unkernelClient.stat.mockClear()
    mocks.unkernelClient.readBytes.mockClear()
    mocks.unkernelDriver.mountWorkspace.mockResolvedValueOnce('')
    mocks.unkernelDriver.mountWorkspace.mockResolvedValueOnce('')
    const emptyMountRes = await invokeTool(projRead, { path: 'README.md' })
    expect(emptyMountRes.result.isError).toBe(true)
    expect(mocks.unkernelClient.stat).not.toHaveBeenCalled()
    expect(mocks.unkernelClient.readBytes).not.toHaveBeenCalled()

    // 4. Fail-closed：mountWorkspace 抛错 -> 阻断执行，不调用 unkernelClient.stat/readBytes
    mocks.unkernelDriver.mountWorkspace.mockRejectedValueOnce(new Error('9p mount broken'))
    mocks.unkernelDriver.mountWorkspace.mockRejectedValueOnce(new Error('9p mount broken'))
    const throwMountRes = await invokeTool(projRead, { path: 'README.md' })
    expect(throwMountRes.result.isError).toBe(true)
    expect(mocks.unkernelClient.stat).not.toHaveBeenCalled()
    expect(mocks.unkernelClient.readBytes).not.toHaveBeenCalled()
  })

  it('IOS-WS-04 terminal.create 按 cwd / sessionId / projectId / 缺省强制挂载并 fail-closed', async () => {
    const api = await bootApi([{ id: 'proj-t', path: '/documents/Projects/proj-t' }])
    const tempSession = await api.session.create({ title: 'Term Temp' })

    // 1. 显式 cwd
    await api.terminal.create({ cwd: '/documents/Projects/custom' })
    expect(mocks.unkernelDriver.mountWorkspace).toHaveBeenLastCalledWith(
      expect.stringMatching(/^dir-[0-9a-f]{8}$/),
      '/documents/Projects/custom',
      expect.objectContaining({ getHostClient: expect.any(Function) })
    )
    const dirKey = mocks.unkernelDriver.mountWorkspace.mock.calls.at(-1)![0]
    expect(mocks.unkernelClient.ptyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: `/workspace/${dirKey}` })
    )

    // 2. 按 sessionId
    await api.terminal.create({ sessionId: tempSession.id })
    expect(mocks.unkernelDriver.mountWorkspace).toHaveBeenLastCalledWith(
      `session-${tempSession.id}`,
      `/temp_workspace/${tempSession.id}`,
      expect.objectContaining({ getHostClient: expect.any(Function) })
    )
    expect(mocks.unkernelClient.ptyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: `/workspace/session-${tempSession.id}` })
    )

    // 3. 按 projectId
    await api.terminal.create({ projectId: 'proj-t' })
    expect(mocks.unkernelDriver.mountWorkspace).toHaveBeenLastCalledWith(
      'proj-t',
      '/documents/Projects/proj-t',
      expect.objectContaining({ getHostClient: expect.any(Function) })
    )
    expect(mocks.unkernelClient.ptyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: '/workspace/proj-t' })
    )

    // 4. 缺省 -> 挂载 projectsPath
    await api.terminal.create({})
    expect(mocks.unkernelDriver.mountWorkspace).toHaveBeenLastCalledWith(
      expect.stringMatching(/^dir-[0-9a-f]{8}$/),
      '/documents/Projects',
      expect.objectContaining({ getHostClient: expect.any(Function) })
    )

    // 5. Fail-closed：mountWorkspace 返回空或抛错均拒绝，绝不调用 ptyOpen
    mocks.unkernelClient.ptyOpen.mockClear()
    mocks.unkernelDriver.mountWorkspace.mockResolvedValueOnce('')
    await expect(api.terminal.create({ projectId: 'proj-t' })).rejects.toThrow(
      /failed to mount host working directory/i
    )
    expect(mocks.unkernelClient.ptyOpen).not.toHaveBeenCalled()

    mocks.unkernelDriver.mountWorkspace.mockRejectedValueOnce(new Error('mount exploded'))
    await expect(api.terminal.create({ projectId: 'proj-t' })).rejects.toThrow('mount exploded')
    expect(mocks.unkernelClient.ptyOpen).not.toHaveBeenCalled()
  })

  it('IOS-WS-05 files.* 与 fs.* 全部直连 iosHostExecdDriver（零 Unkernel 启动）且含 Guest→宿主映射与目录边界校验', async () => {
    const api = await bootApi([{ id: 'proj-f', path: '/documents/Projects/proj-f' }])
    const projSession = await api.session.create({ projectId: 'proj-f', title: 'Files Session' })

    // files.scan
    mocks.hostClient.listFiles.mockResolvedValueOnce({
      files: [{ path: 'src/a.ts' }],
      truncated: false
    })
    const scanRes = await api.files.scan({ sessionId: projSession.id })
    expect(scanRes).toEqual({
      paths: ['src/a.ts'],
      truncated: false,
      root: '/documents/Projects/proj-f'
    })
    expect(mocks.hostClient.listFiles).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/documents/Projects/proj-f' })
    )

    // files.scanDir
    mocks.hostClient.readdir.mockResolvedValueOnce([
      { name: 'src', is_dir: true },
      { name: 'README.md', is_dir: false }
    ])
    const scanDirRes = await api.files.scanDir({ sessionId: projSession.id, dir: '' })
    expect(scanDirRes).toEqual({
      files: ['README.md'],
      dirs: ['src'],
      root: '/documents/Projects/proj-f'
    })

    // files.read 支持将 Guest 挂载路径 `/workspace/proj-f/...` 映射回宿主机原生路径
    mocks.hostClient.readBytes.mockResolvedValueOnce({
      data: new TextEncoder().encode('export const x = 1\n'),
      eof: true
    })
    const readRes = await api.files.read({
      sessionId: projSession.id,
      path: '/workspace/proj-f/src/a.ts'
    })
    expect(readRes).toMatchObject({
      kind: 'text',
      path: '/documents/Projects/proj-f/src/a.ts',
      content: 'export const x = 1\n',
      ext: 'ts'
    })
    expect(mocks.hostClient.readBytes).toHaveBeenCalledWith(
      '/documents/Projects/proj-f/src/a.ts',
      0,
      512 * 1024
    )

    // fs.listDirectories（固定根目录锁定，parent 为 null，且越界返回 EACCES）
    mocks.hostClient.readdir.mockResolvedValueOnce([{ name: 'proj-f', is_dir: true }])
    const listRes = await api.fs.listDirectories()
    expect(listRes).toEqual({
      path: '/documents/Projects',
      parent: null,
      home: '/documents/Projects',
      entries: [{ name: 'proj-f', path: '/documents/Projects/proj-f' }]
    })
    mocks.hostClient.readdir.mockClear()
    await expect(api.fs.listDirectories({ path: '/documents' })).resolves.toEqual({
      path: '/documents',
      parent: null,
      home: '/documents/Projects',
      entries: [],
      error: 'EACCES'
    })
    expect(mocks.hostClient.readdir).not.toHaveBeenCalled()

    // fs.createDirectory：合法建目录
    const okDir = await api.fs.createDirectory({
      parentPath: '/documents/Projects',
      name: '  new-proj  '
    })
    expect(okDir).toEqual({ ok: true, path: '/documents/Projects/new-proj' })
    expect(mocks.hostClient.mkdir).toHaveBeenCalledWith('/documents/Projects/new-proj', {
      recursive: false
    })

    // fs.createDirectory：越出 projectsPath 边界返回 EACCES 且零 mkdir
    mocks.hostClient.mkdir!.mockClear()
    for (const badParent of [
      '/documents',
      '/documents/Projects2',
      '/etc',
      '/documents/../private'
    ]) {
      await expect(
        api.fs.createDirectory({ parentPath: badParent, name: 'bad' }),
        badParent
      ).resolves.toEqual({
        ok: false,
        error: 'EACCES'
      })
    }
    expect(mocks.hostClient.mkdir).not.toHaveBeenCalled()

    // fs.createDirectory：非法名（含前导点号）返回 EINVAL 且零 mkdir
    for (const badName of ['', '  ', '.', '.hidden', '..', 'a/b', 'a\\b', 'a..b']) {
      await expect(
        api.fs.createDirectory({ parentPath: '/documents/Projects', name: badName }),
        badName
      ).resolves.toEqual({ ok: false, error: 'EINVAL' })
    }
    expect(mocks.hostClient.mkdir).not.toHaveBeenCalled()

    // fs.createDirectory：宿主 client 无 mkdir 返回 ENOSYS
    const savedMkdir = mocks.hostClient.mkdir
    delete mocks.hostClient.mkdir
    await expect(
      api.fs.createDirectory({ parentPath: '/documents/Projects', name: 'no-mkdir' })
    ).resolves.toEqual({ ok: false, error: 'ENOSYS' })
    mocks.hostClient.mkdir = savedMkdir

    // 全程零 Unkernel 启动
    expect(mocks.unkernelDriver.ensureClient).not.toHaveBeenCalled()
    expect(mocks.unkernelDriver.mountWorkspace).not.toHaveBeenCalled()
  })

  it('IOS-WS-06 临时对话工作区生命周期（创建、子会话继承、引用计数清理）与 bot 会话 workProject 快照一致性', async () => {
    const api = await bootApi([{ id: 'proj-bot', path: '/documents/Projects/proj-bot' }])

    // 1. 临时会话创建与子会话继承
    const workingDirOf = (session: unknown): string | null | undefined =>
      (session as { workingDirectory?: string | null } | null | undefined)?.workingDirectory
    const parent = await api.session.create({ title: 'Temp Parent' })
    const parentDir = `/temp_workspace/${parent.id}`
    expect(workingDirOf(parent)).toBe(parentDir)

    const child = await api.session.create({ parentId: parent.id, title: 'Temp Child' })
    expect(child.settings.workingDirectory).toBe(parentDir)
    expect(workingDirOf(child)).toBe(parentDir)

    // 2. 删除子会话：父会话仍在 -> 不卸载、不删除宿主临时目录
    await api.session.delete(child.id)
    expect(mocks.unkernelDriver.unmountWorkspace).not.toHaveBeenCalledWith(`session-${parent.id}`)
    expect(mocks.hostClient.remove).not.toHaveBeenCalledWith(parentDir, { recursive: true })

    // 3. 删除最后一条引用会话（父会话）-> 卸载 session-<parent.id> 并递归删除宿主临时目录
    mocks.unkernelDriver.unmountWorkspace.mockClear()
    mocks.hostClient.remove.mockClear()
    await api.session.delete(parent.id)
    expect(mocks.unkernelDriver.unmountWorkspace).toHaveBeenCalledWith(`session-${parent.id}`)
    expect(mocks.hostClient.remove).toHaveBeenCalledWith(parentDir, { recursive: true })

    // 4. bot 会话绑定 workProject：快照与 projectId/workingDirectory/挂载键一致
    mocks.unkernelDriver.mountWorkspace.mockClear()
    const botSession = await api.session.create({
      bot: 'daily',
      workProject: 'proj-bot',
      title: 'Bot With Project'
    })
    expect(botSession.projectId).toBeNull()
    expect(botSession.settings.bot).toBe('daily')
    expect(botSession.settings.workProject).toBe('proj-bot')
    expect(botSession.settings.workingDirectory).toBe('/documents/Projects/proj-bot')
    expect(workingDirOf(botSession)).toBe('/documents/Projects/proj-bot')

    const botTools = await mocks.sessionDeps!.toolHost.buildBuiltinTools({
      sessionId: botSession.id,
      sandboxed: true
    })
    const botRead = botTools.find((t) => t.name === 'read')!
    await invokeTool(botRead, { path: 'plan.md' })
    expect(mocks.unkernelDriver.mountWorkspace).toHaveBeenCalledWith(
      'proj-bot',
      '/documents/Projects/proj-bot',
      expect.objectContaining({ getHostClient: expect.any(Function) })
    )
  })
})
