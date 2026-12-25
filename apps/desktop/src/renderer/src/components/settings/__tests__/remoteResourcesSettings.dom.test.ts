// @vitest-environment jsdom
/**
 * 远程资源设置页、SSH 托管主机管理、MCP 内置行与三语 i18n 单测（UI-01 .. UI-09, I18N-01）。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import {
  DEFAULT_HOST_CAPABILITIES,
  IOS_HOST_CAPABILITIES,
  type HostCapabilities
} from '@shuvix/chat-protocol/hostCapabilities'
import type {
  SshCredentialSafe,
  SshCredentialTestParams,
  SshCredentialTestResult
} from '@shuvix/chat-protocol/types/sshCredential'

type Props = Record<string, unknown>
interface TabProps {
  id: string
  label: string
  group?: string
  content?: React.ReactElement<{ subTab?: string; onSubTabChange?: (sub: string) => void }>
}

interface McpPanelProps {
  renderServerExtra?: (server: { name: string; isBuiltin: number }) => React.ReactNode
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
    },
    PanelTabBar: ({
      tabs,
      activeKey,
      onSelect
    }: {
      tabs: Array<{ key: string; label: string }>
      activeKey: string
      onSelect: (key: string) => void
    }) =>
      h(
        'div',
        { 'data-stub-panel-tab-bar': activeKey },
        tabs.map((tab) =>
          h(
            'button',
            {
              key: tab.key,
              type: 'button',
              'data-tab-key': tab.key,
              'aria-selected': tab.key === activeKey,
              onClick: () => onSelect(tab.key)
            },
            tab.label
          )
        )
      )
  }
})

vi.mock('@shuvix/chat-ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/chat-ui')>()
  return {
    ...actual,
    useDialogClose: (onClose: () => void) => ({ closing: false, handleClose: onClose })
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
vi.mock('../BrowserSettingsLink', async () => {
  const { createElement: h } = await import('react')
  return { BrowserSettingsLink: () => h('div', { 'data-stub-browser-link': '' }) }
})
vi.mock('../ChromeExtensionSettings', async () => {
  const { createElement: h } = await import('react')
  return { ChromeExtensionSettings: () => h('div', { 'data-stub-chrome-ext': '' }) }
})
vi.mock('../DatabaseConnectionsSettings', async () => {
  const { createElement: h } = await import('react')
  return { DatabaseConnectionsSettings: () => h('div', { 'data-stub-db-connections': '' }) }
})

import { SettingsPanel, type SettingsPanelProps } from '../SettingsPanel'
import { McpSettings } from '../McpSettings'
import { RemoteResourcesSettings, type RemoteResourcesSubTab } from '../RemoteResourcesSettings'
import { SshConnectionsSettings } from '../SshConnectionsSettings'
import { SshCredentialDialog, type SshCredentialDialogSaveData } from '../SshCredentialDialog'
import { useSettingsStore } from '../../../stores/settingsStore'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const Panel = SettingsPanel as (props: SettingsPanelProps) => React.JSX.Element

let container: HTMLDivElement
let root: Root

const sshApiMocks = {
  list: vi.fn<() => Promise<SshCredentialSafe[]>>(),
  add: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  testConnection: vi.fn<(params: SshCredentialTestParams) => Promise<SshCredentialTestResult>>()
}

const httpApiMocks = {
  list: vi.fn<() => Promise<unknown[]>>(async () => []),
  add: vi.fn(),
  update: vi.fn(async () => ({ success: true })),
  delete: vi.fn(async () => ({ success: true })),
  testConnection: vi.fn()
}

function setHostCapabilities(capabilities?: Partial<HostCapabilities>): void {
  Object.defineProperty(window, 'api', {
    configurable: true,
    writable: true,
    value: {
      app: { capabilities },
      mcp: {},
      provider: { list: vi.fn(async () => []) },
      network: { getStatus: vi.fn(async () => ({ running: false })) },
      browserView: { listTabs: vi.fn(async () => []) },
      sshCredential: sshApiMocks,
      httpCredential: httpApiMocks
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

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

function makeHost(
  overrides: Partial<SshCredentialSafe> & { id: string; name: string }
): SshCredentialSafe {
  return {
    host: '10.0.0.10',
    port: 22,
    username: 'ops',
    authType: 'key',
    hasPrivateKey: true,
    hasPassphrase: false,
    hasPassword: false,
    jumpHostId: null,
    description: '',
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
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

  sshApiMocks.list.mockReset().mockResolvedValue([])
  sshApiMocks.add.mockReset().mockResolvedValue({ id: 'new-id' })
  sshApiMocks.update.mockReset().mockResolvedValue({ success: true })
  sshApiMocks.delete.mockReset().mockResolvedValue({ success: true })
  sshApiMocks.testConnection.mockReset().mockResolvedValue({ success: true, latencyMs: 18 })

  setHostCapabilities(DEFAULT_HOST_CAPABILITIES)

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

describe('SettingsPanel & McpSettings (UI-01 .. UI-03)', () => {
  it('UI-01: remoteResources belongs to capabilities, network is separate, visible on iOS, hidden when both creds disabled', async () => {
    await renderEl(createElement(Panel, {}))
    const desktopTabs = rec.container.at(-1)!.tabs
    const remoteTab = desktopTabs.find((t) => t.id === 'remoteResources')
    const networkTab = desktopTabs.find((t) => t.id === 'network')
    expect(remoteTab?.group).toBe('capabilities')
    expect(networkTab?.group).toBe('capabilities')
    expect(remoteTab?.id).not.toBe(networkTab?.id)

    // iOS capabilities: remoteResources visible, network hidden
    setHostCapabilities(IOS_HOST_CAPABILITIES)
    await renderEl(createElement(Panel, { key: 'ios' }))
    const iosTabs = rec.container.at(-1)!.tabs
    expect(iosTabs.some((t) => t.id === 'remoteResources')).toBe(true)
    expect(iosTabs.some((t) => t.id === 'network')).toBe(false)

    // All remote sub-tab capabilities false (dbCredentials / sshCredentials / httpCredentials) -> hidden
    setHostCapabilities({
      ...DEFAULT_HOST_CAPABILITIES,
      dbCredentials: false,
      sshCredentials: false,
      httpCredentials: false
    })
    await renderEl(createElement(Panel, { key: 'none' }))
    const hiddenTabs = rec.container.at(-1)!.tabs
    expect(hiddenTabs.some((t) => t.id === 'remoteResources')).toBe(false)
  })

  it('UI-02: resolves hash routing for #settings/remoteResources/{database,credentials,legacy ssh,unknown}', async () => {
    const cases: Array<{ hash: string; expectedSubTab: RemoteResourcesSubTab }> = [
      { hash: '#settings/remoteResources/database', expectedSubTab: 'database' },
      { hash: '#settings/remoteResources/credentials', expectedSubTab: 'credentials' },
      { hash: '#settings/remoteResources/ssh', expectedSubTab: 'credentials' },
      { hash: '#settings/remoteResources/unknown', expectedSubTab: 'database' }
    ]

    for (const [idx, c] of cases.entries()) {
      window.location.hash = c.hash
      rec.setTab.mockClear()
      await renderEl(createElement(Panel, { key: `hash-${idx}` }))

      expect(rec.setTab).toHaveBeenCalledWith('remoteResources')
      const remoteTab = rec.container.at(-1)!.tabs.find((t) => t.id === 'remoteResources')
      expect(remoteTab?.content?.props.subTab).toBe(c.expectedSubTab)
    }
  })

  it('UI-03: McpSettings renderServerExtra returns null for builtin database while keeping browser and chrome', async () => {
    await renderEl(createElement(McpSettings))
    const renderExtra = rec.mcpPanel.at(-1)?.renderServerExtra
    expect(renderExtra).toBeDefined()

    expect(renderExtra!({ name: 'database', isBuiltin: 1 })).toBeNull()
    expect(renderExtra!({ name: 'browser', isBuiltin: 0 })).toBeNull()

    const browserNode = renderExtra!({ name: 'browser', isBuiltin: 1 })
    const chromeNode = renderExtra!({ name: 'chrome', isBuiltin: 1 })
    expect(browserNode).not.toBeNull()
    expect(chromeNode).not.toBeNull()

    await renderEl(createElement('div', null, browserNode, chromeNode))
    expect(container.querySelector('[data-stub-browser-link]')).not.toBeNull()
    expect(container.querySelector('[data-stub-chrome-ext]')).not.toBeNull()
  })
})

describe('RemoteResourcesSettings (UI-04)', () => {
  it('switches database / credentials sub-tabs (SSH merged into credentials) and prunes by HostCapabilities', async () => {
    const onChange = vi.fn<(sub: RemoteResourcesSubTab) => void>()
    const tabLabels = (): string[] =>
      Array.from(container.querySelectorAll('[data-tab-key]')).map(
        (b) => b.textContent?.trim() ?? ''
      )

    setHostCapabilities({ ...DEFAULT_HOST_CAPABILITIES })
    await renderEl(
      createElement(RemoteResourcesSettings, { subTab: 'database', onSubTabChange: onChange })
    )
    expect(container.querySelector('[data-stub-db-connections]')).not.toBeNull()
    expect(tabLabels()).toEqual([
      en.settings.remoteSubTabDatabase,
      en.settings.remoteSubTabCredentials
    ])
    expect(tabLabels()).not.toContain('SSH')

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-tab-key="credentials"]')!.click()
    })
    expect(onChange).toHaveBeenCalledWith('credentials')

    // Only dbCredentials enabled -> credentials subTab falls back to database
    setHostCapabilities({
      ...DEFAULT_HOST_CAPABILITIES,
      dbCredentials: true,
      sshCredentials: true,
      httpCredentials: false
    })
    await renderEl(
      createElement(RemoteResourcesSettings, { subTab: 'credentials', onSubTabChange: onChange })
    )
    expect(container.querySelector('[data-stub-db-connections]')).not.toBeNull()
    expect(container.querySelector('[data-credentials-settings]')).toBeNull()
    expect(tabLabels()).toEqual([en.settings.remoteSubTabDatabase])

    // Only httpCredentials enabled -> database falls back to credentials (contains SSH section when sshCredentials on)
    setHostCapabilities({
      ...DEFAULT_HOST_CAPABILITIES,
      dbCredentials: false,
      sshCredentials: true,
      httpCredentials: true
    })
    await renderEl(
      createElement(RemoteResourcesSettings, { subTab: 'database', onSubTabChange: onChange })
    )
    await flush()
    expect(container.querySelector('[data-credentials-settings]')).not.toBeNull()
    expect(container.querySelector('[data-ssh-connections-settings]')).not.toBeNull()
    expect(container.querySelector('[data-stub-db-connections]')).toBeNull()
    expect(tabLabels()).toEqual([en.settings.remoteSubTabCredentials])

    // Inside credentials tab, sshCredentials=false hides the SSH section while HTTP section remains
    setHostCapabilities({
      ...DEFAULT_HOST_CAPABILITIES,
      dbCredentials: false,
      sshCredentials: false,
      httpCredentials: true
    })
    await renderEl(
      createElement(RemoteResourcesSettings, { subTab: 'credentials', onSubTabChange: onChange })
    )
    await flush()
    expect(container.querySelector('[data-http-credentials-settings]')).not.toBeNull()
    expect(container.querySelector('[data-ssh-connections-settings]')).toBeNull()
  })
})

describe('SshConnectionsSettings (UI-05 & UI-06)', () => {
  it('UI-05: renders compat notice, empty state, and host rows with alias, address, description, auth and jump badges', async () => {
    sshApiMocks.list.mockResolvedValueOnce([])
    await renderEl(createElement(SshConnectionsSettings))
    await flush()

    expect(container.textContent).toContain(en.settings.sshDesktopCompatNotice)
    expect(container.textContent).toContain(en.settings.sshEmpty)
    expect(container.textContent).toContain(en.settings.sshEmptyHint)

    const bastion = makeHost({
      id: 'h-bastion',
      name: 'bastion',
      host: '1.2.3.4',
      port: 22,
      username: 'jump',
      authType: 'key',
      description: 'edge jump'
    })
    const app = makeHost({
      id: 'h-app',
      name: 'prod-app',
      host: '10.0.1.9',
      port: 2222,
      username: 'deploy',
      authType: 'password',
      hasPrivateKey: false,
      hasPassword: true,
      jumpHostId: 'h-bastion',
      description: 'backend'
    })

    sshApiMocks.list.mockResolvedValueOnce([bastion, app])
    await renderEl(createElement(SshConnectionsSettings, { key: 'populated' }))
    await flush()

    const text = container.textContent ?? ''
    expect(text).toContain('bastion')
    expect(text).toContain('jump@1.2.3.4:22 · edge jump')
    expect(text).toContain(en.settings.sshAuthKeyBadge)

    expect(text).toContain('prod-app')
    expect(text).toContain('deploy@10.0.1.9:2222 · backend')
    expect(text).toContain(en.settings.sshAuthPasswordBadge)
    expect(text).toContain('via bastion')
  })

  it('UI-06: requires two-step confirmation to delete (cancel keeps item, confirm deletes and reloads)', async () => {
    const host = makeHost({ id: 'h-del', name: 'to-delete' })
    sshApiMocks.list.mockResolvedValueOnce([host]).mockResolvedValueOnce([])

    await renderEl(createElement(SshConnectionsSettings))
    await flush()

    const deleteBtn = container.querySelector<HTMLButtonElement>(
      `button[title="${en.common.delete}"]`
    )!
    expect(deleteBtn).not.toBeNull()

    // Step 1: click delete -> shows Confirm / Cancel
    await act(async () => {
      deleteBtn.click()
    })
    const findBtnByText = (label: string): HTMLButtonElement | undefined =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === label)

    const cancelBtn = findBtnByText(en.common.cancel)!
    expect(cancelBtn).toBeDefined()
    expect(findBtnByText(en.common.confirm)).toBeDefined()

    // Cancel does not call delete
    await act(async () => {
      cancelBtn.click()
    })
    expect(sshApiMocks.delete).not.toHaveBeenCalled()

    // Click delete again and confirm
    const deleteBtn2 = container.querySelector<HTMLButtonElement>(
      `button[title="${en.common.delete}"]`
    )!
    await act(async () => {
      deleteBtn2.click()
    })
    await act(async () => {
      findBtnByText(en.common.confirm)!.click()
    })
    await flush()

    expect(sshApiMocks.delete).toHaveBeenCalledTimes(1)
    expect(sshApiMocks.delete).toHaveBeenCalledWith('h-del')
    expect(sshApiMocks.list).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain(en.settings.sshEmpty)
  })
})

describe('SshCredentialDialog (UI-07 .. UI-09)', () => {
  const findButton = (label: string): HTMLButtonElement => {
    const btn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === label
    )
    if (!btn) throw new Error(`Button "${label}" not found`)
    return btn
  }

  it('UI-07: add flow and key/password validation switching', async () => {
    const onSave = vi.fn<(data: SshCredentialDialogSaveData) => Promise<void>>(async () => {})
    const onClose = vi.fn()

    await renderEl(
      createElement(SshCredentialDialog, {
        initial: null,
        allHosts: [],
        onSave,
        onClose
      })
    )

    // Initially Save and Test are disabled
    expect(findButton(en.common.save).disabled).toBe(true)
    expect(findButton(en.settings.sshTestConnection).disabled).toBe(true)

    const nameInput = container.querySelector<HTMLInputElement>(
      `input[placeholder="${en.settings.sshNamePlaceholder}"]`
    )!
    const hostInput = container.querySelector<HTMLInputElement>(
      `input[placeholder="${en.settings.sshHostPlaceholder}"]`
    )!
    const userInput = container.querySelector<HTMLInputElement>(
      `input[placeholder="${en.settings.sshUsernamePlaceholder}"]`
    )!
    const keyArea = container.querySelector<HTMLTextAreaElement>('textarea')!
    const passInput = container.querySelector<HTMLInputElement>(
      `input[placeholder="${en.settings.sshPassphrasePlaceholder}"]`
    )!

    await act(async () => {
      setInputValue(nameInput, ' prod-1 ')
      setInputValue(hostInput, ' 10.0.0.5 ')
      setInputValue(userInput, ' root ')
    })
    // Still disabled without private key
    expect(findButton(en.common.save).disabled).toBe(true)

    await act(async () => {
      setInputValue(keyArea, 'PEM-KEY-BODY')
      setInputValue(passInput, 'key-pass')
    })
    expect(findButton(en.common.save).disabled).toBe(false)

    // Switch to password mode -> save becomes disabled until password is provided
    await act(async () => {
      findButton(en.settings.sshAuthPassword).click()
    })
    expect(findButton(en.common.save).disabled).toBe(true)

    const pwInput = container.querySelector<HTMLInputElement>(
      `input[placeholder="${en.settings.sshPasswordPlaceholder}"]`
    )!
    await act(async () => {
      setInputValue(pwInput, 'my-password')
    })
    expect(findButton(en.common.save).disabled).toBe(false)

    await act(async () => {
      findButton(en.common.save).click()
    })
    await flush()

    expect(onSave).toHaveBeenCalledWith({
      mode: 'add',
      params: {
        name: 'prod-1',
        host: '10.0.0.5',
        port: 22,
        username: 'root',
        authType: 'password',
        password: 'my-password',
        jumpHostId: null,
        description: ''
      }
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('UI-08: edit flow keeps empty secrets, toggles clearPassphrase checkbox, and excludes self from jumpHost options', async () => {
    const selfHost = makeHost({
      id: 'h-self',
      name: 'self-host',
      hasPrivateKey: true,
      hasPassphrase: true
    })
    const otherHost = makeHost({ id: 'h-other', name: 'bastion-1', host: '1.1.1.1', port: 22 })
    const onSave = vi.fn<(data: SshCredentialDialogSaveData) => Promise<void>>(async () => {})
    const onClose = vi.fn()

    await renderEl(
      createElement(SshCredentialDialog, {
        initial: selfHost,
        allHosts: [selfHost, otherHost],
        onSave,
        onClose
      })
    )

    // Jump host dropdown must exclude selfHost and include otherHost
    const options = Array.from(container.querySelectorAll<HTMLOptionElement>('select option')).map(
      (o) => o.value
    )
    expect(options).toEqual(['', 'h-other'])

    // Edit mode with existing privateKey allows saving without typing new secret
    expect(findButton(en.common.save).disabled).toBe(false)

    // Toggle clearPassphrase checkbox
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    expect(checkbox).not.toBeNull()
    expect(checkbox.checked).toBe(false)

    await act(async () => {
      checkbox.click()
    })
    expect(checkbox.checked).toBe(true)

    await act(async () => {
      findButton(en.common.save).click()
    })
    await flush()

    expect(onSave).toHaveBeenCalledWith({
      mode: 'edit',
      params: expect.objectContaining({
        id: 'h-self',
        name: 'self-host',
        privateKey: '',
        passphrase: '',
        clearPassphrase: true,
        password: ''
      })
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('UI-09: handles connection test (ok/fail/reject) and displays error when onSave throws without closing', async () => {
    const existing = makeHost({ id: 'h-1', name: 'srv-1', hasPrivateKey: true })
    const onSave = vi.fn<(data: SshCredentialDialogSaveData) => Promise<void>>(async () => {
      throw new Error('Duplicate SSH alias')
    })
    const onClose = vi.fn()

    await renderEl(
      createElement(SshCredentialDialog, {
        initial: existing,
        allHosts: [existing],
        onSave,
        onClose
      })
    )

    // 1. Test success with latencyMs
    sshApiMocks.testConnection.mockResolvedValueOnce({ success: true, latencyMs: 42 })
    await act(async () => {
      findButton(en.settings.sshTestConnection).click()
    })
    await flush()
    const okBanner = container.querySelector('[data-ssh-test-result="ok"]')
    expect(okBanner?.textContent).toContain('42')

    // 2. Test failure returned from API
    sshApiMocks.testConnection.mockResolvedValueOnce({
      success: false,
      error: 'Authentication failed'
    })
    await act(async () => {
      findButton(en.settings.sshTestConnection).click()
    })
    await flush()
    const errBanner1 = container.querySelector('[data-ssh-test-result="error"]')
    expect(errBanner1?.textContent).toContain('Authentication failed')

    // 3. Test rejection thrown by API
    sshApiMocks.testConnection.mockRejectedValueOnce(new Error('IPC timeout'))
    await act(async () => {
      findButton(en.settings.sshTestConnection).click()
    })
    await flush()
    const errBanner2 = container.querySelector('[data-ssh-test-result="error"]')
    expect(errBanner2?.textContent).toContain('IPC timeout')

    // 4. onSave throws -> shows error banner and does NOT close dialog
    await act(async () => {
      findButton(en.common.save).click()
    })
    await flush()
    expect(container.textContent).toContain('Duplicate SSH alias')
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('I18N-01: zh/en/ja remote resources & SSH locale keys and placeholders', () => {
  const REQUIRED_KEYS = [
    'tabRemoteResources',
    'remoteSubTabDatabase',
    'remoteSubTabCredentials',
    'httpCredTitle',
    'httpCredSecretKeepPlaceholder',
    'httpCredTestOk',
    'httpCredTestFailed',
    'sshTitle',
    'sshDesc',
    'sshDesktopCompatNotice',
    'sshAdd',
    'sshEdit',
    'sshAddTitle',
    'sshEmpty',
    'sshEmptyHint',
    'sshName',
    'sshNamePlaceholder',
    'sshHost',
    'sshHostPlaceholder',
    'sshPort',
    'sshUsername',
    'sshUsernamePlaceholder',
    'sshAuthType',
    'sshAuthKey',
    'sshAuthPassword',
    'sshPrivateKey',
    'sshPrivateKeyPlaceholder',
    'sshPrivateKeyEditPlaceholder',
    'sshImportKeyFile',
    'sshPassphrase',
    'sshPassphrasePlaceholder',
    'sshPassphraseEditPlaceholder',
    'sshClearPassphrase',
    'sshPassword',
    'sshPasswordPlaceholder',
    'sshPasswordEditPlaceholder',
    'sshJumpHost',
    'sshJumpHostNone',
    'sshJumpHostBadge',
    'sshDescription',
    'sshDescriptionPlaceholder',
    'sshTestConnection',
    'sshTesting',
    'sshTestSuccess',
    'sshTestSuccessNoMs',
    'sshTestFailed',
    'sshAuthKeyBadge',
    'sshAuthPasswordBadge',
    'dbTestUnsupportedIos',
    'sshTestUnsupportedIos'
  ] as const

  const extractPlaceholders = (text: string): string[] =>
    [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()

  it('has non-empty translations and matching interpolation placeholders across zh, en, and ja', () => {
    const locales = {
      zh: zh.settings as unknown as Record<string, string>,
      en: en.settings as unknown as Record<string, string>,
      ja: ja.settings as unknown as Record<string, string>
    }

    for (const key of REQUIRED_KEYS) {
      for (const [lang, dict] of Object.entries(locales)) {
        expect(typeof dict[key], `${lang}.settings.${key} should be string`).toBe('string')
        expect(
          dict[key].trim().length,
          `${lang}.settings.${key} should be non-empty`
        ).toBeGreaterThan(0)
      }

      const zhVars = extractPlaceholders(locales.zh[key])
      const enVars = extractPlaceholders(locales.en[key])
      const jaVars = extractPlaceholders(locales.ja[key])
      expect(enVars, `placeholder mismatch for en.${key}`).toEqual(zhVars)
      expect(jaVars, `placeholder mismatch for ja.${key}`).toEqual(zhVars)
    }
  })
})
