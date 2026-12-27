/**
 * `webSearchProviders` 契约单测（WS-CP-01）：
 *   - Tavily / Exa 官方远程 MCP 端点地址与认证头完全隔离、无交叉头。
 */
import { describe, expect, it } from 'vitest'
import { WEB_SEARCH_API_PROVIDERS, webSearchMcpAuthHeaders } from './webSearchProviders'

describe('webSearchProviders — MCP 端点与认证头（WS-CP-01）', () => {
  it('WS-CP-01 Tavily 与 Exa 的 mcpUrl 及认证头格式正确且无交叉头', () => {
    expect(WEB_SEARCH_API_PROVIDERS.tavily.mcpUrl).toBe('https://mcp.tavily.com/mcp/')
    expect(WEB_SEARCH_API_PROVIDERS.exa.mcpUrl).toBe('https://mcp.exa.ai/mcp')

    const tavilyHeaders = webSearchMcpAuthHeaders('tavily', 'tvly-secret-key')
    expect(tavilyHeaders).toStrictEqual({ Authorization: 'Bearer tvly-secret-key' })
    expect('x-api-key' in tavilyHeaders).toBe(false)

    const exaHeaders = webSearchMcpAuthHeaders('exa', 'exa-secret-key')
    expect(exaHeaders).toStrictEqual({ 'x-api-key': 'exa-secret-key' })
    expect('Authorization' in exaHeaders).toBe(false)
  })
})
