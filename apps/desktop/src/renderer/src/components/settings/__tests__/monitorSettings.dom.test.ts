// @vitest-environment jsdom
/**
 * 设置 → 监视器（MonitorSettings）：四个子页 —— 智能体、LLM 请求日志、分类器日志与应用日志。
 *
 *   MS-01 合法子 tab 恰是 agents / httpLogs / classifierLogs / appLog；标签条按此顺序展示已译文案，
 *         点标签触发 onSubTabChange(key)，subTab 决定只渲染对应子页
 *   MS-06 MonitorSettings 透传 active（默认 true）给 AgentMonitorPanel；active={false} 或切离 agents 子标签时
 *         透传 false / 卸载面板（停表）
 *
 * 标签条与四个子页换成替身（它们各自有测试）。i18n 走真 zh 资源。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'

const rec = vi.hoisted(() => ({
  agentProps: [] as Array<{ active: boolean }>,
  agentUnmounts: 0
}))

vi.mock('@shuvix/app-shell', async () => {
  const { createElement: h } = await import('react')
  return {
    PanelTabBar: ({
      tabs,
      activeKey,
      onSelect
    }: {
      tabs: Array<{ key: string; label: string }>
      activeKey: string
      onSelect: (key: string) => void
    }) =>
      h(
        'div',
        { 'data-tab-bar': '', 'data-active': activeKey },
        ...tabs.map((tab) =>
          h(
            'button',
            { key: tab.key, 'data-tab': tab.key, onClick: () => onSelect(tab.key) },
            tab.label
          )
        )
      )
  }
})
vi.mock('../AgentMonitorPanel', async () => {
  const { createElement: h, useEffect } = await import('react')
  return {
    AgentMonitorPanel: (props: { active: boolean }) => {
      rec.agentProps.push(props)
      useEffect(() => {
        return () => {
          rec.agentUnmounts++
        }
      }, [])
      return h('div', { 'data-page': 'agents', 'data-active': String(props.active) })
    }
  }
})
vi.mock('../HttpLogSettings', async () => {
  const { createElement: h } = await import('react')
  return { HttpLogSettings: () => h('div', { 'data-page': 'httpLogs' }) }
})
vi.mock('../ClassifierLogSettings', async () => {
  const { createElement: h } = await import('react')
  return { ClassifierLogSettings: () => h('div', { 'data-page': 'classifierLogs' }) }
})
vi.mock('../AppLogSettings', async () => {
  const { createElement: h } = await import('react')
  return { AppLogSettings: () => h('div', { 'data-page': 'appLog' }) }
})

import { MonitorSettings, MONITOR_SUB_TABS, type MonitorSubTab } from '../MonitorSettings'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

async function render(
  subTab: MonitorSubTab,
  onSubTabChange = vi.fn(),
  active?: boolean
): Promise<void> {
  await act(async () => {
    root.render(
      createElement(MonitorSettings, {
        subTab,
        onSubTabChange,
        ...(active === undefined ? {} : { active })
      })
    )
  })
}

const pages = (): string[] =>
  [...container.querySelectorAll('[data-page]')].map((el) => el.getAttribute('data-page') ?? '')

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh',
    resources: { zh: { translation: zh } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  rec.agentProps.length = 0
  rec.agentUnmounts = 0
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
})

describe('MonitorSettings', () => {
  it('MS-01 合法子 tab 恰是 agents / httpLogs / classifierLogs / appLog', () => {
    expect([...MONITOR_SUB_TABS]).toEqual(['agents', 'httpLogs', 'classifierLogs', 'appLog'])
  })

  it('MS-01 标签条顺序为 agents → httpLogs → classifierLogs → appLog，标签已译；activeKey 就是 subTab', async () => {
    await render('agents')
    const tabs = [...container.querySelectorAll('[data-tab]')].map((el) => [
      el.getAttribute('data-tab'),
      el.textContent
    ])
    expect(tabs).toEqual([
      ['agents', i18n.t('panel.agents')],
      ['httpLogs', i18n.t('settings.monitorSubTabLlm')],
      ['classifierLogs', i18n.t('settings.monitorSubTabClassifier')],
      ['appLog', i18n.t('settings.monitorSubTabAppLog')]
    ])
    expect(i18n.t('panel.agents')).toBe('智能体')
    expect(i18n.t('settings.monitorSubTabClassifier')).not.toBe('settings.monitorSubTabClassifier')
    expect(i18n.t('settings.monitorSubTabAppLog')).toBe('应用日志')
    expect(container.querySelector('[data-tab-bar]')!.getAttribute('data-active')).toBe('agents')
  })

  it('MS-01 subTab 决定画哪一页（只画那一页）', async () => {
    await render('agents')
    expect(pages()).toEqual(['agents'])
    await render('httpLogs')
    expect(pages()).toEqual(['httpLogs'])
    await render('classifierLogs')
    expect(pages()).toEqual(['classifierLogs'])
    await render('appLog')
    expect(pages()).toEqual(['appLog'])
  })

  it('MS-01 点标签 → onSubTabChange(那一项的 key)', async () => {
    const onSubTabChange = vi.fn()
    await render('agents', onSubTabChange)
    for (const key of ['httpLogs', 'classifierLogs', 'appLog', 'agents'] as const) {
      await act(async () => {
        ;(container.querySelector(`[data-tab="${key}"]`) as HTMLElement).click()
      })
      expect(onSubTabChange).toHaveBeenLastCalledWith(key)
    }
    expect(onSubTabChange).toHaveBeenCalledTimes(4)
  })

  it('MS-06 透传 active（默认 true）给 AgentMonitorPanel；active={false} 或切离 agents 时停表/卸载', async () => {
    // 默认 active = true
    await render('agents')
    expect(rec.agentProps.at(-1)).toEqual({ active: true })
    expect(container.querySelector('[data-page="agents"]')!.getAttribute('data-active')).toBe(
      'true'
    )

    // 显式 active = false
    await render('agents', vi.fn(), false)
    expect(rec.agentProps.at(-1)).toEqual({ active: false })
    expect(container.querySelector('[data-page="agents"]')!.getAttribute('data-active')).toBe(
      'false'
    )

    // 切离 agents 子标签：AgentMonitorPanel 卸载
    await render('httpLogs', vi.fn(), true)
    expect(pages()).toEqual(['httpLogs'])
    expect(rec.agentUnmounts).toBe(1)
  })
})
