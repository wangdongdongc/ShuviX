/**
 * 桌面端 SSH 托管主机连接测试（统一走 `shuvix-execd` 的 `ssh.test`）：
 * 支持私钥（含可选口令）与密码认证，以及多级跳板机转发链。
 */
import { testExecSshConnection, type ExecSshClientPort } from '@shuvix/agent-runtime'
import type { SshCredentialRecord } from '@shuvix/app-storage'
import type {
  SshCredentialTestParams,
  SshCredentialTestResult
} from '@shuvix/chat-protocol/types/sshCredential'
import { getDefaultExecClient } from '../utils/execd/defaultExecClient'

/**
 * 执行一次真实 SSH 握手与认证测试，不保存任何状态，结束后立即关闭整条连接链。
 */
export async function testSshCredentialConnection(
  params: SshCredentialTestParams,
  lookupById: (id: string) => SshCredentialRecord | undefined,
  getClient: () => Promise<ExecSshClientPort> | ExecSshClientPort = getDefaultExecClient
): Promise<SshCredentialTestResult> {
  return testExecSshConnection(params, lookupById, getClient)
}
