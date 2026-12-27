/**
 * 内置能力服务器 `web_search` 的桌面接线 —— server 本体在 `@shuvix/agent-runtime`，
 * 这里注入桌面特有的四样东西：
 * - 当前搜索引擎设置（`settingsDao`）与加密密钥库（`webSearchKeyDao`）
 * - 内置浏览器搜索执行器（`services/browser/webSearch.ts`）
 * - URL 安全门（`getDesktopSecurityContext().enforceUrl`）
 * - 隔离 cookie 的网络会话 fetch（由上层 `mcpService` 注入 `readUrlSession().fetch`）
 */
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  createSharedWebSearchMcpServer,
  urlObjectOf,
  WEB_SEARCH_MCP_SERVER_NAME,
  type BuiltinMcpFactory
} from '@shuvix/agent-runtime'
import { SEARCH_ENGINES, searchUrl } from '../../../shared/browserSearchEngines'
import {
  WEB_SEARCH_PROVIDER_SETTING,
  webSearchProviderOf
} from '../../../shared/webSearchProviders'
import { settingsDao } from '../../dao/settingsDao'
import { webSearchKeyDao } from '../../dao/webSearchKeyDao'
import { t } from '../../i18n'
import { createLogger } from '../../logger'
import { configuredSearchEngine, runWebSearch } from '../browser'
import { getDesktopSecurityContext, TOOL_ABORTED } from '../toolContext'
import type { DesktopBuiltinMcpScope } from './types'

const log = createLogger('mcp:web_search')

export { WEB_SEARCH_MCP_SERVER_NAME }

export function createDesktopWebSearchMcpServerFactory(): BuiltinMcpFactory<DesktopBuiltinMcpScope> {
  return async (scope: DesktopBuiltinMcpScope, transport: Transport) => {
    const isProbe = scope.sessionId === '__probe__'
    await createSharedWebSearchMcpServer(
      {
        getProvider: () => webSearchProviderOf(settingsDao.findByKey(WEB_SEARCH_PROVIDER_SETTING)),
        getApiKey: (provider) => webSearchKeyDao.find(provider),
        browserSearch: ({ query, limit, signal }) =>
          runWebSearch({
            query,
            engine: configuredSearchEngine(),
            limit,
            sessionId: scope.sessionId,
            ...(signal ? { signal } : {})
          }),
        browserSearchTarget: (query) => {
          const engine = configuredSearchEngine()
          return { url: searchUrl(query, engine), engineName: SEARCH_ENGINES[engine].name }
        },
        enforceUrl: isProbe
          ? undefined
          : async (url, ctx) => {
              await getDesktopSecurityContext({
                sessionId: scope.sessionId,
                requestUserInput: scope.requestUserInput,
                agentOf: scope.agentOf
              }).enforceUrl(urlObjectOf(url, 'app'), {
                toolCallId: ctx.toolCallId,
                ...ctx.owner,
                toolName: ctx.toolName,
                description: ctx.description,
                abortError: TOOL_ABORTED,
                missingChannel: 'deny'
              })
            },
        describeSearch: (engine, query) => t('tool.webSearchAskDescription', { engine, query }),
        fetch: scope.webSearchFetch,
        onLog: (level, message) => {
          if (level === 'warn') log.warn(message)
          else log.info(message)
        }
      },
      transport
    )
  }
}
