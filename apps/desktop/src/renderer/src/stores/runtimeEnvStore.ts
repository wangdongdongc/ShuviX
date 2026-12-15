import { create } from 'zustand'
import {
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'

interface RuntimeEnvState {
  environments: RuntimeEnvironment[]
  defaultEnvironmentId: string
  statuses: Record<string, RuntimeEnvironmentStatus>
  loaded: boolean
  refresh: () => Promise<void>
  applyStatus: (status: RuntimeEnvironmentStatus) => void
}

let inFlight: Promise<void> | null = null

/**
 * 渲染层运行环境轻量缓存：
 * 供输入框只读环境胶囊与侧栏「在运行环境中新建」子菜单共享，
 * 通过 `window.api.runtimeEnv.onChanged` / `onStatus` 与设置窗口保持实时同步。
 */
export const useRuntimeEnvStore = create<RuntimeEnvState>((set) => ({
  environments: [],
  defaultEnvironmentId: HOST_ENVIRONMENT_ID,
  statuses: {},
  loaded: false,
  refresh: async () => {
    const api = typeof window !== 'undefined' ? window.api?.runtimeEnv : undefined
    if (!api?.list) return
    if (inFlight) return inFlight
    inFlight = api
      .list()
      .then((res) => {
        set({
          environments: res.environments,
          defaultEnvironmentId: res.defaultEnvironmentId,
          statuses: res.statuses ?? {},
          loaded: true
        })
      })
      .catch((err) => {
        console.warn(`[runtimeEnvStore] list failed: ${String(err)}`)
      })
      .finally(() => {
        inFlight = null
      })
    return inFlight
  },
  applyStatus: (status) =>
    set((state) => ({
      statuses: {
        ...state.statuses,
        [status.envId]: status
      }
    }))
}))
