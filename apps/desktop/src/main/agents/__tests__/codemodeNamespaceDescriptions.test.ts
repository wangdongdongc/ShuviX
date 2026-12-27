/**
 * 桌面端 MCP 命名空间描述一致性单元测试（CC-12..CC-13）：
 *
 *   - CC-12：4 台固定内置 MCP（ssh / browser / database / chrome）在 resolveAgentTools /
 *     reconfigureAgentTools(connect: false, 已连接) / reconfigureAgentTools(connect: true) /
 *     rebuildAgentTools 四条路径返回的 description 均为非空字符串且严格相等；
 *     未连接服务器在 connect: false 时进入 pending 而非 mcp
 *   - CC-13：第三方 / 组件 MCP（github / widget-demo）在四条路径下均不附带 description 键
 */
import type { McpToolDeclaration, ToolHost } from '@shuvix/agent-runtime'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  broadcast: vi.fn(),
  requestUserInputFor: vi.fn(),
  statusByName: vi.fn<(server: string, sessionId?: string) => string>(),
  ensureServerByName:
    vi.fn<(server: string, opts?: unknown) => Promise<{ ok: boolean; error?: string }>>(),
  declarationsOf: vi.fn<(server: string, sessionId?: string) => McpToolDeclaration[]>(),
  registrationsFromDeclarations: vi.fn(),
  sandboxGloballyActive: vi.fn(() => false),
  pick: vi.fn(),
  pickSettings: vi.fn(),
  projectPick: vi.fn(),
  findAllEnabledModels: vi.fn(() => []),
  findModelInvocable: vi.fn(() => []),
  findAll: vi.fn(() => []),
  getDesktopSecurityContext: vi.fn(),
  resolveProjectConfig: vi.fn(),
  forSession: vi.fn(),
  createAgentTool: vi.fn()
}))

vi.mock('electron', () => ({ app: { getVersion: () => '9.9.9', getPath: () => '/tmp/x' } }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))
vi.mock('../../services/sessionRecords', () => ({
  sessionRecords: { pick: mocks.pick, pickSettings: mocks.pickSettings }
}))
vi.mock('../../dao/projectDao', () => ({ projectDao: { pick: mocks.projectPick } }))
vi.mock('../../dao/providerDao', () => ({
  providerDao: { findAllEnabledModels: mocks.findAllEnabledModels }
}))
vi.mock('../../services/instruction', () => ({ resolveInstructionContent: vi.fn() }))
vi.mock('../../services/knowledge', () => ({
  builtinManualDir: () => '/tmp/manual',
  enabledBaseGuide: () => ''
}))
vi.mock('../../frontend/core', () => ({ chatFrontendRegistry: { broadcast: mocks.broadcast } }))
vi.mock('../../services/toolContext', () => ({
  getDesktopSecurityContext: mocks.getDesktopSecurityContext,
  resolveProjectConfig: mocks.resolveProjectConfig
}))
vi.mock('../../services/userInputBroker', () => ({
  requestUserInputFor: mocks.requestUserInputFor
}))
vi.mock('../../services/sandbox', () => ({
  sandboxGloballyActive: mocks.sandboxGloballyActive
}))
vi.mock('../../services/botService', () => ({ botService: { forSession: mocks.forSession } }))
vi.mock('../../utils/toolUtils/fileTime', () => ({ recordRead: vi.fn() }))
vi.mock('../../services/extensionDiscovery', () => ({ extensionPromptEntries: () => [] }))
vi.mock('../../services/mcpService', () => ({
  mcpService: {
    statusByName: mocks.statusByName,
    ensureServerByName: mocks.ensureServerByName,
    declarationsOf: mocks.declarationsOf,
    registrationsFromDeclarations: mocks.registrationsFromDeclarations
  }
}))
vi.mock('../../services/skillService', () => ({
  skillService: {
    findModelInvocable: mocks.findModelInvocable,
    findAll: mocks.findAll
  }
}))
vi.mock('../../services/skillTool', () => ({
  SkillTool: class {
    readonly hasSkills = false
    readonly skillNames: string[] = []
  }
}))
vi.mock('../AgentTool', () => ({ createAgentTool: mocks.createAgentTool }))
vi.mock('../../services/artifacts/pins', () => ({ pinCallingReply: vi.fn() }))
vi.mock('../../services/artifacts/history', () => ({
  prepareArtifactHistory: vi.fn(),
  recordArtifactChange: vi.fn()
}))
vi.mock('../../services/wrapToolOutput', () => ({
  wrapDurableTool: (tool: object) => Object.create(tool) as object
}))

import { FIXED_BUILTIN_MCP_SERVERS } from '../../services/builtinMcp/names'
import { createDesktopToolHost } from '../agentHost'
import { decl, lockD, mcpRegistration, requestD } from './support/toolHostFixtures'

const SESSION_ID = 's-ns-desc'

function makeHost(): ToolHost {
  return createDesktopToolHost({ sessionOf: () => undefined })
}

function signal(): AbortSignal {
  return new AbortController().signal
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sandboxGloballyActive.mockReturnValue(false)
  mocks.statusByName.mockReturnValue('connected')
  mocks.ensureServerByName.mockResolvedValue({ ok: true })
  mocks.declarationsOf.mockImplementation((server) => [decl(`${server}_op`, true)])
  mocks.registrationsFromDeclarations.mockImplementation(
    (server: string, _sessionId: string, decls: readonly McpToolDeclaration[]) =>
      decls.map((d) => mcpRegistration(server, d))
  )
})

describe('桌面端 MCP 命名空间描述（CC-12..CC-13）', () => {
  it('CC-12 五台固定内置 MCP 在四条生命周期路径返回非空且严格相等的 description；connect: false 时未连接服务器进 pending', async () => {
    const host = makeHost()
    expect(FIXED_BUILTIN_MCP_SERVERS).toEqual([
      'ssh',
      'browser',
      'database',
      'chrome',
      'web_search'
    ])

    for (const server of FIXED_BUILTIN_MCP_SERVERS) {
      mocks.statusByName.mockReturnValue('connected')
      const decls = [decl(`${server}_op`, true)]

      // 1) resolveAgentTools
      const resolved = await host.resolveAgentTools(
        requestD({
          sessionId: SESSION_ID,
          rootSessionId: SESSION_ID,
          selfSessionId: SESSION_ID,
          names: [`mcp:${server}`],
          codemodeActive: true
        }),
        { signal: signal() }
      )
      const resolveEntry = resolved.mcp?.find((entry) => entry.server === server)

      // 2) reconfigureAgentTools (connect: false, 已连接)
      const reconfigPreview = await host.reconfigureAgentTools!(
        {
          sessionId: SESSION_ID,
          names: [`mcp:${server}`],
          servers: [server],
          codemodeActive: true
        },
        { signal: signal(), connect: false }
      )
      const previewEntry = reconfigPreview.mcp.find((entry) => entry.server === server)
      expect(reconfigPreview.pending).toBeUndefined()

      // 3) reconfigureAgentTools (connect: true)
      const reconfigConnect = await host.reconfigureAgentTools!(
        {
          sessionId: SESSION_ID,
          names: [`mcp:${server}`],
          servers: [server],
          codemodeActive: true
        },
        { signal: signal(), connect: true }
      )
      const connectEntry = reconfigConnect.mcp.find((entry) => entry.server === server)

      // 4) rebuildAgentTools
      const rebuilt = await host.rebuildAgentTools(
        lockD({
          toolNames: [`mcp:${server}`],
          mcp: { [server]: decls },
          extensions: ['codemode']
        }),
        { sessionId: SESSION_ID }
      )
      const rebuildEntry = rebuilt.mcp?.find((entry) => entry.server === server)

      expect(resolveEntry, `${server}: resolve`).toBeDefined()
      expect(previewEntry, `${server}: preview`).toBeDefined()
      expect(connectEntry, `${server}: connect`).toBeDefined()
      expect(rebuildEntry, `${server}: rebuild`).toBeDefined()

      const dResolve = resolveEntry!.description
      const dPreview = previewEntry!.description
      const dConnect = connectEntry!.description
      const dRebuild = rebuildEntry!.description

      expect(typeof dResolve).toBe('string')
      expect(dResolve!.trim().length).toBeGreaterThan(0)
      expect(dPreview).toBe(dResolve)
      expect(dConnect).toBe(dResolve)
      expect(dRebuild).toBe(dResolve)
    }

    // 未连接服务器在 connect: false 时进入 pending 而非 mcp
    mocks.statusByName.mockReturnValue('disconnected')
    const disconnectedPreview = await host.reconfigureAgentTools!(
      {
        sessionId: SESSION_ID,
        names: FIXED_BUILTIN_MCP_SERVERS.map((s) => `mcp:${s}`),
        servers: [...FIXED_BUILTIN_MCP_SERVERS],
        codemodeActive: true
      },
      { signal: signal(), connect: false }
    )
    expect(disconnectedPreview.mcp).toEqual([])
    expect(disconnectedPreview.pending).toEqual([...FIXED_BUILTIN_MCP_SERVERS])
  })

  it('CC-13 第三方与组件 MCP（github / widget-demo）在四条路径下均不附加 description 键', async () => {
    const host = makeHost()
    const externalServers = ['github', 'widget-demo'] as const

    for (const server of externalServers) {
      mocks.statusByName.mockReturnValue('connected')
      const decls = [decl('run', false)]

      const resolved = await host.resolveAgentTools(
        requestD({
          sessionId: SESSION_ID,
          rootSessionId: SESSION_ID,
          selfSessionId: SESSION_ID,
          names: [`mcp:${server}`],
          codemodeActive: true
        }),
        { signal: signal() }
      )
      const reconfigPreview = await host.reconfigureAgentTools!(
        {
          sessionId: SESSION_ID,
          names: [`mcp:${server}`],
          servers: [server],
          codemodeActive: true
        },
        { signal: signal(), connect: false }
      )
      const reconfigConnect = await host.reconfigureAgentTools!(
        {
          sessionId: SESSION_ID,
          names: [`mcp:${server}`],
          servers: [server],
          codemodeActive: true
        },
        { signal: signal(), connect: true }
      )
      const rebuilt = await host.rebuildAgentTools(
        lockD({
          toolNames: [`mcp:${server}`],
          mcp: { [server]: decls },
          extensions: ['codemode']
        }),
        { sessionId: SESSION_ID }
      )

      const entries = [
        ['resolve', resolved.mcp?.find((e) => e.server === server)],
        ['reconfigure(connect:false)', reconfigPreview.mcp.find((e) => e.server === server)],
        ['reconfigure(connect:true)', reconfigConnect.mcp.find((e) => e.server === server)],
        ['rebuild', rebuilt.mcp?.find((e) => e.server === server)]
      ] as const

      for (const [phase, entry] of entries) {
        expect(entry, `${server} @ ${phase}`).toBeDefined()
        expect(entry!.description, `${server} @ ${phase}`).toBeUndefined()
        expect(
          Object.prototype.hasOwnProperty.call(entry, 'description'),
          `${server} @ ${phase} hasOwnProperty(description)`
        ).toBe(false)
      }
    }
  })
})
