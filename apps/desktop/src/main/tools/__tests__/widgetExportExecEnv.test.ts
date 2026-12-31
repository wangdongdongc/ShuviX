/**
 * `WidgetTool` 的 `export` 动作在本机执行面 vs 远端执行面的分流、写门坐标、门顺序与失败/中止结算：
 *
 * - WEX-L1..L2 本机：归一化后的最终 zip 路径过写门并交 `exportWidget` 本地落盘；不打内存归档、不解析执行面；
 *   `WidgetExportError` → `[code] message`，普通错误原样文本（不带 `[PACK_FAILED]`）。
 * - WEX-R1..R10 远端：mounted / host 回退 cwd、`mapGuestPath` 写门坐标、读门→写门→中止检查→打包→stat→writeBytes
 *   的顺序与零副作用拒绝、目标已存在 `[TARGET_EXISTS]`、打包/stat/writeBytes 抛错透传、NUL 非法路径。
 *
 * 服务、门、执行面解析与 `toolExecEnv` 全部替身；`resolveExecExportZipPath` 用与契约一致的 POSIX 实现（不加载真实 widgetService 链）。
 */
import { posix, resolve as nodeResolve, join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  invokeTool,
  resultText,
  type InvokeArgs,
  type ToolInvocation
} from '@shuvix/agent-runtime/tools/testing/invokeTool'

const state = vi.hoisted(() => ({
  getById: vi.fn(),
  exportWidget: vi.fn(),
  resolveExportZipPath: vi.fn(),
  buildWidgetExportArchive: vi.fn(),
  assertWidgetAccess: vi.fn(),
  assertWriteAllowed: vi.fn(),
  resolveProjectConfig: vi.fn(),
  isToolRemoteExecEnv: vi.fn(),
  toolRuntimeEnvId: vi.fn(),
  expectedToolRemoteCwd: vi.fn(),
  resolveToolExecEnv: vi.fn(),
  noteWidgetUse: vi.fn(),
  windowOpen: vi.fn(),
  previewWidget: vi.fn()
}))

/** 与工具共享同一个类引用：`instanceof WidgetExportError` 才认得出 */
const errors = vi.hoisted(() => {
  class WidgetExportError extends Error {
    readonly code: string
    constructor(code: string, message: string) {
      super(message)
      this.code = code
      this.name = 'WidgetExportError'
    }
  }
  return { WidgetExportError }
})

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/shuvix-widget-export-execenv-test', isPackaged: false }
}))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))
vi.mock('../../i18n', () => ({ t: (key: string) => key }))
vi.mock('../../services/toolRegistry', () => ({
  registerBuiltinTool: () => {}
}))
vi.mock('../../services/toolContext', () => ({
  assertWidgetAccess: state.assertWidgetAccess,
  assertWriteAllowed: state.assertWriteAllowed,
  resolveProjectConfig: state.resolveProjectConfig,
  TOOL_ABORTED: 'Aborted'
}))
vi.mock('../../services/acl', () => ({
  sessionAcl: { widgetAccess: () => 'none', grantWidget: () => {} }
}))
vi.mock('../../services/sessionRecords', () => ({
  sessionRecords: { pick: () => undefined }
}))
vi.mock('../../services/widget/noteUse', () => ({
  noteWidgetUse: state.noteWidgetUse
}))
vi.mock('../../services/widget/widgetRegistry', () => ({
  WIDGET_ID_REGEX: /^[a-z0-9]+(?:-[a-z0-9]+)+$/
}))
vi.mock('../../services/widget', () => ({
  widgetService: {
    getById: state.getById,
    listActive: () => [],
    init: () => Promise.reject(new Error('not used')),
    build: () => Promise.reject(new Error('not used')),
    dbQuery: () => Promise.reject(new Error('not used')),
    getWidgetDir: (id: string) => `/widgets/${id}`,
    open: () => {}
  },
  widgetStorageOf: () => 'sqlite',
  hasLegacyWidgetData: () => false,
  readApiSnapshot: () => ({ ops: [] }),
  runWidgetDbQuery: () => Promise.resolve({ output: '' }),
  resolveAgentOp: () => {
    throw new Error('not used')
  },
  runWidgetOpForAgent: () => Promise.resolve({ text: '', isError: false }),
  buildWidgetExportArchive: state.buildWidgetExportArchive,
  exportWidget: state.exportWidget,
  resolveExportZipPath: state.resolveExportZipPath,
  resolveExecExportZipPath: (
    widgetId: string,
    requestedTarget: string,
    baseCwd: string
  ): string => {
    if (!requestedTarget || requestedTarget.includes('\0')) {
      throw new errors.WidgetExportError('INVALID_PATH', 'Export target path is invalid.')
    }
    const abs = posix.isAbsolute(requestedTarget)
      ? posix.normalize(requestedTarget)
      : posix.resolve(baseCwd, requestedTarget)
    return /\.zip$/i.test(abs) ? abs : posix.join(abs, `${widgetId}.zip`)
  },
  WidgetExportError: errors.WidgetExportError
}))
vi.mock('../toolExecEnv', () => ({
  isToolRemoteExecEnv: state.isToolRemoteExecEnv,
  toolRuntimeEnvId: state.toolRuntimeEnvId,
  expectedToolRemoteCwd: state.expectedToolRemoteCwd,
  resolveToolExecEnv: state.resolveToolExecEnv
}))
vi.mock('../../services/widgetWindowService', () => ({ open: state.windowOpen }))
vi.mock('../../services/widgetPreviewService', () => ({
  parsePreviewSizes: (sizes?: string[]) => sizes ?? [],
  parsePreviewTheme: () => undefined,
  previewWidget: state.previewWidget
}))

import { WidgetTool } from '../widget'
import type { ToolContext } from '../../services/toolContext'

const WIDGET_ID = 'reading-list'
const SID = 's1'
const ARCHIVE = new TextEncoder().encode('remote-zip-archive-bytes')

interface MockClient {
  stat: ReturnType<typeof vi.fn>
  writeBytes: ReturnType<typeof vi.fn>
}

interface MockExecEnv {
  envId: string
  kind: 'remote' | 'host'
  workspaceMode: 'native'
  isolated: boolean
  isRemote: boolean
  remoteCwd?: string
  client: MockClient
  sysInfo: null
  mapHostPath: (p: string) => string
  mapGuestPath: ReturnType<typeof vi.fn>
}

const ctx = {
  sessionId: SID,
  agent: { profileName: 'work', kind: 'root' },
  rootSkills: ['builtin:widget']
} as unknown as ToolContext

function makeEnv(remoteCwd?: string): MockExecEnv {
  const client: MockClient = {
    stat: vi.fn(async (_path: string) => ({ exists: false })),
    writeBytes: vi.fn(async (_path: string, bytes: Uint8Array) => ({
      bytes_written: bytes.byteLength,
      mtime_ms: 1
    }))
  }
  return {
    envId: 'env1',
    kind: 'remote',
    workspaceMode: 'native',
    isolated: false,
    isRemote: true,
    ...(remoteCwd === undefined ? {} : { remoteCwd }),
    client,
    sysInfo: null,
    mapHostPath: (p: string): string => p,
    mapGuestPath: vi.fn((p: string): string => p)
  }
}

let env: MockExecEnv

type Args = InvokeArgs<WidgetTool>

function runExport(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolInvocation> {
  const tool = new WidgetTool(ctx)
  const skillTool = { name: 'skill', skillNames: ['builtin:widget'] }
  return invokeTool(tool, { action: 'export', widget: WIDGET_ID, ...args } as Args, {
    callId: 'c1',
    taskId: 7,
    ...(signal ? { signal } : {}),
    api: {
      agent: async (): Promise<never> =>
        ({
          thinkingLevel: 'off',
          extensions: [],
          tools: [tool, skillTool],
          callable: [tool, skillTool],
          deferred: [],
          sections: []
        }) as never
    }
  })
}

function textOf(inv: ToolInvocation): string {
  expect(inv.result.isError, resultText(inv.result)).not.toBe(true)
  return resultText(inv.result)
}

function errorOf(inv: ToolInvocation): string {
  expect(inv.result.isError).toBe(true)
  return resultText(inv.result)
}

function expectRemoteUntouched(): void {
  expect(state.buildWidgetExportArchive).not.toHaveBeenCalled()
  expect(env.client.stat).not.toHaveBeenCalled()
  expect(env.client.writeBytes).not.toHaveBeenCalled()
  expect(state.exportWidget).not.toHaveBeenCalled()
  expect(state.noteWidgetUse).not.toHaveBeenCalled()
}

beforeEach(() => {
  for (const fn of Object.values(state)) fn.mockReset()
  env = makeEnv('/g/w')
  state.getById.mockImplementation((id: string) =>
    id === WIDGET_ID ? { id: WIDGET_ID, name: 'Reading list', archivedAt: 0 } : undefined
  )
  state.resolveProjectConfig.mockReturnValue({ workingDirectory: '/ws' })
  state.isToolRemoteExecEnv.mockReturnValue(false)
  state.toolRuntimeEnvId.mockReturnValue('host')
  state.expectedToolRemoteCwd.mockReturnValue('/workspace/session-test')
  state.resolveToolExecEnv.mockImplementation(async () => env)
  state.resolveExportZipPath.mockImplementation((widgetId: string, target: string) => {
    const abs = nodeResolve(target)
    return /\.zip$/i.test(abs) ? abs : join(abs, `${widgetId}.zip`)
  })
  state.exportWidget.mockImplementation(async (p: { id: string; targetPath: string }) => ({
    zipPath: p.targetPath,
    entryCount: 2,
    byteSize: ARCHIVE.byteLength
  }))
  state.buildWidgetExportArchive.mockResolvedValue({ archive: ARCHIVE, entryCount: 2 })
  state.assertWidgetAccess.mockResolvedValue(undefined)
  state.assertWriteAllowed.mockResolvedValue(undefined)
})

describe('WEX-L 本机执行面的 export', () => {
  it('WEX-L1 写门判归一后的最终 zip 路径，交 exportWidget 落盘；不打包内存归档、不解析执行面、不走 client', async () => {
    const inv1 = await runExport({ path: 'out' })
    expect(textOf(inv1)).toBe('Exported "reading-list" to /ws/out/reading-list.zip.')
    expect(inv1.result.details).toEqual({ action: 'export', widget: WIDGET_ID })
    expect(state.resolveExportZipPath).toHaveBeenCalledWith(WIDGET_ID, '/ws/out')
    expect(state.assertWriteAllowed.mock.calls[0][4]).toBe('/ws/out/reading-list.zip')
    expect(state.exportWidget).toHaveBeenCalledWith({
      id: WIDGET_ID,
      targetPath: '/ws/out/reading-list.zip'
    })

    const inv2 = await runExport({ path: './a.ZIP' })
    expect(textOf(inv2)).toBe('Exported "reading-list" to /ws/a.ZIP.')
    expect(state.assertWriteAllowed.mock.calls[1][4]).toBe('/ws/a.ZIP')
    expect(state.exportWidget).toHaveBeenLastCalledWith({
      id: WIDGET_ID,
      targetPath: '/ws/a.ZIP'
    })

    expect(state.buildWidgetExportArchive).not.toHaveBeenCalled()
    expect(state.resolveToolExecEnv).not.toHaveBeenCalled()
    expect(env.client.writeBytes).not.toHaveBeenCalled()
  })

  it('WEX-L2 exportWidget 抛 WidgetExportError → [code] message；普通错误原样文本且无 [PACK_FAILED]', async () => {
    state.exportWidget.mockRejectedValueOnce(new errors.WidgetExportError('TARGET_EXISTS', 'm'))
    expect(errorOf(await runExport({ path: 'out' }))).toBe('[TARGET_EXISTS] m')

    state.exportWidget.mockRejectedValueOnce(new Error('io'))
    const text = errorOf(await runExport({ path: 'out' }))
    expect(text).toContain('io')
    expect(text).not.toContain('[PACK_FAILED]')
  })
})

describe('WEX-R 远端执行面的 export', () => {
  beforeEach(() => {
    state.isToolRemoteExecEnv.mockReturnValue(true)
  })

  it('WEX-R1 mounted 成功链路：mapped 路径过写门，archive 经 writeBytes 原子写远端；本地写盘 0 次', async () => {
    state.toolRuntimeEnvId.mockReturnValue('env1')
    env.mapGuestPath.mockImplementation((p: string): string => `/host${p}`)
    env.client.stat.mockResolvedValue({ exists: false })

    const inv = await runExport({ path: 'dist' })
    const targetPath = '/g/w/dist/reading-list.zip'
    expect(textOf(inv)).toBe(`Exported "${WIDGET_ID}" to ${targetPath}.`)
    expect(inv.result.details).toEqual({ action: 'export', widget: WIDGET_ID })

    expect(env.mapGuestPath).toHaveBeenCalledWith(targetPath)
    expect(state.assertWriteAllowed).toHaveBeenCalledTimes(1)
    expect(state.assertWriteAllowed.mock.calls[0][4]).toBe(`/host${targetPath}`)
    expect(state.buildWidgetExportArchive).toHaveBeenCalledWith(WIDGET_ID)
    expect(env.client.stat).toHaveBeenCalledWith(targetPath)
    expect(env.client.writeBytes).toHaveBeenCalledWith(targetPath, ARCHIVE, {
      createDirs: true,
      atomic: true
    })
    expect(state.exportWidget).not.toHaveBeenCalled()
    expect(state.resolveExportZipPath).not.toHaveBeenCalled()

    // 门顺序：写门先于打包
    expect(state.assertWriteAllowed.mock.invocationCallOrder[0]).toBeLessThan(
      state.buildWidgetExportArchive.mock.invocationCallOrder[0]
    )
  })

  it('WEX-R2 远端 path 形态与 trim：目录、大小写 .ZIP、前后空白与 .. 归一', async () => {
    state.toolRuntimeEnvId.mockReturnValue('env1')
    for (const [input, expected] of [
      ['.', '/g/w/reading-list.zip'],
      ['out/x.ZIP', '/g/w/out/x.ZIP'],
      ['  a/../b  ', '/g/w/b/reading-list.zip']
    ] as const) {
      const inv = await runExport({ path: input })
      expect(textOf(inv)).toBe(`Exported "${WIDGET_ID}" to ${expected}.`)
      expect(expected).not.toContain('\\')
    }
  })

  it('WEX-R3 cwd 回退矩阵：mounted 无 remoteCwd 用 expectedToolRemoteCwd；host 非 mounted 用项目 workingDirectory 且不做路径映射', async () => {
    // A：mounted（envId != host）但 env.remoteCwd 缺失
    state.toolRuntimeEnvId.mockReturnValue('env1')
    env.remoteCwd = undefined
    state.expectedToolRemoteCwd.mockReturnValue('/expected/cwd')
    const invA = await runExport({ path: 'out' })
    expect(textOf(invA)).toBe(`Exported "${WIDGET_ID}" to /expected/cwd/out/reading-list.zip.`)
    expect(state.expectedToolRemoteCwd).toHaveBeenCalledWith(SID)
    expect(env.mapGuestPath).toHaveBeenCalledWith('/expected/cwd/out/reading-list.zip')

    // B：isToolRemoteExecEnv=true 但 toolRuntimeEnvId=host、env.remoteCwd 缺失 → 非 mounted
    vi.clearAllMocks()
    state.getById.mockImplementation(() => ({
      id: WIDGET_ID,
      name: 'Reading list',
      archivedAt: 0
    }))
    state.isToolRemoteExecEnv.mockReturnValue(true)
    state.toolRuntimeEnvId.mockReturnValue('host')
    state.resolveProjectConfig.mockReturnValue({ workingDirectory: '/ws/fallback' })
    state.resolveToolExecEnv.mockImplementation(async () => env)
    state.expectedToolRemoteCwd.mockReturnValue('/expected/cwd')
    env.client.stat.mockResolvedValue({ exists: false })
    state.assertWidgetAccess.mockResolvedValue(undefined)
    state.assertWriteAllowed.mockResolvedValue(undefined)

    const invB = await runExport({ path: 'dist' })
    const targetPath = '/ws/fallback/dist/reading-list.zip'
    expect(textOf(invB)).toBe(`Exported "${WIDGET_ID}" to ${targetPath}.`)
    expect(state.expectedToolRemoteCwd).not.toHaveBeenCalled()
    expect(env.mapGuestPath).not.toHaveBeenCalled()
    expect(state.assertWriteAllowed.mock.calls[0][4]).toBe(targetPath)
  })

  it('WEX-R4 远端组件读门拒绝：isError 带拒绝原因，写门/打包/stat/writeBytes/exportWidget/noteUse 全 0 次', async () => {
    state.toolRuntimeEnvId.mockReturnValue('env1')
    state.assertWidgetAccess.mockRejectedValueOnce(new Error('w denied'))
    expect(errorOf(await runExport({ path: 'out' }))).toContain('w denied')
    expect(state.assertWriteAllowed).not.toHaveBeenCalled()
    expectRemoteUntouched()
  })

  it('WEX-R5 远端路径写门拒绝（mounted）：写门收 mapped 路径，后续动作与 noteUse 全 0 次', async () => {
    state.toolRuntimeEnvId.mockReturnValue('env1')
    env.mapGuestPath.mockImplementation((p: string): string => `/host${p}`)
    state.assertWriteAllowed.mockRejectedValueOnce(new Error('w policy'))
    expect(errorOf(await runExport({ path: 'out' }))).toContain('w policy')
    expect(state.assertWriteAllowed.mock.calls[0][4]).toBe('/host/g/w/out/reading-list.zip')
    expectRemoteUntouched()
  })

  it('WEX-R6 写门后 signal 已中止：抛 TOOL_ABORTED 且 catchToolErrors 因 context 已 abort 原样 reject，不打包不写入', async () => {
    state.toolRuntimeEnvId.mockReturnValue('env1')
    const ac = new AbortController()
    state.assertWriteAllowed.mockImplementationOnce(async () => {
      ac.abort()
    })
    // BaseTool 契约：signal.aborted 时抛 Error(TOOL_ABORTED='Aborted')；context.abortSignal.aborted=true → catchToolErrors 重新抛出（取消不结算为 isError）
    await expect(runExport({ path: 'out' }, ac.signal)).rejects.toThrow('Aborted')
    expectRemoteUntouched()
  })

  it('WEX-R7 远端目标已存在（stat exists:true）→ [TARGET_EXISTS] 且含 targetPath，不 writeBytes、不 exportWidget', async () => {
    state.toolRuntimeEnvId.mockReturnValue('env1')
    env.client.stat.mockResolvedValueOnce({ exists: true })
    const inv = await runExport({ path: 'out' })
    const targetPath = '/g/w/out/reading-list.zip'
    const text = errorOf(inv)
    expect(text).toContain('[TARGET_EXISTS]')
    expect(text).toContain(targetPath)
    expect(inv.result.details).toBeUndefined()
    expect(env.client.writeBytes).not.toHaveBeenCalled()
    expect(state.exportWidget).not.toHaveBeenCalled()
  })

  it('WEX-R8 buildArchive 抛同源 WidgetExportError / 普通 Error → 对应错误文本且 writeBytes 0 次', async () => {
    state.toolRuntimeEnvId.mockReturnValue('env1')
    state.buildWidgetExportArchive.mockRejectedValueOnce(
      new errors.WidgetExportError('WIDGET_NOT_FOUND', 'gone')
    )
    expect(errorOf(await runExport({ path: 'out' }))).toContain('[WIDGET_NOT_FOUND] gone')

    state.buildWidgetExportArchive.mockRejectedValueOnce(
      new errors.WidgetExportError('PACK_FAILED', 'bad')
    )
    expect(errorOf(await runExport({ path: 'out' }))).toContain('[PACK_FAILED] bad')

    state.buildWidgetExportArchive.mockRejectedValueOnce(new Error('oom'))
    expect(errorOf(await runExport({ path: 'out' }))).toContain('oom')
    expect(env.client.writeBytes).not.toHaveBeenCalled()
  })

  it('WEX-R9 stat 抛 rpc down / writeBytes 抛 ENOSPC → 文本含原因，writeBytes / exportWidget 按阶段受限', async () => {
    state.toolRuntimeEnvId.mockReturnValue('env1')
    env.client.stat.mockRejectedValueOnce(new Error('rpc down'))
    const invStat = await runExport({ path: 'out' })
    expect(errorOf(invStat)).toContain('rpc down')
    expect(env.client.writeBytes).not.toHaveBeenCalled()

    env.client.stat.mockResolvedValueOnce({ exists: false })
    env.client.writeBytes.mockRejectedValueOnce(new Error('ENOSPC'))
    const invWrite = await runExport({ path: 'out' })
    const text = errorOf(invWrite)
    expect(text).toContain('ENOSPC')
    expect(text).not.toContain('Exported "reading-list" to')
    expect(state.exportWidget).not.toHaveBeenCalled()
  })

  it('WEX-R10 远端 path 含 NUL → INVALID_PATH 文案且 isError，writeBytes 0 次', async () => {
    state.toolRuntimeEnvId.mockReturnValue('env1')
    const inv = await runExport({ path: 'a\0b.zip' })
    expect(inv.result.isError).toBe(true)
    expect(errorOf(inv)).toContain('Export target path is invalid.')
    expect(env.client.writeBytes).not.toHaveBeenCalled()
    expect(state.exportWidget).not.toHaveBeenCalled()
  })
})
