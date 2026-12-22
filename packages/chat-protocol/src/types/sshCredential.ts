/**
 * 共享 SSH 主机凭据契约（Desktop / iOS / 渲染层共用）。
 *
 * 机密字段（`privateKey`、`passphrase`、`password`）只入库加密，绝不通过 `list` 接口返回给前端；
 * 前端仅接收 `hasPrivateKey` / `hasPassphrase` / `hasPassword` 布尔标记。
 */

export type SshAuthType = 'key' | 'password'

export interface SshCredentialSafe {
  id: string
  /** 唯一别名（如 prod-api、bastion） */
  name: string
  host: string
  port: number
  username: string
  authType: SshAuthType
  hasPrivateKey: boolean
  hasPassphrase: boolean
  hasPassword: boolean
  /** 可选跳板机（引用另一条已保存 SSH 凭据的 id） */
  jumpHostId: string | null
  description: string
  createdAt: number
  updatedAt: number
}

export interface SshCredentialAddParams {
  name: string
  host: string
  port?: number
  username: string
  authType: SshAuthType
  privateKey?: string
  passphrase?: string
  password?: string
  jumpHostId?: string | null
  description?: string
}

export interface SshCredentialUpdateParams {
  id: string
  name?: string
  host?: string
  port?: number
  username?: string
  authType?: SshAuthType
  /** 留空串 `''` 表示保持已存密钥不变 */
  privateKey?: string
  /** 留空串 `''` 表示保持已存口令不变；若需清空请传 `clearPassphrase: true` */
  passphrase?: string
  clearPassphrase?: boolean
  /** 留空串 `''` 表示保持已存密码不变 */
  password?: string
  jumpHostId?: string | null
  description?: string
}

export interface SshCredentialTestParams {
  /** 编辑已有主机时传入，若表单未重新填写密钥/口令/密码则回退使用已保存的机密 */
  id?: string
  host: string
  port?: number
  username: string
  authType: SshAuthType
  privateKey?: string
  passphrase?: string
  clearPassphrase?: boolean
  password?: string
  jumpHostId?: string | null
}

export interface SshCredentialTestResult {
  success: boolean
  error?: string
  latencyMs?: number
}
