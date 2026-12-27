/**
 * 远程凭据、商业搜索 API、Telegram Bot 登记与诊断日志处理器。
 */
import {
  fetchTelegramBotIdentity,
  validateTelegramBotToken,
  WEB_SEARCH_MCP_SERVER_NAME
} from '@shuvix/agent-runtime'
import { testHttpCredentialConnection, type HttpCredentialUpdateInput } from '@shuvix/app-storage'
import type {
  HttpCredentialAddParams,
  HttpCredentialTestParams,
  HttpCredentialUpdateParams
} from '@shuvix/chat-protocol/types/httpCredential'
import { iosUnkernelExecDriver } from '../../../runtime/iosUnkernelExecDriver'
import type { MobileHostContext } from '../hostContext'
import { translateIosKey, type TypedIosHandlers } from '../types'

type CredentialHandlers = Pick<
  TypedIosHandlers,
  | 'dbCredential'
  | 'httpCredential'
  | 'sshCredential'
  | 'telegram'
  | 'webSearch'
  | 'httpLog'
  | 'classifierLog'
  | 'trigger'
>

export function createCredentialHandlers(ctx: MobileHostContext): CredentialHandlers {
  return {
    dbCredential: {
      list: async () =>
        (await ctx.auxiliaryStores.dbCredentials.findAllSafe()).map((row) => ({
          ...row,
          dbType: row.dbType as
            | 'mysql'
            | 'postgresql'
            | 'sqlite'
            | 'duckdb'
            | 'clickhouse'
            | 'mongodb'
            | 'snowflake'
            | 'bigquery',
          authType: row.authType as 'password' | 'token' | 'key_json' | 'integrated',
          token: '',
          connStr: ''
        })),
      add: async (params) => {
        const id = crypto.randomUUID()
        await ctx.auxiliaryStores.dbCredentials.insert(id, params)
        return { id }
      },
      update: async (params) => {
        const { id, ...fields } = params
        if (fields.password === '') delete fields.password
        await ctx.auxiliaryStores.dbCredentials.update(id, fields)
        return { success: true }
      },
      delete: async (id) => {
        await ctx.auxiliaryStores.dbCredentials.deleteById(id)
        return { success: true }
      },
      testConnection: async () => ({
        success: false,
        error: translateIosKey(ctx.getLanguage(), 'settings.dbTestUnsupportedIos')
      })
    },

    httpCredential: {
      list: async () => ctx.auxiliaryStores.httpCredentials.findAllSafe(),
      add: async (params: HttpCredentialAddParams) => {
        const id = globalThis.crypto?.randomUUID
          ? globalThis.crypto.randomUUID()
          : `hc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
        await ctx.auxiliaryStores.httpCredentials.insert(id, params)
        return { id }
      },
      update: async (params: HttpCredentialUpdateParams) => {
        const { id, secret, ...rest } = params
        const fields: HttpCredentialUpdateInput = { ...rest }
        if (secret) fields.secret = secret
        await ctx.auxiliaryStores.httpCredentials.update(id, fields)
        return { success: true }
      },
      delete: async (id) => {
        await ctx.auxiliaryStores.httpCredentials.deleteById(id)
        return { success: true }
      },
      testConnection: (params: HttpCredentialTestParams) =>
        testHttpCredentialConnection(
          params,
          { findById: (id) => ctx.auxiliaryStores.httpCredentials.findById(id) },
          async ({ url, method, headers, timeoutMs }) => {
            const client = ctx.platform.isNativePlatform()
              ? await ctx.getHostExecClient()
              : await iosUnkernelExecDriver.ensureClient()
            const r = await client.netHttp({ url, method, headers, timeout_ms: timeoutMs })
            return { status: r.status, statusText: r.statusText }
          }
        )
    },

    sshCredential: {
      list: async () => ctx.auxiliaryStores.sshCredentials.findAllSafe(),
      add: async (params) => {
        const id = crypto.randomUUID()
        await ctx.auxiliaryStores.sshCredentials.insert(id, params)
        return { id }
      },
      update: async (params) => {
        const { id, clearPassphrase, ...fields } = params
        if (fields.privateKey === '') delete fields.privateKey
        if (fields.password === '') delete fields.password
        if (clearPassphrase) {
          fields.passphrase = ''
        } else if (fields.passphrase === '') {
          delete fields.passphrase
        }
        await ctx.auxiliaryStores.sshCredentials.update(id, fields)
        return { success: true }
      },
      delete: async (id) => {
        await ctx.auxiliaryStores.sshCredentials.deleteById(id)
        return { success: true }
      },
      testConnection: (params) =>
        ctx.platform.testSshConnection(
          params,
          ctx.auxiliaryStores.sshCredentials,
          ctx.getLanguage()
        )
    },

    telegram: {
      listBots: async () => {
        const rows = await ctx.auxiliaryStores.telegramBots.findAll()
        return rows.map((row) => {
          let allowedUsers: number[] = []
          try {
            const parsed: unknown = JSON.parse(row.allowedUsers)
            if (Array.isArray(parsed)) allowedUsers = parsed as number[]
          } catch {
            /* ignore invalid json */
          }
          return {
            id: row.id,
            name: row.name,
            username: row.username,
            allowedUsers,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt
          }
        })
      },
      addBot: async (params) => {
        const me = await fetchTelegramBotIdentity(params.token)
        const saved = await ctx.auxiliaryStores.telegramBots.insert({
          id: String(me.id),
          name: me.first_name,
          token: params.token,
          username: me.username ?? ''
        })
        return {
          id: saved.id,
          name: saved.name,
          username: saved.username,
          allowedUsers: [] as number[],
          createdAt: saved.createdAt,
          updatedAt: saved.updatedAt
        }
      },
      updateBot: async (params) => {
        const nextToken = typeof params.token === 'string' ? params.token.trim() : ''
        let nextUsername: string | undefined
        if (nextToken) {
          const me = await fetchTelegramBotIdentity(nextToken)
          nextUsername = me.username ?? ''
        }
        await ctx.auxiliaryStores.telegramBots.update(params.id, {
          ...(params.name !== undefined ? { name: params.name } : {}),
          ...(nextToken ? { token: nextToken, username: nextUsername } : {}),
          ...(params.allowedUsers !== undefined
            ? { allowedUsers: JSON.stringify(params.allowedUsers) }
            : {})
        })
        return { success: true }
      },
      deleteBot: async (id) => {
        await ctx.auxiliaryStores.telegramBots.deleteById(id)
        return { success: true }
      },
      validateToken: (token) => validateTelegramBotToken(token)
    },

    webSearch: {
      config: () => ctx.webSearch.config(),
      setKey: async (params) => {
        const config = await ctx.webSearch.setKey(params?.provider, params?.apiKey)
        await ctx.mcpRuntime.resetBuiltin(WEB_SEARCH_MCP_SERVER_NAME)
        return config
      },
      deleteKey: async (provider) => {
        const config = await ctx.webSearch.deleteKey(provider)
        await ctx.mcpRuntime.resetBuiltin(WEB_SEARCH_MCP_SERVER_NAME)
        return config
      },
      test: (provider) => ctx.webSearch.testProvider(provider)
    },

    httpLog: {
      list: (params) => ctx.auxiliaryStores.httpLogs.list(params),
      get: (id) => ctx.auxiliaryStores.httpLogs.getById(id),
      clear: async () => {
        await ctx.auxiliaryStores.httpLogs.clear()
        return { success: true }
      }
    },

    classifierLog: {
      list: (params) => ctx.auxiliaryStores.classifierLogs.list(params),
      get: (id) => ctx.auxiliaryStores.classifierLogs.getById(id),
      scenes: () => ctx.auxiliaryStores.classifierLogs.scenes(),
      clear: async () => {
        await ctx.auxiliaryStores.classifierLogs.clear()
        return { success: true }
      }
    },

    trigger: {
      logs: (limit) => ctx.triggerLogs.list(typeof limit === 'number' && limit > 0 ? limit : 100),
      clearLogs: async () => {
        await ctx.triggerLogs.clear()
        return { success: true }
      },
      status: () => []
    }
  }
}
