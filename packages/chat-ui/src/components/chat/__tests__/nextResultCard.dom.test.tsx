// @vitest-environment jsdom
/**
 * `NextResultCard` 与对话流集成 DOM 测试（jsdom）：
 *
 *  - NC-01  语义锚点（data-tool-name / data-tool-status / data-next-result / data-next-kind / data-next-raw-toggle）
 *  - NC-02  knowledge 形态：已收录全量 / 未收录 / 整理完成 / 无条目变动 / 空 report / 缺失 taken & folders
 *  - NC-03 & NC-04  permission 形态：全 decision × risk 矩阵；空或纯空白 summary / reason 不渲染空 <p>
 *  - NC-05  generic 形态：boolean / number / null / string / object / array 多类型值与空对象 {}
 *  - NC-06  原始 JSON 展开/收起交互与 aria-expanded 状态切换
 *  - NC-07  脱敏占位符在全部区域（含 Markdown report、entries/taken/folders、permission、generic 与 raw JSON）渲染为 [data-redaction]
 *  - UI-01  AssistantBubble 集成：前序步骤折叠为 [data-step-group]，落定 next 独立渲染为 [data-next-result]
 *           （不在 [data-step-group] 内且 [data-process-rail] 无 opacity-70）
 *  - UI-02  未落定 / 出错 / 跳过 / 同批重复的 next 降级为普通 ToolCallBlock，且空 toolPresentations 下走 fallbackToolPresentation
 *  - UI-03  流式 AssistantBubble（generating / pending 态）不提前闪现结果卡，渲染普通 ToolCallBlock
 *  - UI-04  StepGroupView 从 running next rerender 到 settled next 时正确切换为 <NextResultCard />
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import { parseNextResult } from '@shuvix/chat-protocol/nextResult'
import {
  PERMISSION_DECISIONS,
  PERMISSION_RISKS
} from '@shuvix/chat-protocol/types/permissionReview'
import type { SessionChannelApi } from '@shuvix/chat-protocol/chatApi'
import type { ToolResultDetails } from '@shuvix/chat-protocol/types/chatMessage'

vi.mock('@shuvix/chat-ui', () => ({ getHostApi: () => null }))

import { setSessionChannelApi } from '../../../api/chatApi'
import { useChatStore } from '../../../stores/chatStore'
import { resetRedactionCacheForTests } from '../../../stores/redactionCache'
import { assistant, resetStore, thinking, toolBlock } from '../../../__tests__/support/views'
import { NextResultCard } from '../NextResultCard'
import { AssistantBubble } from '../AssistantBubble'
import { StepGroupView } from '../StepGroupView'
import type { BlockGroup } from '../stepGrouping'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SID = 's1'
const SECRET_KEY = '{{REDACTED_API_KEY_k3v7x2mq}}'
const SECRET_MAIL = '{{REDACTED_EMAIL_b5puzbfv}}'

let container: HTMLDivElement
let root: Root

function renderEl(el: React.ReactElement): void {
  act(() => {
    root.render(el)
  })
}

async function settleAsync(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh',
    resources: { zh: { translation: zh } },
    showSupportNotice: false
  })
  setSessionChannelApi({
    redaction: {
      resolve: async () => ({
        [SECRET_KEY]: { category: 'API_KEY', value: 'sk-real-secret' },
        [SECRET_MAIL]: { category: 'EMAIL', value: 'alice@example.com' }
      })
    },
    events: {
      subscribe: () => () => undefined
    }
  } as unknown as SessionChannelApi)
})

beforeEach(() => {
  resetStore(SID)
  resetRedactionCacheForTests()
  useChatStore.setState({
    activeSessionId: SID,
    toolPresentations: {
      read: { label: '读取', icon: 'FileText' },
      edit: { label: '编辑', icon: 'FilePen' },
      next: { label: '提交结果', icon: 'CheckCircle2', iconColor: '#10b981' }
    }
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('NextResultCard 组件单测（NC-01..NC-07）', () => {
  it('NC-01：语义锚点完整且 raw JSON 默认收起', () => {
    const parsed = parseNextResult({ ok: true })
    renderEl(<NextResultCard parsed={parsed} />)

    const card = container.querySelector<HTMLElement>('[data-next-result]')
    expect(card).not.toBeNull()
    expect(card?.getAttribute('data-tool-name')).toBe('next')
    expect(card?.getAttribute('data-tool-status')).toBe('done')
    expect(card?.getAttribute('data-next-kind')).toBe('generic')

    const toggle = container.querySelector<HTMLButtonElement>('[data-next-raw-toggle]')
    expect(toggle).not.toBeNull()
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-next-raw]')).toBeNull()
  })

  it('NC-02：knowledge 形态覆盖已收录全量、未收录、整理完成、无条目变动与空 report', () => {
    // 1) 已收录全量（entries + taken + folders + Markdown report）
    const full = parseNextResult({
      accepted: true,
      report: '已整理 **关键规则** 到知识库。',
      entries: [
        { entry: 'guides/a.md', change: 'created' },
        { entry: 'guides/b.md', change: 'created' },
        { entry: 'guides/c.md', change: 'updated' },
        { entry: 'guides/old.md', change: 'deleted' }
      ],
      taken: ['inbox/raw-1.md', 'inbox/raw-2.md'],
      folders: [{ folder: 'guides', description: '实践文档' }]
    })
    renderEl(<NextResultCard parsed={full} />)

    expect(container.querySelector('[data-next-result]')?.getAttribute('data-next-kind')).toBe(
      'knowledge'
    )
    const status = container.querySelector('[data-next-status]')
    expect(status?.getAttribute('data-next-status')).toBe('accepted')
    expect(status?.textContent).toBe(i18n.t('nextResult.accepted'))

    const counts = container.querySelector('[data-next-counts]')
    expect(counts?.textContent).toContain('+2')
    expect(counts?.textContent).toContain('~1')
    expect(counts?.textContent).toContain('-1')

    const reportEl = container.querySelector('[data-next-report]')
    expect(reportEl).not.toBeNull()
    expect(reportEl?.querySelector('strong')?.textContent).toBe('关键规则')

    const entryRows = [
      ...container.querySelectorAll('[data-next-entries] [data-next-entry-change]')
    ]
    expect(entryRows.map((el) => el.getAttribute('data-next-entry-change'))).toEqual([
      'created',
      'created',
      'updated',
      'deleted'
    ])
    const deletedRow = entryRows[3]
    expect(deletedRow.querySelector('.line-through')?.textContent).toContain('guides/old.md')

    expect(container.querySelector('[data-next-taken]')?.textContent).toContain('inbox/raw-1.md')
    expect(container.querySelector('[data-next-taken]')?.textContent).toContain('inbox/raw-2.md')
    expect(container.querySelector('[data-next-folders]')?.textContent).toContain('guides')
    expect(container.querySelector('[data-next-folders]')?.textContent).toContain('实践文档')

    // 2) 未收录（accepted: false）+ 无条目变动 + 缺失 taken / folders
    const declined = parseNextResult({
      accepted: false,
      report: '内容重复，无需入库',
      entries: []
    })
    renderEl(<NextResultCard parsed={declined} />)
    expect(container.querySelector('[data-next-status]')?.getAttribute('data-next-status')).toBe(
      'declined'
    )
    expect(container.querySelector('[data-next-status]')?.textContent).toBe(
      i18n.t('nextResult.declined')
    )
    expect(container.querySelector('[data-next-counts]')).toBeNull()
    expect(container.querySelector('[data-next-entries]')).toBeNull()
    expect(container.querySelector('[data-next-taken]')).toBeNull()
    expect(container.querySelector('[data-next-folders]')).toBeNull()
    expect(container.textContent).toContain(i18n.t('nextResult.noEntryChanges'))

    // 3) 整理完成（accepted: undefined）+ 空/纯空白 report 不渲染 [data-next-report]
    const organized = parseNextResult({
      report: '   \n  ',
      entries: []
    })
    renderEl(<NextResultCard parsed={organized} />)
    expect(container.querySelector('[data-next-status]')?.getAttribute('data-next-status')).toBe(
      'organized'
    )
    expect(container.querySelector('[data-next-status]')?.textContent).toBe(
      i18n.t('nextResult.organized')
    )
    expect(container.querySelector('[data-next-report]')).toBeNull()
  })

  it('NC-03 & NC-04：permission 形态覆盖全 decision × risk 矩阵；空 summary / reason 不渲染空 <p>', () => {
    const decisionKeys = {
      allow: 'nextResult.decisionAllow',
      ask: 'nextResult.decisionAsk',
      deny: 'nextResult.decisionDeny'
    } as const
    const riskKeys = {
      low: 'nextResult.riskLow',
      medium: 'nextResult.riskMedium',
      high: 'nextResult.riskHigh',
      critical: 'nextResult.riskCritical'
    } as const

    for (const decision of PERMISSION_DECISIONS) {
      for (const risk of PERMISSION_RISKS) {
        const parsed = parseNextResult({
          decision,
          risk,
          summary: `概要-${decision}`,
          reason: `原因-${risk}`
        })
        renderEl(<NextResultCard parsed={parsed} />)

        expect(container.querySelector('[data-next-result]')?.getAttribute('data-next-kind')).toBe(
          'permission'
        )
        const dEl = container.querySelector('[data-next-decision]')
        const rEl = container.querySelector('[data-next-risk]')
        expect(dEl?.getAttribute('data-next-decision')).toBe(decision)
        expect(dEl?.textContent).toBe(i18n.t(decisionKeys[decision]))
        expect(rEl?.getAttribute('data-next-risk')).toBe(risk)
        expect(rEl?.textContent).toBe(i18n.t(riskKeys[risk]))
        expect(container.querySelector('[data-next-summary]')?.textContent).toBe(`概要-${decision}`)
        expect(container.querySelector('[data-next-reason]')?.textContent).toBe(`原因-${risk}`)
      }
    }

    // D-6 边界：空字符串或纯空白 summary / reason 不渲染空 <p>
    const emptyBoth = parseNextResult({
      decision: 'allow',
      risk: 'low',
      summary: '   ',
      reason: ''
    })
    renderEl(<NextResultCard parsed={emptyBoth} />)
    expect(container.querySelector('[data-next-summary]')).toBeNull()
    expect(container.querySelector('[data-next-reason]')).toBeNull()
    expect(container.querySelectorAll('p')).toHaveLength(0)

    const onlySummary = parseNextResult({
      decision: 'ask',
      risk: 'medium',
      summary: '需要确认写入',
      reason: '   '
    })
    renderEl(<NextResultCard parsed={onlySummary} />)
    expect(container.querySelector('[data-next-summary]')?.textContent).toBe('需要确认写入')
    expect(container.querySelector('[data-next-reason]')).toBeNull()
    expect(container.querySelectorAll('p')).toHaveLength(1)

    const onlyReason = parseNextResult({
      decision: 'deny',
      risk: 'critical',
      summary: '',
      reason: '禁止删除根目录'
    })
    renderEl(<NextResultCard parsed={onlyReason} />)
    expect(container.querySelector('[data-next-summary]')).toBeNull()
    expect(container.querySelector('[data-next-reason]')?.textContent).toBe('禁止删除根目录')
    expect(container.querySelectorAll('p')).toHaveLength(1)
  })

  it('NC-05：generic 形态渲染多类型值（boolean / number / null / string / object / array）与空对象 {}', () => {
    const multi = parseNextResult({
      flag: false,
      total: 128,
      emptyVal: null,
      message: '第一行\n第二行',
      nested: { a: 1, list: ['x', 'y'] }
    })
    renderEl(<NextResultCard parsed={multi} />)

    const dl = container.querySelector('[data-next-fields]')
    expect(dl).not.toBeNull()
    const keys = [...dl!.querySelectorAll('dt')].map((el) => el.textContent)
    expect(keys).toEqual(['flag', 'total', 'emptyVal', 'message', 'nested'])
    expect(dl?.textContent).toContain('false')
    expect(dl?.textContent).toContain('128')
    expect(dl?.textContent).toContain('null')
    expect(dl?.textContent).toContain('第一行\n第二行')
    expect(dl?.querySelector('pre')?.textContent).toContain('"list"')

    // 空对象 {} → 显示 empty 文案，无 [data-next-fields]
    const empty = parseNextResult({})
    renderEl(<NextResultCard parsed={empty} />)
    expect(container.querySelector('[data-next-fields]')).toBeNull()
    expect(container.textContent).toContain(i18n.t('nextResult.empty'))
  })

  it('NC-06：原始 JSON 展开与收起交互切换 aria-expanded 与 [data-next-raw]', () => {
    const raw = { decision: 'allow', risk: 'low', summary: '读文件', reason: '安全' }
    renderEl(<NextResultCard parsed={parseNextResult(raw)} />)

    const toggle = container.querySelector<HTMLButtonElement>('[data-next-raw-toggle]')!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-next-raw]')).toBeNull()

    act(() => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const pre = container.querySelector('[data-next-raw]')
    expect(pre).not.toBeNull()
    expect(pre?.textContent).toBe(JSON.stringify(raw, null, 2))

    act(() => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-next-raw]')).toBeNull()
  })

  it('NC-07：脱敏占位符在 knowledge / permission / generic 全部区域（含 Markdown report 与 raw JSON）渲染为脱敏标记', async () => {
    // 1) knowledge 全区域
    const kbRaw = {
      accepted: true,
      report: `包含密钥 ${SECRET_KEY} 的说明`,
      entries: [{ entry: `secrets/${SECRET_KEY}.md`, change: 'created' }],
      taken: [`inbox/${SECRET_MAIL}.md`],
      folders: [{ folder: `dir/${SECRET_KEY}`, description: `联系 ${SECRET_MAIL}` }]
    }
    renderEl(<NextResultCard key="kb" parsed={parseNextResult(kbRaw)} />)
    await settleAsync()
    act(() => container.querySelector<HTMLButtonElement>('[data-next-raw-toggle]')!.click())
    await settleAsync()

    expect(container.querySelectorAll('[data-next-report] [data-redaction]').length).toBe(1)
    expect(container.querySelectorAll('[data-next-entries] [data-redaction]').length).toBe(1)
    expect(container.querySelectorAll('[data-next-taken] [data-redaction]').length).toBe(1)
    expect(container.querySelectorAll('[data-next-folders] [data-redaction]').length).toBe(2)
    expect(
      container.querySelectorAll('[data-next-raw] [data-redaction]').length
    ).toBeGreaterThanOrEqual(5)

    // 2) permission 全区域
    const permRaw = {
      decision: 'ask',
      risk: 'high',
      summary: `使用密钥 ${SECRET_KEY}`,
      reason: `发往 ${SECRET_MAIL}`
    }
    renderEl(<NextResultCard key="perm" parsed={parseNextResult(permRaw)} />)
    await settleAsync()
    act(() => container.querySelector<HTMLButtonElement>('[data-next-raw-toggle]')!.click())
    await settleAsync()

    expect(container.querySelectorAll('[data-next-summary] [data-redaction]').length).toBe(1)
    expect(container.querySelectorAll('[data-next-reason] [data-redaction]').length).toBe(1)
    expect(container.querySelectorAll('[data-next-raw] [data-redaction]').length).toBe(2)

    // 3) generic 全区域（string + nested object + raw JSON）
    const genRaw = {
      token: `val=${SECRET_KEY}`,
      detail: { owner: SECRET_MAIL }
    }
    renderEl(<NextResultCard key="gen" parsed={parseNextResult(genRaw)} />)
    await settleAsync()
    act(() => container.querySelector<HTMLButtonElement>('[data-next-raw-toggle]')!.click())
    await settleAsync()

    expect(container.querySelectorAll('[data-next-fields] [data-redaction]').length).toBe(2)
    expect(container.querySelectorAll('[data-next-raw] [data-redaction]').length).toBe(2)
  })
})

describe('AssistantBubble 与 StepGroupView 集成（UI-01..UI-04）', () => {
  it('UI-01：AssistantBubble 中前序步骤合并为 [data-step-group]，落定 next 独立渲染为 [data-next-result] 且过程区无 opacity-70', () => {
    const kbPayload = {
      accepted: true,
      report: '已更新知识库索引',
      entries: [{ entry: 'notes/arch.md', change: 'updated' }]
    }
    const msg = assistant('m1', [
      thinking('检查现有条目'),
      toolBlock('t1', 'read', { path: 'notes/arch.md' }, { result: '# Arch' }),
      toolBlock('t2', 'edit', { path: 'notes/arch.md' }, { result: 'ok' }),
      toolBlock('t-next', 'next', kbPayload, {
        result: 'Recorded.',
        details: { result: kbPayload } as unknown as ToolResultDetails
      })
    ])

    renderEl(<AssistantBubble msgs={[msg]} />)

    const rail = container.querySelector<HTMLElement>('[data-process-rail]')
    expect(rail).not.toBeNull()
    expect(rail?.className).not.toContain('opacity-70')

    const stepGroup = container.querySelector<HTMLElement>('[data-step-group]')
    const nextCard = container.querySelector<HTMLElement>('[data-next-result]')
    expect(stepGroup).not.toBeNull()
    expect(nextCard).not.toBeNull()
    expect(stepGroup?.contains(nextCard)).toBe(false)
    expect(nextCard?.getAttribute('data-next-kind')).toBe('knowledge')
    expect(nextCard?.querySelector('[data-next-report]')?.textContent).toContain('已更新知识库索引')
  })

  it('UI-02：未落定 / 出错 / 跳过 / 同批重复的 next 降级为普通 ToolCallBlock，空 toolPresentations 下走 fallbackToolPresentation', () => {
    useChatStore.setState({ toolPresentations: {} })

    const cases: Array<{ label: string; block: ReturnType<typeof toolBlock>; status: string }> = [
      {
        label: '未落定（running）',
        block: toolBlock('n-run', 'next', { report: '正在提交' }),
        status: 'running'
      },
      {
        label: '出错（error）',
        block: toolBlock(
          'n-err',
          'next',
          { report: '校验失败' },
          { result: 'invalid', isError: true }
        ),
        status: 'error'
      },
      {
        label: '跳过（skipped）',
        block: toolBlock('n-skip', 'next', { report: '已跳过' }, { skipped: true }),
        status: 'skipped'
      },
      {
        label: '同批重复（already recorded）',
        block: toolBlock(
          'n-dup',
          'next',
          { report: '重复提交' },
          { result: 'Result already recorded in this turn.' }
        ),
        status: 'done'
      }
    ]

    for (const c of cases) {
      const msg = assistant(`m-${c.block.toolCallId}`, [c.block])
      renderEl(<AssistantBubble msgs={[msg]} />)

      expect(container.querySelector('[data-next-result]'), c.label).toBeNull()
      const row = container.querySelector<HTMLElement>('[data-tool-name="next"]')
      expect(row, c.label).not.toBeNull()
      expect(row?.getAttribute('data-tool-status'), c.label).toBe(c.status)
      // 空 toolPresentations 下经 fallbackToolPresentation('next', t) 拿到本地化标签
      expect(row?.querySelector('[data-step-label]')?.textContent, c.label).toBe(
        i18n.t('tool.nextLabel')
      )
    }
  })

  it('UI-03：流式 AssistantBubble（generating / pending 态）不提前闪现结果卡', () => {
    const emptyMsg = assistant('live:1', [])

    // 1) generating 态
    useChatStore.setState({
      sessionStreams: {
        [SID]: {
          isStreaming: true,
          content: '',
          thinking: '',
          streamingToolCall: {
            toolName: 'next',
            argsText: '{"accepted":true,"report":"streaming"'
          },
          completedStreamingToolCalls: []
        }
      }
    })
    renderEl(<AssistantBubble msgs={[emptyMsg]} isStreaming />)
    expect(container.querySelector('[data-next-result]')).toBeNull()
    expect(
      container.querySelector('[data-tool-name="next"]')?.getAttribute('data-tool-status')
    ).toBe('generating')

    // 2) pending 态
    act(() => {
      useChatStore.setState({
        sessionStreams: {
          [SID]: {
            isStreaming: true,
            content: '',
            thinking: '',
            streamingToolCall: null,
            completedStreamingToolCalls: [
              { toolName: 'next', args: { accepted: true, report: 'pending', entries: [] } }
            ]
          }
        }
      })
    })
    renderEl(<AssistantBubble msgs={[emptyMsg]} isStreaming />)
    expect(container.querySelector('[data-next-result]')).toBeNull()
    expect(
      container.querySelector('[data-tool-name="next"]')?.getAttribute('data-tool-status')
    ).toBe('pending')
  })

  it('UI-04：StepGroupView 从 running next rerender 到 settled next 时切换为 <NextResultCard />', () => {
    const payload = {
      decision: 'allow',
      risk: 'low',
      summary: '读取项目配置',
      reason: '只读且在工作区内'
    }
    const runningGroup: BlockGroup = {
      kind: 'single',
      key: 'tc-next-1',
      block: toolBlock('tc-next-1', 'next', payload)
    }
    renderEl(<StepGroupView group={runningGroup} />)

    expect(container.querySelector('[data-next-result]')).toBeNull()
    expect(
      container.querySelector('[data-tool-name="next"]')?.getAttribute('data-tool-status')
    ).toBe('running')

    const settledGroup: BlockGroup = {
      kind: 'single',
      key: 'tc-next-1',
      block: toolBlock('tc-next-1', 'next', payload, {
        result: 'Recorded.',
        details: { result: payload } as unknown as ToolResultDetails
      })
    }
    renderEl(<StepGroupView group={settledGroup} />)

    const card = container.querySelector<HTMLElement>('[data-next-result]')
    expect(card).not.toBeNull()
    expect(card?.getAttribute('data-tool-status')).toBe('done')
    expect(card?.getAttribute('data-next-kind')).toBe('permission')
    expect(card?.querySelector('[data-next-summary]')?.textContent).toBe('读取项目配置')
  })
})
