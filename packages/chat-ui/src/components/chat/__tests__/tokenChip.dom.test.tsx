// @vitest-environment jsdom
/**
 * TokenChip 组件 DOM 测试（jsdom）：
 *   - 气泡变体：图标 + 本地化源标签 + `·` + 标题；`data-token-display` 锚点逐字等于 displayText
 *     （气泡新增图标/标签后 textContent 已不等于 displayText，e2e tokenBadges 改读该锚点）；
 *   - 镜像变体（零布局约束）：无图标，at 知识拆两段 span，拼接后与底层原始子串逐字一致；
 *   - 悬停预览卡：~300ms 浮出（标题 + 源标签 + 来源路径 + payload 预览），移出即关、卡上可驻留，
 *     点击仍弹完整 TokenPayloadDialog；
 *   - 触发事件 Token（TKT-1..6）：胶囊 = 定时器 · 时间，悬停卡与弹窗显示事件围栏 + 说明（不带开头的分隔）；
 *   - 会话引用（CH-1 / CH-2）：气泡 kind session、标签本地化、标题无前缀、悬停卡来源是会话 id；镜像层拆两段，拼接逐字一致；
 *     文件路径碰巧以 `session:` 开头的不拆；
 *   - 发送方（CH-3）：胶囊 = 来自会话 · 标题，锚点空串，悬停卡与弹窗显示说明（不带开头的分隔）。
 * i18n 走真 zh 资源，验证源标签本地化接线（en/ja 键存在性由 JSON 结构保证）。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import type { InlineToken } from '@shuvix/chat-protocol/types/chatMessage'
import { MID_RUN_NOTE_TEXT, midRunNoteToken } from '@shuvix/chat-protocol/midRunNote'
import { sessionSenderNoteText, sessionSenderToken } from '@shuvix/chat-protocol/sessionSender'
import { TRIGGER_EVENT_NOTE_TEXT, triggerEventMessage } from '@shuvix/chat-protocol/triggerEvent'
import { buildAtToken } from '@shuvix/chat-protocol/utils/inlineTokens'
import { payloadPreview, tokenTitle } from '../../../utils/tokenDisplay'
import { TokenChip } from '../TokenChip'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const CMD_TOKEN: InlineToken = {
  type: 'cmd',
  id: 'review',
  displayText: '/review',
  payload: '请 review 以下改动\n第一行\n第二行\n第三行\n第四行',
  name: '代码评审'
}

const KNOWLEDGE_TOKEN: InlineToken = {
  type: 'at',
  id: 'knowledge:knowledge/kb-b/token-refresh.md',
  displayText: 'knowledge:Token 刷新 (kb-b)',
  payload: '[knowledge entry: base kb-b, path /token-refresh.md — Token 刷新]',
  name: 'Token 刷新'
}

const PASTE_TOKEN: InlineToken = {
  type: 'paste',
  id: 'paste-1',
  displayText: '[粘贴文本 #1 · 45 行]',
  payload: '粘贴正文第一行\n粘贴正文第二行',
  name: '粘贴文本 #1'
}

let container: HTMLDivElement
let root: Root

function renderChip(token: InlineToken, inline = false): HTMLSpanElement {
  act(() => {
    root.render(createElement(TokenChip, { token, inline }))
  })
  return container.querySelector('span[role="button"]') as HTMLSpanElement
}

/** React 的 enter/leave 合成自 mouseover/mouseout */
function enter(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  })
}
function leave(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
  })
}

function hoverCard(): HTMLDivElement | null {
  return document.body.querySelector('div.fixed.z-40')
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh',
    resources: { zh: { translation: zh }, en: { translation: en }, ja: { translation: ja } }
  })
})

beforeEach(() => {
  vi.useFakeTimers()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => {
    await i18n.changeLanguage('zh')
  })
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('气泡变体 —— 类型分色 + 图标 + 紧凑标题', () => {
  it('cmd：图标 + 标题（不带源标签前缀），锚点逐字等于 displayText', () => {
    const chip = renderChip(CMD_TOKEN)
    expect(chip.querySelector('svg')).toBeTruthy()
    expect(chip.dataset.tokenDisplay).toBe('/review')
    expect(chip.textContent).toBe('/review')
    expect(chip.textContent).not.toContain('命令')
    expect(chip.textContent).not.toContain('·')
    // 标题优先取 token.name 之外的 displayText 解析——cmd 标题即 displayText
    expect(chip.textContent).not.toContain('代码评审')
  })

  it('at 知识：图标 + 标题（去 knowledge: 前缀、消歧后缀保留，不带源标签前缀）', () => {
    const chip = renderChip(KNOWLEDGE_TOKEN)
    expect(chip.querySelector('svg')).toBeTruthy()
    expect(chip.dataset.tokenDisplay).toBe('knowledge:Token 刷新 (kb-b)')
    expect(chip.textContent).toBe('Token 刷新 (kb-b)')
    expect(chip.textContent).not.toContain('知识库')
    expect(chip.textContent).not.toContain('knowledge:Token')
  })

  it('paste：图标 + 标题（不重复源标签「粘贴」）', () => {
    const chip = renderChip(PASTE_TOKEN)
    expect(chip.querySelector('svg')).toBeTruthy()
    expect(chip.dataset.tokenDisplay).toBe(PASTE_TOKEN.displayText)
    expect(chip.textContent).toBe(PASTE_TOKEN.displayText)
  })
})

describe('镜像变体 —— 零布局约束', () => {
  it('无图标、无额外字符；cmd 整段一个文本节点', () => {
    const chip = renderChip(CMD_TOKEN, true)
    expect(chip.querySelector('svg')).toBeNull()
    expect(chip.textContent).toBe('/review')
  })

  it('at 知识拆两段 span：前缀 `@knowledge:` 弱化、标题着色，拼接逐字一致', () => {
    // 镜像层会把 displayText 覆写为底层原始子串（含前导 @）
    const raw = '@knowledge:Token 刷新 (kb-b)'
    const chip = renderChip({ ...KNOWLEDGE_TOKEN, displayText: raw }, true)
    expect(chip.querySelector('svg')).toBeNull()
    const spans = chip.querySelectorAll(':scope > span')
    expect(spans.length).toBe(2)
    expect(spans[0].textContent).toBe('@knowledge:')
    expect(spans[1].textContent).toBe('Token 刷新 (kb-b)')
    expect(chip.textContent).toBe(raw)
  })
})

describe('悬停预览卡', () => {
  it('悬停 ~300ms 浮出：标题 + 源标签 + 来源路径 + payload 前 3 行截断；移出即关', () => {
    const chip = renderChip(CMD_TOKEN)
    enter(chip)
    // 300ms 前不出卡
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(hoverCard()).toBeNull()
    act(() => {
      vi.advanceTimersByTime(150)
    })
    const card = hoverCard()
    expect(card).toBeTruthy()
    expect(card!.textContent).toContain('代码评审') // 标题取 token.name
    expect(card!.textContent).toContain('命令')
    expect(card!.textContent).toContain('review') // 来源路径 = 命令 id
    expect(card!.textContent).toContain('第二行')
    expect(card!.textContent).not.toContain('第三行') // 只取前 3 行
    expect(card!.textContent).toContain('…')
    leave(chip)
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(hoverCard()).toBeNull()
  })

  it('镜像层胶囊同样出卡（portal 到 body，内容一致）', () => {
    const chip = renderChip(KNOWLEDGE_TOKEN, true)
    enter(chip)
    act(() => {
      vi.advanceTimersByTime(350)
    })
    const card = hoverCard()
    expect(card).toBeTruthy()
    expect(card!.textContent).toContain('知识库')
    expect(card!.textContent).toContain('knowledge/kb-b/token-refresh.md') // 条目 id
  })

  it('paste 无来源路径行，且右侧不重复显示「粘贴」标签', () => {
    const chip = renderChip(PASTE_TOKEN)
    enter(chip)
    act(() => {
      vi.advanceTimersByTime(350)
    })
    const card = hoverCard()
    expect(card).toBeTruthy()
    expect(card!.textContent).toContain('粘贴文本 #1')
    expect(card!.querySelector('span.ml-auto')).toBeNull()
    expect(card!.querySelector('.font-mono.text-\\[11px\\].text-text-tertiary')).toBeNull()
  })

  it('secret 类别为敏感信息时，悬停卡右侧不重复显示同名标签', () => {
    const secretToken: InlineToken = {
      type: 'secret',
      id: 'SECRET',
      displayText: '敏感信息 #1',
      payload: zh.input.secretNote,
      name: zh.input.atSourceSecret
    }
    const chip = renderChip(secretToken, true)
    enter(chip)
    act(() => {
      vi.advanceTimersByTime(350)
    })
    const card = hoverCard()
    expect(card).toBeTruthy()
    expect(card!.querySelector('span.font-semibold')?.textContent).toBe(zh.input.atSourceSecret)
    expect(card!.querySelector('span.ml-auto')).toBeNull()
  })

  it('鼠标移入卡上可驻留，移出卡片才关', () => {
    const chip = renderChip(CMD_TOKEN)
    enter(chip)
    act(() => {
      vi.advanceTimersByTime(350)
    })
    const card = hoverCard()!
    leave(chip) // 离开胶囊、进入卡片
    enter(card)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(hoverCard()).toBeTruthy()
    leave(card)
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(hoverCard()).toBeNull()
  })

  it('点击关卡并弹完整 TokenPayloadDialog', () => {
    const chip = renderChip(CMD_TOKEN)
    enter(chip)
    act(() => {
      vi.advanceTimersByTime(350)
    })
    expect(hoverCard()).toBeTruthy()
    act(() => {
      chip.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(hoverCard()).toBeNull()
    const dialog = document.body.querySelector('.dialog-panel')
    expect(dialog).toBeTruthy()
    expect(dialog!.textContent).toContain('第四行') // 完整 payload，非 3 行截断
  })
})

describe('插话说明 Token —— 只有标签、没有标题', () => {
  const LABELS = { en: 'Sent mid-run', zh: '运行中发送', ja: '実行中に送信' } as const

  for (const [lng, label] of Object.entries(LABELS)) {
    it(`TK-2: 胶囊（${lng}）：data-token-kind="note"、锚点为空串，文字只有本地化标签，没有 \`·\` 和标题段`, async () => {
      await act(async () => {
        await i18n.changeLanguage(lng)
      })
      const chip = renderChip(midRunNoteToken())
      expect(chip.dataset.tokenKind).toBe('note')
      expect(chip.getAttribute('data-token-display')).toBe('')
      expect(chip.textContent).toBe(label)
      expect(chip.textContent).not.toContain('·')
      expect(chip.querySelector('span.text-text-primary')).toBeNull()
      expect(chip.classList.contains('ml-1.5')).toBe(true)
    })
  }

  it('TK-2: displayText 存成别的字样也照样只显示 i18n 标签（胶囊认 id，不读 displayText）', () => {
    const chip = renderChip({ ...midRunNoteToken(), displayText: 'sent mid-run' })
    expect(chip.dataset.tokenKind).toBe('note')
    expect(chip.textContent).toBe('运行中发送')
    expect(chip.textContent).not.toContain('sent mid-run')
  })

  it('TK-2: 别的类型的胶囊不带 ml-1.5', () => {
    const chip = renderChip(CMD_TOKEN)
    expect(chip.dataset.tokenKind).toBe('cmd')
    expect(chip.classList.contains('ml-1.5')).toBe(false)
  })

  it('TK-3: 悬停卡：标题即标签、右侧没有第二个源标签，正文是说明原文的预览', () => {
    const chip = renderChip(midRunNoteToken())
    enter(chip)
    act(() => {
      vi.advanceTimersByTime(350)
    })
    const card = hoverCard()
    expect(card).toBeTruthy()
    const title = card!.querySelector('span.font-semibold')
    expect(title?.textContent).toBe('运行中发送')
    expect(card!.querySelector('span.ml-auto')).toBeNull()
    expect(card!.querySelector('pre')?.textContent).toBe(MID_RUN_NOTE_TEXT)
  })

  it('TK-4: 点击弹 TokenPayloadDialog：标题 = 标签，正文 = 说明原文，没有副标题', () => {
    const chip = renderChip(midRunNoteToken())
    act(() => {
      chip.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const dialog = document.body.querySelector('.dialog-panel')
    expect(dialog).toBeTruthy()
    expect(dialog!.querySelector('h3')?.textContent).toBe('运行中发送')
    expect(dialog!.querySelector('h3 + div')).toBeNull()
    expect(dialog!.querySelector('pre')?.textContent).toBe(MID_RUN_NOTE_TEXT)
  })
})

describe('触发事件 Token —— 胶囊是「定时器 · 时间」，点开看围栏和说明', () => {
  const FENCE =
    '<trigger_event trigger="timer.fired">\nsourceId: timer:builtin:minute\nfiredAt: 2026-11-02T10:00:00.000Z\n</trigger_event>'
  const FIRED = '11-02 18:00'
  const TOKEN: InlineToken = triggerEventMessage({
    message: 'Tick.',
    fence: FENCE,
    trigger: 'timer.fired',
    firedLabel: FIRED
  }).display.tokens.trigger!
  const SHOWN = `${FENCE}\n\n${TRIGGER_EVENT_NOTE_TEXT}`
  const LABELS = { zh: '定时器', en: 'Timer', ja: 'タイマー' } as const

  const openCard = (chip: Element): HTMLDivElement => {
    enter(chip)
    act(() => {
      vi.advanceTimersByTime(350)
    })
    return hoverCard()!
  }
  const openDialog = (chip: Element): HTMLElement => {
    act(() => {
      chip.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    return document.body.querySelector<HTMLElement>('.dialog-panel')!
  }

  for (const [lng, label] of Object.entries(LABELS)) {
    it(`TKT-1 胶囊（${lng}）：kind trigger、锚点空串，文字「${label}·时间」，有定时器图标和 ml-1.5`, async () => {
      await act(async () => {
        await i18n.changeLanguage(lng)
      })
      const chip = renderChip(TOKEN)
      expect(chip.dataset.tokenKind).toBe('trigger')
      expect(chip.getAttribute('data-token-display')).toBe('')
      expect(chip.textContent).toBe(`${label}·${FIRED}`)
      expect(chip.querySelector('svg.lucide-timer')).not.toBeNull()
      expect(chip.classList.contains('ml-1.5')).toBe(true)
    })
  }

  it('TKT-2 悬停卡：标题是时间，右侧是标签，正文是 payload 去掉开头分隔后的预览（以 <trigger_event 开头）', () => {
    const card = openCard(renderChip(TOKEN))
    expect(card.querySelector('span.font-semibold')?.textContent).toBe(FIRED)
    expect(card.querySelector('span.ml-auto')?.textContent).toBe('定时器')
    const pre = card.querySelector('pre')!.textContent!
    expect(pre).toBe(payloadPreview(TOKEN.payload.trimStart()))
    expect(pre.startsWith('<trigger_event')).toBe(true)
  })

  it('TKT-3 点开：标题「定时器 · 时间」，没有副标题节点，正文是 payload 去掉开头分隔（围栏 + 说明）', () => {
    const dialog = openDialog(renderChip(TOKEN))
    expect(dialog.querySelector('h3')?.textContent).toBe(`定时器 · ${FIRED}`)
    expect(dialog.querySelector('h3 + div')).toBeNull()
    const pre = dialog.querySelector('pre')!.textContent!
    expect(pre).toBe(TOKEN.payload.trimStart())
    expect(pre).toBe(SHOWN)
    expect(pre.startsWith('\n')).toBe(false)
  })

  it('TKT-4 没配文案的触发点：胶囊、卡片、弹窗标题都用 id，不露 i18n key', () => {
    const webhook: InlineToken = { ...TOKEN, id: 'webhook.received' }
    const chip = renderChip(webhook)
    expect(chip.dataset.tokenKind).toBe('trigger')
    expect(chip.textContent).toBe(`webhook.received·${FIRED}`)
    const card = openCard(chip)
    expect(card.querySelector('span.ml-auto')?.textContent).toBe('webhook.received')
    expect(card.textContent).not.toContain('atSource')
    const dialog = openDialog(chip)
    expect(dialog.querySelector('h3')?.textContent).toBe(`webhook.received · ${FIRED}`)
    expect(dialog.textContent).not.toContain('atSource')
  })

  it('TKT-5 回归：粘贴的 payload 开头空行照留（trim 只对 trigger）；插话说明仍然只有标签', () => {
    const paste: InlineToken = { ...PASTE_TOKEN, payload: '\n\n第一行\n第二行' }
    const dialog = openDialog(renderChip(paste))
    expect(dialog.querySelector('pre')?.textContent).toBe('\n\n第一行\n第二行')
    act(() => root.unmount())
    root = createRoot(container)

    const pastedCard = openCard(renderChip(paste))
    expect(pastedCard.querySelector('pre')?.textContent).toBe(payloadPreview('\n\n第一行\n第二行'))
    act(() => root.unmount())
    root = createRoot(container)

    const note = renderChip(midRunNoteToken())
    expect(note.dataset.tokenKind).toBe('note')
    expect(note.textContent).toBe('运行中发送')
  })

  it('TKT-6 没有 name：tokenTitle 是空串，胶囊、卡片、弹窗都不崩', () => {
    const { name: _name, ...bare } = TOKEN
    expect(tokenTitle(bare)).toBe('')
    const chip = renderChip(bare)
    expect(chip.textContent).toBe('定时器·')
    expect(openCard(chip).querySelector('pre')?.textContent).toBe(payloadPreview(SHOWN))
    expect(openDialog(chip).querySelector('pre')?.textContent).toBe(SHOWN)
  })
})

describe('会话与发送方 Token', () => {
  const openCard = (chip: Element): HTMLDivElement => {
    enter(chip)
    act(() => {
      vi.advanceTimersByTime(350)
    })
    return hoverCard()!
  }
  const openDialog = (chip: Element): HTMLElement => {
    act(() => {
      chip.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    return document.body.querySelector<HTMLElement>('.dialog-panel')!
  }
  const language = (lng: string): Promise<void> =>
    act(async () => {
      await i18n.changeLanguage(lng)
    })

  const SID_TITLE = '修: 复 bug'
  const SESSION = buildAtToken({ kind: 'session', sessionId: 'sid-1', title: SID_TITLE })

  describe('CH-1 气泡里的会话引用', () => {
    for (const [lng] of Object.entries({ zh, en, ja })) {
      it(`${lng}：kind session，有图标，标题无 session: 前缀且不带源标签前缀`, async () => {
        await language(lng)
        const chip = renderChip(SESSION)
        expect(chip.dataset.tokenKind).toBe('session')
        expect(chip.dataset.tokenDisplay).toBe(`session:${SID_TITLE}`)
        expect(chip.querySelector('svg')).not.toBeNull()
        expect(chip.textContent).toBe(SID_TITLE)
        expect(chip.textContent).not.toContain('session:')
        expect(chip.classList.contains('ml-1.5')).toBe(false)
      })
    }

    it('悬停卡：标题是会话标题，右侧是标签，来源行是会话 id', () => {
      const card = openCard(renderChip(SESSION))
      expect(card.querySelector('span.font-semibold')?.textContent).toBe(SID_TITLE)
      expect(card.querySelector('span.ml-auto')?.textContent).toBe(zh.input.atSourceSession)
      expect(card.querySelector('div.font-mono')?.textContent).toBe('sid-1')
    })
  })

  describe('CH-2 镜像层', () => {
    it('`@session:标题` 拆两段 span，拼接逐字等于 displayText，无图标', () => {
      const raw = '@session:标题'
      const chip = renderChip({ ...SESSION, displayText: raw }, true)
      expect(chip.dataset.tokenKind).toBe('session')
      expect(chip.querySelector('svg')).toBeNull()
      const spans = chip.querySelectorAll(':scope > span')
      expect(spans.length).toBe(2)
      expect(spans[0]!.textContent).toBe('@session:')
      expect(spans[1]!.textContent).toBe('标题')
      expect(chip.textContent).toBe(raw)
    })

    it('标题含 `:` 也只切第一个，拼接仍逐字一致', () => {
      const raw = `@session:${SID_TITLE}`
      const chip = renderChip({ ...SESSION, displayText: raw }, true)
      const spans = chip.querySelectorAll(':scope > span')
      expect(spans.length).toBe(2)
      expect(spans[0]!.textContent).toBe('@session:')
      expect(spans[1]!.textContent).toBe(SID_TITLE)
      expect(chip.textContent).toBe(raw)
    })

    it('工作区文件 session:notes.md 不拆，kind file', () => {
      const raw = '@session:notes.md'
      const file = buildAtToken(
        { kind: 'file', rel: 'session:notes.md', base: 'session:notes.md' },
        raw
      )
      const chip = renderChip(file, true)
      expect(chip.dataset.tokenKind).toBe('file')
      expect(chip.querySelectorAll(':scope > span').length).toBe(0)
      expect(chip.textContent).toBe(raw)
    })
  })

  describe('CH-3 发送方胶囊', () => {
    const REF = { kind: 'parent-session', sessionId: 'sid-9', title: '重构 parser' } as const
    const TOKEN = sessionSenderToken(REF)
    const NOTE = sessionSenderNoteText(REF)

    for (const [lng, bundle] of Object.entries({ zh, en, ja })) {
      const label = bundle.input.atSourceSender
      it(`${lng}：kind sender，锚点空串，有 ml-1.5，文字「${label}·标题」`, async () => {
        await language(lng)
        const chip = renderChip(TOKEN)
        expect(chip.dataset.tokenKind).toBe('sender')
        expect(chip.getAttribute('data-token-display')).toBe('')
        expect(chip.classList.contains('ml-1.5')).toBe(true)
        expect(chip.querySelector('svg')).not.toBeNull()
        expect(chip.textContent).toBe(`${label}·${REF.title}`)
        expect(chip.textContent).not.toContain('Sent by')
      })
    }

    it('悬停卡：标题是会话标题，来源行是会话 id，正文是说明的预览、开头没有空行', () => {
      const card = openCard(renderChip(TOKEN))
      expect(card.querySelector('span.font-semibold')?.textContent).toBe(REF.title)
      expect(card.querySelector('span.ml-auto')?.textContent).toBe(zh.input.atSourceSender)
      expect(card.querySelector('div.font-mono')?.textContent).toBe('sid-9')
      const pre = card.querySelector('pre')!.textContent!
      expect(pre).toBe(payloadPreview(NOTE))
      expect(pre.startsWith('[Sent by')).toBe(true)
    })

    it('弹窗：标题「来自会话 · 标题」，正文逐字是说明，开头没有空行', () => {
      const dialog = openDialog(renderChip(TOKEN))
      expect(dialog.querySelector('h3')?.textContent).toBe(
        `${zh.input.atSourceSender} · ${REF.title}`
      )
      expect(dialog.querySelector('h3 + div')).toBeNull()
      const pre = dialog.querySelector('pre')!.textContent!
      expect(pre).toBe(NOTE)
      expect(pre.startsWith('\n')).toBe(false)
    })

    it('对照：粘贴的 payload 开头空行保留（trim 只对 trigger / sender）', () => {
      const paste: InlineToken = { ...PASTE_TOKEN, payload: '\n\n第一行' }
      expect(openDialog(renderChip(paste)).querySelector('pre')?.textContent).toBe('\n\n第一行')
    })

    it('没有 name：不崩，胶囊只有标签和点，弹窗正文照旧', () => {
      const { name: _name, ...bare } = TOKEN
      const chip = renderChip(bare)
      expect(chip.textContent).toBe(`${zh.input.atSourceSender}·`)
      expect(openCard(chip).querySelector('pre')?.textContent).toBe(payloadPreview(NOTE))
      expect(openDialog(chip).querySelector('pre')?.textContent).toBe(NOTE)
    })

    it('超长标题：胶囊与弹窗标题是全文，说明里是截断的，不崩', () => {
      const long = 'x'.repeat(300)
      const token = sessionSenderToken({ ...REF, title: long })
      const chip = renderChip(token)
      expect(chip.textContent).toBe(`${zh.input.atSourceSender}·${long}`)
      const dialog = openDialog(chip)
      expect(dialog.querySelector('h3')?.textContent).toBe(`${zh.input.atSourceSender} · ${long}`)
      const pre = dialog.querySelector('pre')!.textContent!
      expect(pre).toContain(`"${'x'.repeat(120)}…"`)
      expect(pre).not.toContain('x'.repeat(121))
    })
  })
})
