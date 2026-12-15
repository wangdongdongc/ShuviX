// @vitest-environment jsdom
/**
 * 运行环境变更通知的视觉呈现、交互与 i18n（jsdom）：
 *
 *   ECD-01 合并态渲染与展开/收起：MessageRenderer 渲染含 envChangeNotice 的用户消息项，
 *          气泡上方出现 data-system-notice="env-change"（初始 collapsed），展示切换提示，
 *          点击切换 expanded 展示 <environment-change> 原文，再点收起
 *   ECD-02 本机环境多语言本地化（zh / en / ja）：noticeEnvId === HOST_ENVIRONMENT_ID 时
 *          按当前语言本地化显示 runtimeEnv.hostName 与 envChangeNotice.switchedTo
 *   ECD-03 元数据缺失兜底：非本机且 noticeEnvName 缺失或纯空白时，回退显示剥除
 *          <environment-change> 标签并 trim 后的正文
 *   ECD-04 与日期变更通知同气泡共存与独立展开：UserBubble 同时带 dateNotice 与 envChangeNotice，
 *          分别独立展开/收起互不影响
 *   ECD-05 孤立兜底行渲染与非后台通知隔离：MessageRenderer 渲染独立 env-change 项为
 *          EnvChangeNoticeRow（含 envChangeNotice.title 与 switchedTo 摘要，不渲染为
 *          BackgroundNoticeRow），点击可展开/收起原文
 *   ECD-06 乐观占位气泡附着：msg.id === PENDING_PROMPT_ID 且带 envChangeNotice 时，
 *          渲染 data-msg-pending="true" 的 UserBubble 且内含 InlineEnvChangeNotice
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
import {
  DATE_NOTICE_KIND,
  ENV_CHANGE_NOTICE_KIND
} from '@shuvix/chat-protocol/systemNoticeContract'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))
vi.mock('../../../utils/clipboard', () => ({
  copyToClipboard: vi.fn()
}))

import { PENDING_PROMPT_ID, pendingPromptMessage } from '../../../stores/chatStore'
import { resetStore, user } from '../../../__tests__/support/views'
import { UserBubble } from '../UserBubble'
import { InlineEnvChangeNotice } from '../EnvChangeNoticeRow'
import { MessageRenderer } from '../MessageRenderer'
import { buildVisibleItems } from '../conversationItems'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'
const ENV_RAW = [
  '<environment-change>',
  'The runtime environment for this conversation has switched to: Alpine Dev.',
  'Previous shell commands, file paths, and local state from the prior environment may no longer apply.',
  'Current environment:',
  '- Working directory: /workspace',
  '</environment-change>'
].join('\n')
const DATE_RAW = '<date-change>Today is 2026-12-02 (Wednesday).</date-change>'

let container: HTMLDivElement
let root: Root

function renderEl(el: ReactElement): void {
  act(() => {
    root.render(el)
  })
}

function makeEnvNotice(
  id: string,
  opts: { noticeEnvId?: string; noticeEnvName?: string; content?: string } = {}
): UserTextMessage {
  return user(id, opts.content ?? ENV_RAW, SID, {
    isSystemNotice: true,
    noticeKind: ENV_CHANGE_NOTICE_KIND,
    ...(opts.noticeEnvId !== undefined ? { noticeEnvId: opts.noticeEnvId } : {}),
    ...(opts.noticeEnvName !== undefined ? { noticeEnvName: opts.noticeEnvName } : {})
  })
}

function makeDateNotice(id: string, noticeDate = '2026-12-02'): UserTextMessage {
  return user(id, DATE_RAW, SID, {
    isSystemNotice: true,
    noticeKind: DATE_NOTICE_KIND,
    noticeDate
  })
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh',
    resources: {
      en: { translation: en },
      zh: { translation: zh },
      ja: { translation: ja }
    },
    showSupportNotice: false
  })
})

beforeEach(async () => {
  resetStore(SID)
  await act(async () => {
    await i18n.changeLanguage('zh')
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('运行环境变更通知展示、交互与 i18n（ECD-01…ECD-06）', () => {
  it('ECD-01 合并态渲染与展开/收起：MessageRenderer 在气泡上方渲染 env-change，初始折叠，点击展开原文，再点收起', () => {
    const e = makeEnvNotice('e1', { noticeEnvId: 'env-alpine', noticeEnvName: 'Alpine Dev' })
    const u = user('u1', 'Run tests in Alpine', SID)
    const items = buildVisibleItems([e, u], false)
    expect(items).toHaveLength(1)

    renderEl(createElement(MessageRenderer, { item: items[0]!, lastAssistantId: null }))

    const notice = container.querySelector<HTMLElement>('[data-system-notice="env-change"]')!
    const bubble = container.querySelector<HTMLElement>('[data-user-bubble]')!
    expect(notice).not.toBeNull()
    expect(bubble).not.toBeNull()
    expect(notice.getAttribute('data-notice-state')).toBe('collapsed')
    // 位于气泡上方
    expect(notice.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    const btn = notice.querySelector<HTMLButtonElement>('button')!
    expect(btn.textContent).toBe('已切换至 Alpine Dev')
    expect(notice.querySelector('pre')).toBeNull()

    // 点击展开
    act(() => btn.click())
    expect(notice.getAttribute('data-notice-state')).toBe('expanded')
    expect(notice.querySelector('pre')?.textContent).toBe(ENV_RAW)

    // 再点收起
    act(() => btn.click())
    expect(notice.getAttribute('data-notice-state')).toBe('collapsed')
    expect(notice.querySelector('pre')).toBeNull()
  })

  it('ECD-02 本机环境多语言本地化（zh / en / ja）：noticeEnvId === HOST_ENVIRONMENT_ID 按语言本地化显示', async () => {
    const hostNotice = makeEnvNotice('e-host', {
      noticeEnvId: HOST_ENVIRONMENT_ID,
      noticeEnvName: 'Local Host'
    })

    const expectedByLang = {
      zh: zh.envChangeNotice.switchedTo.replace('{{name}}', zh.runtimeEnv.hostName),
      en: en.envChangeNotice.switchedTo.replace('{{name}}', en.runtimeEnv.hostName),
      ja: ja.envChangeNotice.switchedTo.replace('{{name}}', ja.runtimeEnv.hostName)
    } as const

    for (const lng of ['zh', 'en', 'ja'] as const) {
      await act(async () => {
        await i18n.changeLanguage(lng)
      })
      renderEl(createElement(InlineEnvChangeNotice, { msg: hostNotice }))
      expect(container.querySelector('button')?.textContent).toBe(expectedByLang[lng])
    }
  })

  it('ECD-03 元数据缺失兜底：非本机且 noticeEnvName 缺失或纯空白时，回退显示剥除标签并 trim 后的正文', () => {
    const missingName = makeEnvNotice('e-missing', {
      noticeEnvId: 'env-custom',
      content: '<environment-change>\n  Fallback summary line  \n</environment-change>'
    })
    renderEl(createElement(InlineEnvChangeNotice, { msg: missingName }))
    expect(container.querySelector('button')?.textContent).toBe('Fallback summary line')

    const blankName = makeEnvNotice('e-blank', {
      noticeEnvId: 'env-custom',
      noticeEnvName: '   \t\n  ',
      content: '<environment-change>  Trimmed fallback  </environment-change>'
    })
    renderEl(createElement(InlineEnvChangeNotice, { msg: blankName }))
    expect(container.querySelector('button')?.textContent).toBe('Trimmed fallback')
  })

  it('ECD-04 与日期变更通知同气泡共存与独立展开：两者互不影响', () => {
    const d = makeDateNotice('d-co', '2026-12-02')
    const e = makeEnvNotice('e-co', { noticeEnvId: 'env-alpine', noticeEnvName: 'Alpine Dev' })
    const u = user('u-co', 'Morning in Alpine', SID)

    renderEl(createElement(UserBubble, { msg: u, dateNotice: d, envChangeNotice: e }))

    const dateEl = container.querySelector<HTMLElement>('[data-system-notice="date"]')!
    const envEl = container.querySelector<HTMLElement>('[data-system-notice="env-change"]')!
    expect(dateEl).not.toBeNull()
    expect(envEl).not.toBeNull()
    expect(dateEl.getAttribute('data-notice-state')).toBe('collapsed')
    expect(envEl.getAttribute('data-notice-state')).toBe('collapsed')

    // 仅展开 env-change
    act(() => envEl.querySelector<HTMLButtonElement>('button')!.click())
    expect(envEl.getAttribute('data-notice-state')).toBe('expanded')
    expect(envEl.querySelector('pre')?.textContent).toBe(ENV_RAW)
    expect(dateEl.getAttribute('data-notice-state')).toBe('collapsed')
    expect(dateEl.querySelector('pre')).toBeNull()

    // 再展开 date，env-change 仍保持展开
    act(() => dateEl.querySelector<HTMLButtonElement>('button')!.click())
    expect(dateEl.getAttribute('data-notice-state')).toBe('expanded')
    expect(dateEl.querySelector('pre')?.textContent).toBe(DATE_RAW)
    expect(envEl.getAttribute('data-notice-state')).toBe('expanded')

    // 收起 env-change，date 仍保持展开
    act(() => envEl.querySelector<HTMLButtonElement>('button')!.click())
    expect(envEl.getAttribute('data-notice-state')).toBe('collapsed')
    expect(dateEl.getAttribute('data-notice-state')).toBe('expanded')
  })

  it('ECD-05 孤立兜底行渲染与非后台通知隔离：MessageRenderer 渲染为 EnvChangeNoticeRow，点击可展开/收起原文', () => {
    const eSolo = makeEnvNotice('e-solo', {
      noticeEnvId: 'env-alpine',
      noticeEnvName: 'Alpine Dev'
    })
    const soloItems = buildVisibleItems([eSolo], false)
    expect(soloItems).toHaveLength(1)

    renderEl(createElement(MessageRenderer, { item: soloItems[0]!, lastAssistantId: null }))

    // 不是后台通知行
    expect(container.querySelector('[data-system-notice="background"]')).toBeNull()
    const soloRow = container.querySelector<HTMLElement>('[data-system-notice="env-change"]')!
    expect(soloRow).not.toBeNull()
    expect(soloRow.getAttribute('data-notice-state')).toBe('collapsed')

    const btn = soloRow.querySelector<HTMLButtonElement>('button')!
    expect(btn.querySelector('[data-step-label]')?.textContent).toBe(zh.envChangeNotice.title)
    expect(btn.textContent).toContain('已切换至 Alpine Dev')
    expect(soloRow.querySelector('pre')).toBeNull()

    // 点击展开
    act(() => btn.click())
    expect(soloRow.getAttribute('data-notice-state')).toBe('expanded')
    expect(soloRow.querySelector('pre')?.textContent).toBe(ENV_RAW)

    // 再点收起
    act(() => btn.click())
    expect(soloRow.getAttribute('data-notice-state')).toBe('collapsed')
    expect(soloRow.querySelector('pre')).toBeNull()
  })

  it('ECD-06 乐观占位气泡附着：PENDING_PROMPT_ID 且带 envChangeNotice 时渲染 data-msg-pending="true" 且内含 InlineEnvChangeNotice', () => {
    const ePending = makeEnvNotice('e-pending', {
      noticeEnvId: 'env-alpine',
      noticeEnvName: 'Alpine Dev'
    })
    const pendingMsg = pendingPromptMessage(SID, 'Sending in new env')
    expect(pendingMsg.id).toBe(PENDING_PROMPT_ID)

    const items = buildVisibleItems([ePending], false, pendingMsg)
    expect(items).toHaveLength(1)

    renderEl(createElement(MessageRenderer, { item: items[0]!, lastAssistantId: null }))

    const pendingRoot = container.querySelector<HTMLElement>('[data-msg-pending="true"]')!
    expect(pendingRoot).not.toBeNull()
    const inlineNotice = pendingRoot.querySelector<HTMLElement>(
      '[data-system-notice="env-change"]'
    )!
    expect(inlineNotice).not.toBeNull()
    expect(inlineNotice.querySelector('button')?.textContent).toBe('已切换至 Alpine Dev')
    expect(pendingRoot.querySelector('[data-user-bubble]')?.textContent).toContain(
      'Sending in new env'
    )
  })
})
