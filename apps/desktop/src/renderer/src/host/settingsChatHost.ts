import { useCallback, useEffect, useMemo } from 'react'
import { useChatStore, type ChatHostValue } from '@shuvix/chat-ui'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import { useSettingsStore } from '../stores/settingsStore'
import { useRuntimeEnvStore } from '../stores/runtimeEnvStore'
import { hostSandboxLibBase } from './hostMedia'

/**
 * 桌面宿主：把 settingsStore 适配成 chat-ui 需要的 ChatHostValue。
 *
 * 对话框（@shuvix/chat-ui）不直接依赖 settingsStore，而是消费这里组装出的注入值。
 * 服务端项目会用各自的实现（浏览器本地配置 + ChatApi.provider.*）替换本文件。
 */
export function useSettingsChatHost(): ChatHostValue {
  const theme = useSettingsStore((s) => s.theme)
  const darkTheme = useSettingsStore((s) => s.darkTheme)
  const lightTheme = useSettingsStore((s) => s.lightTheme)
  const fontSize = useSettingsStore((s) => s.fontSize)
  const focusMode = useSettingsStore((s) => s.focusMode)

  // 模型「目录」已收进 chat-ui modelCatalogStore；这里只注入当前会话选中模型镜像
  const activeProvider = useSettingsStore((s) => s.activeProvider)
  const activeModel = useSettingsStore((s) => s.activeModel)
  const setActiveProvider = useSettingsStore((s) => s.setActiveProvider)
  const setActiveModel = useSettingsStore((s) => s.setActiveModel)

  const voiceTtsEnabled = useSettingsStore((s) => s.voiceTtsEnabled)
  const runtimeEnvironments = useRuntimeEnvStore((s) => s.environments)
  const runtimeEnvStatuses = useRuntimeEnvStore((s) => s.statuses)
  const defaultRuntimeEnvId = useRuntimeEnvStore((s) => s.defaultEnvironmentId)
  const runtimeEnvLoaded = useRuntimeEnvStore((s) => s.loaded)

  // 独立窗口（如悬浮会话窗）不走 useAppInit；若尚未拉取运行环境列表则按需拉一次
  useEffect(() => {
    if (!runtimeEnvLoaded) {
      void useRuntimeEnvStore.getState().refresh()
    }
  }, [runtimeEnvLoaded])

  const handleSwitchRuntimeEnv = useCallback(
    async (sessionId: string, runtimeEnvId: string): Promise<boolean> => {
      const api = window.api?.session?.updateRuntimeEnv
      if (!api) return false
      const res = await api({ id: sessionId, runtimeEnvId })
      if (!res?.success) return false
      const updated = await window.api.session.getById(sessionId)
      if (updated) {
        useChatStore.getState().updateSessionSettings(sessionId, updated.settings ?? {})
      }
      return true
    },
    []
  )

  return useMemo<ChatHostValue>(
    () => ({
      appearance: { theme, darkTheme, lightTheme, fontSize, focusMode },
      models: {
        activeProvider,
        activeModel,
        setActiveProvider,
        setActiveModel
      },
      voice: { ttsEnabled: voiceTtsEnabled },
      runtimeEnv: {
        environments: runtimeEnvironments.map((e) => ({
          id: e.id,
          name: e.name,
          kind: e.kind,
          ready:
            e.id === HOST_ENVIRONMENT_ID ||
            (runtimeEnvStatuses[e.id]?.readiness ?? 'ready') === 'ready'
        })),
        defaultEnvironmentId: defaultRuntimeEnvId,
        onSwitchRuntimeEnv: handleSwitchRuntimeEnv
      },
      // 桌面能跑 ```interactive：页面 CSP 放行了 `shuvix-lib:`，main 注册了那个库协议。
      // 浏览器里的 web 客户端也能跑：库改从网络服务的 `/lib/` 加载（server mode phase D）
      interactiveFigures: true,
      ...(hostSandboxLibBase === undefined ? {} : { sandboxLibBase: hostSandboxLibBase })
    }),
    [
      theme,
      darkTheme,
      lightTheme,
      fontSize,
      focusMode,
      activeProvider,
      activeModel,
      setActiveProvider,
      setActiveModel,
      voiceTtsEnabled,
      runtimeEnvironments,
      runtimeEnvStatuses,
      defaultRuntimeEnvId,
      handleSwitchRuntimeEnv
    ]
  )
}
