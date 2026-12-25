/**
 * IOS-WS-02：`IosUnkernelExecDriver` 9p 工作区挂载与卸载生命周期单测。
 *
 * 覆盖：
 *  - 非法 `mountKey` / 相对路径拒绝并抛错（不启动 VM）；
 *  - 先调用宿主机 `mkdir(cleanHostPath, { recursive: true })`，再调用 `vm.mount('/workspace/<key>', fs, { readOnly })`；
 *  - 同键同路径同只读标志幂等复用，不重复挂载；
 *  - 宿主路径或 `readOnly` 变更时先卸载旧句柄再重挂；
 *  - 同键并发挂载严格串行执行；
 *  - `unmountWorkspace` 与 `stop()` 清理挂载点并更新 `mountedProjects`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecClient } from '@shuvix/exec-client'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mocks = vi.hoisted(() => {
  const vmMount = vi.fn()
  const vmExec = vi.fn(async () => ({ exitCode: 0 }))
  const vmSync = vi.fn(async () => undefined)
  const vmStop = vi.fn(async () => undefined)
  const procKill = vi.fn()
  const vmSpawn = vi.fn(async () => ({
    stdin: {
      getWriter: () => ({
        write: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined)
      })
    },
    stdout: {
      getReader: () => ({
        read: vi.fn(() => new Promise(() => {}))
      })
    },
    stderr: {
      getReader: () => ({
        read: vi.fn(() => new Promise(() => {}))
      })
    },
    kill: procKill
  }))
  const createKernel = vi.fn(async () => ({
    mount: vmMount,
    exec: vmExec,
    spawn: vmSpawn,
    sync: vmSync,
    stop: vmStop
  }))
  const dataDiskClose = vi.fn(async () => undefined)
  const netBackendClose = vi.fn(async () => undefined)
  const execClientConnect = vi.fn(async () => undefined)
  const execClientShutdown = vi.fn(async () => undefined)
  const createExecClientUnkernelFs = vi.fn((_getClient, hostRoot: string, opts?: unknown) => ({
    __fakeFs: true,
    hostRoot,
    opts
  }))

  return {
    vmMount,
    vmExec,
    vmSync,
    vmStop,
    procKill,
    vmSpawn,
    createKernel,
    dataDiskClose,
    netBackendClose,
    execClientConnect,
    execClientShutdown,
    createExecClientUnkernelFs
  }
})

vi.mock('unkernel/web', () => ({
  F_RO: 1,
  bundledKernelUrl: '/runtime/unkernel.wasm',
  checkSupport: vi.fn(async () => ({ ok: true, problems: [] })),
  loadKernelModule: vi.fn(async () => ({})),
  bundledBoot: vi.fn(() => ({ datadisk: new Uint8Array(16) })),
  openDataDisk: vi.fn(async () => ({ close: mocks.dataDiskClose })),
  autoMemoryMiB: vi.fn(() => ({ mib: 512 })),
  createKernel: mocks.createKernel,
  MemoryFs: class {
    writeFile(): void {}
  }
}))

vi.mock('@shuvix/exec-client', () => ({
  generateExecdPskHex: () => '00'.repeat(32),
  createEncryptedDuplex: vi.fn(async (raw: unknown) => raw),
  createExecClientUnkernelFs: mocks.createExecClientUnkernelFs,
  ExecClient: class {
    isClosed = false
    onClose(): () => void {
      return () => undefined
    }
    connect = mocks.execClientConnect
    shutdown = mocks.execClientShutdown
  }
}))

vi.mock('../iosNetBackend', () => ({
  createIosNetBackend: () => ({ close: mocks.netBackendClose })
}))

vi.mock('../../host/iosHostExecdDriver', () => ({
  iosHostExecdDriver: {
    ensureClient: vi.fn(async () => ({ mkdir: vi.fn(async () => undefined) }))
  }
}))

import { IosUnkernelExecDriver } from '../iosUnkernelExecDriver'

function makeElfBytes(): Uint8Array {
  const buf = new Uint8Array(128)
  buf[0] = 0x7f
  buf[1] = 0x45
  buf[2] = 0x4c
  buf[3] = 0x46
  return buf
}

beforeEach(() => {
  vi.clearAllMocks()
  const elf = makeElfBytes()
  const erofs = new Uint8Array(512)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => (url.includes('execd') ? elf.buffer.slice(0) : erofs.buffer.slice(0))
    }))
  )
  mocks.vmMount.mockImplementation(async () => ({ unmount: vi.fn(async () => undefined) }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('IosUnkernelExecDriver 9p mountWorkspace / unmountWorkspace（IOS-WS-02）', () => {
  it('IOS-WS-02a 非法 mountKey 或相对路径直接抛错且不启动 Unkernel VM', async () => {
    const driver = new IosUnkernelExecDriver()

    for (const badKey of ['', '../escape', 'a/b', 'bad key', 'a'.repeat(129)]) {
      await expect(driver.mountWorkspace(badKey, '/documents/Projects/p1')).rejects.toThrow(
        /Invalid workspace mountKey/i
      )
    }
    for (const relPath of ['relative/path', './here', 'proj']) {
      await expect(driver.mountWorkspace('proj-1', relPath)).rejects.toThrow(/must be absolute/i)
    }

    expect(mocks.createKernel).not.toHaveBeenCalled()
  })

  it('IOS-WS-02b 先 mkdir(recursive: true) 再 vm.mount，同键同参幂等复用', async () => {
    const driver = new IosUnkernelExecDriver()
    const order: string[] = []
    const hostClient = {
      mkdir: vi.fn(async (path: string, opts?: Record<string, unknown>) => {
        order.push(`mkdir:${path}:${JSON.stringify(opts)}`)
      })
    }
    const unmountHandle = vi.fn(async () => undefined)
    mocks.vmMount.mockImplementation(async (guestPath: string, _fs: unknown, opts?: unknown) => {
      order.push(`mount:${guestPath}:${JSON.stringify(opts)}`)
      return { unmount: unmountHandle }
    })

    const getHostClient = async () => hostClient as unknown as ExecClient
    const g1 = await driver.mountWorkspace('proj-1', '/documents/Projects/p1///', {
      getHostClient
    })
    expect(g1).toBe('/workspace/proj-1')
    expect(order).toEqual([
      'mount:/opt/shuvix:{"readOnly":true}',
      'mkdir:/documents/Projects/p1:{"recursive":true}',
      'mount:/workspace/proj-1:{"readOnly":false}'
    ])
    expect(mocks.createExecClientUnkernelFs).toHaveBeenCalledWith(
      getHostClient,
      '/documents/Projects/p1',
      { readOnly: false }
    )
    expect(driver.getStatus().mountedProjects).toEqual(['proj-1'])

    // 同键同路径同只读 -> 幂等复用，不重复 mkdir / vm.mount
    hostClient.mkdir.mockClear()
    mocks.vmMount.mockClear()
    const g2 = await driver.mountWorkspace('proj-1', '/documents/Projects/p1', { getHostClient })
    expect(g2).toBe('/workspace/proj-1')
    expect(hostClient.mkdir).not.toHaveBeenCalled()
    expect(mocks.vmMount).not.toHaveBeenCalled()
    expect(unmountHandle).not.toHaveBeenCalled()
  })

  it('IOS-WS-02c 宿主路径或 readOnly 变更时先卸载旧句柄再重挂', async () => {
    const driver = new IosUnkernelExecDriver()
    const hostClient = { mkdir: vi.fn(async () => undefined) }
    const getHostClient = async () => hostClient as unknown as ExecClient

    const unmount1 = vi.fn(async () => undefined)
    const unmount2 = vi.fn(async () => undefined)
    const unmount3 = vi.fn(async () => undefined)
    let workspaceMounts = 0
    mocks.vmMount.mockImplementation(async (guestPath: string) => {
      if (guestPath === '/opt/shuvix') return { unmount: vi.fn(async () => undefined) }
      workspaceMounts += 1
      return {
        unmount: workspaceMounts === 1 ? unmount1 : workspaceMounts === 2 ? unmount2 : unmount3
      }
    })

    await driver.mountWorkspace('proj-1', '/documents/Projects/v1', {
      readOnly: false,
      getHostClient
    })

    // 路径变化 -> 卸载旧句柄并重挂
    await driver.mountWorkspace('proj-1', '/documents/Projects/v2', {
      readOnly: false,
      getHostClient
    })
    expect(unmount1).toHaveBeenCalledTimes(1)
    expect(unmount2).not.toHaveBeenCalled()

    // readOnly 变化 -> 卸载旧句柄并以 readOnly: true 重挂
    await driver.mountWorkspace('proj-1', '/documents/Projects/v2', {
      readOnly: true,
      getHostClient
    })
    expect(unmount2).toHaveBeenCalledTimes(1)
    expect(mocks.vmMount).toHaveBeenLastCalledWith('/workspace/proj-1', expect.anything(), {
      readOnly: true
    })
  })

  it('IOS-WS-02d 同键并发 mountWorkspace 严格串行执行，后发等待先发完成', async () => {
    const driver = new IosUnkernelExecDriver()
    await driver.ensureClient()
    mocks.vmMount.mockClear()

    const firstMkdirGate = deferred<void>()
    const events: string[] = []
    let mkdirCalls = 0
    const hostClient = {
      mkdir: vi.fn(async (path: string) => {
        mkdirCalls += 1
        events.push(`mkdir-start:${mkdirCalls}:${path}`)
        if (mkdirCalls === 1) {
          await firstMkdirGate.promise
        }
        events.push(`mkdir-end:${mkdirCalls}:${path}`)
      })
    }
    const unmountFirst = vi.fn(async () => {
      events.push('unmount-first')
    })
    let mountIdx = 0
    mocks.vmMount.mockImplementation(async () => {
      mountIdx += 1
      events.push(`vm-mount:${mountIdx}`)
      return { unmount: mountIdx === 1 ? unmountFirst : vi.fn(async () => undefined) }
    })

    const getHostClient = async () => hostClient as unknown as ExecClient
    const p1 = driver.mountWorkspace('shared-key', '/documents/Projects/first', { getHostClient })
    const p2 = driver.mountWorkspace('shared-key', '/documents/Projects/second', { getHostClient })

    await new Promise((r) => setTimeout(r, 10))
    // 第二次调用尚未进入 mkdir
    expect(events).toEqual(['mkdir-start:1:/documents/Projects/first'])

    firstMkdirGate.resolve()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toBe('/workspace/shared-key')
    expect(r2).toBe('/workspace/shared-key')
    expect(events).toEqual([
      'mkdir-start:1:/documents/Projects/first',
      'mkdir-end:1:/documents/Projects/first',
      'vm-mount:1',
      'unmount-first',
      'mkdir-start:2:/documents/Projects/second',
      'mkdir-end:2:/documents/Projects/second',
      'vm-mount:2'
    ])
  })

  it('IOS-WS-02e unmountWorkspace 与 stop() 清理挂载点并更新 mountedProjects', async () => {
    const driver = new IosUnkernelExecDriver()
    const hostClient = { mkdir: vi.fn(async () => undefined) }
    const getHostClient = async () => hostClient as unknown as ExecClient

    const unmountA = vi.fn(async () => undefined)
    const unmountB = vi.fn(async () => undefined)
    mocks.vmMount.mockImplementation(async (guestPath: string) => {
      if (guestPath === '/workspace/a') return { unmount: unmountA }
      if (guestPath === '/workspace/b') return { unmount: unmountB }
      return { unmount: vi.fn(async () => undefined) }
    })

    await driver.mountWorkspace('a', '/documents/Projects/a', { getHostClient })
    await driver.mountWorkspace('b', '/documents/Projects/b', { getHostClient })
    expect(driver.getStatus().mountedProjects).toEqual(['a', 'b'])

    // 卸载单个键（不存在的键为 no-op）
    await driver.unmountWorkspace('nonexistent')
    await driver.unmountWorkspace('a')
    expect(unmountA).toHaveBeenCalledTimes(1)
    expect(driver.getStatus().mountedProjects).toEqual(['b'])

    // stop() 清理所有剩余挂载点
    await driver.stop()
    expect(unmountB).toHaveBeenCalledTimes(1)
    expect(driver.getStatus().mountedProjects).toEqual([])
    expect(driver.getStatus().phase).toBe('idle')
  })
})
