import { create } from 'zustand'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { projectContextIdOf } from '@shuvix/chat-protocol/botSession'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { useChatStore } from '@shuvix/chat-ui'
import { resolveTerminalTheme } from '../components/terminal/terminalTheme'
import { useSettingsStore } from './settingsStore'
import { useRuntimeEnvStore } from './runtimeEnvStore'

export interface CreateTerminalTabOptions {
  cwd?: string
  runtimeEnvId?: string
  runtimeEnvName?: string
  projectId?: string
}

export interface TerminalTab {
  id: string
  /** 主进程分配的 PTY ID */
  ptyId: string | null
  title: string
  /** 所属运行环境 ID（缺省或 `'host'` 表示本机） */
  runtimeEnvId: string
  /** 非本机运行环境名称（用于 tab 标识与 tooltip） */
  runtimeEnvName?: string
  /** PTY 已退出 */
  exited: boolean
  /** xterm.js Terminal 实例（常驻内存） */
  term: Terminal
  /** FitAddon 实例 */
  fitAddon: FitAddon
}

interface TerminalState {
  tabs: TerminalTab[]
  activeTabId: string | null

  createTab: (options?: string | CreateTerminalTabOptions) => void
  closeTab: (id: string) => void
  setActiveTab: (id: string) => void
  updateTitle: (id: string, title: string) => void
}

/**
 * 解析当前会话（或欢迎页）对应的终端目标运行环境与项目上下文：
 * - 跟随当前会话绑定的运行环境；若在欢迎页，跟随欢迎页已选或默认运行环境；
 * - 若绑定的远程环境已被删除（失效）或未就绪，回退到本机，避免打开终端直接报错。
 */
export function resolveCurrentSessionTerminalTarget(): CreateTerminalTabOptions {
  const chat = useChatStore.getState()
  const envStore = useRuntimeEnvStore.getState()
  const activeSession = chat.activeSessionId
    ? chat.sessions.find((s) => s.id === chat.activeSessionId)
    : undefined

  const rawEnvId = activeSession
    ? activeSession.settings?.runtimeEnvId || HOST_ENVIRONMENT_ID
    : chat.welcomeRuntimeEnvId || envStore.defaultEnvironmentId || HOST_ENVIRONMENT_ID

  const projectId = activeSession ? (projectContextIdOf(activeSession) ?? undefined) : undefined
  const cwd =
    chat.projectPath?.trim() || activeSession?.settings?.workingDirectory?.trim() || undefined

  if (!rawEnvId || rawEnvId === HOST_ENVIRONMENT_ID) {
    return { cwd, runtimeEnvId: HOST_ENVIRONMENT_ID, projectId }
  }

  const env = envStore.environments.find((e) => e.id === rawEnvId)
  const status = envStore.statuses[rawEnvId]
  const isReady = !!env && (!status?.readiness || status.readiness === 'ready')
  if (!isReady) {
    return { cwd, runtimeEnvId: HOST_ENVIRONMENT_ID, projectId }
  }

  return {
    cwd,
    runtimeEnvId: env.id,
    runtimeEnvName: env.name,
    projectId
  }
}

/** 暂存在 terminal:create 返回之前就已到达的早期输出/退出事件，避免首屏 prompt 丢失 */
const pendingChunks = new Map<string, string[]>()
const pendingExits = new Map<string, number>()

/** IPC 全局监听（只注册一次） */
let ipcInitialized = false
function ensureIpcListeners(): void {
  if (ipcInitialized) return
  ipcInitialized = true

  // PTY 输出 → xterm.js（Terminal 对象常驻，无论组件是否挂载）
  window.api.terminal.onData((payload) => {
    const { tabs } = useTerminalStore.getState()
    const tab = tabs.find((t) => t.ptyId === payload.terminalId)
    if (tab) {
      tab.term.write(payload.data)
      return
    }
    const queue = pendingChunks.get(payload.terminalId) ?? []
    queue.push(payload.data)
    pendingChunks.set(payload.terminalId, queue)
  })

  // PTY 退出
  window.api.terminal.onExit((payload) => {
    const { tabs } = useTerminalStore.getState()
    const tab = tabs.find((t) => t.ptyId === payload.terminalId)
    if (tab) {
      tab.term.write(`\r\n[Process exited with code ${payload.exitCode}]`)
      useTerminalStore.setState({
        tabs: tabs.map((t) => (t.id === tab.id ? { ...t, exited: true } : t))
      })
      return
    }
    pendingExits.set(payload.terminalId, payload.exitCode)
  })
}

let tabCounter = 0

export const useTerminalStore = create<TerminalState>((set, get) => ({
  tabs: [],
  activeTabId: null,

  createTab: (options) => {
    ensureIpcListeners()
    const opts: CreateTerminalTabOptions =
      typeof options === 'string' ? { cwd: options } : (options ?? {})
    const runtimeEnvId = opts.runtimeEnvId || HOST_ENVIRONMENT_ID
    const isRemote = runtimeEnvId !== HOST_ENVIRONMENT_ID
    const runtimeEnvName = isRemote
      ? opts.runtimeEnvName ||
        useRuntimeEnvStore.getState().environments.find((e) => e.id === runtimeEnvId)?.name ||
        runtimeEnvId
      : undefined

    const idx = ++tabCounter
    const id = `tab_${idx}_${Date.now()}`

    const term = new Terminal({
      cursorBlink: true,
      fontSize: useSettingsStore.getState().fontSize - 1,
      fontFamily:
        '"SFMono Nerd Font Mono", "MesloLGS NF", "MesloLGM Nerd Font Mono", "JetBrainsMono Nerd Font Mono", "FiraCode Nerd Font Mono", "Hack Nerd Font Mono", "SauceCodePro Nerd Font Mono", Menlo, Monaco, "Courier New", monospace',
      theme: resolveTerminalTheme(),
      scrollback: 5000
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)

    if (isRemote && runtimeEnvName) {
      term.write(`\x1b[2mStarting "${runtimeEnvName}"…\x1b[0m\r\n`)
    }

    const tab: TerminalTab = {
      id,
      ptyId: null,
      title: isRemote && runtimeEnvName ? `${runtimeEnvName} · ${idx}` : `Terminal ${idx}`,
      runtimeEnvId,
      runtimeEnvName,
      exited: false,
      term,
      fitAddon
    }
    set((s) => ({ tabs: [...s.tabs, tab], activeTabId: id }))

    // 异步创建 PTY
    window.api.terminal
      .create({
        cwd: opts.cwd,
        ...(isRemote ? { runtimeEnvId, projectId: opts.projectId } : {})
      })
      .then(({ terminalId: ptyId }) => {
        const { tabs } = get()
        if (!tabs.find((t) => t.id === id)) {
          pendingChunks.delete(ptyId)
          pendingExits.delete(ptyId)
          void window.api.terminal.destroy(ptyId)
          return
        }
        set({ tabs: tabs.map((t) => (t.id === id ? { ...t, ptyId } : t)) })

        // 回放 create 返回前先到达的早期输出
        const early = pendingChunks.get(ptyId)
        if (early) {
          pendingChunks.delete(ptyId)
          for (const chunk of early) {
            term.write(chunk)
          }
        }
        const earlyExit = pendingExits.get(ptyId)
        if (earlyExit !== undefined) {
          pendingExits.delete(ptyId)
          term.write(`\r\n[Process exited with code ${earlyExit}]`)
          set((s) => ({
            tabs: s.tabs.map((t) => (t.id === id ? { ...t, exited: true } : t))
          }))
          return
        }

        // xterm 用户输入 → PTY
        term.onData((data) => {
          window.api.terminal.write({ terminalId: ptyId, data })
        })

        // 同步初始尺寸
        window.api.terminal.resize({ terminalId: ptyId, cols: term.cols, rows: term.rows })
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        term.write(`\r\n\x1b[31m[Failed to open terminal: ${msg}]\x1b[0m\r\n`)
        set((s) => ({
          tabs: s.tabs.map((t) => (t.id === id ? { ...t, exited: true } : t))
        }))
      })
  },

  closeTab: (id) => {
    const { tabs, activeTabId } = get()
    const tab = tabs.find((t) => t.id === id)
    if (tab) {
      if (tab.ptyId && !tab.exited) {
        window.api.terminal.destroy(tab.ptyId)
      }
      tab.term.dispose()
    }

    const idx = tabs.findIndex((t) => t.id === id)
    const next = tabs.filter((t) => t.id !== id)
    const newActive =
      activeTabId === id
        ? next.length > 0
          ? next[Math.min(idx, next.length - 1)].id
          : null
        : activeTabId
    set({ tabs: next, activeTabId: newActive })
  },

  setActiveTab: (id) => set({ activeTabId: id }),

  updateTitle: (id, title) => {
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, title } : t)) }))
  }
}))
