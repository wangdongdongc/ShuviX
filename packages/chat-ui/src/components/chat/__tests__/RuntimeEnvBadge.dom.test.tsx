// @vitest-environment jsdom
/**
 * 输入栏运行环境胶囊 RuntimeEnvBadge DOM 测试（BADGE-01..08）：
 *
 *   - BADGE-01：iOS 单环境（已有会话）渲染静态 <span>，展示环境名而非「本机」，点击不弹浮层
 *   - BADGE-02：iOS 单环境（欢迎页）渲染静态 <span> 展示 Alpine Linux (shuvix-execd)
 *   - BADGE-03：单环境 + 缺失绑定恢复（deleted-env / 无 host 环境时绑定 host）渲染带 data-runtime-env-missing 的 <button>，点击列出 ios-alpine 并可切换
 *   - BADGE-04：回归 · 桌面多环境切换（host + unikernel），切换目标调用 onSwitchRuntimeEnv，点当前项仅关闭不调用
 *   - BADGE-05：多环境但仅 1 个 ready: true（当前绑定该环境）渲染静态 <span>
 *   - BADGE-06：单环境且 ready: false、当前 isMissing 渲染静态 <span> 缺失态
 *   - BADGE-07：只读约束（readonly / notebookPath / 无 onSwitchRuntimeEnv）渲染静态 <span>
 *   - BADGE-08：欢迎页多环境切换更新 welcomeRuntimeEnvId 且不调用 onSwitchRuntimeEnv
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ChatRuntimeEnvHost } from '../../../host/chatHostContext'

const hostMock = vi.hoisted(() => ({
  runtimeEnv: undefined as ChatRuntimeEnvHost | undefined
}))

vi.mock('@shuvix/chat-ui', () => ({
  useChatHost: () => ({
    runtimeEnv: hostMock.runtimeEnv
  })
}))

import { useChatStore, type Session } from '../../../stores/chatStore'
import { RuntimeEnvBadge, type RuntimeEnvBadgeProps } from '../RuntimeEnvBadge'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const IOS_ENV_ID = 'ios-alpine'
const IOS_ENV_NAME = 'Alpine Linux (shuvix-execd)'
const SID = 'sess-1'

function makeSession(over: Partial<Session> = {}): Session {
  return {
    id: SID,
    title: 'Test Session',
    projectId: null,
    parentId: null,
    createdAt: 1,
    updatedAt: 1,
    lastActiveAt: 1,
    settings: { runtimeEnvId: IOS_ENV_ID },
    ...over
  }
}

let container: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function mount(props: RuntimeEnvBadgeProps = {}): Promise<void> {
  await act(async () => {
    root.render(<RuntimeEnvBadge {...props} />)
  })
  await flush()
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
  await flush()
}

function badge(): HTMLElement | null {
  return container.querySelector('[data-runtime-env-badge]')
}

function pickerPanel(): HTMLElement | null {
  return document.body.querySelector('[data-runtime-env-picker-panel]')
}

beforeAll(async () => {
  if (!i18n.isInitialized) {
    await i18n.use(initReactI18next).init({
      lng: 'zh',
      resources: { zh: { translation: zh } },
      interpolation: { escapeValue: false },
      showSupportNotice: false
    })
  } else {
    i18n.addResourceBundle('zh', 'translation', zh, true, true)
    await i18n.changeLanguage('zh')
  }
})

beforeEach(() => {
  hostMock.runtimeEnv = undefined
  useChatStore.setState({
    activeSessionId: null,
    sessions: [],
    welcomeRuntimeEnvId: null
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => {
    root.unmount()
  })
  container.remove()
  document.body.innerHTML = ''
})

describe('RuntimeEnvBadge', () => {
  it('BADGE-01 iOS 单环境（已有会话）即使提供 onSwitchRuntimeEnv 也渲染静态 <span>，展示环境名而非「本机」，点击不弹浮层', async () => {
    const onSwitchRuntimeEnv = vi.fn(async () => true)
    hostMock.runtimeEnv = {
      environments: [{ id: IOS_ENV_ID, name: IOS_ENV_NAME, kind: 'unkernel', ready: true }],
      defaultEnvironmentId: IOS_ENV_ID,
      onSwitchRuntimeEnv
    }
    useChatStore.setState({
      activeSessionId: SID,
      sessions: [makeSession({ settings: { runtimeEnvId: IOS_ENV_ID } })]
    })

    await mount()

    const el = badge()
    expect(el).not.toBeNull()
    expect(el!.tagName).toBe('SPAN')
    expect(el!.textContent).toContain(IOS_ENV_NAME)
    expect(el!.textContent).not.toContain(zh.runtimeEnv.hostShortName)
    expect(el!.getAttribute('data-runtime-env-id')).toBe(IOS_ENV_ID)
    expect(el!.hasAttribute('data-runtime-env-missing')).toBe(false)

    await click(el!)
    expect(pickerPanel()).toBeNull()
    expect(onSwitchRuntimeEnv).not.toHaveBeenCalled()
  })

  it('BADGE-02 iOS 单环境（欢迎页）无 activeSessionId 时渲染静态 <span> 展示 Alpine Linux (shuvix-execd)', async () => {
    hostMock.runtimeEnv = {
      environments: [{ id: IOS_ENV_ID, name: IOS_ENV_NAME, kind: 'unkernel', ready: true }],
      defaultEnvironmentId: IOS_ENV_ID,
      onSwitchRuntimeEnv: vi.fn(async () => true)
    }

    await mount()

    const el = badge()
    expect(el).not.toBeNull()
    expect(el!.tagName).toBe('SPAN')
    expect(el!.textContent).toContain(IOS_ENV_NAME)
    expect(el!.getAttribute('data-runtime-env-id')).toBe(IOS_ENV_ID)
  })

  it.each([
    ['deleted-env', 'deleted-env'],
    ['无 host 环境时绑定 host', HOST_ENVIRONMENT_ID]
  ])(
    'BADGE-03 单环境 + 缺失绑定恢复（%s）渲染带 data-runtime-env-missing 的 <button>，点击列出 ios-alpine 并可切换',
    async (_label, brokenEnvId) => {
      const onSwitchRuntimeEnv = vi.fn(async () => true)
      hostMock.runtimeEnv = {
        environments: [{ id: IOS_ENV_ID, name: IOS_ENV_NAME, kind: 'unkernel', ready: true }],
        defaultEnvironmentId: IOS_ENV_ID,
        onSwitchRuntimeEnv
      }
      useChatStore.setState({
        activeSessionId: SID,
        sessions: [makeSession({ settings: { runtimeEnvId: brokenEnvId } })]
      })

      await mount()

      const el = badge()
      expect(el).not.toBeNull()
      expect(el!.tagName).toBe('BUTTON')
      expect(el!.hasAttribute('data-runtime-env-missing')).toBe(true)
      expect(el!.getAttribute('data-runtime-env-id')).toBe(brokenEnvId)

      await click(el!)
      const panel = pickerPanel()
      expect(panel).not.toBeNull()

      const option = panel!.querySelector(`[data-runtime-env-option="${IOS_ENV_ID}"]`)
      expect(option).not.toBeNull()
      expect(option!.textContent).toContain(IOS_ENV_NAME)

      await click(option!)
      expect(onSwitchRuntimeEnv).toHaveBeenCalledTimes(1)
      expect(onSwitchRuntimeEnv).toHaveBeenCalledWith(SID, IOS_ENV_ID)
      expect(pickerPanel()).toBeNull()
    }
  )

  it('BADGE-04 回归：桌面多环境切换（host + unikernel），切换目标调用 onSwitchRuntimeEnv，点当前项仅关闭不调用', async () => {
    const onSwitchRuntimeEnv = vi.fn(async () => true)
    hostMock.runtimeEnv = {
      environments: [
        { id: HOST_ENVIRONMENT_ID, name: 'Host', kind: 'host', ready: true },
        { id: 'vm-1', name: 'Alpine Sandbox', kind: 'unkernel', ready: true }
      ],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID,
      onSwitchRuntimeEnv
    }
    useChatStore.setState({
      activeSessionId: SID,
      sessions: [makeSession({ settings: { runtimeEnvId: HOST_ENVIRONMENT_ID } })]
    })

    await mount()

    const el = badge()
    expect(el).not.toBeNull()
    expect(el!.tagName).toBe('BUTTON')
    expect(el!.textContent).toContain(zh.runtimeEnv.hostShortName)

    // 点击当前项：关闭浮层但不调用 onSwitchRuntimeEnv
    await click(el!)
    const panel1 = pickerPanel()
    expect(panel1).not.toBeNull()
    const currentOpt = panel1!.querySelector(`[data-runtime-env-option="${HOST_ENVIRONMENT_ID}"]`)
    expect(currentOpt).not.toBeNull()
    await click(currentOpt!)
    expect(pickerPanel()).toBeNull()
    expect(onSwitchRuntimeEnv).not.toHaveBeenCalled()

    // 再次打开并切换到 unikernel 目标
    await click(el!)
    const panel2 = pickerPanel()
    expect(panel2).not.toBeNull()
    const targetOpt = panel2!.querySelector('[data-runtime-env-option="vm-1"]')
    expect(targetOpt).not.toBeNull()
    await click(targetOpt!)
    expect(pickerPanel()).toBeNull()
    expect(onSwitchRuntimeEnv).toHaveBeenCalledTimes(1)
    expect(onSwitchRuntimeEnv).toHaveBeenCalledWith(SID, 'vm-1')
  })

  it('BADGE-05 多环境但仅 1 个 ready: true（当前绑定该环境）渲染静态 <span>', async () => {
    hostMock.runtimeEnv = {
      environments: [
        { id: IOS_ENV_ID, name: IOS_ENV_NAME, kind: 'unkernel', ready: true },
        { id: 'vm-unready', name: 'Preparing VM', kind: 'unkernel', ready: false }
      ],
      defaultEnvironmentId: IOS_ENV_ID,
      onSwitchRuntimeEnv: vi.fn(async () => true)
    }
    useChatStore.setState({
      activeSessionId: SID,
      sessions: [makeSession({ settings: { runtimeEnvId: IOS_ENV_ID } })]
    })

    await mount()

    const el = badge()
    expect(el).not.toBeNull()
    expect(el!.tagName).toBe('SPAN')
    expect(el!.textContent).toContain(IOS_ENV_NAME)
  })

  it('BADGE-06 单环境且 ready: false、当前 isMissing 渲染静态 <span> 缺失态', async () => {
    hostMock.runtimeEnv = {
      environments: [{ id: IOS_ENV_ID, name: IOS_ENV_NAME, kind: 'unkernel', ready: false }],
      defaultEnvironmentId: IOS_ENV_ID,
      onSwitchRuntimeEnv: vi.fn(async () => true)
    }
    useChatStore.setState({
      activeSessionId: SID,
      sessions: [makeSession({ settings: { runtimeEnvId: 'deleted-env' } })]
    })

    await mount()

    const el = badge()
    expect(el).not.toBeNull()
    expect(el!.tagName).toBe('SPAN')
    expect(el!.hasAttribute('data-runtime-env-missing')).toBe(true)
    expect(el!.textContent).toContain(zh.runtimeEnv.missingEnvLabel)
  })

  it.each([
    ['readonly=true', { readonly: true }, {}, true],
    ['notebookPath', {}, { notebookPath: '/notes/a.md' }, true],
    ['无 onSwitchRuntimeEnv', {}, {}, false]
  ])(
    'BADGE-07 只读约束（%s）渲染静态 <span>',
    async (_label, props, sessionSettings, withCallback) => {
      hostMock.runtimeEnv = {
        environments: [
          { id: HOST_ENVIRONMENT_ID, name: 'Host', kind: 'host', ready: true },
          { id: 'vm-1', name: 'Alpine Sandbox', kind: 'unkernel', ready: true }
        ],
        defaultEnvironmentId: HOST_ENVIRONMENT_ID,
        ...(withCallback ? { onSwitchRuntimeEnv: vi.fn(async () => true) } : {})
      }
      useChatStore.setState({
        activeSessionId: SID,
        sessions: [makeSession({ settings: { runtimeEnvId: 'vm-1', ...sessionSettings } })]
      })

      await mount(props)

      const el = badge()
      expect(el).not.toBeNull()
      expect(el!.tagName).toBe('SPAN')
    }
  )

  it('BADGE-08 欢迎页多环境切换更新 welcomeRuntimeEnvId 且不调用 onSwitchRuntimeEnv', async () => {
    const onSwitchRuntimeEnv = vi.fn(async () => true)
    hostMock.runtimeEnv = {
      environments: [
        { id: HOST_ENVIRONMENT_ID, name: 'Host', kind: 'host', ready: true },
        { id: 'vm-1', name: 'Alpine Sandbox', kind: 'unkernel', ready: true }
      ],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID,
      onSwitchRuntimeEnv
    }
    useChatStore.setState({
      activeSessionId: null,
      sessions: [],
      welcomeRuntimeEnvId: null
    })

    await mount()

    const el = badge()
    expect(el).not.toBeNull()
    expect(el!.tagName).toBe('BUTTON')

    await click(el!)
    const panel = pickerPanel()
    expect(panel).not.toBeNull()

    const option = panel!.querySelector('[data-runtime-env-option="vm-1"]')
    expect(option).not.toBeNull()
    await click(option!)

    expect(useChatStore.getState().welcomeRuntimeEnvId).toBe('vm-1')
    expect(onSwitchRuntimeEnv).not.toHaveBeenCalled()
    expect(pickerPanel()).toBeNull()
  })

  it('E-03 内置环境为 kind="remote" 时不误标为 Local Host，展示环境实际名称与 tooltip', async () => {
    const REMOTE_NAME = 'External shuvix-execd'
    hostMock.runtimeEnv = {
      environments: [
        { id: HOST_ENVIRONMENT_ID, name: REMOTE_NAME, kind: 'remote', ready: true },
        { id: 'remote-extra', name: 'Build Runner', kind: 'remote', ready: true }
      ],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID,
      onSwitchRuntimeEnv: vi.fn(async () => true)
    }
    useChatStore.setState({
      activeSessionId: SID,
      sessions: [makeSession({ settings: { runtimeEnvId: HOST_ENVIRONMENT_ID } })]
    })

    await mount()

    const el = badge()
    expect(el).not.toBeNull()
    expect(el!.getAttribute('data-runtime-env-id')).toBe(HOST_ENVIRONMENT_ID)
    expect(el!.hasAttribute('data-runtime-env-missing')).toBe(false)
    expect(el!.textContent).toContain(REMOTE_NAME)
    expect(el!.textContent).not.toContain(zh.runtimeEnv.hostShortName)
    expect(el!.getAttribute('title')).toContain(REMOTE_NAME)
    expect(el!.getAttribute('title')).not.toContain(zh.runtimeEnv.hostName)
  })
})
