// @vitest-environment jsdom
/**
 * 输入框的内置命令 `/compact`（手动触发上下文压缩；jsdom）：
 *
 *   TC-18 斜杠补全菜单展示与同名覆盖：输入 `/` / `/com` 展示内置 `/compact` 与描述；同名项目命令/技能被覆盖，选中成 builtin 芯片且占位符切为 compact.placeholder
 *   TC-19 空闲态提交 `/compact`（无参数、带重点、芯片态+发送按钮）：调用 agent.compact，不调用 agent.prompt，成功后清空
 *   TC-20 运行中（isStreaming / run.state === 'busy'）严格拦截：Enter、steer 按钮、followUp 按钮均显示 compact.busy，不调用 steer/followUp/compact，保留输入
 *   TC-21 已在压缩中与中断态前端拦截：分别显示 compact.alreadyCompacting / compact.interrupted，不发往 prompt/steer/followUp/compact
 *   TC-22 后端全错误原因映射与异常兜底：8 种 reason + reject 均映射至对应 i18n 文案且保留输入
 *   TC-23 新建空会话（source === 'none'）、旧格式会话（source === 'legacy'）、不支持宿主及未选模型
 *   TC-24 异步返回前切换会话的草稿隔离：会话 A 返回 ok:true 不清空会话 B 的草稿
 *   TC-25 重点参数中的粘贴芯片展开与并发防连点
 *   TC-27 上下文用量环无点击压缩入口（验收护栏）：点击 [data-context-ring] 仅切换 tooltip，不触发 compact 且内部无按钮
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { AvailableModel, ProviderInfo } from '@shuvix/chat-protocol/types/provider'
import type { AgentCompactResult } from '@shuvix/chat-protocol/chatApi'
import { emptySessionView } from '@shuvix/chat-protocol/types/sessionView'

const hostModels = vi.hoisted(() => ({
  activeProvider: 'prov-1',
  activeModel: 'model-m'
}))

vi.mock('@shuvix/chat-ui', () => {
  const api = (): unknown => (globalThis as unknown as { window: { api: unknown } }).window.api
  return {
    getHostApi: api,
    getSessionChannelApi: api,
    useChatHost: () => ({
      models: {
        activeProvider: hostModels.activeProvider,
        activeModel: hostModels.activeModel,
        setActiveProvider: vi.fn(),
        setActiveModel: vi.fn()
      }
    })
  }
})

import { applySessionView, useChatStore } from '../../../stores/chatStore'
import { useModelCatalogStore } from '../../../stores/modelCatalogStore'
import { InputArea, type InputAreaProps } from '../InputArea'
import { V, assistant, resetStore, store, text, user } from '../../../__tests__/support/views'
import {
  composerShot,
  deferred,
  fakeLink,
  flush,
  longPaste,
  pasteInto,
  pressKey,
  typeInto,
  type Deferred
} from '../../../__tests__/support/sendFailure'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const P = 'prov-1'
const M = 'model-m'
const A = 's1'
const B = 's2'

let prompt: ReturnType<typeof vi.fn>
let steer: ReturnType<typeof vi.fn>
let followUp: ReturnType<typeof vi.fn>
let compact: ReturnType<typeof vi.fn>
let compactResults: Array<Deferred<AgentCompactResult>>

function buildApi(opts: { compact?: boolean } = {}): Record<string, unknown> {
  compactResults = []
  prompt = vi.fn(async () => ({ success: true }))
  steer = vi.fn(async () => ({ success: true }))
  followUp = vi.fn(async () => ({ success: true }))
  compact = vi.fn(() => {
    const next = deferred<AgentCompactResult>()
    compactResults.push(next)
    return next.promise
  })
  return {
    session: {
      list: vi.fn(async () => [row(A), row(B)]),
      create: vi.fn(async () => row('new-session')),
      delete: vi.fn(async () => ({}))
    },
    agent: {
      init: async () => ({ success: true }),
      prompt,
      steer,
      followUp,
      abort: vi.fn(async () => ({ success: true })),
      respondToInput: vi.fn(async () => ({ success: true })),
      setModel: vi.fn(async () => ({ success: true })),
      setThinkingLevel: vi.fn(async () => ({ success: true })),
      ...(opts.compact === false ? {} : { compact })
    },
    tools: { list: async () => [] },
    files: { scan: async () => ({ root: '/w/proj', paths: [], truncated: false }) },
    mentions: { listKnowledgeEntries: async () => [] },
    events: { subscribe: () => () => {} },
    app: { openSettings: () => {} },
    sync: fakeLink()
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
const MODEL: AvailableModel = {
  id: 'row-m',
  providerId: P,
  modelId: M,
  isEnabled: 1,
  sortOrder: 0,
  capabilities: '{}',
  providerName: 'openai'
}

const row = (
  id: string,
  settings: Record<string, unknown> = {}
): ReturnType<typeof store>['sessions'][number] => ({
  id,
  title: id,
  projectId: null,
  parentId: null,
  settings,
  createdAt: 0,
  updatedAt: 0,
  lastActiveAt: 0
})

let container: HTMLDivElement
let root: Root

async function mount(): Promise<void> {
  await act(async () => {
    const Area = InputArea as (props: InputAreaProps) => React.JSX.Element
    root.render(createElement(Area, { inline: true }))
  })
  await flush()
}

const textarea = (): HTMLTextAreaElement => container.querySelector('textarea')!
const shot = (): ReturnType<typeof composerShot> => composerShot(container)
const type = (value: string): Promise<void> => typeInto(textarea(), value)
const pressEnter = (): Promise<void> => pressKey(textarea(), 'Enter')
const sendError = (): string | null =>
  container.querySelector('[data-send-error]')?.textContent ?? null
const sendButton = (): HTMLButtonElement =>
  container.querySelector<HTMLButtonElement>(`button[title="${en.input.send}"]`)!
const steerButton = (): HTMLButtonElement =>
  container.querySelector<HTMLButtonElement>(`button[title="${en.queue.steerHint}"]`)!
const followUpButton = (): HTMLButtonElement =>
  container.querySelector<HTMLButtonElement>(`button[title="${en.queue.followUpHint}"]`)!

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click()
  })
  await flush()
}

async function settleCompact(result: AgentCompactResult, index = -1): Promise<void> {
  await act(async () => compactResults.at(index)!.resolve(result))
  await flush()
}

function seed(
  opts: {
    active?: string | null
    slashCommands?: ReturnType<typeof store>['slashCommands']
    maxContextTokens?: number
    view?: ReturnType<typeof V>
  } = {}
): void {
  const active = opts.active === undefined ? A : opts.active
  for (const sid of [A, B]) {
    store().setActiveSessionId(sid)
    store().setInputText('')
  }
  store().setActiveSessionId(active)
  resetStore(active)
  useChatStore.setState({
    sessions: [row(A), row(B)],
    slashCommands: opts.slashCommands ?? [],
    modelSupportsVision: false,
    maxContextTokens: opts.maxContextTokens ?? 0,
    composerRestoreRequest: null,
    welcomeEnabledTools: [],
    welcomeKnowledgeBases: null
  })
  if (active) {
    applySessionView(
      active,
      opts.view ??
        V(active, {
          messages: [user('u1', 'earlier', active), assistant('a1', [text('ok')], active)],
          run: { state: 'idle' }
        })
    )
  }
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
  Element.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  hostModels.activeProvider = P
  hostModels.activeModel = M
  ;(window as unknown as { api: unknown }).api = buildApi()
  useModelCatalogStore.setState({ loaded: true, providers: [PROVIDER], availableModels: [MODEL] })
  seed()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
})

describe('TC-18 斜杠补全菜单展示与同名覆盖', () => {
  it('TC-18 输入 / 或 /com 展示内置 /compact 与描述；同名项目命令/技能被覆盖，选中成 builtin 芯片且占位符切为 compact.placeholder', async () => {
    seed({
      slashCommands: [
        {
          commandId: 'compact',
          name: 'Project Compact',
          description: 'project override attempt',
          template: 'proj $ARGUMENTS',
          kind: 'project'
        },
        {
          commandId: 'compact',
          name: 'Skill Compact',
          description: 'skill override attempt',
          template: 'skill $ARGUMENTS',
          kind: 'skill'
        },
        {
          commandId: 'deploy',
          name: 'Deploy',
          description: 'deploy app',
          template: 'deploy $ARGUMENTS',
          kind: 'project'
        }
      ]
    })
    await mount()

    // 输入 `/` 浮层里只有一个 `/compact`，且描述为内置描述
    await type('/')
    const slashItems = [...container.querySelectorAll('button')].filter((b) =>
      b.textContent?.startsWith('/')
    )
    const compactItems = slashItems.filter((b) => b.textContent?.startsWith('/compact'))
    expect(compactItems).toHaveLength(1)
    expect(compactItems[0]!.textContent).toContain(en.compact.commandDescription)
    expect(compactItems[0]!.textContent).not.toContain('project override attempt')
    expect(compactItems[0]!.textContent).not.toContain('skill override attempt')

    // 输入 `/com` 过滤后选中，生成 builtin 芯片，占位符切换为 compact.placeholder
    await type('/com')
    const filtered = [...container.querySelectorAll('button')].filter((b) =>
      b.textContent?.startsWith('/compact')
    )
    expect(filtered).toHaveLength(1)
    await pressEnter()

    expect(shot()).toMatchObject({ text: '', slash: '/compact' })
    expect(textarea().placeholder).toBe(en.compact.placeholder)
    // 验证选中后的芯片按 builtin 处理（直接提交走 agent.compact 而非 agent.prompt）
    await pressEnter()
    expect(compact).toHaveBeenCalledTimes(1)
    expect(prompt).not.toHaveBeenCalled()
  })
})

describe('TC-19 空闲态提交 /compact（无参数 & 带重点 & 芯片态）', () => {
  it('TC-19 直输无参数、直输带重点、芯片态+点击发送按钮均调用 agent.compact，不调用 prompt，成功后清空', async () => {
    await mount()

    // 1) 直输 `/compact`（带前导空格绕过斜杠补全浮层，直接回车提交无参数态）
    await type(' /compact')
    expect(shot()).toMatchObject({ text: ' /compact', slash: null })
    await pressEnter()
    expect(compact).toHaveBeenCalledTimes(1)
    expect(compact).toHaveBeenLastCalledWith({ sessionId: A, instructions: undefined })
    expect(prompt).not.toHaveBeenCalled()
    await settleCompact({ ok: true })
    expect(shot()).toMatchObject({ text: '', slash: null })
    expect(sendError()).toBeNull()

    // 2) 直输 `/compact 保留报错堆栈` 回车
    await type('/compact 保留报错堆栈')
    await pressEnter()
    expect(compact).toHaveBeenCalledTimes(2)
    expect(compact).toHaveBeenLastCalledWith({ sessionId: A, instructions: '保留报错堆栈' })
    expect(prompt).not.toHaveBeenCalled()
    await settleCompact({ ok: true })
    expect(shot()).toMatchObject({ text: '', slash: null })

    // 3) 菜单选中芯片后输入重点并点发送按钮提交
    await type('/com')
    const item = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.startsWith('/compact')
    )!
    await click(item)
    expect(shot()).toMatchObject({ text: '', slash: '/compact' })
    await type('保留接口契约')
    await click(sendButton())
    expect(compact).toHaveBeenCalledTimes(3)
    expect(compact).toHaveBeenLastCalledWith({ sessionId: A, instructions: '保留接口契约' })
    expect(prompt).not.toHaveBeenCalled()
    await settleCompact({ ok: true })
    expect(shot()).toMatchObject({ text: '', slash: null })
  })
})

describe('TC-20 运行中严格拦截', () => {
  it('TC-20 流式生成期间 Enter / steer / followUp 均拦截并显示 compact.busy，绝不调用 steer/followUp/compact 且保留输入', async () => {
    applySessionView(
      A,
      V(A, {
        messages: [user('u1', 'hi', A), assistant('a1', [text('working')], A)],
        run: { state: 'busy' }
      })
    )
    await mount()

    await type('/compact 重点')
    expect(shot()).toMatchObject({ text: '重点', slash: '/compact' })

    // 1) 按 Enter
    await pressEnter()
    expect(sendError()).toBe(en.compact.busy)
    expect(steer).not.toHaveBeenCalled()
    expect(followUp).not.toHaveBeenCalled()
    expect(compact).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
    expect(shot()).toMatchObject({ text: '重点', slash: '/compact' })

    // 2) 点击「立即（steer）」按钮
    await click(steerButton())
    expect(sendError()).toBe(en.compact.busy)
    expect(steer).not.toHaveBeenCalled()
    expect(followUp).not.toHaveBeenCalled()
    expect(compact).not.toHaveBeenCalled()
    expect(shot()).toMatchObject({ text: '重点', slash: '/compact' })

    // 3) 点击「追加（followUp）」按钮
    await click(followUpButton())
    expect(sendError()).toBe(en.compact.busy)
    expect(steer).not.toHaveBeenCalled()
    expect(followUp).not.toHaveBeenCalled()
    expect(compact).not.toHaveBeenCalled()
    expect(shot()).toMatchObject({ text: '重点', slash: '/compact' })
  })
})

describe('TC-21 已在压缩中与中断态前端拦截', () => {
  it('TC-21a run.state === busy 且 run.compacting 有值 → 直接显示 compact.alreadyCompacting', async () => {
    applySessionView(
      A,
      V(A, {
        messages: [user('u1', 'hi', A), assistant('a1', [text('ok')], A)],
        run: { state: 'busy', compacting: { reason: 'manual', blocking: false, attempt: 1 } }
      })
    )
    await mount()

    await type('/compact 重点')
    await pressEnter()
    expect(sendError()).toBe(en.compact.alreadyCompacting)
    expect(compact).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
    expect(steer).not.toHaveBeenCalled()
    expect(followUp).not.toHaveBeenCalled()
  })

  it('TC-21b run.state === interrupted → 直接显示 compact.interrupted', async () => {
    applySessionView(
      A,
      V(A, {
        messages: [user('u1', 'hi', A)],
        run: { state: 'interrupted' }
      })
    )
    await mount()

    await type('/compact 重点')
    await pressEnter()
    expect(sendError()).toBe(en.compact.interrupted)
    expect(compact).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
    expect(steer).not.toHaveBeenCalled()
    expect(followUp).not.toHaveBeenCalled()
  })
})

describe('TC-22 后端全错误原因映射与异常兜底', () => {
  it.each<[string, AgentCompactResult | 'reject', string]>([
    [
      'nothing_to_compact',
      { ok: false, reason: 'nothing_to_compact' },
      en.compact.nothingToCompact
    ],
    ['busy', { ok: false, reason: 'busy' }, en.compact.busy],
    ['interrupted', { ok: false, reason: 'interrupted' }, en.compact.interrupted],
    [
      'already_compacting',
      { ok: false, reason: 'already_compacting' },
      en.compact.alreadyCompacting
    ],
    ['no_model', { ok: false, reason: 'no_model' }, en.compact.noModel],
    ['unsupported', { ok: false, reason: 'unsupported' }, en.compact.unsupported],
    ['closed', { ok: false, reason: 'closed' }, en.compact.closed],
    [
      'error',
      { ok: false, reason: 'error', error: 'boom' },
      en.compact.failed.replace('{{error}}', 'boom')
    ],
    ['reject', 'reject', en.compact.failed.replace('{{error}}', 'network down')]
  ])('TC-22 %s → 渲染对应文案且不清空输入框', async (_label, outcome, expectedText) => {
    await mount()
    await type('/compact 保留重点')
    await pressEnter()
    expect(compact).toHaveBeenCalledTimes(1)

    if (outcome === 'reject') {
      await act(async () => compactResults.at(-1)!.reject(new Error('network down')))
      await flush()
    } else {
      await settleCompact(outcome)
    }

    expect(sendError()).toBe(expectedText)
    expect(shot()).toMatchObject({ text: '保留重点', slash: '/compact' })
  })
})

describe('TC-23 新建空会话、旧格式会话、不支持宿主与未选模型', () => {
  it('TC-23a 宿主未提供 agent.compact → 斜杠菜单不出现 /compact', async () => {
    ;(window as unknown as { api: unknown }).api = buildApi({ compact: false })
    await mount()
    await type('/com')
    expect(container.textContent).not.toContain('/compact')
    await type('/compact hello')
    await pressEnter()
    expect(shot().slash).toBeNull()
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('TC-23b legacy 会话渲染只读横幅且无输入框', async () => {
    applySessionView(
      A,
      V(A, {
        source: 'legacy',
        capabilities: { send: false, rollback: false, continue: false },
        run: { state: 'idle' },
        messages: [user('u1', 'old', A)]
      })
    )
    await mount()
    expect(container.querySelector('[data-legacy-banner]')).not.toBeNull()
    expect(container.querySelector('textarea')).toBeNull()
  })

  it('TC-23c 新会话（source === none）输入 /compact 调用 agent.compact，不发往 prompt，返回 nothing_to_compact 展示提示', async () => {
    applySessionView(A, emptySessionView(A))
    await mount()
    await type('/compact ')
    await pressEnter()
    expect(compact).toHaveBeenCalledTimes(1)
    expect(compact).toHaveBeenCalledWith({ sessionId: A, instructions: undefined })
    expect(prompt).not.toHaveBeenCalled()
    await settleCompact({ ok: false, reason: 'nothing_to_compact' })
    expect(sendError()).toBe(en.compact.nothingToCompact)
  })

  it('TC-23d 未选模型时可点击发送按钮触发 compact，返回 no_model 展示 compact.noModel', async () => {
    hostModels.activeProvider = ''
    hostModels.activeModel = ''
    useModelCatalogStore.setState({ loaded: true, providers: [], availableModels: [] })
    await mount()

    await type('/compact ')
    expect(sendButton().disabled).toBe(false)
    await click(sendButton())
    expect(compact).toHaveBeenCalledTimes(1)
    expect(prompt).not.toHaveBeenCalled()
    await settleCompact({ ok: false, reason: 'no_model' })
    expect(sendError()).toBe(en.compact.noModel)
  })
})

describe('TC-24 异步返回前切换会话的草稿隔离', () => {
  it('TC-24 会话 A 发起 compact 后切到会话 B 输入草稿，A 返回 ok:true 时不清空 B 的草稿', async () => {
    applySessionView(
      B,
      V(B, {
        messages: [user('ub1', 'hello B', B)],
        run: { state: 'idle' }
      })
    )
    await mount()

    await type('/compact 保留 A 重点')
    await pressEnter()
    expect(compact).toHaveBeenCalledTimes(1)

    // 切换到会话 B 并输入新草稿
    await act(async () => store().setActiveSessionId(B))
    await flush()
    await type('draft in session B')
    expect(shot()).toMatchObject({ text: 'draft in session B', slash: null })

    // A 的 compact 完成
    await settleCompact({ ok: true })
    expect(store().activeSessionId).toBe(B)
    expect(shot()).toMatchObject({ text: 'draft in session B', slash: null })
  })
})

describe('TC-25 重点参数中的粘贴芯片展开与并发防连点', () => {
  it('TC-25 芯片态粘贴长文展开进 instructions；compact 未返回前再次回车不重复发出', async () => {
    await mount()

    await type('/compact ')
    await pasteInto(textarea(), longPaste('focus'))
    await pressEnter()
    expect(compact).toHaveBeenCalledTimes(1)

    const { instructions } = compact.mock.calls[0][0] as { instructions?: string }
    expect(instructions).toContain('focus 0')
    expect(instructions).toContain('focus 11')

    // 请求尚未返回，再次按回车不会触发第二次 compact
    await pressEnter()
    expect(compact).toHaveBeenCalledTimes(1)

    await settleCompact({ ok: true })
    expect(shot()).toMatchObject({ text: '', slash: null })
  })
})

describe('TC-27 上下文用量环无点击压缩入口（验收护栏）', () => {
  it('TC-27 点击 [data-context-ring] 仅切换 tooltip 显示，不触发 agent.compact 且内部无按钮', async () => {
    seed({
      maxContextTokens: 100_000,
      view: V(A, {
        messages: [user('u1', 'hi', A), assistant('a1', [text('ok')], A)],
        run: { state: 'idle' },
        context: { usedTokens: 50_000 }
      })
    })
    await mount()

    const ring = container.querySelector<HTMLElement>('[data-context-ring]')
    expect(ring).not.toBeNull()
    expect(ring!.querySelectorAll('button')).toHaveLength(0)

    const tooltip = ring!.querySelector<HTMLElement>('[data-context-tooltip]')
    expect(tooltip).not.toBeNull()
    expect(tooltip!.className).toContain('hidden')

    await click(ring!)
    expect(tooltip!.className).toContain('block')
    expect(tooltip!.className).not.toContain('hidden')
    expect(compact).not.toHaveBeenCalled()

    await click(ring!)
    expect(tooltip!.className).toContain('hidden')
    expect(compact).not.toHaveBeenCalled()
  })
})
