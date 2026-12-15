// @vitest-environment jsdom
/**
 * 输入框只读运行环境胶囊（RuntimeEnvBadge，jsdom）与 runtimeEnv i18n 契约。
 *
 *   ENV-B01 宿主未注入 runtimeEnv（undefined）：欢迎页与已有会话均不渲染
 *   ENV-B02 environments 仅含 host：欢迎页或本机/未绑定会话不渲染
 *   ENV-B03 欢迎页 + 存在自定义环境：defaultEnvironmentId 为 host 或 unikernel 时展示对应名称与 tooltip
 *   ENV-B04 已有会话绑定自定义环境：展示会话绑定环境（覆盖全局默认）
 *   ENV-B05 已有会话未绑定（本机）+ 全局默认是 unikernel：显示本机而非全局默认
 *   ENV-B06 降级态：environments 仅剩 host 或为空，当前会话绑定已删除非本机 ID，仍渲染并降级显示原始 ID
 *   ENV-B07 只读性校验：<span> 且无 role="button" / combobox
 *   ENV-B08 会话切换时序：欢迎页 → 本机会话 → unikernel 会话 → 欢迎页实时更新
 *   ENV-B09 欢迎页 defaultEnvironmentId 指向不存在 ID 时优雅降级显示该 ID
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import {
  ChatHostContext,
  type ChatHostValue,
  type ChatRuntimeEnvHost,
  type ChatRuntimeEnvItem
} from '../../../host/chatHostContext'
import { useChatStore, type Session } from '../../../stores/chatStore'
import { RuntimeEnvBadge } from '../RuntimeEnvBadge'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const HOST_ENV: ChatRuntimeEnvItem = {
  id: HOST_ENVIRONMENT_ID,
  name: 'Local Host',
  kind: 'host'
}

const ALPINE_ENV: ChatRuntimeEnvItem = {
  id: 'env-alpine',
  name: 'Alpine Dev',
  kind: 'unikernel'
}

const RUST_ENV: ChatRuntimeEnvItem = {
  id: 'env-rust',
  name: 'Rust Sandbox',
  kind: 'unikernel'
}

let container: HTMLDivElement
let root: Root

function makeHostValue(runtimeEnv?: ChatRuntimeEnvHost): ChatHostValue {
  return {
    appearance: {
      theme: 'light',
      darkTheme: 'dark',
      lightTheme: 'light',
      fontSize: 14,
      focusMode: false
    },
    models: {
      activeProvider: 'openai',
      activeModel: 'gpt-4o',
      setActiveProvider: () => {},
      setActiveModel: () => {}
    },
    runtimeEnv
  }
}

function makeSession(id: string, runtimeEnvId?: string): Session {
  return {
    id,
    title: `Session ${id}`,
    projectId: null,
    parentId: null,
    settings: runtimeEnvId ? { runtimeEnvId } : {},
    createdAt: 1,
    updatedAt: 1,
    lastActiveAt: 1
  }
}

function renderBadge(runtimeEnv?: ChatRuntimeEnvHost): void {
  act(() => {
    root.render(
      createElement(
        ChatHostContext.Provider,
        { value: makeHostValue(runtimeEnv) },
        createElement(RuntimeEnvBadge)
      )
    )
  })
}

const badge = (): HTMLElement | null => container.querySelector('[data-runtime-env-badge]')

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  useChatStore.setState({ sessions: [], activeSessionId: null })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('RuntimeEnvBadge', () => {
  it('ENV-B01 宿主未注入 runtimeEnv（undefined）时，欢迎页与已有会话均不渲染', () => {
    renderBadge(undefined)
    expect(badge()).toBeNull()

    act(() => {
      useChatStore.setState({
        sessions: [makeSession('s-host'), makeSession('s-uk', 'env-alpine')],
        activeSessionId: 's-host'
      })
    })
    renderBadge(undefined)
    expect(badge()).toBeNull()

    act(() => {
      useChatStore.setState({ activeSessionId: 's-uk' })
    })
    expect(badge()).toBeNull()
  })

  it('ENV-B02 environments 仅含 host 时，欢迎页或打开本机/未绑定会话均不渲染', () => {
    const hostOnly: ChatRuntimeEnvHost = {
      environments: [HOST_ENV],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID
    }
    renderBadge(hostOnly)
    expect(badge()).toBeNull()

    act(() => {
      useChatStore.setState({
        sessions: [makeSession('s-host')],
        activeSessionId: 's-host'
      })
    })
    expect(badge()).toBeNull()
  })

  it('ENV-B03 欢迎页 + 存在自定义环境：按 defaultEnvironmentId 显示本机短名或 unikernel 名称与 tooltip', () => {
    renderBadge({
      environments: [HOST_ENV, ALPINE_ENV],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID
    })
    const hostEl = badge()
    expect(hostEl).not.toBeNull()
    expect(hostEl!.getAttribute('data-runtime-env-id')).toBe(HOST_ENVIRONMENT_ID)
    expect(hostEl!.textContent).toBe(en.runtimeEnv.hostShortName)
    expect(hostEl!.getAttribute('title')).toBe(`Runtime environment: ${en.runtimeEnv.hostName}`)

    renderBadge({
      environments: [HOST_ENV, ALPINE_ENV],
      defaultEnvironmentId: ALPINE_ENV.id
    })
    const ukEl = badge()
    expect(ukEl).not.toBeNull()
    expect(ukEl!.getAttribute('data-runtime-env-id')).toBe(ALPINE_ENV.id)
    expect(ukEl!.textContent).toBe(ALPINE_ENV.name)
    expect(ukEl!.getAttribute('title')).toBe(`Runtime environment: ${ALPINE_ENV.name}`)
  })

  it('ENV-B04 已有会话绑定自定义环境时，展示会话绑定环境并覆盖全局默认', () => {
    useChatStore.setState({
      sessions: [makeSession('s-uk', ALPINE_ENV.id)],
      activeSessionId: 's-uk'
    })
    renderBadge({
      environments: [HOST_ENV, ALPINE_ENV, RUST_ENV],
      defaultEnvironmentId: RUST_ENV.id
    })

    const el = badge()
    expect(el).not.toBeNull()
    expect(el!.getAttribute('data-runtime-env-id')).toBe(ALPINE_ENV.id)
    expect(el!.textContent).toBe(ALPINE_ENV.name)
    expect(el!.getAttribute('title')).toBe(`Runtime environment: ${ALPINE_ENV.name}`)
  })

  it('ENV-B05 已有会话未绑定（本机）+ 全局默认是 unikernel 时，显示本机而非全局默认', () => {
    useChatStore.setState({
      sessions: [makeSession('s-host')],
      activeSessionId: 's-host'
    })
    renderBadge({
      environments: [HOST_ENV, ALPINE_ENV],
      defaultEnvironmentId: ALPINE_ENV.id
    })

    const el = badge()
    expect(el).not.toBeNull()
    expect(el!.getAttribute('data-runtime-env-id')).toBe(HOST_ENVIRONMENT_ID)
    expect(el!.textContent).toBe(en.runtimeEnv.hostShortName)
    expect(el!.getAttribute('title')).toBe(`Runtime environment: ${en.runtimeEnv.hostName}`)
  })

  it.each<[string, ChatRuntimeEnvItem[]]>([
    ['仅剩 host', [HOST_ENV]],
    ['为空列表', []]
  ])(
    'ENV-B06 降级态（environments %s）：当前会话绑定了找不到的非本机 ID，仍渲染并显示友好缺失文案',
    (_label, environments) => {
      useChatStore.setState({
        sessions: [makeSession('s-deleted', 'env-deleted')],
        activeSessionId: 's-deleted'
      })
      renderBadge({
        environments,
        defaultEnvironmentId: HOST_ENVIRONMENT_ID
      })

      const el = badge()
      expect(el).not.toBeNull()
      expect(el!.getAttribute('data-runtime-env-id')).toBe('env-deleted')
      expect(el!.hasAttribute('data-runtime-env-missing')).toBe(true)
      expect(el!.textContent).toBe(en.runtimeEnv.missingEnvLabel)
      expect(el!.getAttribute('title')).toBe(
        `Runtime environment: ${en.runtimeEnv.missingEnvLabel}`
      )
    }
  )

  it('ENV-B07 只读性校验：胶囊为 <span> 且无交互角色（button / combobox）', () => {
    renderBadge({
      environments: [HOST_ENV, ALPINE_ENV],
      defaultEnvironmentId: ALPINE_ENV.id
    })

    const el = badge()
    expect(el).not.toBeNull()
    expect(el!.tagName).toBe('SPAN')
    expect(el!.getAttribute('role')).toBeNull()
    expect(el!.getAttribute('tabindex')).toBeNull()
    expect(el!.querySelector('button, select, input')).toBeNull()
  })

  it('ENV-B08 会话切换时序：欢迎页 → 本机会话 → unikernel 会话 → 欢迎页，胶囊实时更新', () => {
    useChatStore.setState({
      sessions: [makeSession('s-host'), makeSession('s-uk', ALPINE_ENV.id)],
      activeSessionId: null
    })
    renderBadge({
      environments: [HOST_ENV, ALPINE_ENV, RUST_ENV],
      defaultEnvironmentId: RUST_ENV.id
    })

    // 1. 欢迎页：全局默认 Rust Sandbox
    expect(badge()!.getAttribute('data-runtime-env-id')).toBe(RUST_ENV.id)
    expect(badge()!.textContent).toBe(RUST_ENV.name)

    // 2. 切到本机会话
    act(() => {
      useChatStore.setState({ activeSessionId: 's-host' })
    })
    expect(badge()!.getAttribute('data-runtime-env-id')).toBe(HOST_ENVIRONMENT_ID)
    expect(badge()!.textContent).toBe(en.runtimeEnv.hostShortName)

    // 3. 切到 Alpine Dev 会话
    act(() => {
      useChatStore.setState({ activeSessionId: 's-uk' })
    })
    expect(badge()!.getAttribute('data-runtime-env-id')).toBe(ALPINE_ENV.id)
    expect(badge()!.textContent).toBe(ALPINE_ENV.name)

    // 4. 回到欢迎页
    act(() => {
      useChatStore.setState({ activeSessionId: null })
    })
    expect(badge()!.getAttribute('data-runtime-env-id')).toBe(RUST_ENV.id)
    expect(badge()!.textContent).toBe(RUST_ENV.name)
  })

  it('ENV-B09 欢迎页 defaultEnvironmentId 指向不存在 ID 时显示友好缺失文案', () => {
    renderBadge({
      environments: [HOST_ENV],
      defaultEnvironmentId: 'env-missing'
    })

    const el = badge()
    expect(el).not.toBeNull()
    expect(el!.getAttribute('data-runtime-env-id')).toBe('env-missing')
    expect(el!.hasAttribute('data-runtime-env-missing')).toBe(true)
    expect(el!.textContent).toBe(en.runtimeEnv.missingEnvLabel)
    expect(el!.getAttribute('title')).toBe(`Runtime environment: ${en.runtimeEnv.missingEnvLabel}`)
  })
})

describe('runtimeEnv i18n 契约', () => {
  it.each([
    ['zh', zh],
    ['en', en],
    ['ja', ja]
  ])('%s 语言包包含运行环境胶囊与侧栏子菜单所需的全部键与占位符', (_lang, bundle) => {
    const rt = bundle.runtimeEnv
    expect(rt.hostShortName.trim().length).toBeGreaterThan(0)
    expect(rt.badgeTooltip).toContain('{{name}}')
    expect(rt.newChatInEnv.trim().length).toBeGreaterThan(0)
    expect(rt.defaultOptionLabel).toContain('{{name}}')
  })
})
