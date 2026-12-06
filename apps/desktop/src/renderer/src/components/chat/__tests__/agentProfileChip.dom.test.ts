// @vitest-environment jsdom
/**
 * 会话横幅的 agent 胶囊（AgentProfileChip）与详情对话框（AgentDetailDialog）。
 *
 * 胶囊跟着**运行时**走，不跟着会话走：monitor 列表里有本会话的 root 条目才渲染。它是并排的按钮：
 *   - 主体（相位灯 + 档案显示名）：弹出当前智能体详情对话框（Portal 挂 document.body），不触碰右侧面板；
 *   - X：销毁这个运行时（`agent.destroy`），是换模型 / 换扩展能力的唯一入口；
 *   - 无人值守态（turn / compaction 且 sessionUnattended[sid] = true）：最前面多一枚计时器按钮（`agent.attend`）。
 *
 * 覆盖用例：
 *   AD-01 点主体弹出 AgentDetailDialog（Portal 挂 document.body），拉取 monitorDetail，不销毁
 *   AD-02 对话框头部相位灯、名称（含 displayName !== profileName 附带 profileName）、刷新与关闭按钮、role="dialog" / aria-modal="true"
 *   AD-03 点击对话框刷新按钮同时重拉 monitorDetail 与 monitorList
 *   AD-04 点关闭按钮、点遮罩、按 Escape 均关闭；点内容区或按非 Escape 键不关闭
 *   AD-05 切换会话（A → B）关闭对话框，切回原会话（B → A）不会重新弹出
 *   AD-06 点 X 销毁运行时并关闭对话框、禁用防重入、销毁后重拉列表（含等在途轮询）；失败时告警并恢复可点
 *   AD-07 外部销毁（store 移除 entry）后对话框卸载，后续同会话重建（entry 再次出现）不会重新弹出
 *   AD-08 无人值守态计时器按钮触发 agent.attend，不误开详情对话框
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import type { AgentMonitorEntry } from '@shuvix/chat-protocol/types/agentMonitor'
import type { AgentRuntimeInfo } from '@shuvix/chat-protocol/chatApi'
import { useChatStore } from '@shuvix/chat-ui'
import { AgentProfileChip } from '../AgentProfileChip'
import { subscribeAgentMonitor, useAgentMonitorStore } from '../../../stores/agentMonitorStore'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 'sess-chip'
const SID_B = 'sess-chip-b'

const api = {
  destroy: vi.fn<(sessionId: string) => Promise<{ success: boolean }>>(),
  attend: vi.fn<(sessionId: string) => Promise<{ success: boolean }>>(),
  monitorList: vi.fn<() => Promise<AgentMonitorEntry[]>>(),
  monitorDetail: vi.fn<(agentId: string) => Promise<AgentRuntimeInfo | null>>()
}
/** destroy 与 monitorList 的到达顺序 */
let order: string[] = []

function entry(over: Partial<AgentMonitorEntry> = {}): AgentMonitorEntry {
  return {
    agentId: SID,
    kind: 'root',
    rootSessionId: SID,
    depth: 0,
    profileName: 'chat',
    displayName: 'Chat Persona',
    phase: 'idle',
    startedAt: 1000,
    lastActivityAt: 0,
    queue: { steer: 0, followUp: 0 },
    model: { provider: 'p', id: 'm', contextWindow: 1000 },
    thinkingLevel: 'medium',
    toolCount: 0,
    contextTokens: 0,
    cache: { input: 0, cacheRead: 0, cacheWrite: 0, reported: false },
    ...over
  }
}

const INFO: AgentRuntimeInfo = {
  systemPrompt: 'System prompt for chip',
  model: {
    provider: 'p',
    id: 'm',
    name: 'm',
    api: 'faux',
    contextWindow: 1000,
    maxTokens: 100,
    reasoning: false,
    input: ['text']
  },
  thinkingLevel: 'medium',
  tools: [],
  messageCount: 3,
  isStreaming: false
}

/** 手动落定的 Promise */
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

let container: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function seed(entries: AgentMonitorEntry[]): void {
  useAgentMonitorStore.setState({ entries, loading: false })
}

async function mount(sessionId = SID): Promise<void> {
  await act(async () => {
    root.render(createElement(AgentProfileChip, { sessionId }))
  })
}

const chip = (): HTMLElement | null => container.querySelector<HTMLElement>('[data-agent-chip]')
const mainButton = (): HTMLButtonElement =>
  chip()!.querySelector<HTMLButtonElement>(
    'button:not([data-agent-chip-destroy]):not([data-agent-chip-attend])'
  )!
const destroyButton = (): HTMLButtonElement =>
  chip()!.querySelector<HTMLButtonElement>('[data-agent-chip-destroy]')!
const phaseDot = (): HTMLElement => chip()!.querySelector<HTMLElement>('[data-agent-chip-phase]')!
const dialog = (): HTMLElement | null =>
  document.body.querySelector<HTMLElement>('[data-agent-detail-dialog]')
const dialogRefreshBtn = (): HTMLButtonElement =>
  dialog()!.querySelector<HTMLButtonElement>('[data-agent-detail-refresh]')!
const dialogCloseBtn = (): HTMLButtonElement =>
  dialog()!.querySelector<HTMLButtonElement>('[data-agent-detail-close]')!
const dialogPhaseDot = (): HTMLElement =>
  dialog()!.querySelector<HTMLElement>('[data-agent-detail-phase]')!

async function clickEl(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click()
  })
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
  ;(window as unknown as { api: unknown }).api = {
    agent: api
  }
})

beforeEach(() => {
  order = []
  api.destroy.mockReset().mockImplementation(async () => {
    order.push('destroy')
    return { success: true }
  })
  api.attend.mockReset().mockResolvedValue({ success: true })
  api.monitorList.mockReset().mockImplementation(async () => {
    order.push('monitorList')
    return []
  })
  api.monitorDetail.mockReset().mockResolvedValue(INFO)
  useChatStore.setState({ sessionUnattended: {} })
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

describe('渲染：跟着本会话的 root 运行时走', () => {
  it.each<[string, AgentMonitorEntry[]]>([
    ['监控列表为空', []],
    [
      '只有本会话派生出来的 spawned',
      [entry({ agentId: 'sub-1', kind: 'spawned', depth: 1, parentAgentId: SID })]
    ],
    ['只有别的会话的 root', [entry({ agentId: 'other', rootSessionId: 'other' })]],
    [
      '只有本会话的 hook agent（parentAgentId = 本会话）',
      [
        entry({
          agentId: 'sub-h',
          kind: 'spawned',
          depth: 1,
          parentAgentId: SID,
          dispatch: 'hook',
          profileName: 'titler'
        })
      ]
    ]
  ])('AC-D-1 %s → 不渲染', async (_label, entries) => {
    seed(entries)
    await mount()
    expect(chip()).toBeNull()
    expect(container.innerHTML).toBe('')
  })

  it('AC-D-2 data-agent-chip = 档案名，显示名 = displayName，主体按钮的 title / aria-label 点出两者', async () => {
    seed([entry()])
    await mount()
    expect(chip()!.getAttribute('data-agent-chip')).toBe('chat')
    expect(chip()!.querySelector('[data-agent-chip-name]')!.textContent).toBe('Chat Persona')
    const title = tr('panel.agentChipTitle', { name: 'Chat Persona', profile: 'chat' })
    expect(title).toContain('Chat Persona')
    expect(title).toContain('chat')
    expect(mainButton().title).toBe(title)
    expect(mainButton().getAttribute('aria-label')).toBe(title)
  })

  it("AC-D-2 displayName 为 '' → 回落档案名", async () => {
    seed([entry({ profileName: 'work', displayName: '' })])
    await mount()
    expect(chip()!.getAttribute('data-agent-chip')).toBe('work')
    expect(chip()!.querySelector('[data-agent-chip-name]')!.textContent).toBe('work')
    expect(mainButton().title).toBe(tr('panel.agentChipTitle', { name: 'work', profile: 'work' }))
  })

  it('AC-D-3 idle 相位灯不脉冲；turn 相位脉冲；interrupted 不脉冲（P3-13-24）', async () => {
    seed([entry({ phase: 'idle' })])
    await mount()
    expect(phaseDot().className).not.toContain('animate-pulse')

    await act(async () => {
      seed([entry({ phase: 'turn' })])
    })
    expect(phaseDot().className).toContain('animate-pulse')

    await act(async () => {
      seed([entry({ phase: 'interrupted' })])
    })
    expect(phaseDot().className).not.toContain('animate-pulse')
  })
})

describe('AD-01 ~ AD-05 & AD-07 AgentDetailDialog 弹出、内容、刷新与关闭生命周期', () => {
  it('AD-01 点主体弹出 AgentDetailDialog（Portal 挂 document.body），拉取 monitorDetail，不销毁', async () => {
    seed([entry()])
    await mount()
    expect(dialog()).toBeNull()

    await clickEl(mainButton())
    await flush()

    const dlg = dialog()!
    expect(dlg).not.toBeNull()
    // Portal 直接挂在 document.body，不在 chip 所在容器内
    expect(dlg.parentElement).toBe(document.body)
    expect(container.contains(dlg)).toBe(false)
    expect(api.monitorDetail).toHaveBeenCalledTimes(1)
    expect(api.monitorDetail).toHaveBeenCalledWith(SID)
    expect(api.destroy).not.toHaveBeenCalled()
    expect(api.monitorList).not.toHaveBeenCalled()
  })

  it('AD-02 头部相位灯、名称（displayName !== profileName 附带 profileName）、刷新与关闭按钮、ARIA 属性', async () => {
    seed([entry({ phase: 'turn', profileName: 'chat', displayName: 'Chat Persona' })])
    await mount()
    await clickEl(mainButton())
    await flush()

    const dlg = dialog()!
    expect(dlg.getAttribute('role')).toBe('dialog')
    expect(dlg.getAttribute('aria-modal')).toBe('true')
    expect(dlg.getAttribute('aria-label')).toBe('Chat Persona')
    expect(dlg.getAttribute('data-agent-detail-dialog')).toBe('chat')

    expect(dialogPhaseDot().getAttribute('data-agent-detail-phase')).toBe('turn')
    expect(dialogPhaseDot().className).toContain('bg-emerald-500')
    expect(dialogPhaseDot().className).toContain('animate-pulse')

    const header = dialogPhaseDot().parentElement!
    expect(header.textContent).toContain('Chat Persona')
    expect(header.textContent).toContain('chat')
    expect(dialogRefreshBtn().title).toBe(tr('common.refresh'))
    expect(dialogRefreshBtn().getAttribute('aria-label')).toBe(tr('common.refresh'))
    expect(dialogCloseBtn().title).toBe(tr('common.close'))
    expect(dialogCloseBtn().getAttribute('aria-label')).toBe(tr('common.close'))

    // displayName === profileName 时不重复显示 profileName
    await act(async () => {
      seed([entry({ phase: 'idle', profileName: 'work', displayName: 'work' })])
    })
    expect(dialogPhaseDot().getAttribute('data-agent-detail-phase')).toBe('idle')
    expect(dialogPhaseDot().className).not.toContain('animate-pulse')
    const headerSpans = [...dialogPhaseDot().parentElement!.querySelectorAll(':scope > span')]
    // 只有相位灯 + 名称两个 span，没有第三个 profileName span
    expect(headerSpans).toHaveLength(2)
  })

  it('AD-03 点击对话框刷新按钮同时重拉 monitorDetail 与 monitorList', async () => {
    const current = entry()
    seed([current])
    api.monitorList.mockResolvedValue([current])
    await mount()
    await clickEl(mainButton())
    await flush()
    expect(api.monitorDetail).toHaveBeenCalledTimes(1)
    expect(api.monitorList).toHaveBeenCalledTimes(0)

    await clickEl(dialogRefreshBtn())
    await flush()
    expect(api.monitorDetail).toHaveBeenCalledTimes(2)
    expect(api.monitorDetail).toHaveBeenLastCalledWith(SID)
    expect(api.monitorList).toHaveBeenCalledTimes(1)
  })

  it('AD-04 点关闭按钮、点遮罩、按 Escape 均关闭；点内容区或按非 Escape 键不关闭', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    seed([entry()])
    await mount()

    // 1. 打开后点内容区 & 按非 Escape 键：不关闭
    await clickEl(mainButton())
    expect(dialog()).not.toBeNull()
    const panel = dialog()!.querySelector<HTMLElement>('.dialog-panel')!
    await clickEl(panel)
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(dialog()).not.toBeNull()

    // 2. 点关闭按钮 → 120ms 退出动画后关闭
    await clickEl(dialogCloseBtn())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
    })
    expect(dialog()).toBeNull()

    // 3. 重新打开，点遮罩层 → 关闭
    await clickEl(mainButton())
    expect(dialog()).not.toBeNull()
    await clickEl(dialog()!)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
    })
    expect(dialog()).toBeNull()

    // 4. 重新打开，按 Escape → 关闭
    await clickEl(mainButton())
    expect(dialog()).not.toBeNull()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await vi.advanceTimersByTimeAsync(150)
    })
    expect(dialog()).toBeNull()
  })

  it('AD-05 切换会话（A → B）关闭对话框，切回原会话（B → A）不会重新弹出', async () => {
    const entryA = entry({ agentId: SID, rootSessionId: SID, startedAt: 1000 })
    const entryB = entry({
      agentId: SID_B,
      rootSessionId: SID_B,
      displayName: 'Session B',
      startedAt: 2000
    })
    seed([entryA, entryB])
    await mount(SID)
    await clickEl(mainButton())
    await flush()
    expect(dialog()).not.toBeNull()

    // 切到会话 B：对话框关闭
    await mount(SID_B)
    expect(dialog()).toBeNull()

    // 切回会话 A：不会重新弹出
    await mount(SID)
    expect(dialog()).toBeNull()
  })

  it('AD-07 外部销毁（store 移除 entry）后对话框卸载，后续同会话重建不会重新弹出', async () => {
    seed([entry({ startedAt: 1000 })])
    await mount(SID)
    await clickEl(mainButton())
    await flush()
    expect(dialog()).not.toBeNull()

    // 外部销毁：store 移除该 entry
    await act(async () => {
      seed([])
    })
    expect(chip()).toBeNull()
    expect(dialog()).toBeNull()

    // 同会话重新创建运行时（即使 startedAt 相同或更新）：不会自动重新弹出
    await act(async () => {
      seed([entry({ startedAt: 1000 })])
    })
    expect(chip()).not.toBeNull()
    expect(dialog()).toBeNull()

    await act(async () => {
      seed([entry({ startedAt: 2000 })])
    })
    expect(chip()).not.toBeNull()
    expect(dialog()).toBeNull()
  })
})

describe('AD-06 X：销毁运行时并关闭对话框，落定后重拉监控', () => {
  it('AD-06 / AC-D-5 点 X → destroy(sid) 恰一次，立即关闭已打开的对话框，落定之后才 monitorList', async () => {
    seed([entry()])
    await mount()
    const hint = tr('panel.agentChipDestroy')
    expect(destroyButton().title).toBe(hint)
    expect(destroyButton().getAttribute('aria-label')).toBe(hint)

    // 先打开对话框
    await clickEl(mainButton())
    await flush()
    expect(dialog()).not.toBeNull()

    const destroyed = deferred<{ success: boolean }>()
    api.destroy.mockImplementation(() => {
      order.push('destroy')
      return destroyed.promise
    })
    await clickEl(destroyButton())
    await flush()
    expect(dialog()).toBeNull()
    expect(api.destroy).toHaveBeenCalledTimes(1)
    expect(api.destroy).toHaveBeenCalledWith(SID)
    // 关停还没落定：此刻重拉只会看到旧运行时
    expect(api.monitorList).not.toHaveBeenCalled()

    destroyed.resolve({ success: true })
    await flush()
    expect(order).toEqual(['destroy', 'monitorList'])
  })

  it('AD-06 / AC-D-6 destroy 挂着时再点 X 只发一次；destroy 与随后的重拉都落定之前 X 一直禁用，之后恢复', async () => {
    seed([entry()])
    await mount()
    const destroyed = deferred<{ success: boolean }>()
    const listed = deferred<AgentMonitorEntry[]>()
    api.destroy.mockImplementation(() => {
      order.push('destroy')
      return destroyed.promise
    })
    api.monitorList.mockImplementation(() => {
      order.push('monitorList')
      return listed.promise
    })

    await clickEl(destroyButton())
    expect(destroyButton().disabled).toBe(true)
    // 硬点第二下：组件自己挡住
    const btn = destroyButton()
    btn.disabled = false
    await clickEl(btn)
    btn.disabled = true
    await flush()
    expect(api.destroy).toHaveBeenCalledTimes(1)

    destroyed.resolve({ success: true })
    await flush()
    expect(api.monitorList).toHaveBeenCalledTimes(1)
    // 重拉还没回：仍禁用
    expect(destroyButton().disabled).toBe(true)

    // 重拉回来：还有 root 条目 —— 胶囊在，X 恢复
    listed.resolve([entry()])
    await flush()
    expect(chip()).not.toBeNull()
    expect(destroyButton().disabled).toBe(false)
    expect(order).toEqual(['destroy', 'monitorList'])
  })

  it('AD-06 / AC-D-7 销毁后重拉回来没有本会话的 root 条目 → 胶囊卸载', async () => {
    seed([entry()])
    api.monitorList.mockImplementation(async () => {
      order.push('monitorList')
      return [entry({ agentId: 'other', rootSessionId: 'other' })]
    })
    await mount()
    await clickEl(destroyButton())
    await flush()
    expect(api.destroy).toHaveBeenCalledTimes(1)
    expect(api.monitorList).toHaveBeenCalledTimes(1)
    expect(chip()).toBeNull()
  })

  it('AD-06 / AC-D-8 destroy reject → 只告警、不留未处理的 rejection；照样重拉；X 恢复可点', async () => {
    seed([entry()])
    await mount()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      api.destroy.mockImplementation(async () => {
        order.push('destroy')
        throw new Error('ipc down')
      })
      api.monitorList.mockImplementation(async () => {
        order.push('monitorList')
        return [entry()]
      })
      await clickEl(destroyButton())
      await flush()
      await flush()

      expect(order).toEqual(['destroy', 'monitorList'])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(unhandled).not.toHaveBeenCalled()
      expect(chip()).not.toBeNull()
      expect(destroyButton().disabled).toBe(false)

      // 恢复之后真能再点
      await clickEl(destroyButton())
      await flush()
      expect(api.destroy).toHaveBeenCalledTimes(2)
    } finally {
      process.off('unhandledRejection', unhandled)
      warn.mockRestore()
    }
  })

  it('AD-06 / AC-D-9 重拉时有一轮轮询在途 → 先等它落定，再发一次 monitorList（拿到的是销毁之后的快照）', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    seed([entry()])
    const firstPoll = deferred<AgentMonitorEntry[]>()
    api.monitorList.mockImplementationOnce(() => {
      order.push('monitorList')
      return firstPoll.promise
    })
    api.monitorList.mockImplementation(async () => {
      order.push('monitorList')
      return []
    })
    const unsubscribe = subscribeAgentMonitor()
    try {
      await mount()
      expect(api.monitorList).toHaveBeenCalledTimes(1)

      await clickEl(destroyButton())
      await flush()
      expect(api.destroy).toHaveBeenCalledTimes(1)
      expect(api.monitorList).toHaveBeenCalledTimes(1)
      expect(destroyButton().disabled).toBe(true)

      firstPoll.resolve([entry()])
      await flush()
      await flush()
      expect(api.monitorList).toHaveBeenCalledTimes(2)
      expect(order).toEqual(['monitorList', 'destroy', 'monitorList'])
      expect(chip()).toBeNull()
    } finally {
      unsubscribe()
    }
  })
})

describe('AD-08 无人值守的一轮：琥珀色 + 「我在这儿」', () => {
  const attendButton = (): HTMLButtonElement | null =>
    chip()!.querySelector<HTMLButtonElement>('[data-agent-chip-attend]')
  const nameButton = (): HTMLButtonElement =>
    chip()!.querySelector('[data-agent-chip-name]')!.closest('button')!
  const tone = (): string => chip()!.getAttribute('style') ?? ''
  const setUnattended = async (sessionId: string, value: boolean): Promise<void> => {
    await act(async () => {
      useChatStore.getState().setUnattended(sessionId, value)
    })
  }

  it('CH-1 在跑 + 无人值守：data-unattended、琥珀色、名字前多一个计时器按钮，说明只在悬停提示里', async () => {
    seed([entry({ phase: 'turn' })])
    await setUnattended(SID, true)
    await mount()
    expect(chip()!.hasAttribute('data-unattended')).toBe(true)
    expect(tone()).toContain('var(--color-warning)')
    expect(tone()).not.toContain('var(--color-accent)')

    const button = attendButton()!
    const hint = tr('toolCall.unattendedRun')
    expect(button.title).toBe(hint)
    expect(button.getAttribute('aria-label')).toBe(hint)
    expect(button.textContent).toBe('')
    expect(button.querySelector('svg')).not.toBeNull()
    expect(button.querySelector('svg')!.getAttribute('class')).toContain('animate-pulse')
    expect(
      button.compareDocumentPosition(nameButton()) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(chip()!.textContent).toBe('Chat Persona')
  })

  it('CH-1 压缩中也算在跑', async () => {
    seed([entry({ phase: 'compaction' })])
    await setUnattended(SID, true)
    await mount()
    expect(attendButton()).not.toBeNull()
    expect(chip()!.hasAttribute('data-unattended')).toBe(true)
  })

  it('AD-08 / CH-2 点计时器 → agent.attend(本会话) 恰一次；不误开详情对话框、不销毁、不重拉监控', async () => {
    seed([entry({ phase: 'turn' })])
    await setUnattended(SID, true)
    await mount()
    await clickEl(attendButton()!)
    await flush()
    expect(api.attend).toHaveBeenCalledTimes(1)
    expect(api.attend).toHaveBeenCalledWith(SID)
    expect(dialog()).toBeNull()
    expect(api.monitorDetail).not.toHaveBeenCalled()
    expect(api.destroy).not.toHaveBeenCalled()
    expect(api.monitorList).not.toHaveBeenCalled()
    expect(attendButton()).not.toBeNull()
  })

  it('CH-2 attend 被拒：不留未处理的 rejection，胶囊还在，不开详情对话框', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      api.attend.mockRejectedValue(new Error('disconnected'))
      seed([entry({ phase: 'turn' })])
      await setUnattended(SID, true)
      await mount()
      await clickEl(attendButton()!)
      await flush()
      await flush()
      expect(unhandled).toEqual([])
      expect(chip()).not.toBeNull()
      expect(dialog()).toBeNull()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('CH-3 只有别的会话无人值守：没有计时器，还是原来的颜色', async () => {
    seed([entry({ phase: 'turn' })])
    await setUnattended('someone-else', true)
    await mount()
    expect(attendButton()).toBeNull()
    expect(chip()!.hasAttribute('data-unattended')).toBe(false)
    expect(tone()).toContain('var(--color-accent)')
    expect(tone()).not.toContain('var(--color-warning)')
  })

  it('CH-4 转回有人值守：计时器没了、颜色回来；名字那个按钮没有重挂', async () => {
    seed([entry({ phase: 'turn' })])
    await setUnattended(SID, true)
    await mount()
    const before = nameButton()
    expect(attendButton()).not.toBeNull()

    await setUnattended(SID, false)
    expect(attendButton()).toBeNull()
    expect(chip()!.hasAttribute('data-unattended')).toBe(false)
    expect(tone()).toContain('var(--color-accent)')
    expect(nameButton()).toBe(before)

    await setUnattended(SID, true)
    expect(attendButton()).not.toBeNull()
    expect(nameButton()).toBe(before)
  })

  it('CH-5 没有监控条目：store 里记着无人值守也不画', async () => {
    seed([])
    await setUnattended(SID, true)
    await mount()
    expect(chip()).toBeNull()
    expect(container.innerHTML).toBe('')
  })

  it.each(['idle', 'interrupted'] as const)(
    'CH-6 这一轮没在跑（%s）：store 里还记着无人值守，胶囊也是原样',
    async (phase) => {
      seed([entry({ phase })])
      await setUnattended(SID, true)
      await mount()
      expect(attendButton()).toBeNull()
      expect(chip()!.hasAttribute('data-unattended')).toBe(false)
      expect(tone()).toContain('var(--color-accent)')
    }
  )

  it('CH-6 跑完回到原样；自动续跑的下一轮又亮起来（状态一直留着）', async () => {
    seed([entry({ phase: 'turn' })])
    await setUnattended(SID, true)
    await mount()
    expect(attendButton()).not.toBeNull()

    await act(async () => {
      seed([entry({ phase: 'idle' })])
    })
    expect(attendButton()).toBeNull()
    expect(tone()).toContain('var(--color-accent)')

    await act(async () => {
      seed([entry({ phase: 'turn' })])
    })
    expect(attendButton()).not.toBeNull()
    expect(tone()).toContain('var(--color-warning)')
  })

  it('CH-7 三个按钮并排，谁也不套谁', async () => {
    seed([entry({ phase: 'turn' })])
    await setUnattended(SID, true)
    await mount()
    const buttons = [...chip()!.querySelectorAll('button')]
    expect(buttons).toEqual([attendButton(), nameButton(), destroyButton()])
    for (const button of buttons) {
      expect(button.parentElement).toBe(chip())
      expect(button.querySelector('button')).toBeNull()
    }
  })

  it('CH-7 有人值守时还是两个按钮（与从前一样）', async () => {
    seed([entry({ phase: 'turn' })])
    await mount()
    expect(chip()!.querySelectorAll('button')).toHaveLength(2)
  })
})
