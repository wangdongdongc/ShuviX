/**
 * 宿主项目目录选择模式：
 * - `'arbitrary'`（默认）：允许在宿主机文件系统上任意浏览与选择目录（桌面 Electron、连接桌面宿主的远程 Web）；
 * - `'fixed-root'`：限定在宿主预置的固定项目根目录下选择直接子文件夹或新建文件夹（iOS、Android 等移动端/沙盒端）。
 *
 * 后续扩展其他非桌面端（如 Android、平板原生壳等）时，只需在对应宿主的 `HostCapabilities` 中声明
 * `projectDirectoryMode: 'fixed-root'` 并让 `fs:listDirectories` / `fs:createDirectory` 以固定项目根为边界，
 * 即可自动复用同一套固定位置目录选择与新建文件夹体验。
 */
export type ProjectDirectoryMode = 'arbitrary' | 'fixed-root'

/**
 * 宿主能力矩阵（HostCapabilities）：声明当前宿主（Desktop / Remote Web / iOS / 未来 Android 等）实际支持哪些可选能力域。
 *
 * - 桌面端与远程 Web 默认全部开启（`DEFAULT_HOST_CAPABILITIES`）；
 * - 移动端（如 iOS 原生壳）显式关闭不支持的桌面专属能力，UI 据此隐藏空壳入口，
 *   不再用 `() => []` 假装支持而给用户展示空白设置页。
 */
export interface HostCapabilities {
  /** 外部 MCP 服务器（http / stdio） */
  mcpExternal: boolean
  /** 本地子进程型 MCP 服务器（stdio；移动端沙盒不可用） */
  mcpStdio: boolean
  /** 局域网远程访问服务 */
  networkServer: boolean
  /** 本地语音（Qwen3 Python TTS） */
  localVoice: boolean
  /** 定时触发器 */
  triggers: boolean
  /** Telegram Bot 令牌注册表 */
  telegramBots: boolean
  /** 桌面内置浏览器视图与标签管理 */
  browserView: boolean
  /** Chrome MV3 侧边栏扩展桥 */
  chromeExtension: boolean
  /** 数据库连接凭证（远程资源） */
  dbCredentials: boolean
  /** SSH 主机连接凭证（远程资源） */
  sshCredentials: boolean
  /** HTTP / Git 认证凭据（远程资源 → 凭据） */
  httpCredentials?: boolean
  /** 网页搜索 API / 浏览器引擎配置 */
  webSearchConfig: boolean
  /** 自动检查更新 */
  autoUpdate: boolean
  /** 小组件应用 */
  widgets: boolean
  /** 项目级扩展能力勾选（MCP / 小组件） */
  projectExtensions: boolean
  /** 项目级知识库默认勾选 */
  projectKnowledgeBases: boolean
  /** 系统任务通知（非 Electron 宿主默认不展示；iOS 原生壳显式开启） */
  taskNotifications?: boolean
  /** 项目目录选择模式：`'fixed-root'` = 仅在固定项目根目录下选择/新建子文件夹；缺省 `'arbitrary'` = 任意目录 */
  projectDirectoryMode?: ProjectDirectoryMode
}

export const DEFAULT_HOST_CAPABILITIES: Readonly<HostCapabilities> = {
  mcpExternal: true,
  mcpStdio: true,
  networkServer: true,
  localVoice: true,
  triggers: true,
  telegramBots: true,
  browserView: true,
  chromeExtension: true,
  dbCredentials: true,
  sshCredentials: true,
  httpCredentials: true,
  webSearchConfig: true,
  autoUpdate: true,
  widgets: true,
  projectExtensions: true,
  projectKnowledgeBases: true,
  projectDirectoryMode: 'arbitrary'
}

export const IOS_HOST_CAPABILITIES: Readonly<HostCapabilities> = {
  mcpExternal: true,
  mcpStdio: true,
  networkServer: false,
  localVoice: false,
  triggers: false,
  telegramBots: false,
  browserView: false,
  chromeExtension: false,
  dbCredentials: true,
  sshCredentials: true,
  httpCredentials: true,
  webSearchConfig: false,
  autoUpdate: false,
  widgets: false,
  projectExtensions: true,
  projectKnowledgeBases: false,
  taskNotifications: true,
  projectDirectoryMode: 'fixed-root'
}

export function getHostCapabilities(partial?: Partial<HostCapabilities>): HostCapabilities {
  return partial ? { ...DEFAULT_HOST_CAPABILITIES, ...partial } : { ...DEFAULT_HOST_CAPABILITIES }
}
