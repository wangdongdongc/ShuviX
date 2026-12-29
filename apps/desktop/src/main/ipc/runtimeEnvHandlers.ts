import { dialog } from 'electron'
import {
  DEFAULT_RUNTIME_ENV_SETTING_KEY,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentCreateParams,
  type RuntimeEnvironmentStatus,
  type RuntimeEnvironmentUpdateParams
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { broadcastToClients, defineHandler } from './registry'
import { runtimeEnvStore } from '../services/runtimeEnv'
import { runtimeDriverRegistry } from '../services/runtimeEnv/driver'
import '../services/runtimeEnv/remoteDriver'
import '../services/runtimeEnv/unkernelManager'
import { settingsService } from '../services/settingsService'
import { skillService } from '../services/skillService'
import { dropEnvSkillCarriers } from '../services/skillNotes'

export interface RuntimeEnvListResponse {
  environments: RuntimeEnvironment[]
  defaultEnvironmentId: string
  statuses: Record<string, RuntimeEnvironmentStatus>
}

/** 读取当前生效的新会话默认运行环境 ID（指向已删除环境时自动回落至 host） */
export function resolveDefaultRuntimeEnvId(): string {
  const configured = settingsService.get(DEFAULT_RUNTIME_ENV_SETTING_KEY)?.trim()
  if (!configured || configured === HOST_ENVIRONMENT_ID) return HOST_ENVIRONMENT_ID
  return runtimeEnvStore.get(configured) ? configured : HOST_ENVIRONMENT_ID
}

let statusForwarderInstalled = false

/**
 * 实验性运行环境管理 IPC 处理器（CRUD + 默认环境 + 启停与实时状态推送）。
 */
export function registerRuntimeEnvHandlers(): void {
  if (!statusForwarderInstalled) {
    statusForwarderInstalled = true
    runtimeDriverRegistry.onStatusChange((status) => {
      broadcastToClients('runtimeEnv:status', status)
    })
  }

  defineHandler('runtimeEnv:list', (): RuntimeEnvListResponse => {
    const environments = runtimeEnvStore.list()
    return {
      environments,
      defaultEnvironmentId: resolveDefaultRuntimeEnvId(),
      statuses: runtimeDriverRegistry.listStatuses(environments)
    }
  })

  defineHandler('runtimeEnv:setDefault', async (_ctx, id: string) => {
    const target = runtimeEnvStore.get(id)
    if (!target) {
      throw new Error(`Runtime environment not found: ${id}`)
    }
    if (!target.builtin) {
      const status = runtimeDriverRegistry.getStatusForEnv(target)
      if ((status.readiness ?? 'ready') !== 'ready') {
        throw new Error(`Runtime environment "${target.name}" is not ready yet`)
      }
    }
    await settingsService.set(DEFAULT_RUNTIME_ENV_SETTING_KEY, target.id)
    broadcastToClients('runtimeEnv:changed')
    return { defaultEnvironmentId: target.id }
  })

  defineHandler('runtimeEnv:create', async (_ctx, params: RuntimeEnvironmentCreateParams) => {
    const created = runtimeEnvStore.create(params)
    broadcastToClients('runtimeEnv:changed')
    // 创建后在后台自动开始准备（下载镜像、首次提取隔离 Node 运行时、初始化 data.img）
    const driver = runtimeDriverRegistry.get(created.kind)
    if (driver?.prepare) {
      void driver.prepare(created).then(async (st) => {
        if (st.readiness === 'ready' && params.setAsDefault) {
          await settingsService.set(DEFAULT_RUNTIME_ENV_SETTING_KEY, created.id)
        }
        broadcastToClients('runtimeEnv:changed')
      })
    } else if (params.setAsDefault) {
      await settingsService.set(DEFAULT_RUNTIME_ENV_SETTING_KEY, created.id)
      broadcastToClients('runtimeEnv:changed')
    }
    return created
  })

  defineHandler('runtimeEnv:update', async (_ctx, params: RuntimeEnvironmentUpdateParams) => {
    const prev = runtimeEnvStore.get(params.id)
    const updated = runtimeEnvStore.update(params)
    broadcastToClients('runtimeEnv:changed')
    // 若正在运行的自定义环境的启动配置（内存、网络、挂载模式、发行版）有变化，直接重启实例使其立即生效
    if (prev && !updated.builtin) {
      const driver = runtimeDriverRegistry.get(updated.kind)
      const status = driver?.getStatus(updated.id)
      const bootConfigChanged =
        prev.config?.memoryMiB !== updated.config?.memoryMiB ||
        prev.config?.networkMode !== updated.config?.networkMode ||
        prev.config?.mountMode !== updated.config?.mountMode ||
        prev.config?.distro !== updated.config?.distro
      const isActive =
        status?.phase === 'running' ||
        status?.phase === 'booting' ||
        status?.phase === 'downloading'
      if (driver && bootConfigChanged && isActive) {
        await driver.stop(updated.id)
        await driver.ensureClient(updated)
        broadcastToClients('runtimeEnv:changed')
      }
    }
    return updated
  })

  defineHandler('runtimeEnv:delete', async (_ctx, id: string) => {
    const existing = runtimeEnvStore.get(id)
    if (existing && !existing.builtin) {
      await runtimeDriverRegistry.get(existing.kind)?.stop(id)
    }
    runtimeEnvStore.delete(id)
    skillService.removeEnvConfig(id)
    await dropEnvSkillCarriers(id)
    if (settingsService.get(DEFAULT_RUNTIME_ENV_SETTING_KEY) === id) {
      await settingsService.set(DEFAULT_RUNTIME_ENV_SETTING_KEY, HOST_ENVIRONMENT_ID)
    }
    broadcastToClients('runtimeEnv:changed')
    return { success: true }
  })

  defineHandler('runtimeEnv:prepare', async (_ctx, id: string) => {
    const env = runtimeEnvStore.get(id)
    const driver = env && !env.builtin ? runtimeDriverRegistry.get(env.kind) : undefined
    if (!env || !driver?.prepare) {
      throw new Error(`Runtime environment driver does not support prepare: ${id}`)
    }
    const status = await driver.prepare(env)
    broadcastToClients('runtimeEnv:changed')
    return status
  })

  defineHandler('runtimeEnv:importImage', async (_ctx, distro?: string) => {
    const targetDistro = (distro || 'alpine').trim() || 'alpine'
    const driver = runtimeDriverRegistry.get('unkernel')
    if (!driver?.importImage) {
      throw new Error('Unkernel driver does not support image import')
    }
    const picked = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Unkernel Image', extensions: ['erofs'] }]
    })
    if (picked.canceled || picked.filePaths.length === 0) {
      return { imported: false }
    }
    const filePath = picked.filePaths[0]!
    await driver.importImage(targetDistro, filePath)
    return { imported: true, filePath }
  })

  defineHandler('runtimeEnv:start', async (_ctx, id: string) => {
    const env = runtimeEnvStore.get(id)
    const driver = env && !env.builtin ? runtimeDriverRegistry.get(env.kind) : undefined
    if (!env || !driver) {
      throw new Error(`Runtime environment driver not found: ${id}`)
    }
    await driver.ensureClient(env)
    return driver.getStatus(id)
  })

  defineHandler('runtimeEnv:stop', async (_ctx, id: string) => {
    const env = runtimeEnvStore.get(id)
    const driver = env && !env.builtin ? runtimeDriverRegistry.get(env.kind) : undefined
    if (!env || !driver) {
      return { envId: id, phase: 'stopped' as const, mountedProjects: [] }
    }
    await driver.stop(id)
    return driver.getStatus(id)
  })
}
