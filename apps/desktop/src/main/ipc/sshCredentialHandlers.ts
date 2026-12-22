import type {
  SshCredentialAddParams,
  SshCredentialTestParams,
  SshCredentialUpdateParams
} from '@shuvix/chat-protocol/types/sshCredential'
import { defineHandler } from './registry'
import { sshCredentialDao } from '../dao/sshCredentialDao'
import { testSshCredentialConnection } from '../services/sshCredentialTest'

/**
 * SSH 托管主机凭据管理 IPC 处理器（与 iOS 共用 `@shuvix/app-storage` 的 `ssh_credentials` 表）。
 */
export function registerSshCredentialHandlers(): void {
  /** 获取所有 SSH 托管主机（不含私钥/口令/密码明文，仅返回 has* 布尔标记） */
  defineHandler('sshCredential:list', () => {
    return sshCredentialDao.findAllSafe()
  })

  /** 新增 SSH 托管主机 */
  defineHandler('sshCredential:add', (_ctx, params: SshCredentialAddParams) => {
    const id = sshCredentialDao.insert(params)
    return { id }
  })

  /**
   * 更新 SSH 托管主机。
   * 表单约定「机密留空 = 保持不变」；如需清空口令需显式传 `clearPassphrase: true`。
   */
  defineHandler('sshCredential:update', (_ctx, params: SshCredentialUpdateParams) => {
    const { id, clearPassphrase, ...fields } = params
    if (fields.privateKey === '') delete fields.privateKey
    if (fields.password === '') delete fields.password
    if (clearPassphrase) {
      fields.passphrase = ''
    } else if (fields.passphrase === '') {
      delete fields.passphrase
    }
    sshCredentialDao.update(id, fields)
    return { success: true }
  })

  /** 删除 SSH 托管主机（外键 ON DELETE SET NULL 自动清掉引用它的 jumpHostId） */
  defineHandler('sshCredential:delete', (_ctx, id: string) => {
    sshCredentialDao.deleteById(id)
    return { success: true }
  })

  /** 测试 SSH 连接（不保存） */
  defineHandler('sshCredential:testConnection', (_ctx, params: SshCredentialTestParams) => {
    return testSshCredentialConnection(params, (id) => sshCredentialDao.findById(id))
  })
}
