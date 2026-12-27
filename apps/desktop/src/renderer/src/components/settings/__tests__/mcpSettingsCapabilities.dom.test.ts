// @vitest-environment jsdom
/**
 * 宿主能力矩阵对 MCP 设置页（SettingsPanel / McpSettings）的 UI 透传单测（TC-UI-01 .. TC-UI-03）。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, createElement, isValidElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import {
  DEFAULT_HOST_CAPABILITIES,
  IOS_HOST_CAPABILITIES,
  type HostCapabilities
} from '@shuvix/chat-protocol/hostCapabilities'

type Props = Record<string, unknown>

interface TabProps {
  id: string
  label: string
  group?: string
  value?: React.ReactNode
}

interface McpPanelProps {
  api?: unknown
  caps?: { allowStdio?: boolean }
  renderServerExtra?: (
    server: Record<string, unknown>,
    helpers: { refresh: (probe?: boolean) => Promise<void> }
  ) => React.ReactNode
}

const rec = vi.hoisted(() => ({
  container: [] as Array<{ tabs: TabProps[]; activeTab: string }>,
  mcpPanel: [] as McpPanelProps[],
  setTab: null as unknown as Mock<(tab: string) => void>
}))

vi.mock('@shuvix/app-shell', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/app-shell')>()
  const { createElement: h } = await import('react')
  return {
    ...actual,
    SettingsContainer: (props: Props) => {
      rec.container.push(props as { tabs: TabProps[]; activeTab: string })
      return h('div', { 'data-stub-settings-container': '' })
    },
    McpClientPanel: (props: Props) => {
      rec.mcpPanel.push(props as McpPanelProps)
      return h('div', { 'data-stub-mcp-panel': '' })
    }
  }
})

vi.mock('../../../stores/settingsStore', async () => {
  const { create } = await import('zustand')
  const { vi: v } = await import('vitest')
  interface State {
    activeSettingsTab: string
    setActiveSettingsTab: (tab: string) => void
  }
  const useSettingsStore = create<State>((set) => {
    rec.setTab = v.fn((tab: string) => set({ activeSettingsTab: tab }))
    return { activeSettingsTab: 'general', setActiveSettingsTab: rec.setTab }
  })
  return { useSettingsStore }
})

vi.mock('../GeneralSettings', () => ({ GeneralSettings: () => null }))
vi.mock('../ArchivedSettings', () => ({ ArchivedSettings: () => null }))
vi.mock('../ProviderSettings', () => ({ ProviderSettings: () => null }))
vi.mock('../MonitorSettings', () => ({
  MonitorSettings: () => null,
  MONITOR_SUB_TABS: new Set(['agents', 'httpLogs', 'classifierLogs', 'appLog'])
}))
vi.mock('../AboutSettings', () => ({ AboutSettings: () => null }))
vi.mock('../NetworkAccessSettings', () => ({ NetworkAccessSettings: () => null }))
vi.mock('../ToolSettings', () => ({ ToolSettings: () => null }))
vi.mock('../TelegramBotsSettings', () => ({ TelegramBotsSettings: () => null }))
vi.mock('../RuntimeEnvSettings', () => ({ RuntimeEnvSettings: () => null }))
vi.mock('../VoiceSettings', () => ({ VoiceSettings: () => null }))
vi.mock('../TriggerSettings', () => ({ TriggerSettings: () => null }))
vi.mock('../RemoteResourcesSettings', () => ({
  RemoteResourcesSettings: () => null,
  REMOTE_RESOURCES_SUB_TABS: new Set(['database', 'credentials'])
}))
vi.mock('../BrowserSettingsLink', () => ({ BrowserSettingsLink: () => null }))
vi.mock('../ChromeExtensionSettings', () => ({ ChromeExtensionSettings: () => null }))

import { SettingsPanel, type SettingsPanelProps } from '../SettingsPanel'
import { McpSettings } from '../McpSettings'
import { WebSearchSettings, type WebSearchSettingsProps } from '../WebSearchSettings'
import { useSettingsStore } from '../../../stores/settingsStore'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const Panel = SettingsPanel as (props: SettingsPanelProps) => React.JSX.Element

let container: HTMLDivElement
let root: Root

const mcpListMock = vi.fn<() => Promise<Array<{ id: string; name: string; isEnabled: number }>>>()

function setHostApi(capabilities?: Partial<HostCapabilities>): void {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      app: { capabilities, platform: 'darwin' },
      mcp: { list: mcpListMock },
      provider: { listEnabled: vi.fn(async () => []) },
      network: { status: vi.fn(async () => ({ enabled: false })) },
      browserView: { listTabs: vi.fn(async () => []) }
    }
  })
}

async function renderEl(element: React.ReactElement): Promise<void> {
  await act(async () => {
    root.render(element)
  })
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: 'en',
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false }
  })
})

beforeEach(() => {
  rec.container = []
  rec.mcpPanel = []
  rec.setTab.mockClear()
  useSettingsStore.setState({ activeSettingsTab: 'general' })
  window.location.hash = ''
  mcpListMock.mockReset().mockResolvedValue([])
  setHostApi(DEFAULT_HOST_CAPABILITIES)

  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  window.location.hash = ''
})

describe('SettingsPanel & McpSettings host capability wiring (TC-UI-01 .. TC-UI-03)', () => {
  it('TC-UI-01: renders MCP tab under IOS_HOST_CAPABILITIES (mcpExternal: true) and hides it when mcpExternal: false', async () => {
    setHostApi(IOS_HOST_CAPABILITIES)
    await renderEl(createElement(Panel, { key: 'ios' }))
    const iosTabs = rec.container.at(-1)!.tabs
    const mcpTab = iosTabs.find((t) => t.id === 'mcp')
    expect(mcpTab).toBeDefined()
    expect(mcpTab?.group).toBe('capabilities')

    setHostApi({ ...DEFAULT_HOST_CAPABILITIES, mcpExternal: false })
    await renderEl(createElement(Panel, { key: 'no-mcp' }))
    const hiddenTabs = rec.container.at(-1)!.tabs
    expect(hiddenTabs.some((t) => t.id === 'mcp')).toBe(false)
  })

  it('TC-UI-02: in stacked mode, fetches mcp.list() and shows enabled count when mcpExternal: true; skips fetch when mcpExternal: false', async () => {
    mcpListMock.mockResolvedValueOnce([
      { id: 'mcp-1', name: 'docs', isEnabled: 1 },
      { id: 'mcp-2', name: 'search', isEnabled: 0 },
      { id: 'mcp-3', name: 'analytics', isEnabled: 1 }
    ])
    setHostApi(IOS_HOST_CAPABILITIES)
    await renderEl(createElement(Panel, { key: 'stacked-on', stacked: true }))
    await flush()

    expect(mcpListMock).toHaveBeenCalledTimes(1)
    const mcpTab = rec.container.at(-1)!.tabs.find((t) => t.id === 'mcp')
    expect(mcpTab?.value).toBe(2)

    mcpListMock.mockClear()
    setHostApi({ ...IOS_HOST_CAPABILITIES, mcpExternal: false })
    await renderEl(createElement(Panel, { key: 'stacked-off', stacked: true }))
    await flush()

    expect(mcpListMock).not.toHaveBeenCalled()
    expect(rec.container.at(-1)!.tabs.some((t) => t.id === 'mcp')).toBe(false)
  })

  it('TC-UI-03: McpSettings forwards caps.allowStdio based on window.api.app.capabilities.mcpStdio', async () => {
    // Desktop capability (mcpStdio: true)
    setHostApi(DEFAULT_HOST_CAPABILITIES)
    await renderEl(createElement(McpSettings, { key: 'desktop' }))
    expect(rec.mcpPanel.at(-1)?.caps).toEqual({ allowStdio: true })

    // Missing capabilities defaults to allowStdio: true
    setHostApi(undefined)
    await renderEl(createElement(McpSettings, { key: 'default' }))
    expect(rec.mcpPanel.at(-1)?.caps).toEqual({ allowStdio: true })

    // iOS capability (mcpStdio: true via shuvix-execd)
    setHostApi(IOS_HOST_CAPABILITIES)
    await renderEl(createElement(McpSettings, { key: 'ios' }))
    expect(rec.mcpPanel.at(-1)?.caps).toEqual({ allowStdio: true })

    // Explicit mcpStdio: false still disables stdio in McpClientPanel
    setHostApi({ ...DEFAULT_HOST_CAPABILITIES, mcpStdio: false })
    await renderEl(createElement(McpSettings, { key: 'no-stdio' }))
    expect(rec.mcpPanel.at(-1)?.caps).toEqual({ allowStdio: false })
  })

  it('WS-DOM-06 McpSettings 展开内置 web_search 渲染 <WebSearchSettings /> 并透传刷新回调；自定义同名非内置行不渲染', async () => {
    setHostApi(DEFAULT_HOST_CAPABILITIES)
    await renderEl(createElement(McpSettings, { key: 'ws-extra' }))

    const renderExtra = rec.mcpPanel.at(-1)?.renderServerExtra
    expect(renderExtra).toBeTypeOf('function')

    const refresh = vi.fn(async () => undefined)
    const builtinNode = renderExtra!(
      { id: 'builtin-mcp-web-search', name: 'web_search', type: 'inproc', isBuiltin: 1 },
      { refresh }
    )
    expect(isValidElement(builtinNode)).toBe(true)
    const el = builtinNode as ReactElement<WebSearchSettingsProps>
    expect(el.type).toBe(WebSearchSettings)
    expect(el.props.onConfigChanged).toBeTypeOf('function')

    el.props.onConfigChanged!(true)
    expect(refresh).toHaveBeenCalledWith(true)
    el.props.onConfigChanged!(false)
    expect(refresh).toHaveBeenCalledWith(false)

    // 自定义同名非内置行（isBuiltin: 0）不渲染 WebSearchSettings
    const customNode = renderExtra!(
      { id: 'mcp-custom-ws', name: 'web_search', type: 'http', isBuiltin: 0 },
      { refresh }
    )
    expect(customNode).toBeNull()
  })
})
