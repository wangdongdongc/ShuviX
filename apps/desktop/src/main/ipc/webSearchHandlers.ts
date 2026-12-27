import { defineHandler } from './registry'
import {
  deleteWebSearchKey,
  setWebSearchKey,
  testWebSearchProvider,
  webSearchConfig
} from '../services/webSearchApiService'
import { resetWebSearchMcp } from '../services/mcpService'

/**
 * `web_search` 内置 MCP 的搜索方式设置（设置 → MCP → web_search）。选哪种方式是普通设置项
 * （`webSearch.provider`，经 settings:set）；这里管的是密钥：只进不出，交回界面的只有「存没存」和末四位。
 */
export function registerWebSearchHandlers(): void {
  defineHandler('webSearch:config', () => webSearchConfig())
  defineHandler('webSearch:setKey', async (_ctx, params: { provider: string; apiKey: string }) => {
    const config = setWebSearchKey(params?.provider, params?.apiKey)
    await resetWebSearchMcp()
    return config
  })
  defineHandler('webSearch:deleteKey', async (_ctx, provider: string) => {
    const config = deleteWebSearchKey(provider)
    await resetWebSearchMcp()
    return config
  })
  /** 用存着的密钥真的搜一次（花一次额度） */
  defineHandler('webSearch:test', (_ctx, provider: string) => testWebSearchProvider(provider))
}
