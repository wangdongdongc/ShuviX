// @vitest-environment jsdom
/**
 * 前端终端 Store 与底部面板 DOM 单测（terminalStore + BottomPanel + i18n 契约）。
 *
 * 覆盖用例：
 *   U-FE-01 会话环境跟随（已就绪自定义环境 vs host / 未设置）
 *   U-FE-02 欢迎页环境跟随（welcomeRuntimeEnvId → defaultEnvironmentId → host）
 *   U-FE-03 失效/未就绪环境优雅回退本机（已删除 / unprepared / preparing / error 回退；status 或 readiness 缺省视为就绪）
 *   U-FE-04 createTab 远程 vs 本机行为与创建失败态
 *   U-FE-05 早期 terminal:data / terminal:exit 缓冲回放不丢失
 *   U-FE-06 创建中关闭 Tab 竞态清理
 *   U-FE-07 BottomPanel 环境选择下拉菜单显隐、筛选、点击新建、Escape 与外部点击关闭
 *   U-FE-08 BottomPanel 非本机 Tab 视觉区分、退出态 line-through 与 + / 空态按钮跟随
 *   U-FE-09 i18n 三语契约完整性（zh / en / ja）
 *   U-FE-10 Bot 会话 resolveCurrentSessionTerminalTarget 跟随 workProject 与 workingDirectory
 *   U-FE-11 Bot 会话空白归一化，以及失效/未就绪环境回退本机时保留 workProject 与 workingDirectory
 *   U-FE-12 BottomPanel 在 Bot 会话下经下拉菜单 / + / 空态按钮新建终端（含选 host 仅传 cwd）
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import {
  DEFAULT_ENVIRONMENT_CAPABILITIES,
  DEFAULT_UNIKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { useChatStore } from '@shuvix/chat-ui'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// xterm.js 与 FitAddon 在 jsdom 中使用替身，记录 write / onData / dispose 调用
const { FakeTerminal, FakeFitAddon } = vi.hoisted(() => {
  class FakeTerminalImpl {
    cols = 80
    rows = 24
    options: Record<string, unknown> = {}
    element: HTMLElement | undefined
    written: string[] = []
    private dataCbs: Array<(data: string) => void> = []

    loadAddon = vi.fn()
    open = vi.fn((container: HTMLElement) => {
      this.element = document.createElement('div')
      container.appendChild(this.element)
    })
    write = vi.fn((data: string) => {
      this.written.push(data)
    })
    onData = vi.fn((cb: (data: string) => void) => {
      this.dataCbs.push(cb)
      return { dispose: vi.fn() }
    })
    focus = vi.fn()
    dispose = vi.fn()
  }

  class FakeFitAddonImpl {
    fit = vi.fn()
    dispose = vi.fn()
  }

  return { FakeTerminal: FakeTerminalImpl, FakeFitAddon: FakeFitAddonImpl }
})

type FakeTerminalInstance = InstanceType<typeof FakeTerminal>

vi.mock('@xterm/xterm', () => ({
  Terminal: FakeTerminal
}))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: FakeFitAddon
}))

vi.mock('@xterm/xterm/css/xterm.css', () => ({}))

vi.mock('@shuvix/app-shell', () => ({
  startPanelDrag: vi.fn(),
  useFocusDim: () => ({ dim: false })
}))

// jsdom 缺少 ResizeObserver
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
}

import {
  resolveCurrentSessionTerminalTarget,
  useTerminalStore
} from '../../../stores/terminalStore'
import { useRuntimeEnvStore } from '../../../stores/runtimeEnvStore'
import { useBottomPanelStore } from '../../../stores/bottomPanelStore'
import { BottomPanel } from '../BottomPanel'

type DataPayload = { terminalId: string; data: string }
type ExitPayload = { terminalId: string; exitCode: number }

let onDataCb: ((payload: DataPayload) => void) | null = null
let onExitCb: ((payload: ExitPayload) => void) | null = null

const terminalApi = {
  create: vi.fn<(params: Record<string, unknown>) => Promise<{ terminalId: string }>>(),
  write: vi.fn<(params: { terminalId: string; data: string }) => void>(),
  resize: vi.fn<(params: { terminalId: string; cols: number; rows: number }) => void>(),
  destroy: vi.fn<(terminalId: string) => Promise<{ success: boolean }>>(),
  onData: vi.fn((cb: (payload: DataPayload) => void) => {
    onDataCb = cb
    return () => {
      if (onDataCb === cb) onDataCb = null
    }
  }),
  onExit: vi.fn((cb: (payload: ExitPayload) => void) => {
    onExitCb = cb
    return () => {
      if (onExitCb === cb) onExitCb = null
    }
  })
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeHostEnv(): RuntimeEnvironment {
  return {
    id: HOST_ENVIRONMENT_ID,
    name: 'Host',
    kind: 'host',
    builtin: true,
    capabilities: { ...DEFAULT_ENVIRONMENT_CAPABILITIES },
    createdAt: 0,
    updatedAt: 0
  }
}

function makeCustomEnv(id: string, name: string): RuntimeEnvironment {
  return {
    id,
    name,
    kind: 'unikernel',
    builtin: false,
    config: { ...DEFAULT_UNIKERNEL_CONFIG },
    capabilities: { ...DEFAULT_ENVIRONMENT_CAPABILITIES },
    createdAt: 1000,
    updatedAt: 1000
  }
}

function makeStatus(
  envId: string,
  readiness?: RuntimeEnvironmentStatus['readiness']
): RuntimeEnvironmentStatus {
  return {
    envId,
    phase: 'stopped',
    ...(readiness !== undefined ? { readiness } : {}),
    mountedProjects: []
  }
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

let container: HTMLDivElement | null = null
let root: Root | null = null

async function mountBottomPanel(): Promise<HTMLDivElement> {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(createElement(BottomPanel))
  })
  return container
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh',
    resources: { zh: { translation: zh } },
    interpolation: { escapeValue: false }
  })
  ;(window as unknown as { api: { terminal: typeof terminalApi } }).api = {
    terminal: terminalApi
  }
})

beforeEach(() => {
  terminalApi.create.mockReset()
  terminalApi.write.mockReset()
  terminalApi.resize.mockReset()
  terminalApi.destroy.mockReset()
  terminalApi.create.mockResolvedValue({ terminalId: 'pty-default' })
  terminalApi.destroy.mockResolvedValue({ success: true })

  useTerminalStore.setState({ tabs: [], activeTabId: null })
  useBottomPanelStore.setState({ isOpen: true, height: 260 })
  useChatStore.setState({
    sessions: [],
    activeSessionId: null,
    projectPath: null,
    welcomeRuntimeEnvId: null
  })
  useRuntimeEnvStore.setState({
    environments: [makeHostEnv()],
    defaultEnvironmentId: HOST_ENVIRONMENT_ID,
    statuses: { [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, 'ready') },
    loaded: true
  })
})

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount()
    })
    root = null
  }
  if (container) {
    container.remove()
    container = null
  }
})

describe('terminalStore 环境目标解析与生命周期', () => {
  it('U-FE-01 会话环境跟随：绑定已就绪自定义环境 vs host / 未设置', () => {
    const alpine = makeCustomEnv('uk-alpine', 'Alpine Dev')
    useRuntimeEnvStore.setState({
      environments: [makeHostEnv(), alpine],
      statuses: {
        [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, 'ready'),
        'uk-alpine': makeStatus('uk-alpine', 'ready')
      }
    })

    // 绑定已就绪自定义环境
    useChatStore.setState({
      activeSessionId: 's-remote',
      projectPath: '/Users/dev/project-a',
      sessions: [
        {
          id: 's-remote',
          projectId: 'proj-a',
          settings: { runtimeEnvId: 'uk-alpine' }
        } as never
      ]
    })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: '/Users/dev/project-a',
      runtimeEnvId: 'uk-alpine',
      runtimeEnvName: 'Alpine Dev',
      projectId: 'proj-a'
    })

    // 绑定 host
    useChatStore.setState({
      activeSessionId: 's-host',
      projectPath: '/Users/dev/project-a',
      sessions: [
        {
          id: 's-host',
          projectId: 'proj-a',
          settings: { runtimeEnvId: HOST_ENVIRONMENT_ID }
        } as never
      ]
    })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: '/Users/dev/project-a',
      runtimeEnvId: HOST_ENVIRONMENT_ID,
      projectId: 'proj-a'
    })

    // 未设置 runtimeEnvId
    useChatStore.setState({
      activeSessionId: 's-unset',
      projectPath: '/Users/dev/project-a',
      sessions: [
        {
          id: 's-unset',
          projectId: 'proj-a',
          settings: {}
        } as never
      ]
    })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: '/Users/dev/project-a',
      runtimeEnvId: HOST_ENVIRONMENT_ID,
      projectId: 'proj-a'
    })
  })

  it('U-FE-02 欢迎页环境跟随：welcomeRuntimeEnvId 优先，其次 defaultEnvironmentId，均为空回落 host', () => {
    const envA = makeCustomEnv('uk-a', 'Env A')
    const envB = makeCustomEnv('uk-b', 'Env B')
    useRuntimeEnvStore.setState({
      environments: [makeHostEnv(), envA, envB],
      defaultEnvironmentId: 'uk-b',
      statuses: {
        'uk-a': makeStatus('uk-a', 'ready'),
        'uk-b': makeStatus('uk-b', 'ready')
      }
    })

    // 1) welcomeRuntimeEnvId 优先
    useChatStore.setState({ activeSessionId: null, welcomeRuntimeEnvId: 'uk-a', projectPath: null })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: undefined,
      runtimeEnvId: 'uk-a',
      runtimeEnvName: 'Env A',
      projectId: undefined
    })

    // 2) welcomeRuntimeEnvId 为空 → 跟随 defaultEnvironmentId
    useChatStore.setState({ activeSessionId: null, welcomeRuntimeEnvId: null, projectPath: null })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: undefined,
      runtimeEnvId: 'uk-b',
      runtimeEnvName: 'Env B',
      projectId: undefined
    })

    // 3) 均为空/host → 回落 host
    useRuntimeEnvStore.setState({ defaultEnvironmentId: HOST_ENVIRONMENT_ID })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: undefined,
      runtimeEnvId: HOST_ENVIRONMENT_ID,
      projectId: undefined
    })
  })

  it('U-FE-03 失效或未就绪环境优雅回退本机；status 或 readiness 缺省视为就绪', () => {
    const envUnprepared = makeCustomEnv('uk-unprep', 'Unprepared')
    const envPreparing = makeCustomEnv('uk-prep', 'Preparing')
    const envError = makeCustomEnv('uk-err', 'Errored')
    const envNoStatus = makeCustomEnv('uk-nostatus', 'NoStatus')
    const envNoReadiness = makeCustomEnv('uk-noready', 'NoReadiness')

    useRuntimeEnvStore.setState({
      environments: [
        makeHostEnv(),
        envUnprepared,
        envPreparing,
        envError,
        envNoStatus,
        envNoReadiness
      ],
      statuses: {
        'uk-unprep': makeStatus('uk-unprep', 'unprepared'),
        'uk-prep': makeStatus('uk-prep', 'preparing'),
        'uk-err': makeStatus('uk-err', 'error'),
        'uk-noready': makeStatus('uk-noready')
      }
    })

    const checkSessionEnv = (
      envId: string
    ): ReturnType<typeof resolveCurrentSessionTerminalTarget> => {
      useChatStore.setState({
        activeSessionId: 's1',
        projectPath: '/repo',
        sessions: [{ id: 's1', projectId: 'p1', settings: { runtimeEnvId: envId } } as never]
      })
      return resolveCurrentSessionTerminalTarget()
    }

    // 已删除环境 → 回退 host 且不带 runtimeEnvName
    expect(checkSessionEnv('uk-deleted')).toEqual({
      cwd: '/repo',
      runtimeEnvId: HOST_ENVIRONMENT_ID,
      projectId: 'p1'
    })

    // unprepared / preparing / error → 回退 host 且不带 runtimeEnvName
    for (const id of ['uk-unprep', 'uk-prep', 'uk-err']) {
      const target = checkSessionEnv(id)
      expect(target.runtimeEnvId).toBe(HOST_ENVIRONMENT_ID)
      expect(target.runtimeEnvName).toBeUndefined()
    }

    // statuses[id] 缺失 → 视为就绪
    expect(checkSessionEnv('uk-nostatus')).toEqual({
      cwd: '/repo',
      runtimeEnvId: 'uk-nostatus',
      runtimeEnvName: 'NoStatus',
      projectId: 'p1'
    })

    // statuses[id].readiness 缺省 → 视为就绪
    expect(checkSessionEnv('uk-noready')).toEqual({
      cwd: '/repo',
      runtimeEnvId: 'uk-noready',
      runtimeEnvName: 'NoReadiness',
      projectId: 'p1'
    })
  })

  it('U-FE-04 createTab 远程 vs 本机行为与创建失败态', async () => {
    // (a) 远程环境
    useTerminalStore.getState().createTab({
      cwd: '/Users/dev/repo',
      runtimeEnvId: 'uk-1',
      runtimeEnvName: 'Sandbox',
      projectId: 'proj-1'
    })
    await flush()

    const remoteTab = useTerminalStore.getState().tabs[0]
    expect(remoteTab.title).toMatch(/^Sandbox · \d+$/)
    expect(remoteTab.runtimeEnvId).toBe('uk-1')
    expect(remoteTab.runtimeEnvName).toBe('Sandbox')
    const remoteTerm = remoteTab.term as unknown as FakeTerminalInstance
    expect(remoteTerm.written[0]).toContain('Starting "Sandbox"')
    expect(terminalApi.create).toHaveBeenCalledWith({
      cwd: '/Users/dev/repo',
      runtimeEnvId: 'uk-1',
      projectId: 'proj-1'
    })

    // (b) 本机环境
    terminalApi.create.mockClear()
    useTerminalStore.getState().createTab({
      cwd: '/Users/dev/repo',
      runtimeEnvId: HOST_ENVIRONMENT_ID,
      projectId: 'proj-1'
    })
    await flush()

    const hostTab = useTerminalStore.getState().tabs[1]
    expect(hostTab.title).toMatch(/^Terminal \d+$/)
    expect(hostTab.runtimeEnvId).toBe(HOST_ENVIRONMENT_ID)
    expect(hostTab.runtimeEnvName).toBeUndefined()
    const hostTerm = hostTab.term as unknown as FakeTerminalInstance
    expect(hostTerm.written).toEqual([])
    const hostCreateArg = terminalApi.create.mock.calls[0][0]
    expect(hostCreateArg).toEqual({ cwd: '/Users/dev/repo' })
    expect('runtimeEnvId' in hostCreateArg).toBe(false)
    expect('projectId' in hostCreateArg).toBe(false)

    // (c) create reject → 写错误提示并标记 exited: true
    terminalApi.create.mockRejectedValueOnce(new Error('boot timeout'))
    useTerminalStore.getState().createTab({
      cwd: '/Users/dev/repo',
      runtimeEnvId: 'uk-1',
      runtimeEnvName: 'Sandbox'
    })
    await flush()

    const failedTab = useTerminalStore.getState().tabs[2]
    expect(failedTab.exited).toBe(true)
    const failedTerm = failedTab.term as unknown as FakeTerminalInstance
    expect(
      failedTerm.written.some((s) => s.includes('Failed to open terminal: boot timeout'))
    ).toBe(true)
  })

  it('U-FE-05 早期 terminal:data 与 terminal:exit 在 create resolve 前到达时不丢失', async () => {
    const d = deferred<{ terminalId: string }>()
    terminalApi.create.mockReturnValueOnce(d.promise)

    useTerminalStore.getState().createTab({
      cwd: '/repo',
      runtimeEnvId: 'uk-early',
      runtimeEnvName: 'EarlyEnv'
    })
    const tab = useTerminalStore.getState().tabs[0]
    const fakeTerm = tab.term as unknown as FakeTerminalInstance
    fakeTerm.written.length = 0

    // 在 create resolve 前先推送两段输出和一个退出
    expect(onDataCb).not.toBeNull()
    expect(onExitCb).not.toBeNull()
    onDataCb!({ terminalId: 'pty-early', data: 'line-1\r\n' })
    onDataCb!({ terminalId: 'pty-early', data: 'line-2\r\n' })
    onExitCb!({ terminalId: 'pty-early', exitCode: 5 })

    // 尚未 resolve：xterm 还未收到
    expect(fakeTerm.written).toEqual([])
    expect(useTerminalStore.getState().tabs[0].exited).toBe(false)

    d.resolve({ terminalId: 'pty-early' })
    await flush()

    expect(fakeTerm.written).toEqual([
      'line-1\r\n',
      'line-2\r\n',
      '\r\n[Process exited with code 5]'
    ])
    expect(useTerminalStore.getState().tabs[0].exited).toBe(true)
  })

  it('U-FE-06 创建中关闭 Tab 竞态清理：resolve 时自动 destroy 且不恢复 tab', async () => {
    const d = deferred<{ terminalId: string }>()
    terminalApi.create.mockReturnValueOnce(d.promise)

    useTerminalStore.getState().createTab({
      cwd: '/repo',
      runtimeEnvId: 'uk-race',
      runtimeEnvName: 'RaceEnv'
    })
    const tabId = useTerminalStore.getState().tabs[0].id
    useTerminalStore.getState().closeTab(tabId)
    expect(useTerminalStore.getState().tabs).toHaveLength(0)

    d.resolve({ terminalId: 'pty-aborted' })
    await flush()

    expect(terminalApi.destroy).toHaveBeenCalledWith('pty-aborted')
    expect(useTerminalStore.getState().tabs).toHaveLength(0)
  })

  it('U-FE-10 Bot 会话跟随 workProject 与 workingDirectory（projectPath 优先，空时回退，无 workProject 仅带 cwd）', () => {
    const alpine = makeCustomEnv('uk-alpine', 'Alpine Dev')
    useRuntimeEnvStore.setState({
      environments: [makeHostEnv(), alpine],
      statuses: {
        [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, 'ready'),
        'uk-alpine': makeStatus('uk-alpine', 'ready')
      }
    })

    // 1) projectPath 与 workingDirectory 同时存在 → projectPath 优先，projectId 取 workProject
    useChatStore.setState({
      activeSessionId: 's-bot-1',
      projectPath: '/Users/dev/live-project',
      sessions: [
        {
          id: 's-bot-1',
          projectId: null,
          settings: {
            bot: 'daily',
            workProject: 'proj-bot',
            workingDirectory: '/Users/dev/bot-snapshot',
            runtimeEnvId: 'uk-alpine'
          }
        } as never
      ]
    })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: '/Users/dev/live-project',
      runtimeEnvId: 'uk-alpine',
      runtimeEnvName: 'Alpine Dev',
      projectId: 'proj-bot'
    })

    // 2) projectPath 为空 → 回退 settings.workingDirectory
    useChatStore.setState({ projectPath: null })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: '/Users/dev/bot-snapshot',
      runtimeEnvId: 'uk-alpine',
      runtimeEnvName: 'Alpine Dev',
      projectId: 'proj-bot'
    })

    // 3) 仅有 workingDirectory、无 workProject → projectId 为 undefined，cwd 取 workingDirectory
    useChatStore.setState({
      activeSessionId: 's-bot-2',
      projectPath: null,
      sessions: [
        {
          id: 's-bot-2',
          projectId: null,
          settings: {
            bot: 'daily',
            workingDirectory: '/Users/dev/scratch',
            runtimeEnvId: 'uk-alpine'
          }
        } as never
      ]
    })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: '/Users/dev/scratch',
      runtimeEnvId: 'uk-alpine',
      runtimeEnvName: 'Alpine Dev',
      projectId: undefined
    })
  })

  it('U-FE-11 Bot 会话空白归一化，以及失效/未就绪环境回退本机时仍保留 workProject 与 workingDirectory', () => {
    const unprep = makeCustomEnv('uk-unprep', 'Unprepared')
    const alpine = makeCustomEnv('uk-alpine', 'Alpine Dev')
    useRuntimeEnvStore.setState({
      environments: [makeHostEnv(), unprep, alpine],
      statuses: {
        [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, 'ready'),
        'uk-unprep': makeStatus('uk-unprep', 'unprepared'),
        'uk-alpine': makeStatus('uk-alpine', 'ready')
      }
    })

    // 1) 纯空白 workProject / workingDirectory / projectPath 归一化为 undefined
    useChatStore.setState({
      activeSessionId: 's-bot-blank',
      projectPath: '   ',
      sessions: [
        {
          id: 's-bot-blank',
          projectId: null,
          settings: {
            bot: 'daily',
            workProject: '  \t ',
            workingDirectory: ' \n ',
            runtimeEnvId: 'uk-alpine'
          }
        } as never
      ]
    })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: undefined,
      runtimeEnvId: 'uk-alpine',
      runtimeEnvName: 'Alpine Dev',
      projectId: undefined
    })

    // 2) 首尾空白裁剪
    useChatStore.setState({
      activeSessionId: 's-bot-trim',
      projectPath: null,
      sessions: [
        {
          id: 's-bot-trim',
          projectId: null,
          settings: {
            bot: 'daily',
            workProject: '  proj-bot  ',
            workingDirectory: '  /Users/dev/bot-dir  ',
            runtimeEnvId: 'uk-alpine'
          }
        } as never
      ]
    })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: '/Users/dev/bot-dir',
      runtimeEnvId: 'uk-alpine',
      runtimeEnvName: 'Alpine Dev',
      projectId: 'proj-bot'
    })

    // 3) 绑定失效（已删除）环境回退 host，仍保留 projectId 与 cwd
    useChatStore.setState({
      activeSessionId: 's-bot-deleted-env',
      projectPath: null,
      sessions: [
        {
          id: 's-bot-deleted-env',
          projectId: null,
          settings: {
            bot: 'daily',
            workProject: 'proj-bot',
            workingDirectory: '/Users/dev/bot-dir',
            runtimeEnvId: 'uk-deleted'
          }
        } as never
      ]
    })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: '/Users/dev/bot-dir',
      runtimeEnvId: HOST_ENVIRONMENT_ID,
      projectId: 'proj-bot'
    })

    // 4) 绑定未就绪环境回退 host，仍保留 projectId 与 cwd
    useChatStore.setState({
      activeSessionId: 's-bot-unprep-env',
      projectPath: null,
      sessions: [
        {
          id: 's-bot-unprep-env',
          projectId: null,
          settings: {
            bot: 'daily',
            workProject: 'proj-bot',
            workingDirectory: '/Users/dev/bot-dir',
            runtimeEnvId: 'uk-unprep'
          }
        } as never
      ]
    })
    expect(resolveCurrentSessionTerminalTarget()).toEqual({
      cwd: '/Users/dev/bot-dir',
      runtimeEnvId: HOST_ENVIRONMENT_ID,
      projectId: 'proj-bot'
    })
  })
})

describe('BottomPanel 运行环境选择与视觉区分', () => {
  it('U-FE-07 环境选择下拉菜单显隐、筛选、点击创建与 Escape/外部点击关闭', async () => {
    // (a) 无自定义已就绪环境时不渲染 [data-terminal-env-menu-btn]
    const unprepEnv = makeCustomEnv('uk-unprep', 'NotReady')
    useRuntimeEnvStore.setState({
      environments: [makeHostEnv(), unprepEnv],
      statuses: {
        [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, 'ready'),
        'uk-unprep': makeStatus('uk-unprep', 'unprepared')
      }
    })
    const rootEl = await mountBottomPanel()
    expect(rootEl.querySelector('[data-terminal-env-menu-btn]')).toBeNull()

    // (b) 存在已就绪自定义环境时渲染按钮并筛选选项
    const readyEnv = makeCustomEnv('uk-ready', 'Alpine Ready')
    const prepEnv = makeCustomEnv('uk-prep', 'Preparing')
    const errEnv = makeCustomEnv('uk-err', 'Broken')
    await act(async () => {
      useChatStore.setState({
        activeSessionId: 's-cur',
        projectPath: '/Users/dev/proj',
        sessions: [{ id: 's-cur', projectId: 'proj-cur', settings: {} } as never]
      })
      useRuntimeEnvStore.setState({
        environments: [makeHostEnv(), readyEnv, unprepEnv, prepEnv, errEnv],
        statuses: {
          [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, 'ready'),
          'uk-ready': makeStatus('uk-ready', 'ready'),
          'uk-unprep': makeStatus('uk-unprep', 'unprepared'),
          'uk-prep': makeStatus('uk-prep', 'preparing'),
          'uk-err': makeStatus('uk-err', 'error')
        }
      })
    })

    const menuBtn = rootEl.querySelector<HTMLButtonElement>('[data-terminal-env-menu-btn]')
    expect(menuBtn).not.toBeNull()

    // 点击展开菜单
    await act(async () => {
      menuBtn!.click()
    })
    const menu = document.body.querySelector('[data-terminal-env-menu]')
    expect(menu).not.toBeNull()

    const optionIds = Array.from(menu!.querySelectorAll('[data-terminal-env-option]')).map((el) =>
      el.getAttribute('data-terminal-env-option')
    )
    expect(optionIds).toEqual([HOST_ENVIRONMENT_ID, 'uk-ready'])

    // 点击自定义环境选项 → 用对应 runtimeEnvId + 当前会话 projectId/cwd 建终端并关闭菜单
    const customOpt = menu!.querySelector<HTMLButtonElement>(
      '[data-terminal-env-option="uk-ready"]'
    )
    await act(async () => {
      customOpt!.click()
    })
    await flush()

    expect(document.body.querySelector('[data-terminal-env-menu]')).toBeNull()
    expect(terminalApi.create).toHaveBeenCalledWith({
      cwd: '/Users/dev/proj',
      runtimeEnvId: 'uk-ready',
      projectId: 'proj-cur'
    })

    // 按 Escape 关闭菜单
    await act(async () => {
      menuBtn!.click()
    })
    expect(document.body.querySelector('[data-terminal-env-menu]')).not.toBeNull()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(document.body.querySelector('[data-terminal-env-menu]')).toBeNull()

    // 点击外部关闭菜单
    await act(async () => {
      menuBtn!.click()
    })
    expect(document.body.querySelector('[data-terminal-env-menu]')).not.toBeNull()
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(document.body.querySelector('[data-terminal-env-menu]')).toBeNull()
  })

  it('U-FE-08 非本机 Tab 视觉区分、已退出 line-through 与 + / 空态按钮跟随当前会话目标环境', async () => {
    const alpine = makeCustomEnv('uk-alpine', 'Alpine Lab')
    useRuntimeEnvStore.setState({
      environments: [makeHostEnv(), alpine],
      statuses: {
        [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, 'ready'),
        'uk-alpine': makeStatus('uk-alpine', 'ready')
      }
    })
    useChatStore.setState({
      activeSessionId: 's-lab',
      projectPath: '/Users/dev/lab',
      sessions: [
        {
          id: 's-lab',
          projectId: 'proj-lab',
          settings: { runtimeEnvId: 'uk-alpine' }
        } as never
      ]
    })

    const rootEl = await mountBottomPanel()

    // (b) 默认目标为远程环境时，+ 按钮 title 含环境名
    const newBtn = rootEl.querySelector<HTMLButtonElement>('[data-terminal-new-btn]')
    expect(newBtn).not.toBeNull()
    expect(newBtn!.title).toContain('Alpine Lab')

    // 空态新建按钮按当前会话目标环境建终端
    const emptyNewBtn = Array.from(rootEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(zh.panel.newTerminal)
    )
    expect(emptyNewBtn).toBeDefined()
    await act(async () => {
      emptyNewBtn!.click()
    })
    await flush()
    expect(terminalApi.create).toHaveBeenCalledWith({
      cwd: '/Users/dev/lab',
      runtimeEnvId: 'uk-alpine',
      projectId: 'proj-lab'
    })

    // 点击 + 按钮同样按当前会话目标环境建终端
    terminalApi.create.mockClear()
    await act(async () => {
      newBtn!.click()
    })
    await flush()
    expect(terminalApi.create).toHaveBeenCalledWith({
      cwd: '/Users/dev/lab',
      runtimeEnvId: 'uk-alpine',
      projectId: 'proj-lab'
    })

    // (a) 构造 1 个本机 tab + 1 个远程已退出 tab，验证视觉区分
    await act(async () => {
      useTerminalStore.getState().createTab({
        cwd: '/Users/dev/lab',
        runtimeEnvId: HOST_ENVIRONMENT_ID
      })
    })
    await flush()
    await act(async () => {
      const tabs = useTerminalStore.getState().tabs
      useTerminalStore.setState({
        tabs: tabs.map((t, idx) => (idx === 0 ? { ...t, exited: true } : t))
      })
    })

    const remoteIcons = rootEl.querySelectorAll('[data-terminal-remote-icon]')
    // 2 个远程 tab 有图标，1 个本机 tab 无图标
    expect(remoteIcons).toHaveLength(2)

    const tabItems = Array.from(rootEl.querySelectorAll('div[title]'))
    const remoteTabEl = tabItems.find((el) => el.getAttribute('title')?.includes('Alpine Lab'))
    expect(remoteTabEl).toBeDefined()
    expect(remoteTabEl!.querySelector('[data-terminal-remote-icon]')).not.toBeNull()

    // 第一个远程 tab 已退出，其标题 span 含 line-through
    const exitedSpan = remoteTabEl!.querySelector('span')
    expect(exitedSpan?.className).toContain('line-through')

    const hostTabEl = tabItems.find((el) => el.getAttribute('title')?.startsWith('Terminal '))
    expect(hostTabEl).toBeDefined()
    expect(hostTabEl!.querySelector('[data-terminal-remote-icon]')).toBeNull()
  })

  it('U-FE-12 Bot 会话下经空态按钮 / + / 环境选择下拉菜单新建终端均透传 workProject 与 workingDirectory；选 host 仅传 cwd', async () => {
    const alpine = makeCustomEnv('uk-alpine', 'Alpine Bot')
    useRuntimeEnvStore.setState({
      environments: [makeHostEnv(), alpine],
      statuses: {
        [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, 'ready'),
        'uk-alpine': makeStatus('uk-alpine', 'ready')
      }
    })
    useChatStore.setState({
      activeSessionId: 's-bot-panel',
      projectPath: null,
      sessions: [
        {
          id: 's-bot-panel',
          projectId: null,
          settings: {
            bot: 'coder',
            workProject: 'proj-bot',
            workingDirectory: '/Users/dev/bot-repo',
            runtimeEnvId: 'uk-alpine'
          }
        } as never
      ]
    })

    const rootEl = await mountBottomPanel()

    // 1) 空态按钮 → 透传 workProject 与 workingDirectory
    const emptyNewBtn = Array.from(rootEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(zh.panel.newTerminal)
    )
    expect(emptyNewBtn).toBeDefined()
    await act(async () => {
      emptyNewBtn!.click()
    })
    await flush()
    expect(terminalApi.create).toHaveBeenCalledWith({
      cwd: '/Users/dev/bot-repo',
      runtimeEnvId: 'uk-alpine',
      projectId: 'proj-bot'
    })

    // 2) + 按钮 → 透传 workProject 与 workingDirectory
    terminalApi.create.mockClear()
    const newBtn = rootEl.querySelector<HTMLButtonElement>('[data-terminal-new-btn]')
    expect(newBtn).not.toBeNull()
    await act(async () => {
      newBtn!.click()
    })
    await flush()
    expect(terminalApi.create).toHaveBeenCalledWith({
      cwd: '/Users/dev/bot-repo',
      runtimeEnvId: 'uk-alpine',
      projectId: 'proj-bot'
    })

    // 3) 下拉菜单选自定义环境 → 透传 workProject 与 workingDirectory
    terminalApi.create.mockClear()
    const menuBtn = rootEl.querySelector<HTMLButtonElement>('[data-terminal-env-menu-btn]')
    expect(menuBtn).not.toBeNull()
    await act(async () => {
      menuBtn!.click()
    })
    const customOpt = document.body.querySelector<HTMLButtonElement>(
      '[data-terminal-env-option="uk-alpine"]'
    )
    expect(customOpt).not.toBeNull()
    await act(async () => {
      customOpt!.click()
    })
    await flush()
    expect(terminalApi.create).toHaveBeenCalledWith({
      cwd: '/Users/dev/bot-repo',
      runtimeEnvId: 'uk-alpine',
      projectId: 'proj-bot'
    })

    // 4) 下拉菜单选 host → 只传 { cwd }，不带 runtimeEnvId 与 projectId
    terminalApi.create.mockClear()
    await act(async () => {
      menuBtn!.click()
    })
    const hostOpt = document.body.querySelector<HTMLButtonElement>(
      `[data-terminal-env-option="${HOST_ENVIRONMENT_ID}"]`
    )
    expect(hostOpt).not.toBeNull()
    await act(async () => {
      hostOpt!.click()
    })
    await flush()
    expect(terminalApi.create).toHaveBeenCalledTimes(1)
    const hostArg = terminalApi.create.mock.calls[0][0]
    expect(hostArg).toEqual({ cwd: '/Users/dev/bot-repo' })
    expect('runtimeEnvId' in hostArg).toBe(false)
    expect('projectId' in hostArg).toBe(false)
  })
})

describe('i18n 三语终端运行环境文案契约', () => {
  it('U-FE-09 zh / en / ja 均包含 panel.newTerminalInEnv（含 {{name}}）、panel.chooseTerminalEnv 与 runtimeEnv.hostShortName', () => {
    const locales = [
      { lang: 'zh', data: zh },
      { lang: 'en', data: en },
      { lang: 'ja', data: ja }
    ]
    for (const { lang, data } of locales) {
      expect(data.panel.newTerminalInEnv, `${lang} panel.newTerminalInEnv`).toBeTypeOf('string')
      expect(data.panel.newTerminalInEnv, `${lang} placeholder`).toContain('{{name}}')
      expect(
        data.panel.chooseTerminalEnv.length,
        `${lang} panel.chooseTerminalEnv`
      ).toBeGreaterThan(0)
      expect(
        data.runtimeEnv.hostShortName.length,
        `${lang} runtimeEnv.hostShortName`
      ).toBeGreaterThan(0)
    }
  })
})
