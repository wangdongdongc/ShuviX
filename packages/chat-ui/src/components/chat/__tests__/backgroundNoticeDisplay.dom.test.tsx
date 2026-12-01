// @vitest-environment jsdom
/**
 * 后台任务完成通知的视觉呈现与交互（jsdom）：
 *
 *   BG-D-01 独立后台通知行无图标且可展开原文（单条 / 多条合并 CountBadge + ` | ` / 经 MessageRenderer）
 *   BG-D-02 混合步骤组（thinking + bgNotice + read）折叠态标签/摘要/计数与展开态紧凑行交互
 *   BG-D-03 纯后台通知步骤组折叠态无多余图标、标签/摘要/计数，展开态多条紧凑行各自可展开原文
 *   BG-D-04 助手卡片内单独成步的后台通知（AssistantBubble 与 StepGroupView）直接渲染为紧凑无图标行
 *   BG-D-05 长过程二次收口（processSummary）含后台通知时显示 backgroundNotice.title 而非合成工具名
 *   BG-D-06 i18n 多语言切换（zh / en / ja）下 BackgroundNoticeRow 与 StepGroup 标题与三语 locale 一致
 *   BG-D-07 其他系统通知行（date / empty-reply / goal-continue / instruction）经 MessageRenderer 分发回归
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import type {
  AssistantMessage,
  AssistantToolBlock,
  UserTextMessage
} from '@shuvix/chat-protocol/types/chatMessage'
import type { ToolPresentation } from '@shuvix/chat-protocol/types/toolPresentation'
import {
  DATE_NOTICE_KIND,
  EMPTY_REPLY_NOTICE_KIND
} from '@shuvix/chat-protocol/systemNoticeContract'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))
vi.mock('../../../hooks/useTtsPlayback', () => {
  const tts = {
    isPlaying: false,
    isLoading: false,
    playingMessageId: null,
    speak: () => {},
    stop: () => {}
  }
  return { useTtsPlayback: () => tts }
})

import { useChatStore } from '../../../stores/chatStore'
import { assistant, resetStore, text, toolBlock, user } from '../../../__tests__/support/views'
import { BackgroundNoticeRow } from '../BackgroundNoticeRow'
import { StepGroup } from '../StepGroup'
import { StepGroupView } from '../StepGroupView'
import { AssistantBubble } from '../AssistantBubble'
import { MessageRenderer } from '../MessageRenderer'
import { BACKGROUND_NOTICE_TOOL_NAME, buildVisibleItems } from '../conversationItems'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'
const PRESENTATIONS: Record<string, ToolPresentation> = {
  read: { label: 'Read', icon: 'FileText' }
}

const SINGLE_BG_RAW =
  '<background-task pid="101" status="done" duration="3s">\nnpm test\n</background-task>'
const SECOND_BG_RAW =
  '<background-task pid="102" status="done" duration="5s">\nnpm run lint\n</background-task>'
const MERGED_BG_RAW = `${SINGLE_BG_RAW}\n${SECOND_BG_RAW}`

let container: HTMLDivElement
let root: Root

function renderEl(el: ReactElement): void {
  act(() => {
    root.render(el)
  })
}

function makeBgUserMsg(id: string, content: string): UserTextMessage {
  return user(id, content, SID, { isSystemNotice: true, noticeKind: 'background' })
}

/** 经真实 `buildVisibleItems` 包装出合成助手步骤消息及其工具块（保证 WeakMap 注册表一致） */
function wrapBgNotice(msg: UserTextMessage): {
  wrappedMsg: AssistantMessage
  bgBlock: AssistantToolBlock
} {
  const items = buildVisibleItems([msg, assistant(`${msg.id}-end`, [text('done')], SID)], false)
  const wrappedMsg = items[0].msgs![0]
  const bgBlock = wrappedMsg.blocks[0] as AssistantToolBlock
  return { wrappedMsg, bgBlock }
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: {
      en: { translation: en },
      zh: { translation: zh },
      ja: { translation: ja }
    },
    showSupportNotice: false
  })
})

beforeEach(() => {
  resetStore(SID)
  useChatStore.setState({ toolPresentations: PRESENTATIONS })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('后台任务完成通知呈现与交互（BG-D-01…BG-D-07）', () => {
  it('BG-D-01 独立后台通知行无图标且可展开原文，多条合并显示计数徽章与竖线分隔', () => {
    const singleMsg = makeBgUserMsg('bg-d1-single', SINGLE_BG_RAW)
    renderEl(createElement(BackgroundNoticeRow, { msg: singleMsg }))

    const row = container.querySelector<HTMLElement>('[data-system-notice="background"]')
    expect(row).not.toBeNull()
    expect(row!.getAttribute('data-notice-state')).toBe('collapsed')

    const btn = row!.querySelector<HTMLButtonElement>('button')!
    expect(btn.querySelector('svg')).toBeNull()
    expect(btn.querySelector('[data-step-label]')?.textContent).toBe(en.backgroundNotice.title)
    expect(btn.textContent).toContain('npm test · done · 3s')
    expect(row!.querySelector('pre')).toBeNull()

    // 点击展开显示原始 <background-task ...>
    act(() => btn.click())
    expect(row!.getAttribute('data-notice-state')).toBe('expanded')
    const pre = row!.querySelector('pre')
    expect(pre).not.toBeNull()
    expect(pre!.textContent).toBe(SINGLE_BG_RAW)

    // 再点击收起
    act(() => btn.click())
    expect(row!.getAttribute('data-notice-state')).toBe('collapsed')
    expect(row!.querySelector('pre')).toBeNull()

    // 多条合并通知：显示 CountBadge 且摘要以 ` | ` 分隔
    const mergedMsg = makeBgUserMsg('bg-d1-merged', MERGED_BG_RAW)
    renderEl(createElement(BackgroundNoticeRow, { msg: mergedMsg }))
    const mergedRow = container.querySelector<HTMLElement>('[data-system-notice="background"]')!
    const mergedBtn = mergedRow.querySelector<HTMLButtonElement>('button')!
    expect(mergedBtn.querySelector('svg')).toBeNull()
    expect(mergedBtn.textContent).toContain('npm test · done · 3s | npm run lint · done · 5s')
    const badge = mergedBtn.querySelector('span.rounded-full')
    expect(badge?.textContent).toBe('2')

    // 经 MessageRenderer 分发同样渲染无图标后台通知行
    renderEl(
      createElement(MessageRenderer, {
        item: { key: singleMsg.id, msg: singleMsg },
        lastAssistantId: null
      })
    )
    const viaRenderer = container.querySelector<HTMLElement>('[data-system-notice="background"]')
    expect(viaRenderer).not.toBeNull()
    expect(viaRenderer!.getAttribute('data-notice-state')).toBe('collapsed')
    expect(viaRenderer!.querySelector('button svg')).toBeNull()
  })

  it('BG-D-02 混合步骤组折叠态展示标签、摘要与计数，展开态呈现无图标紧凑通知行且可展开原文', () => {
    const bgMsg = makeBgUserMsg(
      'bg-d2',
      '<background-task pid="201" status="done">\nnpm test\n</background-task>'
    )
    const { bgBlock } = wrapBgNotice(bgMsg)
    const readTool = toolBlock('r-d2', 'read', { path: 'a.ts' }, { result: 'content' })

    renderEl(
      createElement(StepGroup, {
        blocks: [{ type: 'thinking', text: 'checking' }, bgBlock, readTool]
      })
    )

    const group = container.querySelector<HTMLElement>('[data-step-group]')!
    expect(group.getAttribute('data-group-state')).toBe('collapsed')
    const label = group.querySelector('[data-step-label]')?.textContent ?? ''
    expect(label).toContain(en.backgroundNotice.title)
    expect(label).toContain('Read')
    const detail = group.querySelector('.font-mono')?.textContent ?? ''
    expect(detail).toContain('npm test · done')
    expect(detail).toContain('a.ts')
    expect(group.querySelector('[data-group-count]')?.textContent).toBe('3')

    // 展开步骤组
    act(() => group.querySelector<HTMLButtonElement>('button')!.click())
    expect(group.getAttribute('data-group-state')).toBe('expanded')

    const bgRow = group.querySelector<HTMLElement>('[data-system-notice="background"]')
    expect(bgRow).not.toBeNull()
    expect(bgRow!.className).not.toContain('px-4')
    expect(bgRow!.className).not.toContain('py-1')
    const bgBtn = bgRow!.querySelector<HTMLButtonElement>('button')!
    expect(bgBtn.querySelector('svg')).toBeNull()

    // 展开通知行查看原文
    act(() => bgBtn.click())
    expect(bgRow!.getAttribute('data-notice-state')).toBe('expanded')
    expect(bgRow!.querySelector('pre')?.textContent).toBe(bgMsg.content)
  })

  it('BG-D-03 纯后台通知步骤组折叠态无多余图标，展开后多条紧凑行各自可展开原文', () => {
    const bg1 = makeBgUserMsg('bg-d3-1', SINGLE_BG_RAW)
    const bg2 = makeBgUserMsg('bg-d3-2', SECOND_BG_RAW)
    const { bgBlock: block1 } = wrapBgNotice(bg1)
    const { bgBlock: block2 } = wrapBgNotice(bg2)

    renderEl(createElement(StepGroup, { blocks: [block1, block2] }))

    const group = container.querySelector<HTMLElement>('[data-step-group]')!
    expect(group.getAttribute('data-group-state')).toBe('collapsed')
    const headerBtn = group.querySelector<HTMLButtonElement>('button')!
    expect(headerBtn.querySelector('svg')).toBeNull()
    expect(headerBtn.querySelector('[data-step-label]')?.textContent).toBe(
      en.backgroundNotice.title
    )
    const detail = headerBtn.querySelector('.font-mono')?.textContent ?? ''
    expect(detail).toContain('npm test · done · 3s')
    expect(detail).toContain('npm run lint · done · 5s')
    expect(group.querySelector('[data-group-count]')?.textContent).toBe('2')

    // 展开后呈现两条紧凑通知行
    act(() => headerBtn.click())
    const rows = Array.from(
      group.querySelectorAll<HTMLElement>('[data-system-notice="background"]')
    )
    expect(rows).toHaveLength(2)
    rows.forEach((r) => {
      expect(r.className).not.toContain('px-4')
      expect(r.querySelector('button svg')).toBeNull()
    })

    // 各自可展开查看原文
    act(() => rows[0].querySelector<HTMLButtonElement>('button')!.click())
    expect(rows[0].getAttribute('data-notice-state')).toBe('expanded')
    expect(rows[0].querySelector('pre')?.textContent).toBe(SINGLE_BG_RAW)
    expect(rows[1].getAttribute('data-notice-state')).toBe('collapsed')

    act(() => rows[1].querySelector<HTMLButtonElement>('button')!.click())
    expect(rows[1].getAttribute('data-notice-state')).toBe('expanded')
    expect(rows[1].querySelector('pre')?.textContent).toBe(SECOND_BG_RAW)
  })

  it('BG-D-04 助手卡片内单独成步的后台通知直接渲染为紧凑无图标行，不露出合成工具名', () => {
    const bgMsg = makeBgUserMsg('bg-d4', SINGLE_BG_RAW)
    const { wrappedMsg, bgBlock } = wrapBgNotice(bgMsg)
    const finalAnswer = assistant('bg-d4-final', [text('All tasks succeeded.')], SID)

    renderEl(createElement(AssistantBubble, { msgs: [wrappedMsg, finalAnswer] }))

    expect(container.textContent).not.toContain(BACKGROUND_NOTICE_TOOL_NAME)
    expect(container.textContent).toContain('All tasks succeeded.')
    const row = container.querySelector<HTMLElement>('[data-system-notice="background"]')
    expect(row).not.toBeNull()
    expect(row!.className).not.toContain('px-4')
    const btn = row!.querySelector<HTMLButtonElement>('button')!
    expect(btn.querySelector('svg')).toBeNull()

    act(() => btn.click())
    expect(row!.getAttribute('data-notice-state')).toBe('expanded')
    expect(row!.querySelector('pre')?.textContent).toBe(SINGLE_BG_RAW)

    // 直接渲染 StepGroupView single 分支同样生效
    renderEl(
      createElement(StepGroupView, {
        group: { kind: 'single', block: bgBlock, key: bgBlock.toolCallId }
      })
    )
    expect(container.textContent).not.toContain(BACKGROUND_NOTICE_TOOL_NAME)
    const singleRow = container.querySelector<HTMLElement>('[data-system-notice="background"]')
    expect(singleRow).not.toBeNull()
    expect(singleRow!.className).not.toContain('px-4')
    expect(singleRow!.querySelector('button svg')).toBeNull()
    act(() => singleRow!.querySelector<HTMLButtonElement>('button')!.click())
    expect(singleRow!.querySelector('pre')?.textContent).toBe(SINGLE_BG_RAW)
  })

  it('BG-D-05 长过程二次收口（processSummary）含后台通知时显示本地化标题而非合成工具名', () => {
    const bg1 = makeBgUserMsg('bg-d5-1', SINGLE_BG_RAW)
    const bg2 = makeBgUserMsg('bg-d5-2', SECOND_BG_RAW)
    const { wrappedMsg: wrapped1 } = wrapBgNotice(bg1)
    const { wrappedMsg: wrapped2 } = wrapBgNotice(bg2)

    // 构造 5 个 blockGroups（≥3）且总计 6 个步骤块（≥6），含 2 条后台通知 + 4 次 read 工具调用 + 终答
    const m1 = assistant(
      'bg-d5-m1',
      [toolBlock('t1', 'read', { path: '1.ts' }, { result: 'ok' })],
      SID
    )
    const m2 = assistant(
      'bg-d5-m2',
      [
        text('checkpoint 1'),
        toolBlock('t2', 'read', { path: '2.ts' }, { result: 'ok' }),
        toolBlock('t3', 'read', { path: '3.ts' }, { result: 'ok' })
      ],
      SID
    )
    const m3 = assistant(
      'bg-d5-m3',
      [text('checkpoint 2'), toolBlock('t4', 'read', { path: '4.ts' }, { result: 'ok' })],
      SID
    )
    const finalMsg = assistant('bg-d5-final', [text('Final summary ready.')], SID)

    renderEl(createElement(AssistantBubble, { msgs: [m1, wrapped1, m2, m3, wrapped2, finalMsg] }))

    const summary = container.querySelector<HTMLElement>('[data-process-summary]')
    expect(summary).not.toBeNull()
    expect(summary!.getAttribute('data-process-state')).toBe('collapsed')

    const label = summary!.querySelector('[data-step-label]')?.textContent ?? ''
    expect(label).toContain(en.backgroundNotice.title)
    expect(label).not.toContain(BACKGROUND_NOTICE_TOOL_NAME)
  })

  it('BG-D-06 i18n 多语言切换（zh / en / ja）下标题与三语 locale 一致', async () => {
    const bg1 = makeBgUserMsg('bg-d6-1', SINGLE_BG_RAW)
    const bg2 = makeBgUserMsg('bg-d6-2', SECOND_BG_RAW)
    const { bgBlock: block1 } = wrapBgNotice(bg1)
    const { bgBlock: block2 } = wrapBgNotice(bg2)

    const expected: Array<[string, string]> = [
      ['zh', zh.backgroundNotice.title],
      ['en', en.backgroundNotice.title],
      ['ja', ja.backgroundNotice.title]
    ]

    try {
      for (const [lng, title] of expected) {
        await act(async () => {
          await i18n.changeLanguage(lng)
        })

        renderEl(createElement(BackgroundNoticeRow, { msg: bg1 }))
        expect(container.querySelector('[data-step-label]')?.textContent).toBe(title)

        renderEl(createElement(StepGroup, { blocks: [block1, block2] }))
        expect(container.querySelector('[data-step-label]')?.textContent).toBe(title)
      }
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en')
      })
    }
  })

  it('BG-D-07 其他系统通知行与指令注入经 MessageRenderer 分发回归', () => {
    const cases: Array<{ msg: UserTextMessage; expectedKind: string }> = [
      {
        msg: user('d7-date', '<date>2026-12-01</date>', SID, {
          isSystemNotice: true,
          noticeKind: DATE_NOTICE_KIND
        }),
        expectedKind: 'date'
      },
      {
        msg: user('d7-empty', '<empty-reply>retry</empty-reply>', SID, {
          isSystemNotice: true,
          noticeKind: EMPTY_REPLY_NOTICE_KIND
        }),
        expectedKind: 'empty-reply'
      },
      {
        msg: user(
          'd7-goal',
          '<goal-continue id="g1" turn="2">\nChecker: keep going\nUsed: 1/5\n</goal-continue>',
          SID,
          { isSystemNotice: true, noticeKind: 'goal-continue' }
        ),
        expectedKind: 'goal'
      },
      {
        msg: user('d7-inst', 'Project instructions', SID, {
          isInstructionInjection: true
        }),
        expectedKind: 'instruction'
      }
    ]

    for (const { msg, expectedKind } of cases) {
      renderEl(
        createElement(MessageRenderer, {
          item: { key: msg.id, msg },
          lastAssistantId: null
        })
      )
      expect(container.querySelector(`[data-system-notice="${expectedKind}"]`)).not.toBeNull()
      expect(container.querySelector('[data-system-notice="background"]')).toBeNull()
    }
  })
})
