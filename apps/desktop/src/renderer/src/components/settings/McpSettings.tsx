/**
 * MCP 设置页（桌面与 iOS 共用）—— 客户端配置（复用共享 McpClientPanel，绑 window.api.mcp）。
 * 是否允许本地 `stdio` 子进程由宿主能力 `mcpStdio` 决定（桌面 true，iOS false 仅远程 HTTP/SSE）。
 *
 * 内置能力服务器那几行的展开区挂着它们自己的设置：`browser` —— 一个入口，浏览器自己的设置（搜索引擎、
 * 网站数据、证书）住在浏览器窗口的设置页里（2026-10-16 搬过去）；`chrome` —— Chrome 扩展的连接状态
 * 与安装；`web_search` —— 搜索方式与第三方 MCP 密钥（内置浏览器 / Tavily / Exa）。
 * 数据库连接已迁至「设置 → 远程资源 → 数据库」。
 */
import { McpClientPanel } from '@shuvix/app-shell'
import { getHostCapabilities } from '@shuvix/chat-protocol/hostCapabilities'
import { BrowserSettingsLink } from './BrowserSettingsLink'
import { ChromeExtensionSettings } from './ChromeExtensionSettings'
import { WebSearchSettings } from './WebSearchSettings'

export function McpSettings(): React.JSX.Element {
  const caps = getHostCapabilities(window.api.app?.capabilities)
  return (
    <McpClientPanel
      api={window.api.mcp}
      caps={{ allowStdio: caps.mcpStdio }}
      renderServerExtra={(server, helpers) => {
        if (server.isBuiltin !== 1) return null
        if (server.name === 'browser') return <BrowserSettingsLink />
        if (server.name === 'chrome') return <ChromeExtensionSettings />
        if (server.name === 'web_search') {
          return <WebSearchSettings onConfigChanged={(probe) => void helpers.refresh(probe)} />
        }
        return null
      }}
    />
  )
}
