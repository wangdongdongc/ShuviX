// @vitest-environment jsdom
/**
 * 移动端输入区布局（单行胶囊 + 轻浮状态条，ChatHost `density: 'touch'`；jsdom）：
 *
 *   TC-ML-01  移动端单行胶囊完整结构与无底部工具行（空闲 / 流式 DOM 顺序）
 *   TC-ML-02  轻浮状态条左侧：模型 + 思考强度选择器（TouchSheet 切换模型与思考档位）
 *   TC-ML-03  轻浮状态条左侧：运行环境胶囊条件显隐
 *   TC-ML-04  轻浮状态条右侧：上下文用量环 + 百分比/紧凑数字与详情浮窗
 *   TC-ML-05  旧格式只读会话（legacy）不渲染状态条与单行胶囊，含 mid-session 切回恢复
 *   TC-ML-06  绑定运行环境失效（missing）：警告态可见且可点击切换，切换后恢复发送
 *   TC-ML-07  运行环境胶囊只读边界（流式运行 / 关停中 / 无 onSwitchRuntimeEnv）
 *   TC-ML-08  共存：图片预览 + 轻浮状态条 + 单行胶囊
 *   TC-ML-09  共存：中断横幅 + 轻浮状态条 + 单行胶囊
 *   TC-ML-10  共存：发送失败提示 + 轻浮状态条 + 单行胶囊
 *   TC-ML-11  共存：脱敏提示行 + 轻浮状态条 + 单行胶囊
 *   TC-ML-12  共存：待处理询问面板（accessory）+ 轻浮状态条 + 单行胶囊
 *   TC-ML-13  竖屏弹软键盘 & 横屏窄高视口防挤入保护（COMPACT_LANDSCAPE_QUERY）
 *   TC-ML-14  桌面端（density: 'compact' 及无 Provider 缺省）两行布局回归
 *   TC-ML-15  上下文用量紧凑格式纯函数边界（formatCompactTokens）与百分比封顶
 *   TC-ML-16  移动端非 legacy 只读（durable + capabilities.send: false）边界
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { AvailableModel, ProviderInfo } from '@shuvix/chat-protocol/types/provider'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import type { ChatDensity, ChatHostValue, ChatRuntimeEnvHost } from '../../../host/chatHostContext'

const mocks = vi.hoisted(() => ({
  models: {
    activeProvider: 'prov-1',
    activeModel: 'model-m',
    setActiveProvider: vi.fn(),
    setActiveModel: vi.fn()
  },
  runtimeEnv: undefined as ChatRuntimeEnvHost | undefined
}))

vi.mock('@shuvix/chat-ui', () => {
  const api = (): unknown => (globalThis as unknown as { window: { api: unknown } }).window.api
  return {
    getHostApi: api,
    getSessionChannelApi: api,
    useChatHost: () => ({
      models: {
        activeProvider: mocks.models.activeProvider,
        activeModel: mocks.models.activeModel,
        setActiveProvider: mocks.models.setActiveProvider,
        setActiveModel: mocks.models.setActiveModel
      },
      runtimeEnv: mocks.runtimeEnv
    })
  }
})

vi.mock('../../../utils/imageProcessing', () => ({
  fileToImageData: async (f: File) => ({
    data: f.name,
    mimeType: f.type,
    preview: 'data:' + f.type
  })
}))

import { applySessionView, useChatStore, type Session } from '../../../stores/chatStore'
import { useModelCatalogStore } from '../../../stores/modelCatalogStore'
import { COMPACT_LANDSCAPE_QUERY, InputArea, type InputAreaProps } from '../InputArea'
import { ContextIndicator, formatCompactTokens } from '../ContextIndicator'
import { PendingInputsPanel } from '../PendingInputsPanel'
import { HINT_DEBOUNCE_MS } from '../../../hooks/useRedactionHints'
import { V, resetStore, store } from '../../../__tests__/support/views'
import { ChatHostContext } from '../../../host/chatHostContext'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const P = 'prov-1'
const M1 = 'model-m'
const M2 = 'model-2'

interface FakeAgent {
  init: () => Promise<unknown>
  prompt: ReturnType<typeof vi.fn>
  steer: ReturnType<typeof vi.fn>
  followUp: ReturnType<typeof vi.fn>
  abort: ReturnType<typeof vi.fn>
  continue: ReturnType<typeof vi.fn>
  respondToInput: ReturnType<typeof vi.fn>
  previewChange: ReturnType<typeof vi.fn>
  setModel: ReturnType<typeof vi.fn>
  setThinkingLevel: ReturnType<typeof vi.fn>
}

interface FakeRedaction {
  inspect: ReturnType<typeof vi.fn>
}

let agent: FakeAgent
let redaction: FakeRedaction

function buildApi(): Record<string, unknown> {
  agent = {
    init: async () => ({
      success: true,
      created: true,
      provider: P,
      model: M1,
      capabilities: {},
      modelMetadata: {},
      workingDirectory: '/w',
      enabledTools: []
    }),
    prompt: vi.fn(async () => ({ success: true })),
    steer: vi.fn(async () => ({ success: true })),
    followUp: vi.fn(async () => ({ success: true })),
    abort: vi.fn(async () => ({ success: true })),
    continue: vi.fn(async () => ({ success: true })),
    respondToInput: vi.fn(async () => ({ success: true })),
    previewChange: vi.fn(async () => ({ cache: 'preserved', reasons: [], promptTokens: 0 })),
    setModel: vi.fn(async () => ({ success: true })),
    setThinkingLevel: vi.fn(async () => ({ success: true }))
  }
  redaction = {
    inspect: vi.fn(async () => [])
  }
  return {
    session: { list: async () => [], updateEnabledTools: vi.fn(async () => ({ success: true })) },
    agent,
    redaction,
    tools: { list: async () => [] },
    files: { scan: async () => ({ root: null, paths: [] }) },
    mentions: { listKnowledgeEntries: async () => [] },
    events: { subscribe: () => () => {} },
    app: { openSettings: () => {} }
  }
}

const PROVIDER: ProviderInfo = {
  id: P,
  name: 'openai',
  displayName: 'Prov One',
  apiKey: '',
  baseUrl: '',
  apiProtocol: 'openai-completions' as ProviderInfo['apiProtocol'],
  metadata: '',
  isBuiltin: 0,
  isEnabled: 1,
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0
}

const MODEL_1: AvailableModel = {
  id: 'row-m1',
  providerId: P,
  modelId: M1,
  isEnabled: 1,
  sortOrder: 0,
  capabilities: '{}',
  providerName: 'openai'
}

const MODEL_2: AvailableModel = {
  id: 'row-m2',
  providerId: P,
  modelId: M2,
  isEnabled: 1,
  sortOrder: 1,
  capabilities: '{}',
  providerName: 'openai'
}

const ASK: InputRequest = {
  id: 'r1',
  kind: 'ask',
  toolName: 'bash',
  command: 'ls',
  createdAt: 0
}

const HOST_ENV = { id: HOST_ENVIRONMENT_ID, name: 'Host', kind: 'host' as const, ready: true }
const VM_ENV = { id: 'vm-1', name: 'Alpine Sandbox', kind: 'unikernel' as const, ready: true }

function makeSession(over: Partial<Session> = {}): Session {
  return {
    id: 's1',
    title: 's1',
    projectId: null,
    parentId: null,
    settings: {},
    createdAt: 0,
    updatedAt: 0,
    lastActiveAt: 0,
    ...over
  }
}

let container: HTMLDivElement
let root: Root
const originalMatchMedia = window.matchMedia

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function mountInput(
  opts: { density?: ChatDensity; inline?: boolean; accessory?: React.ReactNode } = {}
): Promise<void> {
  await act(async () => {
    const Area = InputArea as (props: InputAreaProps) => React.JSX.Element
    const area = createElement(Area, {
      inline: opts.inline ?? true,
      accessory: opts.accessory
    })
    root.render(
      opts.density
        ? createElement(
            ChatHostContext.Provider,
            {
              value: {
                density: opts.density,
                models: mocks.models,
                runtimeEnv: mocks.runtimeEnv
              } as unknown as ChatHostValue
            },
            area
          )
        : area
    )
  })
  await flush()
}

const TOUCH = { density: 'touch' as const }

const wrap = (): HTMLElement => container.querySelector<HTMLElement>('[data-chat-input-wrap]')!
const metaBar = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-composer-meta-bar]')
const singleRow = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-composer-single-row]')
const toolbar = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-composer-toolbar]')
const textarea = (): HTMLTextAreaElement | null =>
  container.querySelector<HTMLTextAreaElement>('textarea:not([data-other-input])')
const attachButton = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>('button[data-attach-button]')
const sendButton = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${en.input.send}"]`)
const stopButton = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${en.input.stopGen}"]`)
const steerButton = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>('[data-queue-tier="steer"]')
const envBadge = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-runtime-env-badge]')
const contextRing = (): HTMLElement | null =>
  container.querySelector<HTMLElement>('[data-context-ring]')
const contextPopover = (): HTMLElement | null =>
  document.body.querySelector<HTMLElement>('[data-context-popover]')

function isBefore(a: Node, b: Node): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
}

async function type(value: string): Promise<void> {
  const el = textarea()!
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(el, value)
    el.selectionStart = el.selectionEnd = value.length
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    ;(el as HTMLElement).click()
  })
  await flush()
}

function busy(extra: Parameters<typeof V>[1] = {}): void {
  act(() => applySessionView('s1', V('s1', { run: { state: 'busy' }, ...extra })))
}

function idle(extra: Parameters<typeof V>[1] = {}): void {
  act(() => applySessionView('s1', V('s1', { run: { state: 'idle' }, ...extra })))
}

function mockMatchMedia(predicate: (query: string) => boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: predicate(query),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false)
    }))
  })
}

beforeAll(async () => {
  if (!i18n.isInitialized) {
    await i18n.use(initReactI18next).init({
      lng: 'en',
      resources: { en: { translation: en } },
      interpolation: { escapeValue: false },
      showSupportNotice: false
    })
  } else {
    i18n.addResourceBundle('en', 'translation', en, true, true)
    await i18n.changeLanguage('en')
  }
  Element.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  ;(window as unknown as { api: unknown }).api = buildApi()
  mocks.models.activeProvider = P
  mocks.models.activeModel = M1
  mocks.models.setActiveProvider = vi.fn()
  mocks.models.setActiveModel = vi.fn()
  mocks.runtimeEnv = undefined
  useModelCatalogStore.setState({
    loaded: true,
    providers: [PROVIDER],
    availableModels: [MODEL_1, MODEL_2]
  })
  resetStore('s1')
  useChatStore.setState({
    sessions: [makeSession()],
    slashCommands: [],
    modelSupportsVision: false,
    maxContextTokens: 0,
    thinkingLevel: 'off',
    welcomeRuntimeEnvId: null
  })
  idle()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  vi.useRealTimers()
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia
  })
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
})

// ─── 单行胶囊结构与轻浮状态条 ────────────────────────────────────────────────

describe('移动端单行胶囊与轻浮状态条', () => {
  it('TC-ML-01 移动端单行胶囊完整结构与无底部工具行（空闲与流式顺序）', async () => {
    await mountInput(TOUCH)

    expect(wrap().hasAttribute('data-touch-single-row')).toBe(true)
    expect(wrap().hasAttribute('data-compact-single-row')).toBe(false)
    expect(toolbar()).toBeNull()

    const bar = metaBar()
    const row = singleRow()
    expect(bar).not.toBeNull()
    expect(row).not.toBeNull()
    expect(isBefore(bar!, row!)).toBe(true)

    // 空闲态：attach -> textarea -> send
    const attach = attachButton()
    const ta = textarea()
    const send = sendButton()
    expect(attach).not.toBeNull()
    expect(ta).not.toBeNull()
    expect(send).not.toBeNull()
    expect(row!.contains(attach)).toBe(true)
    expect(row!.contains(ta)).toBe(true)
    expect(row!.contains(send)).toBe(true)
    expect(isBefore(attach!, ta!)).toBe(true)
    expect(isBefore(ta!, send!)).toBe(true)

    // 流式态无文字：attach -> textarea -> stop
    busy()
    await flush()
    expect(sendButton()).toBeNull()
    const stopIdle = stopButton()
    expect(stopIdle).not.toBeNull()
    expect(row!.contains(stopIdle)).toBe(true)
    expect(isBefore(ta!, stopIdle!)).toBe(true)

    // 流式态有文字：attach -> textarea -> steer -> stop
    await type('redirect')
    const steer = steerButton()
    const stop = stopButton()
    expect(steer).not.toBeNull()
    expect(stop).not.toBeNull()
    expect(row!.contains(steer)).toBe(true)
    expect(row!.contains(stop)).toBe(true)
    expect(isBefore(attach!, ta!)).toBe(true)
    expect(isBefore(ta!, steer!)).toBe(true)
    expect(isBefore(steer!, stop!)).toBe(true)
  })

  it('TC-ML-02 轻浮状态条左侧：模型 + 思考强度选择器，点击打开 TouchSheet 并可切换', async () => {
    useChatStore.setState({ thinkingLevel: 'high' })
    await mountInput(TOUCH)

    const pickers = metaBar()!.querySelector('[data-composer-pickers]')
    expect(pickers).not.toBeNull()
    const trigger = pickers!.querySelector<HTMLButtonElement>('[data-model-trigger]')
    expect(trigger).not.toBeNull()
    const badge = pickers!.querySelector('[data-thinking-badge]')
    expect(badge).not.toBeNull()
    expect(badge!.textContent).toContain('high')

    // thinkingLevel: 'off' 时不渲染 [data-thinking-badge]
    act(() => useChatStore.setState({ thinkingLevel: 'off' }))
    await flush()
    expect(pickers!.querySelector('[data-thinking-badge]')).toBeNull()

    // 点击触发器弹出 TouchSheet 而非桌面浮层
    await click(trigger!)
    const sheet = document.body.querySelector('[data-touch-sheet="model"]')
    expect(sheet).not.toBeNull()
    expect(document.body.querySelector('.picker-panel[data-model-panel]')).toBeNull()

    // 切换思考档位 -> 调 agent.setThinkingLevel
    const mediumBtn = sheet!.querySelector<HTMLButtonElement>('[data-thinking-level="medium"]')
    expect(mediumBtn).not.toBeNull()
    await click(mediumBtn!)
    expect(agent.setThinkingLevel).toHaveBeenCalledWith({ sessionId: 's1', level: 'medium' })
    expect(pickers!.querySelector('[data-thinking-badge]')?.textContent).toContain('medium')

    // 切换模型 -> 调 agent.setModel
    const modelBtn = sheet!.querySelector<HTMLButtonElement>(`[data-model-item="${P}/${M2}"]`)
    expect(modelBtn).not.toBeNull()
    await click(modelBtn!)
    expect(agent.setModel).toHaveBeenCalledWith({ sessionId: 's1', provider: P, model: M2 })
  })

  it('TC-ML-03 轻浮状态条左侧：运行环境胶囊条件显隐', async () => {
    // ① 未注入 runtimeEnv -> 不渲染
    await mountInput(TOUCH)
    expect(metaBar()!.querySelector('[data-runtime-env-badge]')).toBeNull()

    // ① 仅含本机 host 且会话绑定 host -> 不渲染
    mocks.runtimeEnv = {
      environments: [HOST_ENV],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID,
      onSwitchRuntimeEnv: vi.fn(async () => true)
    }
    act(() =>
      useChatStore.setState({
        sessions: [makeSession({ settings: { runtimeEnvId: HOST_ENVIRONMENT_ID } })]
      })
    )
    await mountInput(TOUCH)
    expect(metaBar()!.querySelector('[data-runtime-env-badge]')).toBeNull()

    // ② 存在自定义环境 -> 渲染且位于 [data-model-trigger] 之后
    mocks.runtimeEnv = {
      environments: [HOST_ENV, VM_ENV],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID,
      onSwitchRuntimeEnv: vi.fn(async () => true)
    }
    await mountInput(TOUCH)
    const modelTrigger = metaBar()!.querySelector('[data-model-trigger]')!
    const badgeWithCustom = metaBar()!.querySelector('[data-runtime-env-badge]')
    expect(badgeWithCustom).not.toBeNull()
    expect(isBefore(modelTrigger, badgeWithCustom!)).toBe(true)

    // ③ 仅本机环境但会话绑定非本机 ID -> 仍渲染
    mocks.runtimeEnv = {
      environments: [HOST_ENV],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID,
      onSwitchRuntimeEnv: vi.fn(async () => true)
    }
    act(() =>
      useChatStore.setState({
        sessions: [makeSession({ settings: { runtimeEnvId: 'env-custom' } })]
      })
    )
    await mountInput(TOUCH)
    expect(metaBar()!.querySelector('[data-runtime-env-badge]')).not.toBeNull()
  })

  it('TC-ML-04 轻浮状态条右侧：上下文用量环、百分比/紧凑数字与详情浮窗交互', async () => {
    // ① 有上限 + 已用量 -> 进度 svg + 25%，位于 pickers 之后
    useChatStore.setState({ maxContextTokens: 100_000 })
    idle({ context: { usedTokens: 25_000 } })
    await mountInput(TOUCH)

    const bar = metaBar()!
    const pickers = bar.querySelector('[data-composer-pickers]')!
    const ring = contextRing()
    expect(ring).not.toBeNull()
    expect(bar.contains(ring)).toBe(true)
    expect(isBefore(pickers, ring!)).toBe(true)
    expect(ring!.querySelector('svg')).not.toBeNull()
    expect(ring!.textContent).toContain('25%')

    // ③ 点击打开详情浮窗 -> 再点关闭 -> 外部 pointerdown 关闭 -> Escape 关闭
    await click(ring!)
    expect(contextPopover()).not.toBeNull()
    expect(contextPopover()!.textContent).toContain('25%')

    await click(ring!)
    expect(contextPopover()).toBeNull()

    await click(ring!)
    expect(contextPopover()).not.toBeNull()
    await act(async () => {
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })
    expect(contextPopover()).toBeNull()

    await click(ring!)
    expect(contextPopover()).not.toBeNull()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(contextPopover()).toBeNull()

    // ② maxContextTokens: 0, usedTokens: 12_400 -> 显示紧凑数字 12.4k
    act(() => useChatStore.setState({ maxContextTokens: 0 }))
    idle({ context: { usedTokens: 12_400 } })
    await flush()
    expect(contextRing()!.textContent).toContain('12.4k')

    // ④ 两者皆无且无 stale -> 不渲染 [data-context-ring]，左侧不受影响
    act(() => useChatStore.setState({ maxContextTokens: 0, usedContextTokens: null }))
    idle({ context: { usedTokens: null } })
    await flush()
    expect(contextRing()).toBeNull()
    expect(metaBar()!.querySelector('[data-model-trigger]')).not.toBeNull()
  })
})

// ─── 只读 / 环境失效 / 胶囊只读边界 ──────────────────────────────────────────

describe('旧格式只读与运行环境边界', () => {
  it('TC-ML-05 旧格式只读会话（legacy）不渲染状态条与单行胶囊，mid-session 切换正确消失与恢复', async () => {
    idle({ source: 'legacy', capabilities: { send: false, rollback: false, continue: false } })
    await mountInput(TOUCH)

    const legacyBanner = container.querySelector('[data-legacy-banner]')
    expect(legacyBanner).not.toBeNull()
    expect(legacyBanner!.textContent).toContain(en.chat.legacySessionReadOnly)
    expect(metaBar()).toBeNull()
    expect(singleRow()).toBeNull()
    expect(toolbar()).toBeNull()
    expect(textarea()).toBeNull()
    expect(wrap().hasAttribute('data-touch-single-row')).toBe(false)

    // 切到正常 durable 会话 -> 状态条与单行胶囊恢复
    idle({ source: 'durable', capabilities: { send: true, rollback: true, continue: true } })
    await flush()
    expect(container.querySelector('[data-legacy-banner]')).toBeNull()
    expect(metaBar()).not.toBeNull()
    expect(singleRow()).not.toBeNull()
    expect(textarea()).not.toBeNull()
    expect(wrap().hasAttribute('data-touch-single-row')).toBe(true)

    // 再切回 legacy -> 再次消失
    idle({ source: 'legacy', capabilities: { send: false, rollback: false, continue: false } })
    await flush()
    expect(container.querySelector('[data-legacy-banner]')).not.toBeNull()
    expect(metaBar()).toBeNull()
    expect(singleRow()).toBeNull()
    expect(wrap().hasAttribute('data-touch-single-row')).toBe(false)
  })

  it('TC-ML-06 绑定运行环境失效（missing）：警告态可见且可点击切换，切换后发送恢复', async () => {
    const onSwitchRuntimeEnv = vi.fn(async () => true)
    mocks.runtimeEnv = {
      environments: [HOST_ENV],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID,
      onSwitchRuntimeEnv
    }
    useChatStore.setState({
      sessions: [makeSession({ settings: { runtimeEnvId: 'env-deleted' } })]
    })
    await mountInput(TOUCH)

    // ① 警告态可点击按钮
    const badge = envBadge()
    expect(badge).not.toBeNull()
    expect(metaBar()!.contains(badge)).toBe(true)
    expect(badge!.tagName).toBe('BUTTON')
    expect(badge!.hasAttribute('data-runtime-env-missing')).toBe(true)
    expect(badge!.className).toContain('text-warning')
    expect(badge!.className).toContain('bg-warning/15')

    // ② 输入区阻断发送
    expect(textarea()!.disabled).toBe(true)
    expect(attachButton()).toBeNull()
    expect(sendButton()!.disabled).toBe(true)

    // ③ 点击胶囊选择 host -> 触发 onSwitchRuntimeEnv('s1', 'host')
    await click(badge!)
    const panel = document.body.querySelector('[data-runtime-env-picker-panel]')
    expect(panel).not.toBeNull()
    const hostOpt = panel!.querySelector(`[data-runtime-env-option="${HOST_ENVIRONMENT_ID}"]`)
    expect(hostOpt).not.toBeNull()
    await click(hostOpt!)
    expect(onSwitchRuntimeEnv).toHaveBeenCalledTimes(1)
    expect(onSwitchRuntimeEnv).toHaveBeenCalledWith('s1', HOST_ENVIRONMENT_ID)

    // ④ 切换成功后更新会话 runtimeEnvId 为 host -> 发送能力恢复
    act(() => {
      useChatStore.setState({
        sessions: [makeSession({ settings: { runtimeEnvId: HOST_ENVIRONMENT_ID } })]
      })
    })
    await flush()
    expect(textarea()!.disabled).toBe(false)
    expect(attachButton()).not.toBeNull()
    await type('hello after switch')
    expect(sendButton()!.disabled).toBe(false)
    await click(sendButton()!)
    expect(agent.prompt).toHaveBeenCalledTimes(1)
    expect(agent.prompt.mock.calls[0]![0]).toMatchObject({
      sessionId: 's1',
      text: 'hello after switch'
    })
  })

  it('TC-ML-07 运行环境胶囊只读边界：流式运行 / 关停中 / 无 onSwitchRuntimeEnv 均降级为静态 <span>', async () => {
    mocks.runtimeEnv = {
      environments: [HOST_ENV, VM_ENV],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID,
      onSwitchRuntimeEnv: vi.fn(async () => true)
    }
    await mountInput(TOUCH)
    expect(envBadge()!.tagName).toBe('BUTTON')

    // ① 流式运行中
    busy()
    await flush()
    expect(envBadge()!.tagName).toBe('SPAN')
    await click(envBadge()!)
    expect(document.body.querySelector('[data-runtime-env-picker-panel]')).toBeNull()

    // ① 关停中（isAgentClosing）
    idle()
    act(() => useChatStore.setState({ sessionClosing: { s1: true } }))
    await flush()
    expect(envBadge()!.tagName).toBe('SPAN')
    await click(envBadge()!)
    expect(document.body.querySelector('[data-runtime-env-picker-panel]')).toBeNull()

    // ② 宿主未提供 onSwitchRuntimeEnv
    act(() => useChatStore.setState({ sessionClosing: {} }))
    mocks.runtimeEnv = {
      environments: [HOST_ENV, VM_ENV],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID
    }
    await mountInput(TOUCH)
    expect(envBadge()!.tagName).toBe('SPAN')
    await click(envBadge()!)
    expect(document.body.querySelector('[data-runtime-env-picker-panel]')).toBeNull()
  })

  it('TC-ML-16 移动端非 legacy 只读（durable + capabilities.send: false）边界', async () => {
    idle({ source: 'durable', capabilities: { send: false, rollback: true, continue: true } })
    await mountInput(TOUCH)

    expect(container.querySelector('[data-legacy-banner]')).toBeNull()
    expect(metaBar()).not.toBeNull()
    expect(singleRow()).not.toBeNull()
    expect(attachButton()).toBeNull()
    expect(textarea()!.disabled).toBe(true)
    expect(sendButton()!.disabled).toBe(true)
  })
})

// ─── 共存场景 ────────────────────────────────────────────────────────────────

describe('单行胶囊与轻浮状态条的共存场景', () => {
  it('TC-ML-08 共存：图片预览 + 轻浮状态条 + 单行胶囊，纯图可直接发送', async () => {
    useChatStore.setState({
      pendingImages: [{ data: 'img1', mimeType: 'image/png', preview: 'data:image/png;img1' }]
    })
    await mountInput(TOUCH)

    const img = container.querySelector('img[src="data:image/png;img1"]')
    expect(img).not.toBeNull()
    expect(toolbar()).toBeNull()
    expect(isBefore(metaBar()!, img!)).toBe(true)
    expect(isBefore(img!, singleRow()!)).toBe(true)

    const send = sendButton()!
    expect(send.disabled).toBe(false)
    await click(send)
    expect(agent.prompt).toHaveBeenCalledTimes(1)
    expect(agent.prompt.mock.calls[0]![0]).toMatchObject({
      sessionId: 's1',
      images: [{ data: 'img1', mimeType: 'image/png' }]
    })
  })

  it('TC-ML-09 共存：中断横幅 + 轻浮状态条 + 单行胶囊，支持继续或发新消息', async () => {
    act(() => applySessionView('s1', V('s1', { source: 'durable', run: { state: 'interrupted' } })))
    await mountInput(TOUCH)

    const banner = container.querySelector('[data-interrupted-banner]')
    const continueBtn = container.querySelector<HTMLButtonElement>('[data-interrupted-continue]')
    expect(banner).not.toBeNull()
    expect(continueBtn).not.toBeNull()
    expect(isBefore(metaBar()!, banner!)).toBe(true)
    expect(isBefore(banner!, singleRow()!)).toBe(true)

    // 点击「继续」-> 调 agent.continue('s1')
    await click(continueBtn!)
    expect(agent.continue).toHaveBeenCalledWith('s1')

    // 输入新文本点发送 -> 调 agent.prompt
    await type('new turn')
    await click(sendButton()!)
    expect(agent.prompt).toHaveBeenCalledTimes(1)
    expect(agent.prompt.mock.calls[0]![0]).toMatchObject({ sessionId: 's1', text: 'new turn' })
  })

  it('TC-ML-10 共存：发送失败提示 + 轻浮状态条 + 单行胶囊，草稿恢复且再输入清除错误', async () => {
    agent.prompt.mockRejectedValueOnce(new Error('network boom'))
    await mountInput(TOUCH)

    await type('draft msg')
    await click(sendButton()!)

    const errBanner = container.querySelector('[data-send-error]')
    expect(errBanner).not.toBeNull()
    expect(errBanner!.textContent).toContain('network boom')
    expect(isBefore(errBanner!, singleRow()!)).toBe(true)
    expect(metaBar()).not.toBeNull()
    expect(store().inputText).toBe('draft msg')

    // 再次输入新字符 -> 错误提示清除，重试发送成功
    await type('draft msg retry')
    expect(container.querySelector('[data-send-error]')).toBeNull()
    await click(sendButton()!)
    expect(agent.prompt).toHaveBeenCalledTimes(2)
    expect(agent.prompt.mock.calls[1]![0]).toMatchObject({
      sessionId: 's1',
      text: 'draft msg retry'
    })
  })

  it('TC-ML-11 共存：脱敏提示行 + 轻浮状态条 + 单行胶囊，隐藏/忽略后收起', async () => {
    vi.useFakeTimers()
    redaction.inspect.mockResolvedValue([[{ start: 6, end: 17, category: 'API_KEY' }]])

    // fake timers 下挂载与输入（避免 flush 里 setTimeout 卡住）
    await act(async () => {
      const Area = InputArea as (props: InputAreaProps) => React.JSX.Element
      root.render(
        createElement(
          ChatHostContext.Provider,
          {
            value: {
              density: 'touch',
              models: mocks.models,
              runtimeEnv: mocks.runtimeEnv
            } as unknown as ChatHostValue
          },
          createElement(Area, { inline: true })
        )
      )
    })

    const el = textarea()!
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(el, 'token sk-12345678')
      el.selectionStart = el.selectionEnd = 17
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HINT_DEBOUNCE_MS + 20)
    })

    const hintBar = container.querySelector('[data-redaction-hints]')
    expect(hintBar).not.toBeNull()
    expect(isBefore(metaBar()!, hintBar!)).toBe(true)
    expect(isBefore(hintBar!, singleRow()!)).toBe(true)

    // 点击忽略 -> 提示行收起，仍可正常发送
    const dismissBtn = container.querySelector<HTMLButtonElement>('[data-redaction-hints-dismiss]')!
    await act(async () => {
      dismissBtn.click()
    })
    expect(container.querySelector('[data-redaction-hints]')).toBeNull()

    await act(async () => {
      sendButton()!.click()
    })
    expect(agent.prompt).toHaveBeenCalledTimes(1)
  })

  it('TC-ML-12 共存：待处理询问面板（accessory）+ 轻浮状态条 + 单行胶囊，停止与 steer 正常', async () => {
    const onResponse = vi.fn()
    await mountInput({
      ...TOUCH,
      accessory: createElement(PendingInputsPanel, { onResponse })
    })
    busy({ asks: [ASK] })
    await flush()

    const askCard = container.querySelector('[data-ask-card]')
    expect(askCard).not.toBeNull()
    expect(metaBar()).not.toBeNull()
    expect(isBefore(metaBar()!, askCard!)).toBe(true)
    expect(isBefore(askCard!, singleRow()!)).toBe(true)

    // 打字后 steer 键工作
    await type('steer while ask')
    const steer = steerButton()
    expect(steer).not.toBeNull()
    await click(steer!)
    expect(agent.steer).toHaveBeenCalledTimes(1)
    expect(agent.steer.mock.calls[0]![0]).toMatchObject({
      sessionId: 's1',
      text: 'steer while ask'
    })

    // 点击停止键调 agent.abort('s1')
    const stop = stopButton()
    expect(stop).not.toBeNull()
    await click(stop!)
    expect(agent.abort).toHaveBeenCalledWith('s1')
  })
})

// ─── 视口防挤入保护 & 桌面端回归 ─────────────────────────────────────────────

describe('视口防挤入保护与桌面端回归', () => {
  it('TC-ML-13 竖屏弹软键盘与横屏窄高视口防挤入保护', async () => {
    // ① 断言导出常量 COMPACT_LANDSCAPE_QUERY
    expect(COMPACT_LANDSCAPE_QUERY).toContain('(min-width: 560px)')
    expect(COMPACT_LANDSCAPE_QUERY).toContain('(max-height: 480px)')

    // ② 模拟竖屏弹软键盘（matchMedia 返回 false）
    mocks.runtimeEnv = {
      environments: [HOST_ENV, VM_ENV],
      defaultEnvironmentId: HOST_ENVIRONMENT_ID,
      onSwitchRuntimeEnv: vi.fn(async () => true)
    }
    useChatStore.setState({ maxContextTokens: 100_000 })
    idle({ context: { usedTokens: 25_000 } })
    mockMatchMedia(() => false)
    await mountInput({ ...TOUCH, inline: false })

    expect(wrap().hasAttribute('data-touch-single-row')).toBe(true)
    expect(wrap().hasAttribute('data-compact-single-row')).toBe(false)
    const row = singleRow()!
    expect(row.querySelector('[data-model-trigger]')).toBeNull()
    expect(row.querySelector('[data-runtime-env-badge]')).toBeNull()
    expect(row.querySelector('[data-context-ring]')).toBeNull()
    const bar = metaBar()!
    expect(bar.querySelector('[data-model-trigger]')).not.toBeNull()
    expect(bar.querySelector('[data-runtime-env-badge]')).not.toBeNull()
    expect(bar.querySelector('[data-context-ring]')).not.toBeNull()

    // ③ 即使 matchMedia 对 COMPACT_LANDSCAPE_QUERY 返回 true（手机横屏），density: 'touch' 仍走 data-touch-single-row
    mockMatchMedia((q) => q === COMPACT_LANDSCAPE_QUERY)
    await mountInput({ ...TOUCH, inline: false })
    expect(wrap().hasAttribute('data-touch-single-row')).toBe(true)
    expect(wrap().hasAttribute('data-compact-single-row')).toBe(false)
  })

  it.each<['compact' | 'omitted']>([['compact'], ['omitted']])(
    'TC-ML-14 桌面端（density: %s）两行布局回归',
    async (mode) => {
      mocks.runtimeEnv = {
        environments: [HOST_ENV, VM_ENV],
        defaultEnvironmentId: HOST_ENVIRONMENT_ID,
        onSwitchRuntimeEnv: vi.fn(async () => true)
      }
      useChatStore.setState({ maxContextTokens: 100_000 })
      idle({ context: { usedTokens: 25_000 } })
      await mountInput(mode === 'compact' ? { density: 'compact' } : {})

      expect(metaBar()).toBeNull()
      expect(wrap().hasAttribute('data-touch-single-row')).toBe(false)
      expect(singleRow()).toBeNull()

      const tb = toolbar()
      expect(tb).not.toBeNull()
      expect(isBefore(textarea()!, tb!)).toBe(true)
      expect(tb!.querySelector('button[data-attach-button]')).not.toBeNull()
      expect(tb!.querySelector('[data-composer-pickers]')).not.toBeNull()
      expect(tb!.querySelector('[data-context-ring]')).not.toBeNull()
      expect(tb!.contains(sendButton())).toBe(true)

      // 流式态停止键也位于 toolbar 内
      busy()
      await flush()
      expect(tb!.contains(stopButton())).toBe(true)
    }
  )
})

// ─── 上下文用量纯函数边界 ────────────────────────────────────────────────────

describe('formatCompactTokens 与百分比封顶边界', () => {
  it('TC-ML-15 formatCompactTokens 边界值与 ContextIndicator(subtle) 百分比封顶 100%', async () => {
    expect(formatCompactTokens(0)).toBe('0')
    expect(formatCompactTokens(999)).toBe('999')
    expect(formatCompactTokens(1000)).toBe('1k')
    expect(formatCompactTokens(12_400)).toBe('12.4k')
    expect(formatCompactTokens(100_000)).toBe('100k')
    expect(formatCompactTokens(1_200_000)).toBe('1.2M')
    expect(formatCompactTokens(-50)).toBe('0')

    await act(async () => {
      root.render(
        createElement(
          ChatHostContext.Provider,
          { value: { density: 'touch' } as ChatHostValue },
          createElement(ContextIndicator, {
            sessionId: 's1',
            fallbackMaxContextTokens: 100_000,
            fallbackUsedContextTokens: 150_000,
            subtle: true
          })
        )
      )
    })
    await flush()
    expect(contextRing()!.textContent).toContain('100%')
  })
})
