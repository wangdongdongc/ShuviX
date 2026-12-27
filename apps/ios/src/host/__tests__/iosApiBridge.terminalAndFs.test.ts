/**
 * iOS 宿主终端 PTY、目录选择与文件系统桥接单测（IOS-TERM-01..05, IOS-DIR-01..05, IOS-FOLDER-01..04）：
 *
 *   - IOS-TERM-01：PTY 事件 payload 契约（terminalId 字段名）与 onData/onExit 退订
 *   - IOS-TERM-02：按 terminalId 路由与多 PTY 隔离（write UTF-8 编码、resize 维度夹紧、未知/已销毁 ID 静默忽略）
 *   - IOS-TERM-03：多字节 UTF-8 流式解码与退出时尾部冲刷顺序
 *   - IOS-TERM-04：destroy 与自然退出的清理语义、exit_code/signal 映射与重复 onExit 幂等
 *   - IOS-TERM-05：terminal.create 的 cwd 校验回退与 cols/rows 默认及边界夹紧
 *   - IOS-DIR-01：app.openDirectoryDialog 正常选中与取消
 *   - IOS-DIR-02：app.openDirectoryDialog 并发重入时前一次按取消结算
 *   - IOS-DIR-03：fs.listDirectories 路径解析、parent 与 home 计算
 *   - IOS-DIR-04：fs.listDirectories 过滤、排序与 500 条上限截断
 *   - IOS-DIR-05：fs.listDirectories 错误降级（POSIX 错误码提取与非 POSIX 透传）
 *   - IOS-FOLDER-01：注册表 openFolder 原生成功路径（5 个入口不触发 webPathNotice）
 *   - IOS-FOLDER-02：注册表 openFolder 非原生/原生失败/原生抛错降级到 webPathNotice
 *   - IOS-FOLDER-03：app.openFolder 与 app.revealPath 有效（trim）与空路径处理
 *   - IOS-FOLDER-04：fs.locateFolder 路径映射与防穿越
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PtyExitEvent, PtyHandle } from '@shuvix/exec-client'
import type { LocateFolderParams, ServerFolderKind } from '../../../../desktop/src/shared/serverFs'
import {
  currentDirectoryPick,
  settleDirectoryPick
} from '../../../../desktop/src/renderer/src/web/webDirectoryPick'
import {
  currentServerPath,
  dismissServerPath
} from '../../../../desktop/src/renderer/src/web/webPathNotice'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

interface FakeDirEntry {
  name: string
  is_dir: boolean
}

interface FakePtyHandle extends PtyHandle {
  write: ReturnType<typeof vi.fn<(data: string | Uint8Array) => Promise<void>>>
  resize: ReturnType<typeof vi.fn<(cols: number, rows: number) => Promise<void>>>
  kill: ReturnType<typeof vi.fn<() => Promise<boolean>>>
  unsubData: ReturnType<typeof vi.fn<() => void>>
  unsubExit: ReturnType<typeof vi.fn<() => void>>
  emitData(chunk: Uint8Array): void
  emitExit(ev: Partial<PtyExitEvent>): void
  emitRawDataBypassUnsub(chunk: Uint8Array): void
  emitRawExitBypassUnsub(ev: Partial<PtyExitEvent>): void
}

function createFakePtyHandle(ptyId: number): FakePtyHandle {
  let dataListener: ((chunk: Uint8Array) => void) | null = null
  let exitListener: ((info: PtyExitEvent) => void) | null = null
  let lastDataListener: ((chunk: Uint8Array) => void) | null = null
  let lastExitListener: ((info: PtyExitEvent) => void) | null = null

  const unsubData = vi.fn(() => {
    dataListener = null
  })
  const unsubExit = vi.fn(() => {
    exitListener = null
  })

  return {
    ptyId,
    pid: 1000 + ptyId,
    write: vi.fn<(data: string | Uint8Array) => Promise<void>>(async () => undefined),
    resize: vi.fn<(cols: number, rows: number) => Promise<void>>(async () => undefined),
    kill: vi.fn<() => Promise<boolean>>(async () => true),
    unsubData,
    unsubExit,
    onData(listener) {
      dataListener = listener
      lastDataListener = listener
      return unsubData
    },
    onExit(listener) {
      exitListener = listener
      lastExitListener = listener
      return unsubExit
    },
    emitData(chunk) {
      dataListener?.(chunk)
    },
    emitExit(ev) {
      exitListener?.({
        pty_id: ptyId,
        exit_code: ev.exit_code ?? null,
        signal: ev.signal ?? null
      })
    },
    emitRawDataBypassUnsub(chunk) {
      lastDataListener?.(chunk)
    },
    emitRawExitBypassUnsub(ev) {
      lastExitListener?.({
        pty_id: ptyId,
        exit_code: ev.exit_code ?? null,
        signal: ev.signal ?? null
      })
    }
  }
}

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  let status: SandboxStatus = { phase: 'running' }
  let nextPtyId = 1

  const shuvixSystem = {
    openExternal: vi.fn(async () => ({ success: true })),
    openDocumentsFolder: vi.fn<
      (opts: { relPath: string }) => Promise<{ success: boolean; path?: string }>
    >(async () => ({ success: true }))
  }

  const client = {
    stat: vi.fn<(path: string) => Promise<{ is_dir: boolean }>>(async () => ({ is_dir: true })),
    ptyOpen: vi.fn<(opts: Record<string, unknown>) => Promise<PtyHandle>>(),
    readdir: vi.fn<(path: string) => Promise<FakeDirEntry[]>>(async () => []),
    realpath: vi.fn<(path: string) => Promise<string>>(async (p) => p)
  }

  const hostClient: {
    stat: ReturnType<typeof vi.fn<(path: string) => Promise<{ is_dir: boolean }>>>
    readdir: ReturnType<typeof vi.fn<(path: string) => Promise<FakeDirEntry[]>>>
    mkdir?: ReturnType<
      typeof vi.fn<(path: string, opts?: Record<string, unknown>) => Promise<void>>
    >
    realpath: ReturnType<typeof vi.fn<(path: string) => Promise<string>>>
    remove: ReturnType<
      typeof vi.fn<(path: string, opts?: Record<string, unknown>) => Promise<void>>
    >
  } = {
    stat: vi.fn<(path: string) => Promise<{ is_dir: boolean }>>(async () => ({ is_dir: true })),
    readdir: vi.fn<(path: string) => Promise<FakeDirEntry[]>>(async () => []),
    mkdir: vi.fn<(path: string, opts?: Record<string, unknown>) => Promise<void>>(
      async () => undefined
    ),
    realpath: vi.fn<(path: string) => Promise<string>>(async (p) => p),
    remove: vi.fn<(path: string, opts?: Record<string, unknown>) => Promise<void>>(
      async () => undefined
    )
  }

  const hostDriver = {
    ensureClient: vi.fn<() => Promise<typeof hostClient>>(async () => hostClient)
  }

  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ ...status })),
    ensureClient: vi.fn<() => Promise<typeof client>>(async () => client),
    mountWorkspace: vi.fn<(key: string, hostPath: string) => Promise<string>>(
      async (key) => `/workspace/${key}`
    ),
    unmountWorkspace: vi.fn<(key: string) => Promise<void>>(async () => undefined),
    stop: vi.fn<() => Promise<void>>(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn<() => Promise<void>>(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  const state = {
    isNativePlatform: false,
    files,
    shuvixSystem,
    client,
    hostClient,
    hostDriver,
    driver,
    nextPtyId(): number {
      return nextPtyId++
    },
    reset() {
      this.isNativePlatform = false
      files.clear()
      status = { phase: 'running' }
      nextPtyId = 1
      shuvixSystem.openExternal.mockReset().mockResolvedValue({ success: true })
      shuvixSystem.openDocumentsFolder.mockReset().mockResolvedValue({ success: true })
      client.stat.mockReset().mockResolvedValue({ is_dir: true })
      client.ptyOpen.mockReset()
      client.readdir.mockReset().mockResolvedValue([])
      client.realpath.mockReset().mockImplementation(async (p) => p)
      hostClient.stat.mockReset().mockResolvedValue({ is_dir: true })
      hostClient.readdir.mockReset().mockResolvedValue([])
      hostClient.mkdir = vi.fn<(path: string, opts?: Record<string, unknown>) => Promise<void>>(
        async () => undefined
      )
      hostClient.realpath.mockReset().mockImplementation(async (p) => p)
      hostClient.remove.mockReset().mockResolvedValue(undefined)
      hostDriver.ensureClient.mockReset().mockResolvedValue(hostClient)
      driver.getStatus.mockClear()
      driver.ensureClient.mockReset().mockResolvedValue(client)
      driver.mountWorkspace.mockReset().mockImplementation(async (key) => `/workspace/${key}`)
      driver.unmountWorkspace.mockReset().mockResolvedValue(undefined)
      driver.stop.mockClear()
      driver.sync.mockClear()
      driver.onStatusChange.mockClear()
      driver.onLog.mockClear()
    }
  }

  return state
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => mocks.isNativePlatform },
  registerPlugin: () => mocks.shuvixSystem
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

vi.mock('../iosHostExecdDriver', () => ({
  iosHostExecdDriver: mocks.hostDriver,
  readNativeShuvixBasePath: vi.fn(async () => '/documents/shuvix'),
  readNativeWorkspacePaths: vi.fn(async () => ({
    documentsPath: '/documents',
    shuvixPath: '/documents/shuvix',
    projectsPath: '/documents/Projects',
    tempWorkspacesPath: '/temp_workspace'
  }))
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

vi.mock('../iosStreamFetch', () => ({
  installIosNativeFetch: vi.fn()
}))

vi.mock('../iosLayoutMetrics', () => ({
  notifyIosAppReady: vi.fn()
}))

vi.mock('../iosSqlite', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../iosSqlite')>()),
  resetIosSqliteConnections: vi.fn()
}))

import { createIosWindowApi } from '../iosApiBridge'

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function clearGlobalWebNotices(): void {
  const pending = currentDirectoryPick()
  if (pending) settleDirectoryPick(pending.id, null)
  const notice = currentServerPath()
  if (notice) dismissServerPath(notice.id)
}

beforeEach(() => {
  mocks.reset()
  clearGlobalWebNotices()
})

afterEach(() => {
  clearGlobalWebNotices()
})

describe('createIosWindowApi · terminal PTY contract', () => {
  it('IOS-TERM-01 PTY 事件使用 terminalId 字段名，且退订后不再接收后续事件', async () => {
    const pty1 = createFakePtyHandle(11)
    const pty2 = createFakePtyHandle(12)
    mocks.client.ptyOpen.mockResolvedValueOnce(pty1).mockResolvedValueOnce(pty2)

    const api = await createApi()
    const dataEvents: Array<Record<string, unknown>> = []
    const exitEvents: Array<Record<string, unknown>> = []
    const offData = api.terminal.onData((ev) => dataEvents.push(ev as Record<string, unknown>))
    const offExit = api.terminal.onExit((ev) => exitEvents.push(ev as Record<string, unknown>))

    const created = await api.terminal.create({})
    expect(created).toEqual({ terminalId: '11' })

    pty1.emitData(new TextEncoder().encode('hello'))
    expect(dataEvents).toEqual([{ terminalId: '11', data: 'hello' }])
    expect('id' in dataEvents[0]).toBe(false)

    pty1.emitExit({ exit_code: 0, signal: null })
    expect(exitEvents).toEqual([{ terminalId: '11', exitCode: 0 }])
    expect('id' in exitEvents[0]).toBe(false)

    // 退订后不再收到后续事件
    offData()
    offExit()

    await api.terminal.create({})
    pty2.emitData(new TextEncoder().encode('after-unsub'))
    pty2.emitExit({ exit_code: 1, signal: null })

    expect(dataEvents).toHaveLength(1)
    expect(exitEvents).toHaveLength(1)
  })

  it('IOS-TERM-02 多 PTY 按 terminalId 路由隔离（write UTF-8 / resize 夹紧），未知或已销毁 ID 静默忽略', async () => {
    const pty1 = createFakePtyHandle(1)
    const pty2 = createFakePtyHandle(2)
    mocks.client.ptyOpen.mockResolvedValueOnce(pty1).mockResolvedValueOnce(pty2)

    const api = await createApi()
    const { terminalId: id1 } = await api.terminal.create({})
    const { terminalId: id2 } = await api.terminal.create({})

    api.terminal.write({ terminalId: id1, data: 'echo 你好\n' })
    api.terminal.write({ terminalId: id2, data: 'pwd\n' })

    expect(pty1.write).toHaveBeenCalledTimes(1)
    expect(pty1.write).toHaveBeenCalledWith(new TextEncoder().encode('echo 你好\n'))
    expect(pty2.write).toHaveBeenCalledTimes(1)
    expect(pty2.write).toHaveBeenCalledWith(new TextEncoder().encode('pwd\n'))

    // resize 四舍五入与 [10,500]×[4,200] 夹紧
    api.terminal.resize({ terminalId: id1, cols: 120.4, rows: 40.6 })
    api.terminal.resize({ terminalId: id2, cols: 3, rows: 999 })
    api.terminal.resize({ terminalId: id2, cols: 888, rows: 1 })

    expect(pty1.resize).toHaveBeenCalledTimes(1)
    expect(pty1.resize).toHaveBeenCalledWith(120, 41)
    expect(pty2.resize).toHaveBeenCalledTimes(2)
    expect(pty2.resize).toHaveBeenNthCalledWith(1, 10, 200)
    expect(pty2.resize).toHaveBeenNthCalledWith(2, 500, 4)

    // 未知 terminalId 静默忽略不抛错
    expect(() => api.terminal.write({ terminalId: 'non-existent', data: 'x' })).not.toThrow()
    expect(() =>
      api.terminal.resize({ terminalId: 'non-existent', cols: 80, rows: 24 })
    ).not.toThrow()

    // 销毁 id1 后不再转发给 pty1，且不影响 pty2
    await api.terminal.destroy(id1)
    pty1.write.mockClear()
    pty1.resize.mockClear()
    pty2.write.mockClear()

    expect(() => api.terminal.write({ terminalId: id1, data: 'dead' })).not.toThrow()
    expect(() => api.terminal.resize({ terminalId: id1, cols: 80, rows: 24 })).not.toThrow()
    expect(pty1.write).not.toHaveBeenCalled()
    expect(pty1.resize).not.toHaveBeenCalled()

    api.terminal.write({ terminalId: id2, data: 'still-alive' })
    expect(pty2.write).toHaveBeenCalledTimes(1)
  })

  it('IOS-TERM-03 多字节 UTF-8 流式拼接不发乱码空串，退出时截断字节先于 terminal:exit 冲刷', async () => {
    const pty = createFakePtyHandle(7)
    mocks.client.ptyOpen.mockResolvedValueOnce(pty)

    const api = await createApi()
    const sequence: Array<
      | { kind: 'data'; terminalId: string; data: string }
      | { kind: 'exit'; terminalId: string; exitCode: number }
    > = []
    const offData = api.terminal.onData((ev) => sequence.push({ kind: 'data', ...ev }))
    const offExit = api.terminal.onExit((ev) => sequence.push({ kind: 'exit', ...ev }))

    await api.terminal.create({})

    // '你' = 0xE4 0xBD 0xA0：首段不完整，不发射任何事件
    pty.emitData(new Uint8Array([0xe4, 0xbd]))
    expect(sequence).toEqual([])

    // 第二段补齐，输出完整 '你'
    pty.emitData(new Uint8Array([0xa0]))
    expect(sequence).toEqual([{ kind: 'data', terminalId: '7', data: '你' }])

    // 退出前残留半个 UTF-8 字符，退出时应在 terminal:exit 之前冲刷出尾部 replacement char
    pty.emitData(new Uint8Array([0xe4, 0xbd]))
    expect(sequence).toHaveLength(1)

    pty.emitExit({ exit_code: 0, signal: null })
    expect(sequence).toEqual([
      { kind: 'data', terminalId: '7', data: '你' },
      { kind: 'data', terminalId: '7', data: '\uFFFD' },
      { kind: 'exit', terminalId: '7', exitCode: 0 }
    ])

    offData()
    offExit()
  })

  it('IOS-TERM-04 destroy 清理监听并容错 kill reject；自然退出正确映射 exit_code/signal 且幂等', async () => {
    const ptyKillFail = createFakePtyHandle(21)
    ptyKillFail.kill.mockRejectedValueOnce(new Error('already closed'))
    const ptyCode = createFakePtyHandle(22)
    const ptySignal = createFakePtyHandle(23)
    const ptyNeither = createFakePtyHandle(24)

    mocks.client.ptyOpen
      .mockResolvedValueOnce(ptyKillFail)
      .mockResolvedValueOnce(ptyCode)
      .mockResolvedValueOnce(ptySignal)
      .mockResolvedValueOnce(ptyNeither)

    const api = await createApi()
    const dataEvents: Array<{ terminalId: string; data: string }> = []
    const exitEvents: Array<{ terminalId: string; exitCode: number }> = []
    const offData = api.terminal.onData((ev) => dataEvents.push(ev))
    const offExit = api.terminal.onExit((ev) => exitEvents.push(ev))

    // ① destroy 路径（含 kill() reject）
    const { terminalId: id1 } = await api.terminal.create({})
    await expect(api.terminal.destroy(id1)).resolves.toEqual({ success: true })
    expect(ptyKillFail.unsubData).toHaveBeenCalledTimes(1)
    expect(ptyKillFail.unsubExit).toHaveBeenCalledTimes(1)
    expect(ptyKillFail.kill).toHaveBeenCalledTimes(1)

    // 销毁后句柄再触发事件不再转发，write/resize 为空操作
    ptyKillFail.emitData(new TextEncoder().encode('ghost'))
    ptyKillFail.emitExit({ exit_code: 9, signal: null })
    api.terminal.write({ terminalId: id1, data: 'noop' })
    api.terminal.resize({ terminalId: id1, cols: 80, rows: 24 })
    expect(dataEvents).toEqual([])
    expect(exitEvents).toEqual([])
    expect(ptyKillFail.write).not.toHaveBeenCalled()
    expect(ptyKillFail.resize).not.toHaveBeenCalled()

    // ② 自然退出：exit_code 原样透传、有 signal 缺 exit_code → 128、二者皆缺 → 0、重复触发幂等
    await api.terminal.create({})
    await api.terminal.create({})
    await api.terminal.create({})

    ptyCode.emitExit({ exit_code: 42, signal: null })
    // 即使绕过 unsub 重复回调，也应幂等只发一次
    ptyCode.emitRawExitBypassUnsub({ exit_code: 42, signal: null })
    ptyCode.emitRawDataBypassUnsub(new TextEncoder().encode('late'))
    expect(ptyCode.unsubData).toHaveBeenCalledTimes(1)
    expect(ptyCode.unsubExit).toHaveBeenCalledTimes(1)

    ptySignal.emitExit({ exit_code: null, signal: 'SIGTERM' })
    ptyNeither.emitExit({ exit_code: null, signal: null })

    expect(dataEvents).toEqual([])
    expect(exitEvents).toEqual([
      { terminalId: '22', exitCode: 42 },
      { terminalId: '23', exitCode: 128 },
      { terminalId: '24', exitCode: 0 }
    ])

    offData()
    offExit()
  })

  it('IOS-TERM-05 terminal.create 强制挂载宿主机 cwd 到 /workspace/<key>（缺省回退宿主项目区），并夹紧 cols/rows', async () => {
    mocks.client.ptyOpen.mockImplementation(async () => createFakePtyHandle(mocks.nextPtyId()))
    const api = await createApi()

    // 1. 绝对路径 + projectId → 挂载到 /workspace/<projectId>；缺省 cols/rows → 80×24
    await api.terminal.create({ cwd: '/documents/Projects/demo', projectId: 'proj-demo' })
    expect(mocks.driver.mountWorkspace).toHaveBeenCalledWith(
      'proj-demo',
      '/documents/Projects/demo',
      expect.any(Object)
    )
    expect(mocks.client.ptyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: '/workspace/proj-demo', cols: 80, rows: 24 })
    )

    // 2. 越界 cols/rows 被夹紧（下界 10×200，上界 500×4）
    await api.terminal.create({ cwd: '/documents/Projects/demo', cols: 2, rows: 999 })
    expect(mocks.client.ptyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cwd: expect.stringMatching(/^\/workspace\/dir-[0-9a-f]{8}$/),
        cols: 10,
        rows: 200
      })
    )

    await api.terminal.create({ cwd: '/documents/Projects/demo', cols: 999, rows: 1 })
    expect(mocks.client.ptyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cwd: expect.stringMatching(/^\/workspace\/dir-[0-9a-f]{8}$/),
        cols: 500,
        rows: 4
      })
    )

    // 3. 相对路径与空串 → 回退宿主项目区 /documents/Projects 并挂载
    mocks.driver.mountWorkspace.mockClear()
    await api.terminal.create({ cwd: 'relative/path' })
    await api.terminal.create({ cwd: '' })
    await api.terminal.create({ cwd: '   ' })
    expect(mocks.driver.mountWorkspace).toHaveBeenLastCalledWith(
      expect.stringMatching(/^dir-[0-9a-f]{8}$/),
      '/documents/Projects',
      expect.any(Object)
    )
    expect(mocks.client.ptyOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cwd: expect.stringMatching(/^\/workspace\/dir-[0-9a-f]{8}$/),
        cols: 80,
        rows: 24
      })
    )
  })
})

describe('createIosWindowApi · directory dialog, capabilities & fs boundary', () => {
  it('IOS-CAP-01 capabilities.projectDirectoryMode 为 fixed-root', async () => {
    const api = await createApi()
    expect(api.app.capabilities?.projectDirectoryMode).toBe('fixed-root')
  })

  it('IOS-DIR-01 openDirectoryDialog 挂起 fixed-root 请求，选中返回路径、取消返回 null', async () => {
    const api = await createApi()

    const pickPromise = api.app.openDirectoryDialog()
    const pending = currentDirectoryPick()
    expect(pending).not.toBeNull()
    expect(pending?.mode).toBe('fixed-root')
    settleDirectoryPick(pending!.id, '/documents/Projects/demo')
    await expect(pickPromise).resolves.toBe('/documents/Projects/demo')
    expect(currentDirectoryPick()).toBeNull()

    const cancelPromise = api.app.openDirectoryDialog()
    const pending2 = currentDirectoryPick()
    expect(pending2).not.toBeNull()
    expect(pending2?.mode).toBe('fixed-root')
    settleDirectoryPick(pending2!.id, null)
    await expect(cancelPromise).resolves.toBeNull()
    expect(currentDirectoryPick()).toBeNull()
  })

  it('IOS-DIR-02 openDirectoryDialog 并发重入时前一次立即取消为 null，后一次以 fixed-root 接管并正常返回', async () => {
    const api = await createApi()

    const firstPromise = api.app.openDirectoryDialog()
    const firstReq = currentDirectoryPick()
    expect(firstReq).not.toBeNull()
    expect(firstReq?.mode).toBe('fixed-root')

    const secondPromise = api.app.openDirectoryDialog()
    await expect(firstPromise).resolves.toBeNull()

    const secondReq = currentDirectoryPick()
    expect(secondReq).not.toBeNull()
    expect(secondReq!.id).not.toBe(firstReq!.id)
    expect(secondReq?.mode).toBe('fixed-root')

    settleDirectoryPick(secondReq!.id, '/documents/Projects/second')
    await expect(secondPromise).resolves.toBe('/documents/Projects/second')
    expect(currentDirectoryPick()).toBeNull()
  })

  it('IOS-DIR-03 / IOS-FS-LIST-01 fs.listDirectories 根目录锁定、自动确保根目录（容错）与子路径解析（零 Unkernel）', async () => {
    const api = await createApi()

    // 1. 缺省 / 空串 / 空白 / '~' / 固定根自身 / 带尾斜杠 -> parent: null，先 mkdir(home, { recursive: true })
    for (const params of [
      undefined,
      {},
      { path: '' },
      { path: '   ' },
      { path: '~' },
      { path: '/documents/Projects' },
      { path: '/documents/Projects/' }
    ]) {
      mocks.hostClient.mkdir!.mockClear()
      mocks.hostClient.readdir.mockClear()
      mocks.hostClient.readdir.mockResolvedValueOnce([{ name: 'demo', is_dir: true }])
      const res = await api.fs.listDirectories(params)
      expect(mocks.hostClient.mkdir).toHaveBeenCalledTimes(1)
      expect(mocks.hostClient.mkdir).toHaveBeenCalledWith('/documents/Projects', {
        recursive: true
      })
      expect(mocks.hostClient.readdir).toHaveBeenCalledWith('/documents/Projects')
      expect(res).toEqual({
        path: '/documents/Projects',
        parent: null,
        home: '/documents/Projects',
        entries: [{ name: 'demo', path: '/documents/Projects/demo' }]
      })
    }

    // 根目录 mkdir 失败时静默容错，仍正常执行 readdir
    mocks.hostClient.mkdir!.mockClear()
    mocks.hostClient.mkdir!.mockRejectedValueOnce(new Error('EEXIST'))
    mocks.hostClient.readdir.mockResolvedValueOnce([{ name: 'ok', is_dir: true }])
    const tolerateRes = await api.fs.listDirectories()
    expect(tolerateRes).toEqual({
      path: '/documents/Projects',
      parent: null,
      home: '/documents/Projects',
      entries: [{ name: 'ok', path: '/documents/Projects/ok' }]
    })

    // 2. 子路径 '~/sub'、'a/b'、'/documents/Projects/sub'：正确计算 parent 且不对根重复调 mkdir
    mocks.hostClient.mkdir!.mockClear()
    mocks.hostClient.readdir.mockResolvedValueOnce([])
    const tildeSub = await api.fs.listDirectories({ path: '~/sub' })
    expect(mocks.hostClient.readdir).toHaveBeenLastCalledWith('/documents/Projects/sub')
    expect(tildeSub).toMatchObject({
      path: '/documents/Projects/sub',
      parent: '/documents/Projects',
      home: '/documents/Projects'
    })

    mocks.hostClient.readdir.mockResolvedValueOnce([])
    const rel = await api.fs.listDirectories({ path: 'a/b' })
    expect(mocks.hostClient.readdir).toHaveBeenLastCalledWith('/documents/Projects/a/b')
    expect(rel).toMatchObject({
      path: '/documents/Projects/a/b',
      parent: '/documents/Projects/a',
      home: '/documents/Projects'
    })

    mocks.hostClient.readdir.mockResolvedValueOnce([])
    const absSub = await api.fs.listDirectories({ path: '/documents/Projects/sub' })
    expect(mocks.hostClient.readdir).toHaveBeenLastCalledWith('/documents/Projects/sub')
    expect(absSub).toMatchObject({
      path: '/documents/Projects/sub',
      parent: '/documents/Projects',
      home: '/documents/Projects'
    })
    expect(mocks.hostClient.mkdir).not.toHaveBeenCalled()

    // 零 Unkernel 启动
    expect(mocks.driver.ensureClient).not.toHaveBeenCalled()
  })

  it('IOS-FS-LIST-02 fs.listDirectories 越界路径 fail-closed 返回 EACCES 且零 readdir/mkdir', async () => {
    const api = await createApi()

    const outsidePaths = [
      '/documents',
      '/documents/shuvix',
      '/documents/Projects2',
      '/documents/ProjectsEvil',
      '/',
      '/etc',
      '/tmp',
      '..',
      '../shuvix',
      '~/..',
      '~/../shuvix',
      '/documents/Projects/..',
      '/documents/Projects/sub/../..'
    ]

    for (const badPath of outsidePaths) {
      mocks.hostClient.readdir.mockClear()
      mocks.hostClient.mkdir!.mockClear()
      const res = await api.fs.listDirectories({ path: badPath })
      expect(res, `path=${badPath}`).toMatchObject({
        parent: null,
        home: '/documents/Projects',
        entries: [],
        error: 'EACCES'
      })
      expect(mocks.hostClient.readdir, `path=${badPath}`).not.toHaveBeenCalled()
      expect(mocks.hostClient.mkdir, `path=${badPath}`).not.toHaveBeenCalled()
    }
    expect(mocks.driver.ensureClient).not.toHaveBeenCalled()
  })

  it('IOS-DIR-04 fs.listDirectories 过滤普通文件与隐藏目录、按名称排序，并在 500 条上限处截断', async () => {
    const api = await createApi()

    mocks.hostClient.readdir.mockResolvedValueOnce([
      { name: 'zeta', is_dir: true },
      { name: '.git', is_dir: true },
      { name: 'README.md', is_dir: false },
      { name: 'alpha', is_dir: true },
      { name: '.hidden-file', is_dir: false }
    ])
    const defaultList = await api.fs.listDirectories({ path: '/documents/Projects' })
    expect(defaultList.entries).toEqual([
      { name: 'alpha', path: '/documents/Projects/alpha' },
      { name: 'zeta', path: '/documents/Projects/zeta' }
    ])
    expect(defaultList.truncated).toBeUndefined()

    mocks.hostClient.readdir.mockResolvedValueOnce([
      { name: 'zeta', is_dir: true },
      { name: '.git', is_dir: true },
      { name: 'README.md', is_dir: false },
      { name: 'alpha', is_dir: true }
    ])
    const withHidden = await api.fs.listDirectories({
      path: '/documents/Projects',
      showHidden: true
    })
    expect(withHidden.entries.map((e) => e.name)).toEqual(['.git', 'alpha', 'zeta'])

    // 恰好 500 个目录：无 truncated 字段
    const exact500: FakeDirEntry[] = Array.from({ length: 500 }, (_, i) => ({
      name: `dir-${String(i).padStart(4, '0')}`,
      is_dir: true
    }))
    mocks.hostClient.readdir.mockResolvedValueOnce(exact500)
    const res500 = await api.fs.listDirectories({ path: '/documents/Projects' })
    expect(res500.entries).toHaveLength(500)
    expect('truncated' in res500).toBe(false)

    // 501 个目录：截断为 500 条且 truncated: true
    const over500: FakeDirEntry[] = Array.from({ length: 501 }, (_, i) => ({
      name: `dir-${String(i).padStart(4, '0')}`,
      is_dir: true
    }))
    mocks.hostClient.readdir.mockResolvedValueOnce(over500)
    const res501 = await api.fs.listDirectories({ path: '/documents/Projects' })
    expect(res501.entries).toHaveLength(500)
    expect(res501.truncated).toBe(true)
  })

  it('IOS-DIR-05 / IOS-FS-LIST-03 fs.listDirectories 在合法边界内错误降级永不 reject，提取 POSIX 错误码并透传非 POSIX 错误', async () => {
    const api = await createApi()

    for (const code of ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'] as const) {
      mocks.hostClient.readdir.mockRejectedValueOnce(new Error(`readdir failed: ${code}: detail`))
      const res = await api.fs.listDirectories({ path: '/documents/Projects/sub' })
      expect(res).toEqual({
        path: '/documents/Projects/sub',
        parent: '/documents/Projects',
        home: '/documents/Projects',
        entries: [],
        error: code
      })
    }

    mocks.hostClient.readdir.mockRejectedValueOnce(new Error('host fs crashed'))
    const generic = await api.fs.listDirectories({ path: '/documents/Projects/sub' })
    expect(generic).toEqual({
      path: '/documents/Projects/sub',
      parent: '/documents/Projects',
      home: '/documents/Projects',
      entries: [],
      error: 'host fs crashed'
    })
  })

  it('IOS-FS-CREATE-01 fs.createDirectory 正常建目录（根/尾斜杠/空/~/~/sub、Unicode 与空格名、根 mkdir 容错、零 Unkernel）', async () => {
    const api = await createApi()

    // 根路径变体：先 mkdir(home, { recursive: true }) 再 mkdir(target, { recursive: false })
    for (const [parentPath, rawName, expectedName] of [
      ['/documents/Projects', 'app-1', 'app-1'],
      ['/documents/Projects/', '  my app  ', 'my app'],
      ['', '我的项目 01', '我的项目 01'],
      ['~', 'alpha_2', 'alpha_2']
    ] as const) {
      mocks.hostClient.mkdir!.mockClear()
      const res = await api.fs.createDirectory({ parentPath, name: rawName })
      expect(res, `${parentPath}/${rawName}`).toEqual({
        ok: true,
        path: `/documents/Projects/${expectedName}`
      })
      expect(mocks.hostClient.mkdir).toHaveBeenCalledTimes(2)
      expect(mocks.hostClient.mkdir).toHaveBeenNthCalledWith(1, '/documents/Projects', {
        recursive: true
      })
      expect(mocks.hostClient.mkdir).toHaveBeenNthCalledWith(
        2,
        `/documents/Projects/${expectedName}`,
        { recursive: false }
      )
    }

    // 根 mkdir({ recursive: true }) 抛错静默容错，仍继续创建目标目录
    mocks.hostClient.mkdir!.mockClear()
    mocks.hostClient.mkdir!.mockRejectedValueOnce(new Error('EEXIST')).mockResolvedValueOnce()
    await expect(
      api.fs.createDirectory({ parentPath: '/documents/Projects', name: 'after-root-err' })
    ).resolves.toEqual({ ok: true, path: '/documents/Projects/after-root-err' })
    expect(mocks.hostClient.mkdir).toHaveBeenCalledTimes(2)

    // 子路径 '~/sub'：不重复对根调 mkdir，直接建子目录
    mocks.hostClient.mkdir!.mockClear()
    await expect(
      api.fs.createDirectory({ parentPath: '~/sub', name: 'nested-app' })
    ).resolves.toEqual({ ok: true, path: '/documents/Projects/sub/nested-app' })
    expect(mocks.hostClient.mkdir).toHaveBeenCalledTimes(1)
    expect(mocks.hostClient.mkdir).toHaveBeenCalledWith('/documents/Projects/sub/nested-app', {
      recursive: false
    })

    expect(mocks.driver.ensureClient).not.toHaveBeenCalled()
  })

  it('IOS-FS-CREATE-02 fs.createDirectory 越界 parentPath 返回 EACCES 且零 mkdir', async () => {
    const api = await createApi()

    const outsideParents = [
      '/documents',
      '/documents/shuvix',
      '/documents/Projects2',
      '/',
      '/etc',
      '/temp_workspace',
      '/documents/Projects/..',
      '/documents/Projects/sub/../..',
      '..',
      '../shuvix'
    ]

    for (const parentPath of outsideParents) {
      mocks.hostClient.mkdir!.mockClear()
      await expect(
        api.fs.createDirectory({ parentPath, name: 'ok-name' }),
        `parentPath=${parentPath}`
      ).resolves.toEqual({ ok: false, error: 'EACCES' })
      expect(mocks.hostClient.mkdir, `parentPath=${parentPath}`).not.toHaveBeenCalled()
    }
    expect(mocks.driver.ensureClient).not.toHaveBeenCalled()
  })

  it('IOS-FS-CREATE-03 fs.createDirectory 非法名 EINVAL、无 mkdir ENOSYS 与底层错误码/EIO 映射', async () => {
    const api = await createApi()

    // 1. 非法名称 -> EINVAL 且零 mkdir
    for (const badName of ['', '   ', '.', '.hidden', '..', 'a/b', 'a\\b', 'a..b']) {
      mocks.hostClient.mkdir!.mockClear()
      await expect(
        api.fs.createDirectory({ parentPath: '/documents/Projects', name: badName }),
        `name=${JSON.stringify(badName)}`
      ).resolves.toEqual({ ok: false, error: 'EINVAL' })
      expect(mocks.hostClient.mkdir, `name=${JSON.stringify(badName)}`).not.toHaveBeenCalled()
    }

    // 2. 宿主 client 无 mkdir -> ENOSYS
    const savedMkdir = mocks.hostClient.mkdir
    delete mocks.hostClient.mkdir
    await expect(
      api.fs.createDirectory({ parentPath: '/documents/Projects', name: 'valid' })
    ).resolves.toEqual({ ok: false, error: 'ENOSYS' })
    mocks.hostClient.mkdir = savedMkdir

    // 3. 底层 POSIX 错误码提取与未知错误兜底 EIO
    for (const code of ['EEXIST', 'ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'] as const) {
      mocks.hostClient.mkdir!.mockReset()
      mocks.hostClient
        .mkdir!.mockResolvedValueOnce(undefined) // 根 mkdir recursive
        .mockRejectedValueOnce(new Error(`mkdir failed: ${code}: detail`))
      await expect(
        api.fs.createDirectory({ parentPath: '/documents/Projects', name: 'target' }),
        code
      ).resolves.toEqual({ ok: false, error: code })
    }

    mocks.hostClient.mkdir!.mockReset()
    mocks.hostClient
      .mkdir!.mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('disk full unknown'))
    await expect(
      api.fs.createDirectory({ parentPath: '/documents/Projects', name: 'target' })
    ).resolves.toEqual({ ok: false, error: 'EIO' })
  })
})

describe('createIosWindowApi · openFolder, revealPath & locateFolder', () => {
  it('IOS-FOLDER-01 原生平台下 5 个注册表 openFolder 调原生桥成功且不触发 webPathNotice', async () => {
    const api = await createApi()
    mocks.isNativePlatform = true
    mocks.shuvixSystem.openDocumentsFolder.mockResolvedValue({ success: true })
    const entries: Array<{
      name: string
      relPath: string
      invoke: () => Promise<{ success: boolean }>
    }> = [
      { name: 'bot', relPath: 'bots', invoke: () => api.bot.openFolder() },
      { name: 'subAgent', relPath: 'agents', invoke: () => api.subAgent.openFolder() },
      { name: 'policy', relPath: 'policies', invoke: () => api.policy.openFolder() },
      { name: 'hook', relPath: 'hooks', invoke: () => api.hook.openFolder() },
      { name: 'knowledge', relPath: 'knowledge', invoke: () => api.knowledge.openFolder() }
    ]

    for (const entry of entries) {
      const res = await entry.invoke()
      expect(res, entry.name).toEqual({ success: true })
      expect(mocks.shuvixSystem.openDocumentsFolder).toHaveBeenLastCalledWith({
        relPath: entry.relPath
      })
      expect(currentServerPath()).toBeNull()
    }
    expect(mocks.shuvixSystem.openDocumentsFolder).toHaveBeenCalledTimes(5)
  })

  it('IOS-FOLDER-02 注册表 openFolder 在非原生、原生返回失败、原生抛错时均降级到 webPathNotice', async () => {
    const api = await createApi()

    // ① 非原生平台：不调原生桥，直接弹出 webPathNotice
    mocks.isNativePlatform = false
    await expect(api.bot.openFolder()).resolves.toEqual({ success: true })
    expect(mocks.shuvixSystem.openDocumentsFolder).not.toHaveBeenCalled()
    expect(currentServerPath()).toMatchObject({
      channel: 'bot:openFolder',
      path: 'Documents/shuvix/bots',
      target: 'folder'
    })

    await expect(api.knowledge.openFolder()).resolves.toEqual({ success: true })
    expect(currentServerPath()).toMatchObject({
      channel: 'knowledge:openFolder',
      path: 'Documents/shuvix/knowledge',
      target: 'folder'
    })

    // ② 原生返回 { success: false, path: '/custom' } → 展示 res.path
    mocks.isNativePlatform = true
    mocks.shuvixSystem.openDocumentsFolder.mockResolvedValueOnce({
      success: false,
      path: '/custom/bots'
    })
    await expect(api.bot.openFolder()).resolves.toEqual({ success: true })
    expect(currentServerPath()).toMatchObject({
      channel: 'bot:openFolder',
      path: '/custom/bots',
      target: 'folder'
    })

    // 原生返回 { success: false }（无 path）→ 展示默认回退路径
    mocks.shuvixSystem.openDocumentsFolder.mockResolvedValueOnce({ success: false })
    await expect(api.policy.openFolder()).resolves.toEqual({ success: true })
    expect(currentServerPath()).toMatchObject({
      channel: 'policy:openFolder',
      path: 'Documents/shuvix/policies',
      target: 'folder'
    })

    // ③ 原生抛错：捕获不外抛，回退展示默认路径并返回 { success: true }
    mocks.shuvixSystem.openDocumentsFolder.mockRejectedValueOnce(new Error('plugin error'))
    await expect(api.hook.openFolder()).resolves.toEqual({ success: true })
    expect(currentServerPath()).toMatchObject({
      channel: 'hook:openFolder',
      path: 'Documents/shuvix/hooks',
      target: 'folder'
    })
  })

  it('IOS-FOLDER-03 app.openFolder 与 app.revealPath 处理有效路径（trim）与空/空白路径', async () => {
    const api = await createApi()

    // 空串 / 纯空白不触发 webPathNotice，返回 { success: false }
    await expect(api.app.openFolder('')).resolves.toEqual({ success: false })
    await expect(api.app.openFolder('   ')).resolves.toEqual({ success: false })
    await expect(api.app.revealPath('')).resolves.toEqual({ success: false })
    await expect(api.app.revealPath('\t \n')).resolves.toEqual({ success: false })
    expect(currentServerPath()).toBeNull()

    // 有效路径自动 trim 并设置正确的 channel 与 target
    await expect(api.app.openFolder('  /data/workspace/proj  ')).resolves.toEqual({ success: true })
    expect(currentServerPath()).toMatchObject({
      channel: 'app:open-folder',
      path: '/data/workspace/proj',
      target: 'folder'
    })

    await expect(api.app.revealPath('  /data/workspace/a.txt  ')).resolves.toEqual({
      success: true
    })
    expect(currentServerPath()).toMatchObject({
      channel: 'app:reveal-path',
      path: '/data/workspace/a.txt',
      target: 'file'
    })
  })

  it('IOS-FOLDER-04 fs.locateFolder 正确映射 5 种目录与 knowledgeEntry，并拒绝空串/未知 kind/路径穿越', async () => {
    const api = await createApi()

    const kinds: ServerFolderKind[] = ['agents', 'policies', 'hooks', 'bots', 'knowledge']
    for (const kind of kinds) {
      await expect(api.fs.locateFolder({ kind })).resolves.toEqual({
        path: `Documents/shuvix/${kind}`
      })
    }

    await expect(
      api.fs.locateFolder({ kind: 'knowledgeEntry', path: 'base/doc.md' })
    ).resolves.toEqual({
      path: 'Documents/shuvix/knowledge/base/doc.md'
    })
    await expect(
      api.fs.locateFolder({ kind: 'knowledgeEntry', path: '/base/doc.md' })
    ).resolves.toEqual({
      path: 'Documents/shuvix/knowledge/base/doc.md'
    })

    const invalidCases: LocateFolderParams[] = [
      { kind: 'knowledgeEntry', path: '' },
      { kind: 'knowledgeEntry', path: '///' },
      { kind: 'knowledgeEntry', path: '../secret.md' },
      { kind: 'knowledgeEntry', path: 'base/../../etc/passwd' },
      { kind: 'knowledgeEntry', path: 'base\\doc.md' },
      { kind: 'unknown' as ServerFolderKind }
    ]
    for (const params of invalidCases) {
      await expect(api.fs.locateFolder(params)).resolves.toEqual({ path: null })
    }
  })
})
