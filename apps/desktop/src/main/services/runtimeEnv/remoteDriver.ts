/**
 * RemoteExecDriver（SRI v2）—— 外部常驻 `shuvix-execd` 节点的执行环境驱动。
 *
 * 覆盖两类形态：
 *  - Docker 双容器模式下的独立持久化执行容器（`tcp://shuvix-runner:7767` + PSK）；
 *  - 工具链齐全的开发机宿主机或远端机器上的静态 `shuvix-execd`（`unix:///...` 或 `tcp://...` + PSK）。
 *
 * 工作区归属模式为 `'native'`：项目目录与临时工作区原生存在于该执行节点中，无需宿主热挂载。
 */
import {
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ExecClient } from '@shuvix/exec-client'
import { resolveDefaultExecdConfig } from '../../utils/execd/defaultExecdConfig'
import { remoteExecPool, type RemoteExecConnectionSpec } from '../../utils/execd/remoteExecPool'
import {
  runtimeDriverRegistry,
  type RuntimeEnvironmentDriver,
  type RuntimeStatusListener
} from './driver'

export class RemoteExecDriver implements RuntimeEnvironmentDriver {
  readonly kind = 'remote' as const
  readonly workspaceMode = 'native' as const

  private resolveSpec(env: RuntimeEnvironment): RemoteExecConnectionSpec {
    if (env.id === HOST_ENVIRONMENT_ID) {
      const cfg = resolveDefaultExecdConfig()
      if (!cfg) {
        throw new Error(
          'External default shuvix-execd configuration is missing (SHUVIX_DEFAULT_EXECD_URL not set)'
        )
      }
      return {
        endpoint: cfg.endpoint,
        pskHex: cfg.pskHex,
        authToken: cfg.authToken
      }
    }
    if (!env.remoteConfig?.endpoint) {
      throw new Error(`Remote runtime environment "${env.id}" has no endpoint configured`)
    }
    return {
      endpoint: env.remoteConfig.endpoint
    }
  }

  onStatusChange(listener: RuntimeStatusListener): () => void {
    return remoteExecPool.onStatusChange(listener)
  }

  async ensureClient(env: RuntimeEnvironment): Promise<ExecClient> {
    if (env.kind !== 'remote') {
      throw new Error(`RemoteExecDriver cannot run environment of kind "${env.kind}"`)
    }
    return await remoteExecPool.ensureClient(env.id, this.resolveSpec(env))
  }

  getClient(envId: string): ExecClient | undefined {
    return remoteExecPool.getClient(envId)
  }

  runningEnvIds(): string[] {
    return remoteExecPool.runningEnvIds()
  }

  async stop(envId: string): Promise<void> {
    await remoteExecPool.disconnect(envId)
  }

  async stopAll(): Promise<void> {
    await remoteExecPool.disconnectAll()
  }

  getStatus(envId: string): RuntimeEnvironmentStatus {
    const endpoint =
      envId === HOST_ENVIRONMENT_ID ? resolveDefaultExecdConfig()?.endpoint : undefined
    return remoteExecPool.getStatus(envId, endpoint)
  }
}

export const remoteExecDriver = new RemoteExecDriver()
runtimeDriverRegistry.register(remoteExecDriver)
