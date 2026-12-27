/**
 * iOS 宿主 Codemode 装配、工具目录契约与生命周期单测（CM-12..CM-14）：
 *
 *   - CM-12：window.api.tools 契约（list 不含 codemode；definitions 含 codemode 且 icon/iconColor/description/parameters/label 匹配；切语言实时生效）
 *   - CM-13：SessionHost 固定装配 codemode（models: false，defaultMcpServers: ['ssh']）与 IosMcpRuntime.resolveServersForOverlay 按 codemodeActive 分流内置/第三方 MCP callers
 *   - CM-14：连续两次 createIosWindowApi() 时前一个宿主 dispose() 触发 closeIosCodemodeSandbox() 并重置沙箱单例
 */
import { defineTool } from '@earendil-works/pi-durable'
import { obj, str } from '@earendil-works/pi-schema'
import { InMemoryMcpServerDao } from '@shuvix/app-storage'
import enLocale from '@shuvix/chat-protocol/i18n/locales/en.json'
import zhLocale from '@shuvix/chat-protocol/i18n/locales/zh.json'
import type { ToolPresentation } from '@shuvix/chat-protocol/types/toolPresentation'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionHostDeps } from '@shuvix/agent-runtime'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const capturedSessionHostOpts: SessionHostDeps[] = []
  const closeSandboxCalls = { count: 0 }

  const driver = {
    getStatus: vi.fn<() => SandboxStatus>(() => ({ phase: 'idle' })),
    ensureClient: vi.fn<() => Promise<unknown>>(async () => ({})),
    stop: vi.fn<() => Promise<void>>(async () => undefined),
    sync: vi.fn<() => Promise<void>>(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  return {
    files,
    driver,
    capturedSessionHostOpts,
    closeSandboxCalls,
    reset() {
      files.clear()
      capturedSessionHostOpts.length = 0
      closeSandboxCalls.count = 0
      driver.getStatus.mockClear()
      driver.ensureClient.mockClear()
      driver.stop.mockClear()
      driver.sync.mockClear()
      driver.onStatusChange.mockClear()
      driver.onLog.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', () => ({
  IndexedDbStorage: {
    open: vi.fn(async () => ({})),
    delete: vi.fn(async () => undefined)
  }
}))

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (relPath: string) => mocks.files.get(relPath) ?? null),
  writeHostText: vi.fn(async (relPath: string, text: string) => {
    mocks.files.set(relPath, text)
  }),
  removeHostFile: vi.fn(async (relPath: string) => {
    mocks.files.delete(relPath)
  })
}))

vi.mock('../iosStreamFetch', () => ({
  installIosNativeFetch: vi.fn()
}))

vi.mock('../iosLayoutMetrics', () => ({
  notifyIosAppReady: vi.fn()
}))

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  return {
    ...actual,
    createSessionHost: vi.fn((options: SessionHostDeps) => {
      mocks.capturedSessionHostOpts.push(options)
      return actual.createSessionHost(options)
    })
  }
})

vi.mock('../../runtime/iosCodemodeSandbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../runtime/iosCodemodeSandbox')>()
  return {
    ...actual,
    closeIosCodemodeSandbox: vi.fn(async () => {
      mocks.closeSandboxCalls.count++
      await actual.closeIosCodemodeSandbox()
    })
  }
})

import {
  CODEMODE_TOOL_NAME,
  describeCodemodeTool,
  mcpNamespaceDescription
} from '@shuvix/agent-runtime'
import { closeIosCodemodeSandbox, getIosCodemodeSandbox } from '../../runtime/iosCodemodeSandbox'
import { normalizeIosEnabledTools } from '../bridge/types'
import { createIosWindowApi } from '../iosApiBridge'
import { IosMcpRuntime } from '../iosMcpServers'

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

beforeEach(() => {
  mocks.reset()
})

afterEach(async () => {
  await closeIosCodemodeSandbox()
  vi.restoreAllMocks()
})

describe('createIosWindowApi · Codemode 契约（CM-12..CM-14）', () => {
  it('CM-12 tools.list() 不含 codemode；tools.definitions() 含 codemode 且与 describeCodemodeTool() 一致，切换语言实时生效', async () => {
    const api = await createApi()

    // 1. tools.list() 不暴露 codemode
    const list = await api.tools.list()
    expect(list.some((item) => item.name === CODEMODE_TOOL_NAME)).toBe(false)

    // 2. tools.definitions() 包含 codemode，元数据与 describeCodemodeTool() 一致，默认中文标签
    const expectedMeta = describeCodemodeTool()
    const defsZh = await api.tools.definitions()
    const codemodeZh = defsZh.find((item) => item.name === CODEMODE_TOOL_NAME)
    expect(codemodeZh).toBeDefined()
    expect(codemodeZh).toMatchObject({
      name: CODEMODE_TOOL_NAME,
      label: zhLocale.tool.codemodeLabel,
      icon: 'Code',
      iconColor: '#38bdf8',
      description: expectedMeta.description,
      parameters: expectedMeta.parameters
    })

    const presZh = (await api.tools.presentations()) as Record<string, ToolPresentation>
    expect(presZh[CODEMODE_TOOL_NAME]?.label).toBe(zhLocale.tool.codemodeLabel)

    // 3. 切 general.language = 'en' 后 definitions() 与 presentations() 实时切为英文
    await api.settings.set({ key: 'general.language', value: 'en' })

    const defsEn = await api.tools.definitions()
    const codemodeEn = defsEn.find((item) => item.name === CODEMODE_TOOL_NAME)
    expect(codemodeEn?.label).toBe(enLocale.tool.codemodeLabel)

    const presEn = (await api.tools.presentations()) as Record<string, ToolPresentation>
    expect(presEn[CODEMODE_TOOL_NAME]?.label).toBe(enLocale.tool.codemodeLabel)
  })

  it('CM-13 SessionHost 固定装配 codemode（models: false、defaultMcpServers: ["ssh", "web_search", "browser"]）', async () => {
    await createApi()

    expect(mocks.capturedSessionHostOpts).toHaveLength(1)
    const codemodeCfg = mocks.capturedSessionHostOpts[0]!.codemode
    expect(codemodeCfg).toBeDefined()
    expect(codemodeCfg!.models).toBe(false)
    expect(codemodeCfg!.defaultMcpServers).toEqual(['ssh', 'web_search', 'browser'])
  })

  it('CM-13 IosMcpRuntime.resolveServersForOverlay 在 codemodeActive 时仅收拢内置 ssh，第三方保持直调且不修改原始注册对象', async () => {
    const runtime = new IosMcpRuntime(new InMemoryMcpServerDao())

    const pingTool = defineTool({
      name: 'mcp__demo__ping',
      description: 'Ping demo server',
      parameters: obj({ msg: str() }),
      execute: async () => ({ output: [{ type: 'text', text: 'pong' }] })
    })
    const infoTool = defineTool({
      name: 'mcp__demo__info',
      description: 'Info from demo server',
      parameters: obj({}),
      execute: async () => ({ output: [{ type: 'text', text: 'info' }] })
    })

    vi.spyOn(runtime.manager, 'ensureServerByName').mockResolvedValue({ ok: true })
    vi.spyOn(runtime.manager, 'getRegistrationsByServerName').mockReturnValue([
      pingTool as never,
      infoTool as never
    ])
    vi.spyOn(runtime.manager, 'declarationsOf').mockReturnValue([
      {
        name: 'mcp__demo__ping',
        description: 'Ping demo server',
        inputSchema: { type: 'object' },
        trusted: true
      },
      {
        name: 'mcp__demo__info',
        description: 'Info from demo server',
        inputSchema: { type: 'object' },
        trusted: true
      }
    ])

    // 1. 第三方 MCP 在 codemodeActive: true 下仍保持原始 callers（undefined）
    const defaultServers = await runtime.resolveServersForOverlay(['mcp:demo'], 's1', true)
    expect(defaultServers).toHaveLength(1)
    expect(defaultServers[0]!.server).toBe('demo')
    expect(defaultServers[0]!.tools.map((t) => t.name)).toEqual([
      'mcp__demo__ping',
      'mcp__demo__info'
    ])
    expect(defaultServers[0]!.tools.every((t) => t.callers === undefined)).toBe(true)
    expect(pingTool.callers).toBeUndefined()
    expect(infoTool.callers).toBeUndefined()

    // 2. 单工具选择器 mcp__demo__ping 同样保持直调
    const singleToolServers = await runtime.resolveServersForOverlay(
      ['mcp__demo__ping'],
      's1',
      true
    )
    expect(singleToolServers).toHaveLength(1)
    expect(singleToolServers[0]!.tools).toHaveLength(1)
    expect(singleToolServers[0]!.tools[0]!.name).toBe('mcp__demo__ping')
    expect(singleToolServers[0]!.tools[0]!.callers).toBeUndefined()
  })

  it('CM-14 连续两次 createIosWindowApi() 时前一个宿主 dispose() 触发 closeIosCodemodeSandbox() 并重置沙箱单例', async () => {
    await createApi()
    const firstSandbox = mocks.capturedSessionHostOpts[0]!.codemode!.sandbox
    expect(firstSandbox).toBe(getIosCodemodeSandbox())

    const closesBeforeRebuild = mocks.closeSandboxCalls.count

    await createApi()
    expect(mocks.closeSandboxCalls.count).toBe(closesBeforeRebuild + 1)

    const secondSandbox = mocks.capturedSessionHostOpts[1]!.codemode!.sandbox
    expect(secondSandbox).toBe(getIosCodemodeSandbox())
    expect(secondSandbox).not.toBe(firstSandbox)
  })

  it('WS-CM-05 normalizeIosEnabledTools 过滤 mcp:web_search / -mcp:web_search；resolveServersForOverlay 在 codemodeActive: true 时为 web_search 附带 callers: ["tools"] 与命名空间描述', async () => {
    // 1. normalizeIosEnabledTools 滤除 mcp:web_search 与 -mcp:web_search，保留第三方 MCP
    expect(
      normalizeIosEnabledTools([
        'mcp:web_search',
        '-mcp:web_search',
        'mcp:docs',
        '-mcp:legacy',
        'mcp:web_search-custom'
      ])
    ).toEqual(['mcp:docs', '-mcp:legacy', 'mcp:web_search-custom'])

    // 2. IosMcpRuntime.resolveServersForOverlay(['mcp:web_search'], sid, true)
    const runtime = new IosMcpRuntime(new InMemoryMcpServerDao())
    const searchTool = defineTool({
      name: 'mcp__web_search__search',
      description: 'Search the web',
      parameters: obj({ query: str() }),
      execute: async () => ({ output: [{ type: 'text', text: 'ok' }] })
    })

    vi.spyOn(runtime.manager, 'ensureServerByName').mockResolvedValue({ ok: true })
    vi.spyOn(runtime.manager, 'getRegistrationsByServerName').mockReturnValue([searchTool as never])
    vi.spyOn(runtime.manager, 'declarationsOf').mockReturnValue([
      {
        name: 'mcp__web_search__search',
        description: 'Search the web',
        inputSchema: { type: 'object' },
        trusted: true
      }
    ])

    const active = await runtime.resolveServersForOverlay(['mcp:web_search'], 's-ws', true)
    expect(active).toHaveLength(1)
    expect(active[0]!.server).toBe('web_search')
    expect(active[0]!.description).toBe(mcpNamespaceDescription('web_search'))
    expect(active[0]!.tools).toHaveLength(1)
    expect(active[0]!.tools[0]!.callers).toEqual(['tools'])
    // 不修改原始注册对象
    expect(searchTool.callers).toBeUndefined()

    // 对照：codemodeActive: false 不收拢 callers
    const inactive = await runtime.resolveServersForOverlay(['mcp:web_search'], 's-ws', false)
    expect(inactive).toHaveLength(1)
    expect(inactive[0]!.tools[0]!.callers).toBeUndefined()
  })
})
