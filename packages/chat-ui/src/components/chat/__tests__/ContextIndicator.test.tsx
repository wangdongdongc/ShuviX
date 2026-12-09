// @vitest-environment jsdom
/**
 * ContextIndicator 单元测试与 DOM 测试（CI-01..10）：
 *
 *   - CI-01：`formatCompactTokens` 边界值
 *   - CI-02：入口渲染（桌面环+百分比 vs 触屏仅环 vs 空态隐藏 vs stale 小点）
 *   - CI-03：Portal 浮窗挂到 `document.body`，点击触发/外部点击/`Escape` 开关，`sessionId === null` 不展开
 *   - CI-04：浮窗完整展示（容量总览、4 类堆叠段、自动压缩阈值刻度线与剩余/已达文案、2×2 明细、缓存命中行、已压缩次数徽标）
 *   - CI-05：冻结系统提示词来源清单（按序渲染、`file` 优先、`sourceStale`、`sourcePending` 显示 `—`、未冻结时隐藏）
 *   - CI-06：「压缩上下文」按钮状态与 `ok` / `nothing_to_compact` / `busy` / `already_compacting` / reject 反馈
 *   - CI-07：「重建提示词」按钮仅在 `hasStale && !!rebuildPrompt` 显示，空闲可点/运行中禁用，处理 `success` / `busy` / reject
 *   - CI-08：精简宿主降级（无 `HostApi` 或无 `contextStatus`）以及空快照 + 非零 `fallbackUsedContextTokens` 场景（走单条兜底进度条且隐藏空明细）
 *   - CI-09：切换会话自动收起浮窗 + 异步竞态防护（旧会话慢回包不覆盖新会话；同会话先发慢回包不覆盖后发快回包）
 *   - CI-10：自动刷新触发时机（`modelKey` 变化、`isStreaming` 结束、`focus`、`visibilitychange`；运行中触发 `focus` 不发请求）
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import {
  emptySessionContextStatus,
  type SessionContextStatus,
  type SystemPromptSectionDiff
} from '@shuvix/chat-protocol/contextStatus'
import type {
  RebuildSystemPromptResult,
  SystemPromptSectionKey
} from '@shuvix/chat-protocol/systemPromptStatus'
import type { AgentCompactResult } from '@shuvix/chat-protocol/chatApi'
import {
  ChatHostContext,
  type ChatDensity,
  type ChatHostValue
} from '../../../host/chatHostContext'
import { applySessionView } from '../../../stores/chatStore'
import { V, resetStore } from '../../../__tests__/support/views'
import {
  ContextIndicator,
  formatCompactTokens,
  type ContextIndicatorProps
} from '../ContextIndicator'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeStatus(overrides: Partial<SessionContextStatus> = {}): SessionContextStatus {
  return {
    ...emptySessionContextStatus(200_000, 167_232),
    usedTokens: 50_000,
    measured: true,
    breakdown: {
      systemPrompt: 5_000,
      tools: 10_000,
      messages: 25_000,
      toolResults: 10_000
    },
    toolCount: 8,
    promptFrozen: true,
    promptSections: [
      { key: 'persona', stale: false, tokens: 3_000 },
      { key: 'claude_md', file: 'CLAUDE.md', stale: false, tokens: 2_000 }
    ],
    systemPrompt: { frozen: true, stale: [] },
    ...overrides
  }
}

function makeHostValue(density: ChatDensity): ChatHostValue {
  return {
    appearance: {
      theme: 'light',
      darkTheme: 'dark',
      lightTheme: 'light',
      fontSize: 14,
      focusMode: false
    },
    models: {
      activeProvider: 'prov',
      activeModel: 'model-1',
      setActiveProvider: vi.fn(),
      setActiveModel: vi.fn()
    },
    density
  }
}

// ─── 替身后端 ───

let answers: Record<string, SessionContextStatus>
let held: { sessionId: string; reply: Deferred<SessionContextStatus> }[] | null
let diffHeld:
  | {
      sessionId: string
      key: SystemPromptSectionKey
      reply: Deferred<SystemPromptSectionDiff | null>
    }[]
  | null
let diffReply: Deferred<SystemPromptSectionDiff | null>
let compactReply: Deferred<AgentCompactResult>
let rebuildReply: Deferred<RebuildSystemPromptResult>

const contextStatus = vi.fn((sessionId: string): Promise<SessionContextStatus> => {
  if (held) {
    const reply = deferred<SessionContextStatus>()
    held.push({ sessionId, reply })
    return reply.promise
  }
  return Promise.resolve(answers[sessionId] ?? emptySessionContextStatus())
})

const systemPromptDiff = vi.fn(
  (sessionId: string, key: SystemPromptSectionKey): Promise<SystemPromptSectionDiff | null> => {
    if (diffHeld) {
      const reply = deferred<SystemPromptSectionDiff | null>()
      diffHeld.push({ sessionId, key, reply })
      return reply.promise
    }
    return diffReply.promise
  }
)

const compact = vi.fn(
  (_params: { sessionId: string }): Promise<AgentCompactResult> => compactReply.promise
)

const rebuildSystemPrompt = vi.fn(
  (_sessionId: string): Promise<RebuildSystemPromptResult> => rebuildReply.promise
)

function installHost(
  agent: Record<string, unknown> = {
    contextStatus,
    systemPromptDiff,
    compact,
    rebuildSystemPrompt
  }
): void {
  ;(window as unknown as { api: unknown }).api = { agent }
}

function removeHost(): void {
  delete (window as unknown as { api?: unknown }).api
}

let counter = 0
const fresh = (label: string): string => `${label}-${++counter}`

// ─── 挂载与 DOM 辅助 ───

let container: HTMLDivElement
let root: Root
let visibility: DocumentVisibilityState = 'visible'

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function renderIndicator(
  props: Partial<ContextIndicatorProps> & { sessionId: string | null },
  options: { density?: ChatDensity } = {}
): Promise<void> {
  const fullProps: ContextIndicatorProps = {
    fallbackMaxContextTokens: 0,
    fallbackUsedContextTokens: null,
    ...props
  }
  const el = options.density
    ? createElement(
        ChatHostContext.Provider,
        { value: makeHostValue(options.density) },
        createElement(ContextIndicator, fullProps)
      )
    : createElement(ContextIndicator, fullProps)
  await act(async () => {
    root.render(el)
  })
  await flush()
}

const trigger = (): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>('[data-context-indicator]')
const popover = (): HTMLElement | null => document.body.querySelector('[data-context-popover]')
const compactBtn = (): HTMLButtonElement | null =>
  popover()?.querySelector<HTMLButtonElement>('[data-context-compact]') ?? null
const rebuildBtn = (): HTMLButtonElement | null =>
  popover()?.querySelector<HTMLButtonElement>('[data-context-rebuild]') ?? null
const viewDiffBtn = (key: string): HTMLButtonElement | null =>
  popover()?.querySelector<HTMLButtonElement>(`[data-context-view-diff="${key}"]`) ?? null
const diffBackdrop = (): HTMLElement | null =>
  document.body.querySelector<HTMLElement>('[data-context-diff-backdrop]')
const diffDialog = (): HTMLElement | null =>
  document.body.querySelector<HTMLElement>('[data-context-diff-dialog]')
const diffCloseBtn = (): HTMLButtonElement | null =>
  diffDialog()?.querySelector<HTMLButtonElement>('[data-context-diff-close]') ?? null
const diffRebuildBtn = (): HTMLButtonElement | null =>
  diffDialog()?.querySelector<HTMLButtonElement>('[data-context-diff-rebuild]') ?? null

async function mouseDown(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
  })
  await flush()
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
  await flush()
}

async function openPopover(): Promise<HTMLElement> {
  if (!popover()) {
    expect(trigger()).not.toBeNull()
    await click(trigger()!)
  }
  const pop = popover()
  expect(pop).not.toBeNull()
  return pop!
}

async function pointerDown(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new Event('pointerdown', { bubbles: true }))
  })
}

async function pressKey(key: string): Promise<void> {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
}

async function focusWindow(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new Event('focus'))
  })
  await flush()
}

async function setVisibility(state: DocumentVisibilityState): Promise<void> {
  visibility = state
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await flush()
}

async function setRunState(sessionId: string, state: 'busy' | 'idle'): Promise<void> {
  await act(async () => {
    applySessionView(sessionId, V(sessionId, { run: { state } }))
  })
  await flush()
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false },
    showSupportNotice: false
  })
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibility
  })
})

beforeEach(() => {
  answers = {}
  held = null
  diffHeld = null
  diffReply = deferred()
  compactReply = deferred()
  rebuildReply = deferred()
  visibility = 'visible'
  contextStatus.mockClear()
  systemPromptDiff.mockClear()
  compact.mockClear()
  rebuildSystemPrompt.mockClear()
  installHost()
  resetStore(null)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
})

describe('ContextIndicator · 纯工具函数', () => {
  it('CI-01 formatCompactTokens 边界值', () => {
    expect(formatCompactTokens(-50)).toBe('0')
    expect(formatCompactTokens(0)).toBe('0')
    expect(formatCompactTokens(640)).toBe('640')
    expect(formatCompactTokens(999)).toBe('999')
    expect(formatCompactTokens(1000)).toBe('1k')
    expect(formatCompactTokens(12_400)).toBe('12.4k')
    expect(formatCompactTokens(99_949)).toBe('99.9k')
    expect(formatCompactTokens(100_000)).toBe('100k')
    expect(formatCompactTokens(167_232)).toBe('167k')
    expect(formatCompactTokens(200_000)).toBe('200k')
    expect(formatCompactTokens(1_000_000)).toBe('1M')
    expect(formatCompactTokens(1_200_000)).toBe('1.2M')
  })
})

describe('ContextIndicator · 入口与 Portal 开关', () => {
  it('CI-02 入口渲染：桌面环+百分比、触屏仅环、空态隐藏、stale 小点', async () => {
    // 空态隐藏
    const emptySid = fresh('ci02-empty')
    answers[emptySid] = emptySessionContextStatus()
    await renderIndicator({ sessionId: emptySid })
    expect(trigger()).toBeNull()

    // 桌面模式：环 + 百分比（50k / 200k = 25%），无 stale 小点
    const sid = fresh('ci02-desktop')
    answers[sid] = makeStatus()
    await renderIndicator({ sessionId: sid }, { density: 'compact' })
    expect(trigger()).not.toBeNull()
    expect(trigger()!.querySelector('svg')).not.toBeNull()
    expect(trigger()!.textContent).toContain('25%')
    expect(trigger()!.querySelector('[data-context-stale-dot]')).toBeNull()

    // 触屏模式：仅有环，无百分比文字
    await renderIndicator({ sessionId: sid }, { density: 'touch' })
    expect(trigger()!.querySelector('svg')).not.toBeNull()
    expect(trigger()!.textContent).toBe('')

    // stale 时显示小点并标记 data-context-stale
    const staleSid = fresh('ci02-stale')
    answers[staleSid] = makeStatus({
      systemPrompt: {
        frozen: true,
        stale: [{ key: 'persona' }, { key: 'claude_md', file: 'CLAUDE.md' }]
      }
    })
    await renderIndicator({ sessionId: staleSid }, { density: 'compact' })
    expect(trigger()!.querySelector('[data-context-stale-dot]')).not.toBeNull()
    expect(trigger()!.getAttribute('data-context-stale')).toBe('persona claude_md')
  })

  it('CI-03 Portal 浮窗挂到 document.body，点击触发/外部点击/Escape 开关，sessionId === null 不展开', async () => {
    // sessionId === null（有兜底窗口时显示入口，但点击不展开）
    await renderIndicator({
      sessionId: null,
      fallbackMaxContextTokens: 200_000,
      fallbackUsedContextTokens: 20_000
    })
    expect(trigger()).not.toBeNull()
    await click(trigger()!)
    expect(popover()).toBeNull()

    // 正常会话点击展开，Portal 挂在 document.body
    const sid = fresh('ci03')
    answers[sid] = makeStatus()
    await renderIndicator({ sessionId: sid })
    const pop = await openPopover()
    expect(pop.parentElement).toBe(document.body)
    expect(container.contains(pop)).toBe(false)
    expect(pop.getAttribute('role')).toBe('dialog')
    expect(trigger()!.getAttribute('aria-expanded')).toBe('true')

    // 浮窗内部 pointerdown 与其他按键不关闭
    await pointerDown(pop)
    expect(popover()).not.toBeNull()
    await pressKey('Enter')
    expect(popover()).not.toBeNull()

    // 外部点击关闭
    const outside = document.createElement('div')
    document.body.appendChild(outside)
    await pointerDown(outside)
    expect(popover()).toBeNull()
    expect(trigger()!.getAttribute('aria-expanded')).toBe('false')

    // 再次打开后按 Escape 关闭
    await openPopover()
    await pressKey('Escape')
    expect(popover()).toBeNull()
  })
})

describe('ContextIndicator · 浮窗内容展示', () => {
  it('CI-04 浮窗完整展示：容量总览、4 类堆叠段、自动压缩阈值刻度线与剩余/已达文案、2×2 明细、缓存命中行、已压缩次数徽标', async () => {
    const sid = fresh('ci04')
    answers[sid] = makeStatus({
      usedTokens: 50_000,
      measured: true,
      contextWindow: 200_000,
      autoCompactThreshold: 167_232,
      breakdown: {
        systemPrompt: 5_000,
        tools: 10_000,
        messages: 25_000,
        toolResults: 10_000
      },
      cache: {
        input: 4_000,
        cacheRead: 40_000,
        cacheWrite: 6_000,
        hitRate: 0.8
      },
      compactionCount: 2,
      toolCount: 8
    })
    await renderIndicator({ sessionId: sid })
    const pop = await openPopover()

    // 容量总览与已压缩次数徽标
    expect(pop.textContent).toContain('50k')
    expect(pop.textContent).toContain('/ 200k')
    expect(pop.textContent).toContain('25%')
    const badge = pop.querySelector('[data-context-compaction-count="2"]')
    expect(badge).not.toBeNull()
    expect(badge!.textContent).toBe('Compacted 2×')

    // 4 类堆叠段
    expect(pop.querySelector('[data-context-segment="systemPrompt"]')).not.toBeNull()
    expect(pop.querySelector('[data-context-segment="tools"]')).not.toBeNull()
    expect(pop.querySelector('[data-context-segment="messages"]')).not.toBeNull()
    expect(pop.querySelector('[data-context-segment="toolResults"]')).not.toBeNull()

    // 自动压缩阈值刻度线与剩余文案（167232 - 50000 = 117232 → 117k）
    expect(pop.querySelector('[data-context-threshold-mark]')).not.toBeNull()
    expect(pop.textContent).toContain('Auto-compact at 167k')
    expect(pop.textContent).toContain('117k until auto-compact')

    // 2×2 明细
    const breakdown = pop.querySelector('[data-context-breakdown]')
    expect(breakdown).not.toBeNull()
    expect(breakdown!.textContent).toContain('System prompt')
    expect(breakdown!.textContent).toContain('Tools (8)')
    expect(breakdown!.textContent).toContain('Messages')
    expect(breakdown!.textContent).toContain('Tool results')

    // 缓存命中行（rate: 80%，read: 40k，input+cacheWrite: 10k）
    const cacheEl = pop.querySelector('[data-context-cache]')
    expect(cacheEl).not.toBeNull()
    expect(cacheEl!.textContent).toContain('Prompt cache 80%')
    expect(cacheEl!.textContent).toContain('40k cached · 10k new')

    // 已达自动压缩阈值 & 未计量估算标记
    answers[sid] = makeStatus({
      usedTokens: 170_000,
      measured: false,
      contextWindow: 200_000,
      autoCompactThreshold: 167_232
    })
    await focusWindow()
    expect(popover()!.textContent).toContain('Auto-compact threshold reached')
    expect(popover()!.textContent).toContain('(est.)')
  })

  it('CI-05 冻结系统提示词来源清单：按序渲染、file 优先、sourceStale、sourcePending 显示 —、未冻结时隐藏', async () => {
    const sid = fresh('ci05')
    answers[sid] = makeStatus({
      promptFrozen: true,
      promptSections: [
        { key: 'persona', stale: false, tokens: 1200 },
        { key: 'claude_md', file: 'CLAUDE.local.md', stale: true, tokens: 800 },
        { key: 'bot_profile', stale: true, tokens: 0 }
      ],
      systemPrompt: {
        frozen: true,
        stale: [{ key: 'claude_md', file: 'CLAUDE.local.md' }, { key: 'bot_profile' }]
      }
    })
    await renderIndicator({ sessionId: sid })
    const pop = await openPopover()

    const sourcesBox = pop.querySelector('[data-context-sources]')
    expect(sourcesBox).not.toBeNull()
    const rows = Array.from(sourcesBox!.querySelectorAll<HTMLElement>('[data-context-source]'))
    expect(rows.map((r) => r.getAttribute('data-context-source'))).toEqual([
      'persona',
      'claude_md',
      'bot_profile'
    ])

    // persona 未过期，显示 1.2k
    expect(rows[0]!.getAttribute('data-stale')).toBeNull()
    expect(rows[0]!.textContent).toContain(en.systemPrompt.source.persona)
    expect(rows[0]!.textContent).toContain('1.2k')

    // claude_md 使用 file 字段优先，stale 且 tokens > 0 → sourceStale
    expect(rows[1]!.getAttribute('data-stale')).toBe('true')
    expect(rows[1]!.textContent).toContain('CLAUDE.local.md')
    expect(rows[1]!.textContent).toContain(en.context.sourceStale)
    expect(rows[1]!.textContent).toContain('800')

    // bot_profile 新增待加入：stale 且 tokens === 0 → sourcePending 且显示 —
    expect(rows[2]!.getAttribute('data-stale')).toBe('true')
    expect(rows[2]!.textContent).toContain(en.context.sourcePending)
    expect(rows[2]!.textContent).toContain('—')

    // 未冻结时隐藏来源清单
    const unfrozenSid = fresh('ci05-unfrozen')
    answers[unfrozenSid] = makeStatus({
      promptFrozen: false,
      promptSections: [{ key: 'persona', stale: false, tokens: 1000 }],
      systemPrompt: { frozen: false, stale: [] }
    })
    await renderIndicator({ sessionId: unfrozenSid })
    const pop2 = await openPopover()
    expect(pop2.querySelector('[data-context-sources]')).toBeNull()
  })
})

describe('ContextIndicator · 快捷操作（压缩 & 重建提示词）', () => {
  it('CI-06 压缩上下文按钮状态与 ok / nothing_to_compact / busy / already_compacting / reject 反馈', async () => {
    const sid = fresh('ci06')
    resetStore(sid)

    // usedTokens === 0 时按钮禁用
    answers[sid] = emptySessionContextStatus(200_000, 167_232)
    await renderIndicator({ sessionId: sid })
    await openPopover()
    expect(compactBtn()!.disabled).toBe(true)

    // usedTokens > 0 且空闲 → 可点
    answers[sid] = makeStatus()
    await focusWindow()
    expect(compactBtn()!.disabled).toBe(false)

    // 1. nothing_to_compact
    compactReply = deferred()
    await click(compactBtn()!)
    expect(compact).toHaveBeenCalledWith({ sessionId: sid })
    expect(compactBtn()!.disabled).toBe(true)
    await act(async () => compactReply.resolve({ ok: false, reason: 'nothing_to_compact' }))
    await flush()
    expect(popover()).not.toBeNull()
    expect(popover()!.querySelector('[data-context-compact-notice]')!.textContent).toBe(
      en.context.compactNothing
    )

    // 2. busy
    compactReply = deferred()
    await click(compactBtn()!)
    await act(async () => compactReply.resolve({ ok: false, reason: 'busy' }))
    await flush()
    expect(popover()!.querySelector('[data-context-compact-notice]')!.textContent).toBe(
      en.context.compactBusy
    )

    // 3. already_compacting
    compactReply = deferred()
    await click(compactBtn()!)
    await act(async () => compactReply.resolve({ ok: false, reason: 'already_compacting' }))
    await flush()
    expect(popover()!.querySelector('[data-context-compact-notice]')!.textContent).toBe(
      en.context.compactBusy
    )

    // 4. reject → compactFailed
    compactReply = deferred()
    await click(compactBtn()!)
    await act(async () => compactReply.reject(new Error('ipc failure')))
    await flush()
    expect(popover()!.querySelector('[data-context-compact-notice]')!.textContent).toBe(
      en.context.compactFailed
    )

    // 5. ok: true → 自动收起浮窗并刷新
    const queriesBeforeOk = contextStatus.mock.calls.length
    compactReply = deferred()
    await click(compactBtn()!)
    await act(async () => compactReply.resolve({ ok: true }))
    await flush()
    expect(popover()).toBeNull()
    expect(contextStatus.mock.calls.length).toBeGreaterThan(queriesBeforeOk)
  })

  it('CI-07 重建提示词按钮仅在 hasStale && !!rebuildPrompt 显示，空闲可点/运行中禁用，处理 success / busy / reject', async () => {
    const sid = fresh('ci07')
    resetStore(sid)

    // 无 stale → 不显示重建按钮
    answers[sid] = makeStatus({ systemPrompt: { frozen: true, stale: [] } })
    await renderIndicator({ sessionId: sid })
    await openPopover()
    expect(rebuildBtn()).toBeNull()

    // 有 stale 但宿主无 rebuildSystemPrompt → 不显示
    installHost({ contextStatus, compact })
    answers[sid] = makeStatus({
      promptSections: [{ key: 'persona', stale: true, tokens: 1000 }],
      systemPrompt: { frozen: true, stale: [{ key: 'persona' }] }
    })
    await renderIndicator({ sessionId: sid })
    await focusWindow()
    expect(rebuildBtn()).toBeNull()

    // 恢复 rebuildSystemPrompt → 显示且空闲可点
    installHost({ contextStatus, compact, rebuildSystemPrompt })
    await renderIndicator({ sessionId: sid })
    await openPopover()
    expect(rebuildBtn()).not.toBeNull()
    expect(rebuildBtn()!.disabled).toBe(false)

    // 运行中禁用
    await setRunState(sid, 'busy')
    expect(rebuildBtn()!.disabled).toBe(true)
    expect(popover()!.querySelector('[data-context-stale-hint]')!.textContent).toBe(
      en.systemPrompt.rebuildBusy
    )
    await setRunState(sid, 'idle')
    expect(rebuildBtn()!.disabled).toBe(false)

    // 1. busy 响应 → 显示 rebuildBusy，不触发 refresh
    const callsBeforeBusy = contextStatus.mock.calls.length
    rebuildReply = deferred()
    await click(rebuildBtn()!)
    await act(async () => rebuildReply.resolve({ success: false, reason: 'busy' }))
    await flush()
    expect(popover()!.querySelector('[data-context-stale-hint]')!.textContent).toBe(
      en.systemPrompt.rebuildBusy
    )
    expect(contextStatus.mock.calls.length).toBe(callsBeforeBusy)

    // 2. success → 刷新状态
    const callsBeforeSuccess = contextStatus.mock.calls.length
    rebuildReply = deferred()
    await click(rebuildBtn()!)
    await act(async () => rebuildReply.resolve({ success: true }))
    await flush()
    expect(rebuildSystemPrompt).toHaveBeenCalledWith(sid)
    expect(contextStatus.mock.calls.length).toBe(callsBeforeSuccess + 1)

    // 3. reject → 仍刷新且不产生未处理 rejection
    await openPopover()
    const callsBeforeReject = contextStatus.mock.calls.length
    rebuildReply = deferred()
    await click(rebuildBtn()!)
    await act(async () => rebuildReply.reject(new Error('rebuild exploded')))
    await flush()
    expect(contextStatus.mock.calls.length).toBe(callsBeforeReject + 1)
  })
})

describe('ContextIndicator · 降级、切换会话竞态与自动刷新', () => {
  it('CI-08 精简宿主降级（无 HostApi 或无 contextStatus）以及空快照 + 非零 fallbackUsedContextTokens 走单条兜底进度条且隐藏空明细', async () => {
    // 1. 无 HostApi 降级
    removeHost()
    const sidNoHost = fresh('ci08-nohost')
    await renderIndicator({
      sessionId: sidNoHost,
      fallbackMaxContextTokens: 100_000,
      fallbackUsedContextTokens: 30_000
    })
    expect(contextStatus).not.toHaveBeenCalled()
    expect(trigger()!.textContent).toContain('30%')
    const pop1 = await openPopover()
    expect(pop1.querySelector('[data-context-breakdown]')).toBeNull()
    expect(pop1.querySelectorAll('[data-context-segment]')).toHaveLength(0)
    await pressKey('Escape')

    // 2. HostApi 无 contextStatus 降级
    installHost({})
    const sidSlim = fresh('ci08-slim')
    await renderIndicator({
      sessionId: sidSlim,
      fallbackMaxContextTokens: 200_000,
      fallbackUsedContextTokens: 40_000
    })
    expect(trigger()!.textContent).toContain('20%')

    // 3. 完整宿主返回空快照（usedTokens: 0, promptFrozen: false, breakdown 全 0）+ 非零 fallbackUsedContextTokens
    installHost()
    const sidEmptySnap = fresh('ci08-emptysnap')
    answers[sidEmptySnap] = emptySessionContextStatus(200_000, 167_232)
    await renderIndicator({
      sessionId: sidEmptySnap,
      fallbackMaxContextTokens: 200_000,
      fallbackUsedContextTokens: 50_000
    })
    // 使用 fallbackUsedContextTokens = 50_000 → 25%
    expect(trigger()!.textContent).toContain('25%')
    const pop3 = await openPopover()
    // 隐藏空明细，走单条兜底进度条（无 4 类堆叠段）
    expect(pop3.querySelector('[data-context-breakdown]')).toBeNull()
    expect(pop3.querySelectorAll('[data-context-segment]')).toHaveLength(0)
    const fallbackBar = pop3.querySelector<HTMLElement>('.bg-accent\\/65')
    expect(fallbackBar).not.toBeNull()
    expect(fallbackBar!.style.width).toBe('25%')
  })

  it('CI-09 切换会话自动收起浮窗 + 异步竞态防护（跨会话与同会话乱序回包）', async () => {
    const a = fresh('ci09-a')
    const b = fresh('ci09-b')
    answers[a] = makeStatus({ usedTokens: 20_000, contextWindow: 200_000 })
    answers[b] = makeStatus({ usedTokens: 80_000, contextWindow: 200_000 })

    // 1. A 打开浮窗 → 切到 B → 自动收起
    await renderIndicator({ sessionId: a })
    await openPopover()
    expect(popover()).not.toBeNull()
    await renderIndicator({ sessionId: b })
    expect(popover()).toBeNull()

    // 2. 跨会话异步竞态：A 先发慢回包，切到 B 发快回包，B 先落定，A 迟到不覆盖 B
    const c = fresh('ci09-c')
    const d = fresh('ci09-d')
    held = []
    await renderIndicator({ sessionId: c })
    await renderIndicator({ sessionId: d })
    expect(held.map((h) => h.sessionId)).toEqual([c, d])

    await act(async () =>
      held![1]!.reply.resolve(makeStatus({ usedTokens: 100_000, contextWindow: 200_000 }))
    )
    await flush()
    expect(trigger()!.textContent).toContain('50%')

    await act(async () =>
      held![0]!.reply.resolve(makeStatus({ usedTokens: 20_000, contextWindow: 200_000 }))
    )
    await flush()
    expect(trigger()!.textContent).toContain('50%')

    // 3. 同会话异步竞态：先发慢回包不覆盖后发快回包
    held = []
    await focusWindow() // req 0
    await focusWindow() // req 1
    expect(held.map((h) => h.sessionId)).toEqual([d, d])

    await act(async () =>
      held![1]!.reply.resolve(makeStatus({ usedTokens: 140_000, contextWindow: 200_000 }))
    )
    await flush()
    expect(trigger()!.textContent).toContain('70%')

    await act(async () =>
      held![0]!.reply.resolve(makeStatus({ usedTokens: 10_000, contextWindow: 200_000 }))
    )
    await flush()
    expect(trigger()!.textContent).toContain('70%')
  })

  it('CI-10 自动刷新触发时机：modelKey 变化、isStreaming 结束、focus、visibilitychange；运行中 focus 不发请求', async () => {
    const sid = fresh('ci10')
    resetStore(sid)
    answers[sid] = makeStatus()

    await renderIndicator({ sessionId: sid, modelKey: 'prov/m1' })
    expect(contextStatus).toHaveBeenCalledTimes(1)

    // modelKey 变化 → 刷新
    await renderIndicator({ sessionId: sid, modelKey: 'prov/m2' })
    expect(contextStatus).toHaveBeenCalledTimes(2)

    // window focus → 刷新
    await focusWindow()
    expect(contextStatus).toHaveBeenCalledTimes(3)

    // visibilitychange: hidden 不刷，visible 刷
    await setVisibility('hidden')
    expect(contextStatus).toHaveBeenCalledTimes(3)
    await setVisibility('visible')
    expect(contextStatus).toHaveBeenCalledTimes(4)

    // 运行中（isStreaming = true）触发 focus / visibilitychange 不发请求
    await setRunState(sid, 'busy')
    await focusWindow()
    await setVisibility('hidden')
    await setVisibility('visible')
    expect(contextStatus).toHaveBeenCalledTimes(4)

    // isStreaming 结束 → 自动刷新一次
    await setRunState(sid, 'idle')
    expect(contextStatus).toHaveBeenCalledTimes(5)
  })
})

describe('ContextIndicator · 系统提示词段落 Diff 对话框（SPD-UI-01..07）', () => {
  function makeStaleStatus(): SessionContextStatus {
    return makeStatus({
      promptFrozen: true,
      promptSections: [
        { key: 'persona', stale: false, tokens: 1200 },
        { key: 'claude_md', file: 'CLAUDE.md', stale: true, tokens: 800 },
        { key: 'bot_profile', stale: true, tokens: 0 }
      ],
      systemPrompt: {
        frozen: true,
        stale: [{ key: 'claude_md', file: 'CLAUDE.md' }, { key: 'bot_profile' }]
      }
    })
  }

  it('SPD-UI-01 有 systemPromptDiff 时 stale 段落渲染可点击按钮（Changed / Pending + title）；无 systemPromptDiff 时退回纯文本', async () => {
    const sid = fresh('spd01')
    answers[sid] = makeStaleStatus()
    await renderIndicator({ sessionId: sid })
    await openPopover()

    // 非 stale 段落无按钮
    expect(viewDiffBtn('persona')).toBeNull()

    // stale 且 tokens > 0 → Changed 按钮
    const claudeBtn = viewDiffBtn('claude_md')
    expect(claudeBtn).not.toBeNull()
    expect(claudeBtn!.tagName).toBe('BUTTON')
    expect(claudeBtn!.textContent).toBe(en.context.sourceStale)
    expect(claudeBtn!.getAttribute('title')).toBe(en.context.viewDiff)

    // stale 且 tokens === 0 → Pending 按钮
    const botBtn = viewDiffBtn('bot_profile')
    expect(botBtn).not.toBeNull()
    expect(botBtn!.tagName).toBe('BUTTON')
    expect(botBtn!.textContent).toBe(en.context.sourcePending)
    expect(botBtn!.getAttribute('title')).toBe(en.context.viewDiff)

    // 无 systemPromptDiff 时退回不可点击纯文本
    await pressKey('Escape')
    installHost({ contextStatus, compact, rebuildSystemPrompt })
    await renderIndicator({ sessionId: sid })
    const popNoDiff = await openPopover()
    expect(popNoDiff.querySelector('[data-context-view-diff]')).toBeNull()
    const claudeRow = popNoDiff.querySelector('[data-context-source="claude_md"]')!
    const botRow = popNoDiff.querySelector('[data-context-source="bot_profile"]')!
    expect(claudeRow.textContent).toContain(en.context.sourceStale)
    expect(botRow.textContent).toContain(en.context.sourcePending)
  })

  it('SPD-UI-02 点击「已变更」收起浮窗并 Portal 弹出对话框：加载态 → 成功渲染 DiffViewer、+N/-M 与副标题', async () => {
    const sid = fresh('spd02')
    answers[sid] = makeStaleStatus()
    await renderIndicator({ sessionId: sid })
    await openPopover()

    diffReply = deferred()
    await click(viewDiffBtn('claude_md')!)

    // 浮窗收起，对话框 Portal 到 document.body
    expect(popover()).toBeNull()
    expect(diffBackdrop()).not.toBeNull()
    expect(diffBackdrop()!.parentElement).toBe(document.body)
    expect(diffDialog()).not.toBeNull()
    expect(container.contains(diffDialog())).toBe(false)
    expect(systemPromptDiff).toHaveBeenCalledWith(sid, 'claude_md')

    // 加载态
    expect(diffDialog()!.querySelector('[data-context-diff-loading]')!.textContent).toContain(
      en.context.diffLoading
    )
    expect(diffDialog()!.querySelector('table')).toBeNull()

    // 成功回包
    await act(async () =>
      diffReply.resolve({
        key: 'claude_md',
        file: 'CLAUDE.md',
        frozen: 'old line',
        current: 'new line 1\nnew line 2',
        diff: '-1 old line\n+1 new line 1\n+2 new line 2',
        addedLines: 2,
        removedLines: 1
      })
    )
    await flush()

    expect(diffDialog()!.querySelector('[data-context-diff-loading]')).toBeNull()
    expect(diffDialog()!.querySelector('[data-context-diff-added]')!.textContent).toBe('+2')
    expect(diffDialog()!.querySelector('[data-context-diff-removed]')!.textContent).toBe('-1')
    expect(diffDialog()!.textContent).toContain(en.context.diffSubtitle)
    expect(diffDialog()!.querySelector('table')).not.toBeNull()
    expect(diffDialog()!.textContent).toContain('old line')
    expect(diffDialog()!.textContent).toContain('new line 1')
    expect(diffDialog()!.textContent).toContain('new line 2')
  })

  it('SPD-UI-03 新增段落（frozen: null）与移除段落（current: null）的副标题与单侧计数标签', async () => {
    const sid = fresh('spd03')
    answers[sid] = makeStaleStatus()
    await renderIndicator({ sessionId: sid })

    // 1. 新增段落
    await openPopover()
    diffReply = deferred()
    await click(viewDiffBtn('bot_profile')!)
    await act(async () =>
      diffReply.resolve({
        key: 'bot_profile',
        frozen: null,
        current: 'line A\nline B',
        diff: '+1 line A\n+2 line B',
        addedLines: 2,
        removedLines: 0
      })
    )
    await flush()
    expect(diffDialog()!.textContent).toContain(en.context.diffAdded)
    expect(diffDialog()!.querySelector('[data-context-diff-added]')!.textContent).toBe('+2')
    expect(diffDialog()!.querySelector('[data-context-diff-removed]')).toBeNull()
    await click(diffCloseBtn()!)

    // 2. 移除段落
    await openPopover()
    diffReply = deferred()
    await click(viewDiffBtn('claude_md')!)
    await act(async () =>
      diffReply.resolve({
        key: 'claude_md',
        file: 'CLAUDE.md',
        frozen: 'gone 1\ngone 2\ngone 3',
        current: null,
        diff: '-1 gone 1\n-2 gone 2\n-3 gone 3',
        addedLines: 0,
        removedLines: 3
      })
    )
    await flush()
    expect(diffDialog()!.textContent).toContain(en.context.diffRemoved)
    expect(diffDialog()!.querySelector('[data-context-diff-removed]')!.textContent).toBe('-3')
    expect(diffDialog()!.querySelector('[data-context-diff-added]')).toBeNull()
  })

  it('SPD-UI-04 返回 null / reject 显示错误态；diff 为空串显示无差异态', async () => {
    const sid = fresh('spd04')
    answers[sid] = makeStaleStatus()
    await renderIndicator({ sessionId: sid })

    // 1. 返回 null → 错误态
    await openPopover()
    diffReply = deferred()
    await click(viewDiffBtn('claude_md')!)
    await act(async () => diffReply.resolve(null))
    await flush()
    expect(diffDialog()!.querySelector('[data-context-diff-error]')!.textContent).toBe(
      en.context.diffError
    )
    await click(diffCloseBtn()!)

    // 2. reject → 错误态
    await openPopover()
    diffReply = deferred()
    await click(viewDiffBtn('claude_md')!)
    await act(async () => diffReply.reject(new Error('ipc diff failed')))
    await flush()
    expect(diffDialog()!.querySelector('[data-context-diff-error]')!.textContent).toBe(
      en.context.diffError
    )
    await click(diffCloseBtn()!)

    // 3. diff: '' → 无差异态
    await openPopover()
    diffReply = deferred()
    await click(viewDiffBtn('claude_md')!)
    await act(async () =>
      diffReply.resolve({
        key: 'claude_md',
        file: 'CLAUDE.md',
        frozen: 'same',
        current: 'same',
        diff: '',
        addedLines: 0,
        removedLines: 0
      })
    )
    await flush()
    expect(diffDialog()!.querySelector('[data-context-diff-empty]')!.textContent).toBe(
      en.context.diffEmpty
    )
    expect(diffDialog()!.querySelector('[data-context-diff-added]')).toBeNull()
    expect(diffDialog()!.querySelector('[data-context-diff-removed]')).toBeNull()
  })

  it('SPD-UI-05 关闭按钮、遮罩点击（内容区点击不关）、Escape 键均可关闭对话框', async () => {
    const sid = fresh('spd05')
    answers[sid] = makeStaleStatus()
    await renderIndicator({ sessionId: sid })

    const openDialog = async (): Promise<void> => {
      await openPopover()
      diffReply = deferred()
      await click(viewDiffBtn('claude_md')!)
      await act(async () =>
        diffReply.resolve({
          key: 'claude_md',
          file: 'CLAUDE.md',
          frozen: 'a',
          current: 'b',
          diff: '-1 a\n+1 b',
          addedLines: 1,
          removedLines: 1
        })
      )
      await flush()
      expect(diffDialog()).not.toBeNull()
    }

    // 1. 右上角关闭按钮
    await openDialog()
    await click(diffCloseBtn()!)
    expect(diffDialog()).toBeNull()

    // 2. 内容区 mousedown 不关，遮罩 mousedown 关闭
    await openDialog()
    await mouseDown(diffDialog()!)
    expect(diffDialog()).not.toBeNull()
    await mouseDown(diffBackdrop()!)
    expect(diffDialog()).toBeNull()

    // 3. Escape 关闭
    await openDialog()
    await pressKey('Escape')
    expect(diffDialog()).toBeNull()
  })

  it('SPD-UI-06 对话框底部「重建提示词」：空闲可点 / 运行中禁用 / 无能力隐藏 / busy 保持打开并提示 / 成功关闭并刷新', async () => {
    const sid = fresh('spd06')
    resetStore(sid)
    answers[sid] = makeStaleStatus()

    // 无 rebuildSystemPrompt 时隐藏
    installHost({ contextStatus, systemPromptDiff, compact })
    await renderIndicator({ sessionId: sid })
    await openPopover()
    diffReply = deferred()
    await click(viewDiffBtn('claude_md')!)
    expect(diffRebuildBtn()).toBeNull()
    await click(diffCloseBtn()!)

    // 恢复 rebuildSystemPrompt
    installHost({ contextStatus, systemPromptDiff, compact, rebuildSystemPrompt })
    await renderIndicator({ sessionId: sid })
    await openPopover()
    diffReply = deferred()
    await click(viewDiffBtn('claude_md')!)
    await act(async () =>
      diffReply.resolve({
        key: 'claude_md',
        file: 'CLAUDE.md',
        frozen: 'a',
        current: 'b',
        diff: '-1 a\n+1 b',
        addedLines: 1,
        removedLines: 1
      })
    )
    await flush()

    // 空闲可点
    expect(diffRebuildBtn()).not.toBeNull()
    expect(diffRebuildBtn()!.disabled).toBe(false)

    // 运行中禁用
    await setRunState(sid, 'busy')
    expect(diffRebuildBtn()!.disabled).toBe(true)
    expect(diffDialog()!.textContent).toContain(en.systemPrompt.rebuildBusy)
    await setRunState(sid, 'idle')
    expect(diffRebuildBtn()!.disabled).toBe(false)

    // busy 响应 → 保持打开并提示，不刷新 contextStatus
    const callsBeforeBusy = contextStatus.mock.calls.length
    rebuildReply = deferred()
    await click(diffRebuildBtn()!)
    await act(async () => rebuildReply.resolve({ success: false, reason: 'busy' }))
    await flush()
    expect(diffDialog()).not.toBeNull()
    expect(diffDialog()!.textContent).toContain(en.systemPrompt.rebuildBusy)
    expect(contextStatus.mock.calls.length).toBe(callsBeforeBusy)

    // success → 关闭对话框并刷新 contextStatus
    const callsBeforeSuccess = contextStatus.mock.calls.length
    rebuildReply = deferred()
    await click(diffRebuildBtn()!)
    await act(async () => rebuildReply.resolve({ success: true }))
    await flush()
    expect(rebuildSystemPrompt).toHaveBeenCalledWith(sid)
    expect(diffDialog()).toBeNull()
    expect(contextStatus.mock.calls.length).toBe(callsBeforeSuccess + 1)
  })

  it('SPD-UI-07 异步竞态防护：切会话关闭并忽略慢回包、连点不同段落不被旧请求覆盖、关闭后慢回包不复活对话框（D-2）', async () => {
    const a = fresh('spd07-a')
    const b = fresh('spd07-b')
    answers[a] = makeStaleStatus()
    answers[b] = makeStaleStatus()

    // 1. 切换会话关闭并忽略旧会话慢回包
    diffHeld = []
    await renderIndicator({ sessionId: a })
    await openPopover()
    await click(viewDiffBtn('claude_md')!)
    expect(diffDialog()).not.toBeNull()
    expect(diffHeld).toHaveLength(1)

    await renderIndicator({ sessionId: b })
    expect(diffDialog()).toBeNull()

    await act(async () =>
      diffHeld![0]!.reply.resolve({
        key: 'claude_md',
        file: 'CLAUDE.md',
        frozen: 'old a',
        current: 'new a',
        diff: '-1 old a\n+1 new a',
        addedLines: 1,
        removedLines: 1
      })
    )
    await flush()
    expect(diffDialog()).toBeNull()

    // 2. 快速连点不同段落：先点 claude_md（慢），再开浮窗点 bot_profile（快），旧请求迟到不覆盖新请求
    diffHeld = []
    await openPopover()
    await click(viewDiffBtn('claude_md')!)
    expect(diffHeld).toHaveLength(1)
    expect(diffHeld[0]!.key).toBe('claude_md')

    await openPopover()
    await click(viewDiffBtn('bot_profile')!)
    expect(diffHeld).toHaveLength(2)
    expect(diffHeld[1]!.key).toBe('bot_profile')

    await act(async () =>
      diffHeld![1]!.reply.resolve({
        key: 'bot_profile',
        frozen: null,
        current: 'bot content',
        diff: '+1 bot content',
        addedLines: 1,
        removedLines: 0
      })
    )
    await flush()
    expect(diffDialog()!.textContent).toContain('bot content')

    await act(async () =>
      diffHeld![0]!.reply.resolve({
        key: 'claude_md',
        file: 'CLAUDE.md',
        frozen: 'stale old',
        current: 'stale new',
        diff: '-1 stale old\n+1 stale new',
        addedLines: 1,
        removedLines: 1
      })
    )
    await flush()
    expect(diffDialog()!.textContent).toContain('bot content')
    expect(diffDialog()!.textContent).not.toContain('stale new')
    await click(diffCloseBtn()!)

    // 3. D-2：关闭对话框后在途慢回包（resolve 与 reject）不复活对话框
    diffHeld = []
    await openPopover()
    await click(viewDiffBtn('claude_md')!)
    expect(diffDialog()).not.toBeNull()
    await click(diffCloseBtn()!)
    expect(diffDialog()).toBeNull()

    await act(async () =>
      diffHeld![0]!.reply.resolve({
        key: 'claude_md',
        file: 'CLAUDE.md',
        frozen: 'a',
        current: 'b',
        diff: '-1 a\n+1 b',
        addedLines: 1,
        removedLines: 1
      })
    )
    await flush()
    expect(diffDialog()).toBeNull()

    // 同样验证 reject 不复活
    diffHeld = []
    await openPopover()
    await click(viewDiffBtn('claude_md')!)
    await pressKey('Escape')
    expect(diffDialog()).toBeNull()
    await act(async () => diffHeld![0]!.reply.reject(new Error('late failure')))
    await flush()
    expect(diffDialog()).toBeNull()
  })
})
