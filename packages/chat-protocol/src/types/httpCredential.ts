/**
 * 共享 HTTP 凭据契约（设置 → 远程资源 → 凭据 UI / Desktop IPC / iOS 桥接共用）。
 *
 * 机密字段 `secret` 只加密落库，绝不通过 `list` 返回前端；编辑态留空串 `''` 表示保持不变。
 */

export type HttpCredentialKind = 'bearer' | 'basic' | 'header'

export interface HttpCredentialSafe {
  id: string
  name: string
  kind: HttpCredentialKind
  host: string
  pathPrefix: string
  username: string
  headerName: string
  hasSecret: boolean
  httpsOnly: boolean
  enabled: boolean
  description: string
  createdAt: number
  updatedAt: number
}

export interface HttpCredentialAddParams {
  name: string
  kind: HttpCredentialKind
  host: string
  pathPrefix?: string
  username?: string
  headerName?: string
  secret: string
  httpsOnly?: boolean
  enabled?: boolean
  description?: string
}

export interface HttpCredentialUpdateParams {
  id: string
  name?: string
  kind?: HttpCredentialKind
  host?: string
  pathPrefix?: string
  username?: string
  headerName?: string
  /** 留空串 `''` 表示保持已存密钥不变 */
  secret?: string
  httpsOnly?: boolean
  enabled?: boolean
  description?: string
}

export interface HttpCredentialTestParams {
  /** 编辑已有凭据时传入；若表单未重新填写 secret 则后端回退使用已保存的密钥 */
  id?: string
  scheme?: 'http' | 'https'
  kind: HttpCredentialKind
  host: string
  pathPrefix?: string
  username?: string
  headerName?: string
  secret?: string
  httpsOnly?: boolean
  /** 可选测试仓库路径（如 `owner/repo.git`）；不提供则请求主机根路径测试连通与认证 */
  testRepoPath?: string
}

export interface HttpCredentialTestResult {
  /** 鉴权与目标均通过（HTTP 200） */
  success: boolean
  /** 请求已到达对端但非 200（如 404 仓库路径未命中） */
  reachable?: boolean
  status?: number
  latencyMs?: number
  error?: string
}
