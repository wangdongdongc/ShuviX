import { useEffect } from 'react'
import i18next from 'i18next'
import { useChatStore } from '@shuvix/chat-ui'
import { useSettingsStore } from '../stores/settingsStore'
import { usePanelStore, useSidebarStore } from '@shuvix/app-shell'
import { loadPanelLayout } from '../stores/panelLayout'
import { useBottomPanelStore } from '../stores/bottomPanelStore'
import { useSessionPanelStore } from '../stores/sessionPanelStore'
import { useUpdateStore } from '../stores/updateStore'
import { useRuntimeEnvStore } from '../stores/runtimeEnvStore'

/** 根据 URL hash 判断当前是否是独立设置窗口 */
const isSettingsWindow = window.location.hash.startsWith('#settings')

/**
 * 应用级初始化 Hook
 * 加载设置、提供商、模型、会话列表，完成后通知主进程显示窗口
 */
export function useAppInit(): void {
  useEffect(() => {
    const init = async (): Promise<void> => {
      const t0 = performance.now()
      const lap = (label: string): void => {
        console.log(`[Perf] ${label} — ${(performance.now() - t0).toFixed(0)}ms`)
      }

      // 并行加载：通用设置 + 配置元数据 + 插件工具渲染配置
      const [settings, settingMeta, projectFieldMeta, toolPresentations] = await Promise.all([
        window.api.settings.getAll(),
        window.api.settings.getKnownKeys(),
        window.api.project.getKnownFields(),
        window.api.tools.presentations()
      ])
      lap('settings + meta + toolPresentations (parallel)')
      useSettingsStore.getState().loadSettings(settings)
      useSettingsStore.getState().loadConfigMeta(settingMeta, projectFieldMeta)
      useChatStore.getState().setToolPresentations(toolPresentations)
      // 输入框的模型选择器与思考档位不在这里种：欢迎页上由 useSessionInit 按 `agent.newSessionDefaults`
      // 种（新会话会用的 —— 基座 md 声明的，没声明才是设置里的默认），打开会话后按那条会话同步。设置页的
      // 「默认模型」读 loadSettings 存下的 defaultProvider / defaultModel，不读选择器

      // 同步前端 i18n 语言（优先用户设置，否则保持初始值）
      const savedLang = settings['general.language']
      if (savedLang && savedLang !== i18next.language) {
        i18next.changeLanguage(savedLang)
      }

      // 并行加载：提供商列表 + 可用模型 + 会话列表（仅主窗口）。三样**各管各的**：远程访问时安全策略可能拒掉其中
      // 一样（只读设备拿不到带 API key 的提供商列表 —— `admin` 通道），不能让它连带会话列表与后面的初始化一起落空
      const [providersResult, modelsResult, sessionsResult] = await Promise.allSettled([
        window.api.provider.listAll(),
        window.api.provider.listAvailableModels(),
        !isSettingsWindow ? window.api.session.list() : Promise.resolve(null)
      ])
      lap('providers + models + sessions (parallel)')
      const settled = <T>(result: PromiseSettledResult<T>, label: string, fallback: T): T => {
        if (result.status === 'fulfilled') return result.value
        console.warn(`[init] ${label} failed: ${String(result.reason)}`)
        return fallback
      }

      useSettingsStore.getState().setProviders(settled(providersResult, 'provider.listAll', []))
      useSettingsStore
        .getState()
        .setAvailableModels(settled(modelsResult, 'provider.listAvailableModels', []))
      const sessions = settled(sessionsResult, 'session.list', null)
      if (sessions) {
        useChatStore.getState().setSessions(sessions)
      }
      if (!isSettingsWindow) {
        void useRuntimeEnvStore.getState().refresh()
      }

      // 恢复面板布局（宽度 + 开关状态）—— 右面板通用三态真源在共享 usePanelStore，故水合它
      loadPanelLayout().then((layout) => {
        if (layout.sidebarWidth) useSidebarStore.setState({ width: layout.sidebarWidth })
        if (layout.sidebarOpen === false) useSidebarStore.setState({ isOpen: false })
        // 桌面默认宽度 480（共享 store 默认 320，宿主无关）；无持久值时回落 480
        usePanelStore.setState({ width: layout.browserWidth ?? 480 })
        // 聊天区内会话面板（Files/Sub-agent）：仅恢复宽度，展开态按会话内存记忆、不跨重启
        // （右面板 browserOpen 不自动恢复：browser 依赖运行时 server，重启后需用户重新打开；
        //   悬浮窗已无 app 级右面板）
        if (layout.sessionPanelWidth) {
          useSessionPanelStore.setState({ width: layout.sessionPanelWidth })
        }
        // 底部栏（终端）：主窗口专属；恢复高度，开关不自动恢复（终端 tab 不跨重启持久）
        if (layout.bottomHeight) {
          useBottomPanelStore.setState({ height: layout.bottomHeight })
        }
      })

      // 数据就绪后等待浏览器完成绘制，再通知主进程显示窗口
      lap('renderer init done, waiting for paint')
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          lap('windowReady (after paint)')
          window.api.app.windowReady()
        })
      })
    }
    init()
  }, [])

  // 注册更新事件监听器，并在设置加载完成后按需自动检查更新（仅主窗口）
  useEffect(() => {
    if (isSettingsWindow) return

    const removeListener = window.api.update.onEvent((event) => {
      useUpdateStore.getState().setUpdateEvent(event)
    })

    // 等待 settingsStore 加载完成后再决定是否自动检查
    const checkIfNeeded = (): void => {
      const { loaded, autoCheckUpdate } = useSettingsStore.getState()
      if (!loaded) {
        // settings 尚未加载，稍后重试
        setTimeout(checkIfNeeded, 200)
        return
      }
      if (autoCheckUpdate) {
        void window.api.update.check()
      }
    }
    checkIfNeeded()

    return removeListener
  }, [])

  // 监听会话配置变更（扩展能力勾选、知识库、权限表等），刷新派生 store —— AppEvent 'session.configChanged'
  useEffect(() => {
    if (isSettingsWindow) return
    return window.api.events.subscribe((event) => {
      if (event.type !== 'session.configChanged') return
      void (async () => {
        // 1. 同步该会话的 settings（扩展能力勾选等），保证读 store 的视图能即时刷新（权限表由面板自己重取）
        const updated = await window.api.session.getById(event.sessionId)
        if (updated) {
          useChatStore.getState().updateSessionSettings(event.sessionId, updated.settings ?? {})
        }
      })()
    })
  }, [])

  // 监听内部事件，按类型做定向刷新（仅主窗口）
  useEffect(() => {
    if (isSettingsWindow) return
    // 通用设置 KV 变更 → 刷新设置 + i18n 语言 + 工具渲染配置（label 随语言变）
    const reloadSettings = async (): Promise<void> => {
      const settings = await window.api.settings.getAll()
      useSettingsStore.getState().loadSettings(settings)
      const savedLang = settings['general.language']
      if (savedLang && savedLang !== i18next.language) {
        i18next.changeLanguage(savedLang)
      }
      useChatStore.getState().setToolPresentations(await window.api.tools.presentations())
    }
    // 提供商/模型变更 → 刷新提供商 + 可用模型
    const reloadProviders = async (): Promise<void> => {
      const [allProviders, availableModels] = await Promise.all([
        window.api.provider.listAll(),
        window.api.provider.listAvailableModels()
      ])
      useSettingsStore.getState().setProviders(allProviders)
      useSettingsStore.getState().setAvailableModels(availableModels)
    }
    return window.api.events.subscribe((event) => {
      if (event.type === 'settings.changed') void reloadSettings()
      else if (event.type === 'providers.changed') void reloadProviders()
    })
  }, [])

  // 监听运行环境列表与状态变更（设置窗口在独立 BrowserWindow 内操作后同步回主窗口）
  useEffect(() => {
    if (isSettingsWindow) return
    const offChanged = window.api.runtimeEnv?.onChanged?.(() => {
      void useRuntimeEnvStore.getState().refresh()
    })
    const offStatus = window.api.runtimeEnv?.onStatus?.((status) => {
      useRuntimeEnvStore.getState().applyStatus(status)
    })
    return () => {
      offChanged?.()
      offStatus?.()
    }
  }, [])
}
