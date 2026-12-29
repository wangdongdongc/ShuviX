import type {
  HttpCredentialAddParams,
  HttpCredentialTestParams,
  HttpCredentialUpdateParams
} from '@shuvix/chat-protocol/types/httpCredential'
import {
  testHttpCredentialConnection,
  type HttpCredentialInsertInput,
  type HttpCredentialUpdateInput
} from '@shuvix/app-storage'
import { defineHandler } from './registry'
import { httpCredentialDao } from '../dao/httpCredentialDao'
import { getDefaultExecClient } from '../utils/execd/defaultExecClient'

/**
 * HTTP 凭据管理 IPC（仅供设置页 UI 调用；不给任何 agent 工具暴露）。
 * 与 iOS 共用 `@shuvix/app-storage` 的加密表与测试/匹配业务规则。
 */
export function registerHttpCredentialHandlers(): void {
  defineHandler('httpCredential:list', () => httpCredentialDao.findAllSafe())

  defineHandler('httpCredential:add', (_ctx, params: HttpCredentialAddParams) => {
    const id = httpCredentialDao.insert(params as HttpCredentialInsertInput)
    return { id }
  })

  defineHandler('httpCredential:update', (_ctx, params: HttpCredentialUpdateParams) => {
    const { id, secret, ...rest } = params
    const fields: HttpCredentialUpdateInput = { ...rest }
    if (secret) fields.secret = secret
    httpCredentialDao.update(id, fields)
    return { success: true }
  })

  defineHandler('httpCredential:delete', (_ctx, id: string) => {
    httpCredentialDao.deleteById(id)
    return { success: true }
  })

  defineHandler('httpCredential:testConnection', async (_ctx, params: HttpCredentialTestParams) => {
    return testHttpCredentialConnection(
      params,
      { findById: (id) => httpCredentialDao.findById(id) },
      async ({ url, method, headers, timeoutMs }) => {
        const client = await getDefaultExecClient()
        const r = await client.netHttp({
          url,
          method,
          headers,
          timeout_ms: timeoutMs
        })
        return { status: r.status, statusText: r.statusText }
      }
    )
  })
}
