/**
 * 系统、设置、运行环境、终端、目录浏览、通知、日志与桌面专属安全回退处理器。
 */
import { WEB_SEARCH_MCP_SERVER_NAME } from '@shuvix/agent-runtime'
import { DEFAULT_RUNTIME_ENV_SETTING_KEY } from '@shuvix/chat-protocol/runtimeEnvironment'
import { WEB_SEARCH_PROVIDER_SETTING } from '@shuvix/chat-protocol/webSearchProviders'
import {
  assertMountedGuestWorkspace,
  resolveWorkspaceMountSpec
} from '@shuvix/chat-protocol/sessionWorkspace'
import { iosUnkernelExecDriver } from '../../../runtime/iosUnkernelExecDriver'
import type { MobileHostContext } from '../hostContext'
import {
  IOS_APP_VERSION,
  IOS_SANDBOX_ENV_ID,
  sandboxStatusToEnvStatus,
  type TypedIosHandlers
} from '../types'

type SystemHandlers = Pick<
  TypedIosHandlers,
  | 'app'
  | 'settings'
  | 'runtimeEnv'
  | 'terminal'
  | 'fs'
  | 'runtime'
  | 'widget'
  | 'browserView'
  | 'browserData'
  | 'browserHistory'
  | 'pinChat'
  | 'widgetWindow'
  | 'chromeExtension'
  | 'network'
  | 'tts'
  | 'update'
  | 'notification'
  | 'appLog'
>

export function createSystemHandlers(ctx: MobileHostContext): SystemHandlers {
  return {
    app: {
      getVersion: () => IOS_APP_VERSION,
      openExternal: (url) => ctx.platform.openExternal(url),
      openSettings: (tab?: string) => {
        window.dispatchEvent(new CustomEvent('shuvix-open-settings-overlay', { detail: { tab } }))
        return { success: true }
      },
      openSessionWithDraft: () => ({ success: true }),
      takeSessionDraft: () => null,
      openFolder: (folderPath) => ctx.platform.openHostFolder(folderPath),
      revealPath: (filePath) => ctx.platform.revealPath(filePath),
      adjustWindowWidth: () => undefined,
      setBrowserOffset: () => undefined,
      openDirectoryDialog: () => ctx.platform.openDirectoryDialog()
    },

    settings: {
      getAll: () => ctx.settings.getAll(),
      get: (key) => ctx.settings.get(key),
      set: async (params) => {
        if (params.key) {
          await ctx.settings.set(params.key, params.value)
          if (params.key === WEB_SEARCH_PROVIDER_SETTING) {
            await ctx.mcpRuntime.resetBuiltin(WEB_SEARCH_MCP_SERVER_NAME)
          }
          ctx.emitAppEvent({ type: 'settings.changed', keys: [params.key] })
        }
        return { success: true }
      },
      getKnownKeys: () => ({}),
      sandboxStatus: () => ({
        supported: true,
        available: true,
        enabled: true
      })
    },

    runtimeEnv: {
      list: () => {
        const envs = ctx.runtimeEnvs()
        return {
          environments: envs,
          defaultEnvironmentId: ctx.resolveRuntimeEnvId(
            ctx.settings.get(DEFAULT_RUNTIME_ENV_SETTING_KEY) ??
              ctx.settings.get('general.defaultRuntimeEnv')
          ),
          statuses: {
            [IOS_SANDBOX_ENV_ID]: sandboxStatusToEnvStatus(iosUnkernelExecDriver.getStatus())
          }
        }
      },
      setDefault: async (id) => {
        const defaultEnvironmentId = ctx.resolveRuntimeEnvId(id)
        await ctx.settings.set(DEFAULT_RUNTIME_ENV_SETTING_KEY, defaultEnvironmentId)
        await ctx.settings.remove('general.defaultRuntimeEnv')
        ctx.emit('runtimeEnv:changed')
        return { defaultEnvironmentId }
      },
      start: async () => {
        await iosUnkernelExecDriver.ensureClient()
        return sandboxStatusToEnvStatus(iosUnkernelExecDriver.getStatus())
      },
      prepare: async () => {
        await iosUnkernelExecDriver.ensureClient()
        return sandboxStatusToEnvStatus(iosUnkernelExecDriver.getStatus())
      },
      stop: async () => {
        await iosUnkernelExecDriver.stop()
        return sandboxStatusToEnvStatus(iosUnkernelExecDriver.getStatus())
      }
    },

    terminal: {
      create: async (params) => {
        const cols = Math.max(10, Math.min(500, Math.round(params?.cols ?? 80)))
        const rows = Math.max(4, Math.min(200, Math.round(params?.rows ?? 24)))
        const requestedCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
        const sessionId =
          typeof params?.sessionId === 'string' ? params.sessionId.trim() : undefined
        const projectId =
          typeof params?.projectId === 'string' ? params.projectId.trim() : undefined
        const hostCwd = requestedCwd.startsWith('/')
          ? requestedCwd
          : sessionId
            ? ctx.workspaceDirForSession(sessionId)
            : projectId
              ? (ctx.projectService.getById(projectId)?.path ?? ctx.workspacePaths.projectsPath)
              : ctx.workspacePaths.projectsPath
        const spec = resolveWorkspaceMountSpec({
          hostWorkingDirectory: hostCwd,
          projectId,
          sessionId,
          tempWorkspaceBase: ctx.workspacePaths.tempWorkspacesPath
        })
        const mounted = await iosUnkernelExecDriver.mountWorkspace(spec.mountKey, spec.hostPath, {
          getHostClient: () => ctx.getHostExecClient()
        })
        const cwd = assertMountedGuestWorkspace(mounted, spec.hostPath)
        const client = await iosUnkernelExecDriver.ensureClient()
        const handle = await client.ptyOpen({
          argv: ['/bin/sh'],
          cwd,
          env: { TERM: 'xterm-256color' },
          cols,
          rows
        })
        const id = String(handle.ptyId)
        const decoder = new TextDecoder('utf-8')
        let exited = false
        let unsubData: (() => void) | undefined
        let unsubExit: (() => void) | undefined
        const cleanup = (): void => {
          unsubData?.()
          unsubData = undefined
          unsubExit?.()
          unsubExit = undefined
        }
        const entry = { handle, cleanup }
        ctx.ptys.set(id, entry)
        unsubData = handle.onData((chunk) => {
          if (exited) return
          const data = decoder.decode(chunk, { stream: true })
          if (data) ctx.emit('terminal:data', { terminalId: id, data })
        })
        unsubExit = handle.onExit((ev) => {
          if (exited) return
          exited = true
          const tail = decoder.decode()
          if (tail) ctx.emit('terminal:data', { terminalId: id, data: tail })
          if (ctx.ptys.get(id) === entry) ctx.ptys.delete(id)
          cleanup()
          ctx.emit('terminal:exit', {
            terminalId: id,
            exitCode: ev.exit_code ?? (ev.signal ? 128 : 0)
          })
        })
        if (exited) {
          if (ctx.ptys.get(id) === entry) ctx.ptys.delete(id)
          cleanup()
        }
        return { terminalId: id }
      },
      destroy: async (terminalId) => {
        const pty = ctx.ptys.get(terminalId)
        ctx.ptys.delete(terminalId)
        pty?.cleanup()
        await pty?.handle.kill().catch(() => undefined)
        return { success: true }
      }
    },

    fs: {
      listDirectories: (params) => ctx.listHostDirectories(params),
      createDirectory: (params) => ctx.createHostDirectory(params),
      locateFolder: (params) => ctx.locateIosFolder(params)
    },

    // ── Safe typed fallbacks for desktop-only / optional subsystems ──────
    runtime: {
      statuses: () => []
    },
    widget: {
      list: () => [],
      listArchived: () => []
    },
    browserView: {
      openWindow: () => ctx.browser.openBrowserWindow(),
      isWindowOpen: () => false,
      hostInfo: () => ({ headless: false, interactive: ctx.browser.isSupported }),
      listTabs: () => ctx.browser.listTabRows(),
      createTab: (url?: string) => ctx.browser.createUserTab(url),
      closeTab: (tabId: string) => ctx.browser.closeUserTab(tabId),
      activateTab: (tabId: string) => ctx.browser.presentTab(tabId),
      navigate: (tabId: string, url: string) => ctx.browser.navigateUserTab(tabId, 'goto', url),
      goBack: (tabId: string) => ctx.browser.navigateUserTab(tabId, 'back'),
      goForward: (tabId: string) => ctx.browser.navigateUserTab(tabId, 'forward'),
      reload: (tabId: string) => ctx.browser.navigateUserTab(tabId, 'reload'),
      stop: (tabId: string) => ctx.browser.navigateUserTab(tabId, 'stop'),
      getUrl: (tabId: string) => ctx.browser.getTabUrl(tabId),
      capture: (tabId: string, width?: number) => ctx.browser.captureTabDataUrl(tabId, width),
      openSettings: () => ctx.browser.openBrowserWindow()
    },
    browserData: {
      listSites: () => ctx.browser.listSites(),
      clearAll: () => ctx.browser.clearAllSiteData(),
      certExceptions: () => []
    },
    browserHistory: {
      list: (query) => ctx.browserHistory.list(query ?? {}),
      suggest: (text) => ctx.browserHistory.suggest(text),
      searchSuggest: (text, engine) => ctx.browserSearchSuggest.suggest(text, engine),
      remove: (keys) => ctx.browserHistory.removeItems(keys),
      removeUrl: (url) => ctx.browserHistory.removeUrl(url),
      clear: () => ctx.browserHistory.clear()
    },
    pinChat: {
      getState: () => ({ pinnedSessionIds: [] })
    },
    widgetWindow: {
      status: () => ({ open: [], preferWindow: [] })
    },
    chromeExtension: {
      status: () => ({ listening: false, browsers: [], install: null })
    },
    network: {
      status: () => ({
        enabled: false,
        port: 0,
        listening: false,
        addresses: [],
        clients: [],
        admission: 'builtin',
        denials: []
      })
    },
    tts: {
      getQwen3Status: () => ({
        ready: false,
        hasPython: false,
        hasDeps: false,
        hasModel: false,
        modelSizeMB: null,
        platformSupported: false
      }),
      getQwen3Voices: () => []
    },
    update: {
      getLastEvent: () => null
    },

    notification: {
      reportActiveSession: (sessionId, visible) => {
        ctx.setViewedSession(sessionId ?? null, visible)
        return { success: true }
      },
      consumePendingOpenSession: () =>
        ctx.backgroundController
          ? ctx.backgroundController.consumePendingOpenSession()
          : Promise.resolve(null)
    },

    appLog: {
      info: () => ctx.appLog.info(),
      tail: (cursor) => ctx.appLog.tail(cursor)
    }
  }
}
