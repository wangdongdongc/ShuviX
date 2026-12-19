// @vitest-environment jsdom
/**
 * ProjectEditDialog 扩展能力角标统计（CF-05）：
 *   - 历史项目库中残留固定内置 MCP（`mcp:browser` / `-mcp:ssh` 等）但 `tools.list` 仅返回第三方与小组件时，
 *     扩展能力 tab 角标只统计仍出现在可选项里的已启用工具 + 已选知识库，不被历史残留虚增；
 *   - 全为历史残留且无知识库选中时，不显示角标。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import { ProjectEditDialog } from '../ProjectEditDialog'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const api = {
  project: {
    getById: vi.fn(),
    agentOptions: vi.fn(),
    update: vi.fn()
  },
  knowledge: {
    baseOptions: vi.fn()
  },
  tools: {
    list: vi.fn()
  },
  app: {
    openDirectoryDialog: vi.fn()
  }
}

let container: HTMLDivElement | null = null
let root: Root | null = null
const onClose = vi.fn()

async function flushEffects(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

async function mountDialog(projectId = 'p1'): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(createElement(ProjectEditDialog, { projectId, onClose }))
  })
  await flushEffects()
}

async function clickButton(label: string): Promise<void> {
  const button = [...container!.querySelectorAll('button')].find(
    (candidate) => candidate.textContent?.trim() === label
  )
  if (!button) throw new Error(`no button ${label}`)
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

beforeAll(async () => {
  if (!i18n.isInitialized) {
    await i18n.use(initReactI18next).init({
      lng: 'en',
      resources: { en: { translation: en } },
      interpolation: { escapeValue: false }
    })
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  onClose.mockReset()
  ;(window as unknown as { api: typeof api }).api = api
  api.project.getById.mockResolvedValue({
    id: 'p1',
    name: 'Demo',
    path: '/tmp/demo',
    systemPrompt: '',
    settings: {}
  })
  api.knowledge.baseOptions.mockResolvedValue({ options: [], selected: [] })
  api.project.agentOptions.mockResolvedValue([])
  api.tools.list.mockResolvedValue([
    { name: 'mcp:github', description: 'GitHub', group: 'mcp:github' },
    { name: 'mcp:widget-expense', description: 'Expense', group: 'mcp:widget-expense' }
  ])
})

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount()
    })
    root = null
  }
  container?.remove()
  container = null
})

describe('ProjectEditDialog 扩展能力 tab 角标（CF-05）', () => {
  it('CF-05 库中残留固定内置 MCP + 1 项第三方 + 1 项知识库 → 扩展能力角标显示 2', async () => {
    api.project.getById.mockResolvedValue({
      id: 'p1',
      name: 'Demo',
      path: '/tmp/demo',
      systemPrompt: '',
      settings: {
        enabledTools: ['mcp:browser', '-mcp:ssh', 'mcp:github'],
        knowledgeBases: ['notes']
      }
    })
    api.knowledge.baseOptions.mockResolvedValue({
      options: [{ name: 'notes', label: 'Notes' }],
      selected: []
    })

    await mountDialog('p1')

    const extTab = container!.querySelector<HTMLButtonElement>('[data-config-tab="extensions"]')
    expect(extTab).not.toBeNull()
    const badge = extTab!.querySelector('.tabular-nums')
    expect(badge?.textContent).toBe('2')
  })

  it('CF-05 enabledTools 全为历史残留固定内置 MCP 且无知识库选中 → 不显示角标', async () => {
    api.project.getById.mockResolvedValue({
      id: 'p2',
      name: 'LegacyOnly',
      path: '/tmp/legacy',
      systemPrompt: '',
      settings: {
        enabledTools: ['mcp:browser', '-mcp:ssh', 'mcp:database', '-mcp:chrome'],
        knowledgeBases: []
      }
    })
    api.knowledge.baseOptions.mockResolvedValue({
      options: [{ name: 'notes', label: 'Notes' }],
      selected: []
    })

    await mountDialog('p2')

    const extTab = container!.querySelector<HTMLButtonElement>('[data-config-tab="extensions"]')
    expect(extTab).not.toBeNull()
    expect(extTab!.querySelector('.tabular-nums')).toBeNull()
  })
})

describe('ProjectEditDialog 保存与归档失败态（UI-02）', () => {
  const dialog = (): Element | null => container!.querySelector('[data-project-config-dialog]')
  const alertText = (): string | null =>
    container!.querySelector('[role="alert"]')?.textContent?.trim() ?? null
  const basicSelected = (): boolean =>
    container!.querySelector('[data-config-tab="basic"]')?.getAttribute('aria-selected') === 'true'

  it.each(['fulfilled-false', 'reject'] as const)(
    '保存失败（%s）：不关闭、保留弹窗、回 basic 显示 alert、请求只含公开字段；重试成功才关闭一次',
    async (mode) => {
      api.project.update.mockReset()
      if (mode === 'fulfilled-false') api.project.update.mockResolvedValueOnce({ success: false })
      else api.project.update.mockRejectedValueOnce(new Error('offline'))

      await mountDialog('p1')
      // 先切到扩展 tab：失败后必须回到 basic 让错误可见
      const extTab = container!.querySelector<HTMLButtonElement>('[data-config-tab="extensions"]')!
      await act(async () => {
        extTab.click()
      })
      await clickButton(en.common.save)
      await flushEffects()

      expect(api.project.update).toHaveBeenCalledTimes(1)
      const patch = api.project.update.mock.calls[0][0] as Record<string, unknown>
      expect(patch.id).toBe('p1')
      expect(patch).not.toHaveProperty('settings')
      expect(patch).not.toHaveProperty('knowledgeBases')
      expect(Object.keys(patch).sort()).toEqual(
        expect.arrayContaining(['id', 'name', 'path', 'systemPrompt', 'enabledTools', 'tool'])
      )
      expect(onClose).not.toHaveBeenCalled()
      expect(dialog()).not.toBeNull()
      expect(alertText()).toBe(en.projectForm.defaultAgentSaveError)
      expect(basicSelected()).toBe(true)

      api.project.update.mockResolvedValueOnce({ success: true })
      await clickButton(en.common.save)
      await flushEffects()
      expect(api.project.update).toHaveBeenCalledTimes(2)
      expect(onClose).toHaveBeenCalledTimes(1)
    }
  )

  it.each(['fulfilled-false', 'reject'] as const)(
    '归档失败（%s）：不关闭、保留弹窗、回 basic 显示 alert；重试成功才关闭一次',
    async (mode) => {
      api.project.update.mockReset()
      if (mode === 'fulfilled-false') api.project.update.mockResolvedValueOnce({ success: false })
      else api.project.update.mockRejectedValueOnce(new Error('offline'))

      await mountDialog('p1')
      await clickButton(en.projectForm.archiveProject)
      await clickButton(en.projectForm.archiveConfirmAction)
      await flushEffects()

      expect(api.project.update).toHaveBeenCalledTimes(1)
      expect(api.project.update.mock.calls[0][0]).toEqual({ id: 'p1', archived: true })
      expect(onClose).not.toHaveBeenCalled()
      expect(dialog()).not.toBeNull()
      expect(alertText()).toBe(en.projectForm.defaultAgentSaveError)
      expect(basicSelected()).toBe(true)

      api.project.update.mockResolvedValueOnce({ success: true })
      await clickButton(en.projectForm.archiveProject)
      await clickButton(en.projectForm.archiveConfirmAction)
      await flushEffects()
      expect(api.project.update).toHaveBeenCalledTimes(2)
      expect(onClose).toHaveBeenCalledTimes(1)
    }
  )
})
