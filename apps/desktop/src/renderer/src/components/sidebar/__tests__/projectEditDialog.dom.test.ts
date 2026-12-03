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
    root!.render(createElement(ProjectEditDialog, { projectId, onClose: () => {} }))
  })
  await flushEffects()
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
  ;(window as unknown as { api: typeof api }).api = api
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
