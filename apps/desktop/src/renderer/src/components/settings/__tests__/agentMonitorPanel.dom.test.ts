// @vitest-environment jsdom
/**
 * 智能体监控面板（settings/AgentMonitorPanel.tsx，jsdom）—— 已迁入设置 → 监视器 → 智能体，无 sessionFilter。
 *
 *   AM-01 列表总览计数、4 种相位灯（turn / compaction / interrupted / idle）、派生血缘箭头与 depth 缩进、
 *         上下文占用条（空/正常/临近压缩）、缓存三态（全 0 / 未上报 / 已上报）、无孤儿徽章/无花费格/窄容器可收缩
 *   AM-02 手风琴展开 / 切换 / 收起与 monitorDetail 调用
 *   AM-03 手动刷新同时重拉 monitorList 与展开项的 monitorDetail
 *   AM-04 加载态、空态，且无 sessionFilter 筛选栏
 *   AM-05 AgentDetail 完整字段（含 model.name !== id、activeToolName、root vs spawned 所属会话与尾注）、
 *         工具行展开/收起（含无参数与空工具列表）、系统提示词默认折叠与展开（含空提示词兜底）
 *   AM-06 monitorDetail 返回 null 或 reject 降级显示不可用；快速刷新丢弃过期晚到响应
 *   MS-06 active={true} 启动 1s 轮询，切到 active={false} 或卸载后停表
 *
 * 桌面 vitest 对渲染层只收 `*.test.ts`（本文件自己切 jsdom），不带 react 插件 —— 一律 createElement。
 * i18n 走真 zh 资源。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import type { AgentMonitorEntry } from '@shuvix/chat-protocol/types/agentMonitor'
import type { AgentRuntimeInfo } from '@shuvix/chat-protocol/chatApi'
import { AgentMonitorPanel } from '../AgentMonitorPanel'
import { useAgentMonitorStore } from '../../../stores/agentMonitorStore'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 'sess-mon'

const api = {
  monitorList: vi.fn<() => Promise<AgentMonitorEntry[]>>(),
  monitorDetail: vi.fn<(agentId: string) => Promise<AgentRuntimeInfo | null>>()
}

function entry(over: Partial<AgentMonitorEntry> = {}): AgentMonitorEntry {
  return {
    agentId: SID,
    kind: 'root',
    rootSessionId: SID,
    depth: 0,
    profileName: 'work',
    displayName: 'Work',
    phase: 'idle',
    startedAt: 1_700_000_000_000,
    lastActivityAt: Date.now(),
    queue: { steer: 0, followUp: 0 },
    model: { provider: 'faux', id: 'faux-1', contextWindow: 100_000 },
    thinkingLevel: 'off',
    toolCount: 2,
    contextTokens: 0,
    cache: { input: 0, cacheRead: 0, cacheWrite: 0, reported: false },
    rootSessionTitle: 'Session',
    ...over
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (v: T) => void
  reject: (e: unknown) => void
} {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const ROOT = entry({ queue: { steer: 1, followUp: 2 } })
const SPAWNED = entry({
  agentId: 'sub-a',
  kind: 'spawned',
  parentAgentId: SID,
  depth: 1,
  profileName: 'explore',
  displayName: 'Explorer',
  dispatch: 'tool'
})
const SPAWNED_DEEP = entry({
  agentId: 'sub-b',
  kind: 'spawned',
  parentAgentId: 'sub-a',
  depth: 2,
  profileName: 'coding',
  displayName: 'Coder',
  dispatch: 'tool'
})
const HOOK = entry({
  agentId: 'sub-h',
  kind: 'spawned',
  parentAgentId: SID,
  depth: 1,
  profileName: 'titler',
  displayName: 'Titler',
  dispatch: 'hook'
})

const INFO: AgentRuntimeInfo = {
  systemPrompt: 'You are work',
  model: {
    provider: 'faux',
    id: 'faux-1',
    name: 'faux-1',
    api: 'faux-api',
    contextWindow: 100_000,
    maxTokens: 4096,
    reasoning: false,
    input: ['text']
  },
  thinkingLevel: 'off',
  tools: [],
  messageCount: 2,
  isStreaming: false
}

let container: HTMLDivElement
let root: Root
let seeded: AgentMonitorEntry[] = []

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function mount(
  entries: AgentMonitorEntry[],
  opts: { active?: boolean; loading?: boolean } = {}
): Promise<void> {
  const { active = false, loading = false } = opts
  seeded = entries
  useAgentMonitorStore.setState({ entries, loading })
  await act(async () => {
    root.render(createElement(AgentMonitorPanel, { active }))
  })
  await flush()
}

const rows = (): HTMLButtonElement[] => [
  ...container.querySelectorAll<HTMLButtonElement>('.divide-y > div > button.w-full')
]
const rowBox = (i: number): HTMLElement => rows()[i]!.parentElement!
const detailOf = (i: number): HTMLElement | null =>
  (rowBox(i).children[1] as HTMLElement | undefined) ?? null
const phaseDot = (i: number): HTMLElement =>
  rows()[i]!.querySelector<HTMLElement>('[data-agent-phase]')!

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click()
  })
  await flush()
}

const tr = (key: string, opts?: Record<string, unknown>): string => {
  const text = i18n.t(key, opts)
  expect(text, key).not.toBe(key)
  return text
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh',
    resources: { zh: { translation: zh } },
    showSupportNotice: false
  })
  ;(window as unknown as { api: unknown }).api = { agent: api }
})

beforeEach(() => {
  api.monitorList.mockReset().mockImplementation(async () => seeded)
  api.monitorDetail.mockReset().mockResolvedValue(INFO)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('AM-01 rows, summary, phase dots, lineage, context gauge & cache', () => {
  it('AM-01 / P3-13-20 no orphan badge; spawned rows carry lineage arrow with depth-based indentation, root does not', async () => {
    await mount([ROOT, SPAWNED, SPAWNED_DEEP, HOOK])
    expect(rows()).toHaveLength(4)
    expect(container.querySelector('span[class*="bg-error/10"]')).toBeNull()
    expect(i18n.exists('settings.agentMonitorOrphan')).toBe(false)
    expect(container.textContent).not.toContain('孤儿')

    expect(rows()[0]!.querySelector('.lucide-corner-down-right')).toBeNull()
    const arrowDepth1 = rows()[1]!.querySelector<HTMLElement>('.lucide-corner-down-right')!
    const arrowDepth2 = rows()[2]!.querySelector<HTMLElement>('.lucide-corner-down-right')!
    const arrowHook = rows()[3]!.querySelector<HTMLElement>('.lucide-corner-down-right')!
    expect(arrowDepth1).not.toBeNull()
    expect(arrowDepth2).not.toBeNull()
    expect(arrowHook).not.toBeNull()
    expect(arrowDepth1.style.marginLeft).toBe('0px')
    expect(arrowDepth2.style.marginLeft).toBe('12px')
  })

  it('AM-01 / P3-13-20 no cost cell; narrow (320 px) container shrinks title and model', async () => {
    container.style.width = '320px'
    await mount([ROOT, SPAWNED, HOOK])
    expect(container.querySelector('[data-agent-cost]')).toBeNull()
    for (const row of rows()) expect(row.textContent).not.toContain('$')
    expect(i18n.exists('panel.agentCostTitle')).toBe(false)
    const shrinkable = rows()[0]!.querySelectorAll('.min-w-0.truncate')
    expect(shrinkable.length).toBeGreaterThanOrEqual(2)
  })

  it('AM-01 / P3-13-23 4 phase dots and summary counts (interrupted counts as not running)', async () => {
    await mount([
      entry({ agentId: 'a', rootSessionId: 'a', phase: 'turn' }),
      entry({ agentId: 'b', rootSessionId: 'b', phase: 'compaction' }),
      entry({ agentId: 'c', rootSessionId: 'c', phase: 'interrupted' }),
      entry({ agentId: 'd', rootSessionId: 'd', phase: 'idle' })
    ])
    const [turn, compaction, interrupted, idle] = [0, 1, 2, 3].map((i) => phaseDot(i).className)
    expect(turn).toContain('bg-emerald-500')
    expect(turn).toContain('animate-pulse')
    expect(compaction).toContain('bg-amber-500')
    expect(compaction).toContain('animate-pulse')
    expect(interrupted).toContain('bg-sky-500/70')
    expect(interrupted).not.toContain('animate-pulse')
    expect(idle).toContain('bg-text-tertiary/40')
    expect(idle).not.toContain('animate-pulse')
    expect(interrupted).not.toBe(idle)

    expect(container.textContent).toContain(
      tr('settings.agentMonitorSummary', { total: 4, idle: 2 })
    )
    await click(rows()[2]!)
    expect(detailOf(2)!.textContent).toContain(tr('settings.agentMonitorPhase_interrupted'))
  })

  it('AM-01 context gauge: empty when 0, accent bar when normal, amber bar when near compaction', async () => {
    await mount([
      entry({
        agentId: 'zero',
        rootSessionId: 'zero',
        contextTokens: 0,
        model: { provider: 'faux', id: 'faux-1', contextWindow: 100_000 }
      }),
      entry({
        agentId: 'normal',
        rootSessionId: 'normal',
        contextTokens: 25_000,
        model: { provider: 'faux', id: 'faux-1', contextWindow: 100_000 }
      }),
      entry({
        agentId: 'near',
        rootSessionId: 'near',
        contextTokens: 90_000,
        model: { provider: 'faux', id: 'faux-1', contextWindow: 100_000 }
      })
    ])

    // zero: no gauge bar
    expect(rows()[0]!.querySelector('.bg-accent\\/60, .bg-amber-500')).toBeNull()

    // normal: accent bar + 25.0k
    const normalBar = rows()[1]!.querySelector<HTMLElement>('.bg-accent\\/60')
    expect(normalBar).not.toBeNull()
    expect(normalBar!.style.width).toBe('25%')
    expect(rows()[1]!.textContent).toContain('25.0k')

    // near (> contextWindow - 16_000): amber bar + 90.0k
    const nearBar = rows()[2]!.querySelector<HTMLElement>('.bg-amber-500')
    expect(nearBar).not.toBeNull()
    expect(nearBar!.style.width).toBe('90%')
    expect(rows()[2]!.textContent).toContain('90.0k')
  })

  describe('AM-01 / P3-13-22 cache cell and detail fields (3 states)', () => {
    const cacheCell = (i: number): HTMLElement | null =>
      rows()[i]!.querySelector('svg.lucide-database-zap')?.parentElement ?? null
    const fields = (i: number): { total: string; last: string } => ({
      total: detailOf(i)!.querySelector('[data-cache-hit="total"]')!.textContent ?? '',
      last: detailOf(i)!.querySelector('[data-cache-hit="last"]')!.textContent ?? ''
    })

    it('all totals 0 → empty placeholder; both detail fields read "no usage yet"', async () => {
      await mount([entry()])
      expect(cacheCell(0)).toBeNull()
      await click(rows()[0]!)
      const none = tr('settings.agentMonitorCacheNone')
      expect(fields(0)).toEqual({ total: none, last: none })
    })

    it('totals > 0 but never reported → — with the unreported title', async () => {
      await mount([
        entry({
          cache: {
            input: 50,
            cacheRead: 0,
            cacheWrite: 0,
            reported: false,
            last: { input: 50, cacheRead: 0, cacheWrite: 0 }
          }
        })
      ])
      expect(cacheCell(0)!.textContent).toBe('—')
      expect(cacheCell(0)!.title).toBe(tr('panel.agentCacheUnreportedTitle'))
      await click(rows()[0]!)
      const unreported = tr('settings.agentMonitorCacheUnreported')
      expect(fields(0)).toEqual({ total: unreported, last: unreported })
    })

    it('reported → NN% (token-weighted); the last field comes from last; no call count', async () => {
      await mount([
        entry({
          cache: {
            input: 100,
            cacheRead: 300,
            cacheWrite: 0,
            reported: true,
            last: { input: 1, cacheRead: 1, cacheWrite: 0 }
          }
        })
      ])
      expect(cacheCell(0)!.textContent).toBe('75%')
      expect(cacheCell(0)!.title).toBe(tr('panel.agentCacheHitTitle'))
      await click(rows()[0]!)
      expect(fields(0)).toEqual({ total: '75.0%', last: '50.0%' })
      expect(zh.settings.agentMonitorCacheHit).not.toContain('{{calls}}')
    })
  })
})

describe('AM-02 accordion & AM-03 manual refresh', () => {
  it('AM-02 accordion expand, switch, collapse and monitorDetail calls', async () => {
    await mount([ROOT, SPAWNED])
    expect(api.monitorDetail).not.toHaveBeenCalled()

    // 展开第一条
    await click(rows()[0]!)
    expect(api.monitorDetail).toHaveBeenCalledTimes(1)
    expect(api.monitorDetail).toHaveBeenLastCalledWith(SID)
    expect(detailOf(0)).not.toBeNull()
    expect(detailOf(1)).toBeNull()

    // 切换到第二条：前一条收起
    await click(rows()[1]!)
    expect(api.monitorDetail).toHaveBeenCalledTimes(2)
    expect(api.monitorDetail).toHaveBeenLastCalledWith('sub-a')
    expect(detailOf(0)).toBeNull()
    expect(detailOf(1)).not.toBeNull()

    // 再点第二条：收起，不再发请求
    await click(rows()[1]!)
    expect(detailOf(1)).toBeNull()
    expect(api.monitorDetail).toHaveBeenCalledTimes(2)
  })

  it('AM-03 manual refresh re-fetches both monitorList and the expanded monitorDetail', async () => {
    await mount([HOOK])
    await click(rows()[0]!)
    expect(api.monitorDetail).toHaveBeenCalledTimes(1)
    expect(api.monitorList).toHaveBeenCalledTimes(0)

    const refreshBtn = container.querySelector<HTMLButtonElement>(
      `button[title="${tr('common.refresh')}"]`
    )!
    await click(refreshBtn)
    expect(api.monitorDetail).toHaveBeenCalledTimes(2)
    expect(api.monitorDetail).toHaveBeenLastCalledWith('sub-h')
    expect(api.monitorList).toHaveBeenCalledTimes(1)
  })
})

describe('AM-04 loading, empty state, and no sessionFilter bar', () => {
  it('AM-04 loading state displays spinner and common.loading', async () => {
    await mount([], { loading: true })
    expect(container.textContent).toContain(tr('common.loading'))
    expect(container.querySelector('.animate-spin')).not.toBeNull()
    expect(rows()).toHaveLength(0)
  })

  it('AM-04 empty state displays settings.agentMonitorEmpty and no sessionFilter controls', async () => {
    await mount([], { loading: false })
    expect(container.textContent).toContain(tr('settings.agentMonitorEmpty'))
    expect(container.textContent).toContain(
      tr('settings.agentMonitorSummary', { total: 0, idle: 0 })
    )
    expect(rows()).toHaveLength(0)
    // 工具栏里只有刷新按钮，没有任何筛选条或清除筛选按钮
    expect(container.querySelectorAll('button')).toHaveLength(1)
    expect(container.querySelector('button')!.title).toBe(tr('common.refresh'))
  })
})

describe('AM-05 AgentDetail full fields, tools & system prompt', () => {
  it('AM-05 renders all fields for root vs spawned, tool row expand/collapse, and collapsible system prompt', async () => {
    const richInfo: AgentRuntimeInfo = {
      systemPrompt: 'Line 1\nLine 2 secret prompt',
      model: {
        provider: 'anthropic',
        id: 'claude-3-7',
        name: 'Claude 3.7 Sonnet',
        api: 'anthropic-messages',
        contextWindow: 200_000,
        maxTokens: 8192,
        reasoning: true,
        input: ['text', 'image']
      },
      thinkingLevel: 'high',
      tools: [
        {
          name: 'read',
          label: 'Read File',
          description: 'Read a file from disk',
          parameters: ['path', 'offset']
        },
        {
          name: 'ping',
          label: 'Ping',
          description: 'Check liveness',
          parameters: []
        }
      ],
      messageCount: 14,
      isStreaming: true
    }
    api.monitorDetail.mockResolvedValue(richInfo)

    const richRoot = entry({
      agentId: SID,
      kind: 'root',
      profileName: 'work',
      phase: 'turn',
      activeToolName: 'read',
      model: { provider: 'anthropic', id: 'claude-3-7', contextWindow: 200_000 },
      thinkingLevel: 'high',
      toolCount: 2,
      contextTokens: 50_000,
      queue: { steer: 1, followUp: 2 }
    })
    const richSpawned = entry({
      agentId: 'sub-rich',
      kind: 'spawned',
      parentAgentId: SID,
      rootSessionId: SID,
      rootSessionTitle: 'Parent Session Title',
      depth: 2,
      profileName: 'explore',
      displayName: 'Explorer',
      phase: 'idle',
      contextTokens: 0
    })

    await mount([richRoot, richSpawned])
    await click(rows()[0]!)
    const rootDetail = detailOf(0)!

    // 核心字段
    expect(i18n.exists('settings.agentMonitorFieldCounters')).toBe(false)
    expect(rootDetail.textContent).not.toContain('累计')
    expect(rootDetail.querySelector('[data-agent-field="cost"]')).toBeNull()
    expect(rootDetail.querySelector('[data-agent-field="session-cost"]')).toBeNull()
    expect(rootDetail.textContent).toContain('work')
    expect(rootDetail.textContent).toContain(tr('settings.agentMonitorKindRoot'))
    expect(rootDetail.textContent).toContain(tr('settings.agentMonitorPhase_turn'))
    expect(rootDetail.textContent).toContain('read')
    expect(rootDetail.textContent).toContain('claude-3-7')
    expect(rootDetail.textContent).toContain('Claude 3.7 Sonnet')
    expect(rootDetail.textContent).toContain('anthropic')
    expect(rootDetail.textContent).toContain('anthropic-messages')
    expect(rootDetail.textContent).toContain('high')
    expect(rootDetail.textContent).toContain('8.2k')
    expect(rootDetail.textContent).toContain('text + image')
    expect(rootDetail.textContent).toContain('14')
    expect(rootDetail.textContent).toContain(
      tr('settings.agentMonitorContext', { tokens: '50.0k', window: '200.0k', percent: 25 })
    )
    expect(rootDetail.querySelector('[data-agent-field="queue"]')!.textContent).toBe('1 / 2')
    // 根 agent 不展示「所属会话」字段，尾注不含 `←`
    expect(rootDetail.textContent).not.toContain(tr('settings.agentMonitorFieldSession'))
    expect(rootDetail.textContent).toContain(SID)
    expect(rootDetail.textContent).not.toContain(`← ${SID}`)

    // 工具区：默认收起描述与参数，点击展开
    expect(rootDetail.textContent).toContain(tr('settings.agentMonitorToolsSection', { count: 2 }))
    expect(rootDetail.textContent).not.toContain('Read a file from disk')
    const toolButtons = [...rootDetail.querySelectorAll('button')].filter((b) =>
      b.textContent?.includes('Read File')
    )
    expect(toolButtons).toHaveLength(1)
    await click(toolButtons[0]!)
    expect(rootDetail.textContent).toContain('Read a file from disk')
    expect(rootDetail.textContent).toContain(tr('settings.agentMonitorToolParams'))
    expect(rootDetail.textContent).toContain('path, offset')
    // 无参数的工具展开时不显示参数行
    const pingBtn = [...rootDetail.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Ping')
    )!
    await click(pingBtn)
    expect(rootDetail.textContent).toContain('Check liveness')
    // 再次点击 read 工具行收起
    await click(toolButtons[0]!)
    expect(rootDetail.textContent).not.toContain('Read a file from disk')

    // 系统提示词：默认折叠，显示字数；点击展开 <pre>，再点收起
    expect(rootDetail.querySelector('pre')?.textContent).not.toContain(
      'Line 1\nLine 2 secret prompt'
    )
    expect(rootDetail.textContent).toContain(
      tr('settings.agentMonitorSystemPromptChars', { count: richInfo.systemPrompt.length })
    )
    const promptBtn = [...rootDetail.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(tr('settings.agentMonitorSystemPrompt'))
    )!
    await click(promptBtn)
    expect(rootDetail.textContent).toContain('Line 1\nLine 2 secret prompt')
    await click(promptBtn)
    expect(rootDetail.textContent).not.toContain('Line 1\nLine 2 secret prompt')

    // 派生 agent：展示「所属会话」、深度、上下文「尚无用量」、尾注带 `← rootSessionId`
    api.monitorDetail.mockResolvedValue({ ...INFO, systemPrompt: '', tools: [] })
    await click(rows()[1]!)
    const spawnedDetail = detailOf(1)!
    expect(spawnedDetail.textContent).toContain(
      tr('settings.agentMonitorKindSpawned', { depth: 2 })
    )
    expect(spawnedDetail.textContent).toContain(tr('settings.agentMonitorFieldSession'))
    expect(spawnedDetail.textContent).toContain('Parent Session Title')
    expect(spawnedDetail.textContent).toContain(tr('settings.agentMonitorContextNone'))
    expect(spawnedDetail.textContent).toContain(tr('settings.agentMonitorNoTools'))
    expect(spawnedDetail.textContent).toContain(`sub-rich ← ${SID}`)
    // 空系统提示词展开时显示空兜底文案
    const spawnedPromptBtn = [...spawnedDetail.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(tr('settings.agentMonitorSystemPrompt'))
    )!
    await click(spawnedPromptBtn)
    expect(spawnedDetail.textContent).toContain(tr('settings.agentMonitorEmptySystemPrompt'))
  })
})

describe('AM-06 monitorDetail degradation & stale response guard', () => {
  it('AM-06 monitorDetail returning null shows unavailable message', async () => {
    api.monitorDetail.mockResolvedValue(null)
    await mount([ROOT])
    await click(rows()[0]!)
    const detail = detailOf(0)!
    expect(detail.textContent).toContain(tr('settings.agentMonitorDetailUnavailable'))
    expect(detail.textContent).not.toContain(tr('settings.agentMonitorSystemPrompt'))
  })

  it('AM-06 monitorDetail rejecting degrades to unavailable without unhandled rejection', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      api.monitorDetail.mockRejectedValue(new Error('ipc error'))
      await mount([ROOT])
      await click(rows()[0]!)
      const detail = detailOf(0)!
      expect(detail.textContent).toContain(tr('settings.agentMonitorDetailUnavailable'))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('AM-06 rapid refresh discards stale late monitorDetail response', async () => {
    const first = deferred<AgentRuntimeInfo | null>()
    const second = deferred<AgentRuntimeInfo | null>()
    api.monitorDetail
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)

    await mount([ROOT])
    await click(rows()[0]!)
    expect(api.monitorDetail).toHaveBeenCalledTimes(1)

    // 快速点刷新，发出第二次请求
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      `button[title="${tr('common.refresh')}"]`
    )!
    await click(refreshBtn)
    expect(api.monitorDetail).toHaveBeenCalledTimes(2)

    // 第二次请求先返回
    second.resolve({ ...INFO, messageCount: 99, systemPrompt: 'fresh prompt' })
    await flush()
    expect(detailOf(0)!.textContent).toContain('99')

    // 第一次过期请求晚到：必须被丢弃，不覆盖 fresh 快照
    first.resolve({ ...INFO, messageCount: 11, systemPrompt: 'stale prompt' })
    await flush()
    expect(detailOf(0)!.textContent).toContain('99')
    expect(detailOf(0)!.textContent).not.toContain('stale prompt')
  })
})

describe('MS-06 active prop controls polling subscription', () => {
  it('MS-06 active={true} polls every 1s; active={false} stops polling', async () => {
    vi.useFakeTimers()
    seeded = [ROOT]
    useAgentMonitorStore.setState({ entries: [ROOT], loading: false })

    await act(async () => {
      root.render(createElement(AgentMonitorPanel, { active: true }))
    })
    expect(api.monitorList).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    expect(api.monitorList).toHaveBeenCalledTimes(2)

    // 切为 active={false} 后停表
    await act(async () => {
      root.render(createElement(AgentMonitorPanel, { active: false }))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(api.monitorList).toHaveBeenCalledTimes(2)
  })
})
