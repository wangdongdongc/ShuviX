/**
 * iOS 端 SSH 薄适配层：
 * - 所有业务语义（MCP 工具契约、安全策略门禁、跳板机解析、`ssh.*` 协议调用）均由共享 `@shuvix/agent-runtime` 负责；
 * - 真实 TCP/SSH 握手、命令执行与 SFTP 流式读写全部运行在 iOS Unkernel 内的 `shuvix-execd` 中，
 *   因此 `localPath` 天然就是智能体运行环境的 `/data/workspace/...`，无需任何字节/base64 中转。
 */
import { Capacitor } from '@capacitor/core'
import {
  createExecSshBackend,
  testExecSshConnection,
  type ExecSshClientPort,
  type ExecSshStore,
  type SshBackend
} from '@shuvix/agent-runtime'
import type { AsyncSshCredentialStore } from '@shuvix/app-storage'
import type {
  SshCredentialTestParams,
  SshCredentialTestResult
} from '@shuvix/chat-protocol/types/sshCredential'
import { iosUnkernelExecDriver } from './iosUnkernelExecDriver'

export interface IosSshTransportOptions {
  /** 可选自定义 `ExecClient`（单测注入用）；缺省使用 `iosUnkernelExecDriver.ensureClient()` */
  readonly getClient?: () => Promise<ExecSshClientPort> | ExecSshClientPort
  /** 是否处于原生 iOS 平台（缺省读 `Capacitor.isNativePlatform()`） */
  readonly isNative?: () => boolean
}

function adaptStore(store: AsyncSshCredentialStore): ExecSshStore {
  return {
    listSafe: () => store.findAllSafe(),
    lookupById: (id) => store.findById(id),
    lookupByName: async (name) => {
      const safe = await store.findAllSafe()
      const match = safe.find((item) => item.name === name)
      if (!match) return undefined
      return store.findById(match.id)
    }
  }
}

/**
 * 解析并执行一次 SSH 连接测试（供设置 → 远程资源 → SSH 弹窗的「测试连接」按钮调用）。
 * 在浏览器预览态（非原生 iOS）返回清晰提示，在原生 iOS 走 Unkernel `shuvix-execd` 的 `ssh.test`。
 */
export async function testIosSshCredentialConnection(
  params: SshCredentialTestParams,
  store: AsyncSshCredentialStore,
  options: IosSshTransportOptions = {}
): Promise<SshCredentialTestResult> {
  const isNative = options.isNative ?? (() => Capacitor.isNativePlatform())
  if (!isNative()) {
    return {
      success: false,
      error: 'Direct SSH connection requires the native iOS app (unavailable in browser preview).'
    }
  }
  const getClient = options.getClient ?? (() => iosUnkernelExecDriver.ensureClient())
  return testExecSshConnection(params, (id) => store.findById(id), getClient)
}

/**
 * 为一条 iOS 会话构造共享 `@shuvix/agent-runtime` 的 `SshBackend`。
 */
export function createIosSshBackend(
  sessionId: string,
  store: AsyncSshCredentialStore,
  options: IosSshTransportOptions = {}
): SshBackend {
  const isNative = options.isNative ?? (() => Capacitor.isNativePlatform())
  const getClient = options.getClient ?? (() => iosUnkernelExecDriver.ensureClient())
  const guardedClient = async (): Promise<ExecSshClientPort> => {
    if (!isNative()) {
      throw new Error('SSH requires the native iOS app (unavailable in browser preview).')
    }
    return getClient()
  }
  return createExecSshBackend({
    sessionId,
    getClient: guardedClient,
    store: adaptStore(store),
    sourceLabel: 'Settings → Remote Resources → SSH'
  })
}
