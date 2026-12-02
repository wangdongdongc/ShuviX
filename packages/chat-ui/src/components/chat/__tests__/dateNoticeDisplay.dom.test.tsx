// @vitest-environment jsdom
/**
 * 日期变更通知的视觉呈现与交互（jsdom）：
 *
 *   DN-UI-01 合并态 <InlineDateNotice> 在 <UserBubble> 气泡上方渲染：无 <svg>、无「日期变更」前缀、
 *            直接展示按当前语言格式化的完整日期，点击可展开/收起原始 <date-change> 文本
 *   DN-UI-02 noticeDate 缺省/非法时回退显示去标签正文；有效 noticeDate 在 zh / en / ja 下按 locale 格式化
 *   DN-UI-03 独立回退行 <DateNoticeRow> 与 <MessageRenderer> 分发（独立日期行无图标可展开；
 *            合并普通用户项与 PENDING_PROMPT_ID 项均向 <UserBubble> 传递 dateNotice）
 *   DN-UI-04 带 dateNotice 的 <UserBubble> 与 origin.suggestion / OriginBadge / highlighted / 复制 / 回退共存
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import type { UserTextMessage } from '@shuvix/chat-protocol/types/chatMessage'
import { DATE_NOTICE_KIND } from '@shuvix/chat-protocol/systemNoticeContract'

const copyMock = vi.fn()
vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))
vi.mock('../../../utils/clipboard', () => ({
  copyToClipboard: (text: string) => copyMock(text)
}))

import { pendingPromptMessage } from '../../../stores/chatStore'
import { resetStore, user } from '../../../__tests__/support/views'
import { UserBubble } from '../UserBubble'
import { InlineDateNotice } from '../DateNoticeRow'
import { MessageRenderer } from '../MessageRenderer'
import { buildVisibleItems } from '../conversationItems'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'
const DATE_RAW = '<date-change>Today is 2026-12-02 (Wednesday).</date-change>'

let container: HTMLDivElement
let root: Root

function renderEl(el: ReactElement): void {
  act(() => {
    root.render(el)
  })
}

function makeDateNotice(
  id: string,
  opts: { noticeDate?: string; content?: string } = {}
): UserTextMessage {
  return user(id, opts.content ?? DATE_RAW, SID, {
    isSystemNotice: true,
    noticeKind: DATE_NOTICE_KIND,
    ...(opts.noticeDate !== undefined ? { noticeDate: opts.noticeDate } : {})
  })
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
  copyMock.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('日期变更通知展示与交互（DN-UI-01…DN-UI-04）', () => {
  it('DN-UI-01 合并态 InlineDateNotice 位于气泡上方、无 <svg>、无前缀，点击可展开与收起原文', () => {
    const u = user('u1', 'Good morning!', SID)
    const d = makeDateNotice('d1', { noticeDate: '2026-12-02' })

    renderEl(createElement(UserBubble, { msg: u, dateNotice: d }))

    const notice = container.querySelector<HTMLElement>('[data-system-notice="date"]')!
    const bubble = container.querySelector<HTMLElement>('[data-user-bubble]')!
    expect(notice).not.toBeNull()
    expect(bubble).not.toBeNull()
    expect(notice.getAttribute('data-notice-state')).toBe('collapsed')
    // 位于气泡上方
    expect(notice.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 无 <svg> 图标且无「日期变更」前缀
    expect(notice.querySelector('svg')).toBeNull()
    const btn = notice.querySelector<HTMLButtonElement>('button')!
    const expectedDate = new Intl.DateTimeFormat('en', { dateStyle: 'full' }).format(
      new Date(2026, 11, 2)
    )
    expect(btn.textContent).toBe(expectedDate)
    expect(btn.textContent).not.toContain(en.dateNotice.title)
    expect(notice.querySelector('pre')).toBeNull()

    // 点击展开原文
    act(() => btn.click())
    expect(notice.getAttribute('data-notice-state')).toBe('expanded')
    const pre = notice.querySelector('pre')!
    expect(pre).not.toBeNull()
    expect(pre.textContent).toBe(DATE_RAW)

    // 再次点击收起
    act(() => btn.click())
    expect(notice.getAttribute('data-notice-state')).toBe('collapsed')
    expect(notice.querySelector('pre')).toBeNull()
  })

  it('DN-UI-02 noticeDate 缺省或非法时回退去标签正文；有效 noticeDate 在 zh / en / ja 下按 locale 格式化', async () => {
    // 缺省 noticeDate
    const missingDate = makeDateNotice('d-missing', {
      content: '<date-change>  2026/12/02 local date  </date-change>'
    })
    renderEl(createElement(InlineDateNotice, { msg: missingDate }))
    expect(container.querySelector('button')?.textContent).toBe('2026/12/02 local date')

    // 非法 noticeDate
    const invalidDate = makeDateNotice('d-invalid', {
      noticeDate: 'not-a-date',
      content: '<date-change>Fallback text</date-change>'
    })
    renderEl(createElement(InlineDateNotice, { msg: invalidDate }))
    expect(container.querySelector('button')?.textContent).toBe('Fallback text')

    // 有效 noticeDate 多语言格式化
    const validDate = makeDateNotice('d-valid', { noticeDate: '2026-12-02' })
    const day = new Date(2026, 11, 2)
    try {
      for (const lng of ['zh', 'en', 'ja'] as const) {
        await act(async () => {
          await i18n.changeLanguage(lng)
        })
        renderEl(createElement(InlineDateNotice, { msg: validDate }))
        const expected = new Intl.DateTimeFormat(lng, { dateStyle: 'full' }).format(day)
        expect(container.querySelector('button')?.textContent).toBe(expected)
      }
    } finally {
      await act(async () => {
        await i18n.changeLanguage('en')
      })
    }
  })

  it('DN-UI-03 独立 DateNoticeRow 与 MessageRenderer 分发（独立行无图标可展开；合并普通用户项与 pending 项传 dateNotice）', () => {
    // ① 独立日期通知经 MessageRenderer 渲染为 DateNoticeRow（无日历 <svg>，可展开原文）
    const dSolo = makeDateNotice('d-solo', { noticeDate: '2026-12-02' })
    const soloItems = buildVisibleItems([dSolo], false)
    expect(soloItems).toHaveLength(1)

    renderEl(
      createElement(MessageRenderer, {
        item: soloItems[0]!,
        lastAssistantId: null
      })
    )
    const soloRow = container.querySelector<HTMLElement>('[data-system-notice="date"]')!
    expect(soloRow).not.toBeNull()
    expect(soloRow.getAttribute('data-notice-state')).toBe('collapsed')
    const soloBtn = soloRow.querySelector<HTMLButtonElement>('button')!
    expect(soloBtn.querySelector('svg')).toBeNull()
    expect(soloBtn.querySelector('[data-step-label]')?.textContent).toBe(en.dateNotice.title)

    act(() => soloBtn.click())
    expect(soloRow.getAttribute('data-notice-state')).toBe('expanded')
    expect(soloRow.querySelector('pre')?.textContent).toBe(DATE_RAW)

    // ② 合并后的普通用户项经 MessageRenderer 将 dateNotice 传给 UserBubble
    const dMerged = makeDateNotice('d-merged', { noticeDate: '2026-12-02' })
    const uMerged = user('u-merged', 'Hello today', SID)
    const mergedItems = buildVisibleItems([dMerged, uMerged], false)
    expect(mergedItems).toHaveLength(1)

    renderEl(
      createElement(MessageRenderer, {
        item: mergedItems[0]!,
        lastAssistantId: null
      })
    )
    const mergedNotice = container.querySelector<HTMLElement>('[data-system-notice="date"]')!
    const mergedBubble = container.querySelector<HTMLElement>('[data-user-bubble]')!
    expect(mergedNotice).not.toBeNull()
    expect(mergedBubble).not.toBeNull()
    expect(mergedNotice.querySelector('svg')).toBeNull()
    expect(
      mergedNotice.compareDocumentPosition(mergedBubble) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    // ③ 合并后的 PENDING_PROMPT_ID 项经 MessageRenderer 同样将 dateNotice 传给 UserBubble
    const dPending = makeDateNotice('d-pending', { noticeDate: '2026-12-02' })
    const pendingMsg = pendingPromptMessage(SID, 'Sending after midnight')
    const pendingItems = buildVisibleItems([dPending], false, pendingMsg)
    expect(pendingItems).toHaveLength(1)

    renderEl(
      createElement(MessageRenderer, {
        item: pendingItems[0]!,
        lastAssistantId: null
      })
    )
    expect(container.querySelector('[data-msg-pending]')).not.toBeNull()
    const pendingNotice = container.querySelector<HTMLElement>('[data-system-notice="date"]')!
    expect(pendingNotice).not.toBeNull()
    expect(pendingNotice.querySelector('svg')).toBeNull()
    expect(container.querySelector('[data-user-bubble]')?.textContent).toContain(
      'Sending after midnight'
    )
  })

  it('DN-UI-04 带 dateNotice 的 UserBubble 与 origin.suggestion / OriginBadge / highlighted / 复制 / 回退共存互不干扰', () => {
    const onRollback = vi.fn()
    const d = makeDateNotice('d-coexist', { noticeDate: '2026-12-02' })
    const u = user('u-coexist', 'Apply this suggestion', SID, {
      origin: {
        kind: 'remote',
        clientId: 'client-1',
        address: '127.0.0.1',
        suggestion: { messageId: 'a1', toolCallId: 'c1', index: 0 }
      }
    })

    renderEl(
      createElement(UserBubble, {
        msg: u,
        dateNotice: d,
        highlighted: true,
        onRollback
      })
    )

    // 日期标注可正常展开
    const notice = container.querySelector<HTMLElement>('[data-system-notice="date"]')!
    expect(notice).not.toBeNull()
    act(() => notice.querySelector<HTMLButtonElement>('button')!.click())
    expect(notice.getAttribute('data-notice-state')).toBe('expanded')
    expect(notice.querySelector('pre')?.textContent).toBe(DATE_RAW)

    // 来源标签与采纳提议标签都在
    expect(container.querySelector('[data-origin-suggestion]')).not.toBeNull()
    expect(container.querySelector('[data-user-meta]')).not.toBeNull()
    expect(container.querySelector('[data-origin-tone="remote"]')).not.toBeNull()

    // 跳转高亮标记在气泡上
    expect(container.querySelector('[data-user-bubble][data-jump-highlight]')).not.toBeNull()

    // 复制与回退按钮均正常工作
    const copyBtn = container.querySelector<HTMLButtonElement>(
      `[data-user-actions] button[aria-label="${en.message.copy}"]`
    )!
    const rollbackBtn = container.querySelector<HTMLButtonElement>(
      `[data-user-actions] button[aria-label="${en.message.rollback}"]`
    )!
    expect(copyBtn).not.toBeNull()
    expect(rollbackBtn).not.toBeNull()

    act(() => copyBtn.click())
    expect(copyMock).toHaveBeenCalledWith('Apply this suggestion')

    act(() => rollbackBtn.click())
    expect(onRollback).toHaveBeenCalledTimes(1)
  })
})
