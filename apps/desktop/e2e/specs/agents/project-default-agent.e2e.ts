/** 项目默认智能体：真实项目写入、IPC、durable lock；只向本地脚本化提供商发送一轮。 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { join } from 'node:path'
import { Server as McpSdkServer } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AgentNewSessionDefaults, AgentRuntimeInfo } from '@shuvix/chat-protocol/chatApi'
import type { RebuildSystemPromptResult } from '@shuvix/chat-protocol/systemPromptStatus'
import type { ChatMessage } from '@shuvix/chat-protocol/types/chatMessage'
import type { ProjectUpdateParams, SessionCreateParams } from '../../../src/main/types'
import { until } from '../../harness/cdp'
import { startFakeProvider, type FakeProvider } from '../../harness/fakeProvider'
import { launchApp, type E2EApp } from '../../harness/launch'
import {
  createBotSession,
  createPinnedChildSession,
  createProject,
  requestSystemText,
  seedFakeProvider,
  writeAgentMd,
  writeBotMd,
  type AgentMdSeed
} from '../../harness/seed'

const A = 'project-agent-a'
const B = 'project-agent-b'
const REMOVABLE = 'project-agent-removable'
const BODY_A = 'PROJECT AGENT A.'
const BODY_B = 'PROJECT AGENT B.'
const MODEL_GLOBAL = 'da-global-model'
const MODEL_PROJECT = 'da-project-model'
const DB = 'mcp:da-alpha'
const BROWSER = 'mcp:da-beta'
const SUCCESS = { success: true }

let app: E2EApp
let provider: FakeProvider
let providerId: string
const mcpServers: HttpServer[] = []

function startStubMcp(
  name: string,
  toolName: string
): Promise<{ server: HttpServer; port: number }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      let body: unknown
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
      } catch {
        body = undefined
      }
      const mcp = new McpSdkServer({ name, version: '1.0.0' }, { capabilities: { tools: {} } })
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: toolName, description: toolName, inputSchema: { type: 'object' as const } }]
      }))
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      res.on('close', () => {
        void transport.close()
        void mcp.close()
      })
      void mcp
        .connect(transport)
        .then(() => transport.handleRequest(req as IncomingMessage, res, body))
        .catch(() => {
          if (!res.headersSent) {
            res.statusCode = 500
            res.end()
          }
        })
    })
  })
  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      port ? resolve({ server, port }) : reject(new Error('no port'))
    })
  })
}

const createSession = (params: SessionCreateParams): Promise<string> =>
  app.main.eval(`window.api.session.create(${JSON.stringify(params)}).then((s) => s.id)`)
const updateProject = (patch: ProjectUpdateParams): Promise<{ success: boolean }> =>
  app.main.eval(`window.api.project.update(${JSON.stringify(patch)})`)
const preview = (projectId?: string): Promise<AgentNewSessionDefaults> =>
  app.main.eval(`window.api.agent.newSessionDefaults(${JSON.stringify({ projectId })})`)
const getInfo = (sid: string): Promise<AgentRuntimeInfo | null> =>
  app.main.eval(`window.api.agent.getInfo(${JSON.stringify(sid)})`)
const sessionSettings = (sid: string): Promise<Record<string, unknown>> =>
  app.main.eval(`window.api.session.getById(${JSON.stringify(sid)}).then((s) => s.settings)`)
const setModel = (sid: string, model: string): Promise<{ success: boolean }> =>
  app.main.eval(
    `window.api.agent.setModel(${JSON.stringify({ sessionId: sid, provider: providerId, model })})`
  )
const removeProfile = (name: string): Promise<{ success: boolean }> =>
  app.main.eval(`window.api.subAgent.delete(${JSON.stringify({ name })})`)
const rebuildSystemPrompt = (sid: string): Promise<RebuildSystemPromptResult> =>
  app.main.eval(`window.api.agent.rebuildSystemPrompt(${JSON.stringify(sid)})`)
const historyOf = (sid: string): Promise<Array<Pick<ChatMessage, 'id' | 'role' | 'content'>>> =>
  app.main.eval(
    `window.api.message.list(${JSON.stringify(sid)}).then((rows) => rows.map(({ id, role, content }) => ({ id, role, content })))`
  )

async function lock(sid: string): Promise<AgentRuntimeInfo> {
  const info = await app.main.eval<AgentRuntimeInfo | null>(
    `window.api.agent.getInfo(${JSON.stringify(sid)}, { ensure: true })`
  )
  if (!info) throw new Error(`Agent did not lock (session ${sid})`)
  return info
}

function carries(info: AgentRuntimeInfo, server: string): boolean {
  return info.tools.some((tool) => tool.name.startsWith(`mcp__${server.slice('mcp:'.length)}__`))
}

interface ToolRow {
  name: string
  defaultEnabled?: boolean
  declaredBy?: string
}

const toolsOf = (sid?: string, profile?: string): Promise<ToolRow[]> =>
  app.main.eval(`window.api.tools.list(${JSON.stringify(sid)}, ${JSON.stringify({ profile })})`)
const declaredBy = (rows: ToolRow[], server: string): string | undefined =>
  rows.find((row) => row.name === server)?.declaredBy

async function project(name: string, defaultAgent = A): Promise<string> {
  const path = join(app.home, name)
  mkdirSync(path)
  writeFileSync(join(path, 'note.md'), '# Project notebook\n')
  const { id } = await createProject(app.main, { name, path })
  expect(await updateProject({ id, defaultAgent })).toEqual(SUCCESS)
  return id
}

const REMOVABLE_BODY = 'REMOVABLE PROJECT AGENT.'
const removableSeed: AgentMdSeed = {
  description: 'Project default that can be removed',
  displayName: 'Removable',
  body: REMOVABLE_BODY,
  tools: `read, ${DB}`
}

beforeAll(async () => {
  app = await launchApp()
  provider = await startFakeProvider()
  ;({ providerId } = await seedFakeProvider(app.main, {
    baseUrl: provider.baseUrl,
    modelId: MODEL_GLOBAL
  }))
  await app.main.eval(`(async () => {
    const providerId = ${JSON.stringify(providerId)}
    await window.api.provider.addModel({ providerId, modelId: ${JSON.stringify(MODEL_PROJECT)} })
    for (const row of await window.api.provider.listModels(providerId)) {
      await window.api.provider.updateModelCapabilities({
        id: row.id,
        capabilities: { reasoning: true, maxInputTokens: 200000, maxOutputTokens: 4096 }
      })
    }
  })()`)
  for (const [name, tool] of [
    ['da-alpha', 'alpha_ping'],
    ['da-beta', 'beta_ping']
  ] as const) {
    const { server, port } = await startStubMcp(name, tool)
    mcpServers.push(server)
    await app.main.eval(
      `window.api.mcp.add(${JSON.stringify({ type: 'http', name, url: `http://127.0.0.1:${port}/mcp` })})`
    )
  }
  writeAgentMd(app, A, {
    description: 'Project default A',
    displayName: 'Project A',
    body: BODY_A,
    tools: `read, ${DB}`,
    model: `${providerId}/${MODEL_PROJECT}`,
    rawLines: ['shuvix-thinking: high']
  })
  writeAgentMd(app, B, {
    description: 'Project default B',
    body: BODY_B,
    tools: `grep, ${BROWSER}`
  })
  writeBotMd(app, 'da-bot', { description: 'Project-default shape control' })
})

afterAll(async () => {
  await app?.stop()
  await provider?.close()
  for (const s of mcpServers) s.close()
})

describe('项目默认智能体', () => {
  it('DA-03 换默认不打断已锁 A；旧未锁、新会话和显式重建提示词后的重锁都用 B', async () => {
    const projectId = await project('lock-lifecycle')
    const oldLocked = await createSession({ projectId })
    const oldUnlocked = await createSession({ projectId })
    expect(await getInfo(oldUnlocked)).toBeNull()
    const a = await lock(oldLocked)
    expect(a.systemPrompt.startsWith(BODY_A)).toBe(true)
    expect(carries(a, DB)).toBe(true)
    expect(carries(a, BROWSER)).toBe(false)

    const text = 'DA-03 keep this turn running'
    const reply = 'DA-03 completed on A'
    provider.script({ text: reply, holdMs: 30_000, when: (r) => r.lastUserText === text })
    const turn = app.main
      .eval(`window.api.agent.prompt(${JSON.stringify({ sessionId: oldLocked, text })})`)
      .then(
        () => ({ completed: true }),
        (error: unknown) => ({ completed: false, error })
      )
    try {
      await until(() => provider.holding(), 'DA-03 turn held by the fake provider')
      const request = provider.requests().find((r) => r.lastUserText === text)!
      expect(request.body.model).toBe(MODEL_PROJECT)
      expect(requestSystemText(request)).toContain(BODY_A)
      expect(await updateProject({ id: projectId, defaultAgent: B })).toEqual(SUCCESS)
      expect(request.aborted).not.toBe(true)
      expect(provider.holding()).toBe(true)
      expect(await getInfo(oldLocked)).toMatchObject({
        model: a.model,
        thinkingLevel: a.thinkingLevel,
        tools: a.tools
      })
      expect(declaredBy(await toolsOf(oldLocked), DB)).toBe('Project A')
      expect(declaredBy(await toolsOf(oldLocked), BROWSER)).toBeUndefined()
    } finally {
      provider.release()
    }
    expect(await turn).toEqual({ completed: true })
    const history = await historyOf(oldLocked)
    expect(history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: text }),
        expect.objectContaining({ role: 'assistant', content: reply })
      ])
    )

    for (const sid of [oldUnlocked, await createSession({ projectId })]) {
      const b = await lock(sid)
      expect(b.systemPrompt.startsWith(BODY_B)).toBe(true)
      expect(carries(b, BROWSER)).toBe(true)
      expect(carries(b, DB)).toBe(false)
    }

    expect(await getInfo(oldLocked)).toMatchObject({
      systemPrompt: expect.stringContaining(BODY_A)
    })
    expect(await rebuildSystemPrompt(oldLocked)).toEqual(SUCCESS)
    expect(await getInfo(oldLocked)).toBeNull()
    const rebuilt = await lock(oldLocked)
    expect(rebuilt.systemPrompt.startsWith(BODY_B)).toBe(true)
    expect(rebuilt.model.id).toBe(MODEL_GLOBAL)
    expect(carries(rebuilt, BROWSER)).toBe(true)
    expect(carries(rebuilt, DB)).toBe(false)
    expect(declaredBy(await toolsOf(oldLocked), BROWSER)).toBe(B)
    expect(await historyOf(oldLocked)).toEqual(history)
  })

  it('DA-04 项目预览与首次锁一致，手选模型和思考档位优先，无项目走 chat', async () => {
    const projectId = await project('model-preview')
    const expected = {
      provider: providerId,
      model: MODEL_PROJECT,
      modelMetadata: { thinkingLevel: 'high' }
    }
    const defaults = await preview(projectId)
    expect(defaults).toMatchObject(expected)
    const info = await lock(await createSession({ projectId }))
    expect(info.model.id).toBe(defaults.model)
    expect(info.thinkingLevel).toBe(defaults.modelMetadata.thinkingLevel)

    const manual = await createSession({ projectId })
    expect(await setModel(manual, MODEL_GLOBAL)).toEqual(SUCCESS)
    expect(
      await app.main.eval(
        `window.api.agent.setThinkingLevel(${JSON.stringify({ sessionId: manual, level: 'low' })})`
      )
    ).toEqual(SUCCESS)
    expect(await lock(manual)).toMatchObject({ model: { id: MODEL_GLOBAL }, thinkingLevel: 'low' })
    expect(await preview(projectId)).toMatchObject(expected)

    // 可验证的 chat 正对照，不依赖欢迎页 UI 或内置正文的当前语言。
    const chatBody = 'GLOBAL CHAT PROFILE.'
    writeAgentMd(app, 'chat', {
      description: 'Global chat control',
      body: chatBody,
      tools: 'read',
      rawLines: ['shuvix-thinking: low']
    })
    try {
      expect(await preview()).toMatchObject({
        provider: providerId,
        model: MODEL_GLOBAL,
        modelMetadata: { thinkingLevel: 'low' }
      })
      const chat = await lock(await createSession({}))
      expect(chat).toMatchObject({ model: { id: MODEL_GLOBAL }, thinkingLevel: 'low' })
      expect(chat.systemPrompt.startsWith(chatBody)).toBe(true)
    } finally {
      expect(await removeProfile('chat')).toEqual(SUCCESS)
    }
  })

  it('DA-05 档案声明出现在清单并默认上架；项目负覆盖使新会话不再装载', async () => {
    const projectId = await project('mcp-selection')
    expect(declaredBy(await toolsOf(undefined, A), DB)).toBe('Project A')
    const enabled = await createSession({ projectId })
    expect(declaredBy(await toolsOf(enabled), DB)).toBe('Project A')
    expect(carries(await lock(enabled), DB)).toBe(true)

    expect(await updateProject({ id: projectId, enabledTools: [`-${DB}`] })).toEqual(SUCCESS)
    const disabled = await createSession({ projectId })
    expect(await sessionSettings(disabled)).toMatchObject({ enabledTools: [`-${DB}`] })
    // 声明仍在，负覆盖取消的是有效选择，不是档案出处。
    expect(declaredBy(await toolsOf(disabled), DB)).toBe('Project A')
    expect(carries(await lock(disabled), DB)).toBe(false)
  })

  it('DA-06 无戳子会话随项目，显式档案优先；DA-07 Notebook 和 Bot 仍按形态', async () => {
    const projectId = await project('profile-priority')
    const parentId = await createSession({ projectId })
    expect((await lock(parentId)).systemPrompt.startsWith(BODY_A)).toBe(true)
    const unspecified = await createSession({ parentId })
    expect(await sessionSettings(unspecified)).not.toHaveProperty('agentProfile')
    expect((await lock(unspecified)).systemPrompt.startsWith(BODY_A)).toBe(true)
    const pinned = await createPinnedChildSession(app, { parentSid: parentId, agentProfile: B })
    expect((await lock(pinned)).systemPrompt.startsWith(BODY_B)).toBe(true)

    const notebook = await createSession({ projectId, notebookPath: 'note.md' })
    const noteInfo = await lock(notebook)
    expect(noteInfo.tools.map(({ name }) => name)).toContain('doc_edit')
    expect(carries(noteInfo, DB)).toBe(false)
    const bot = await createBotSession(app.main, { bot: 'da-bot', projectId })
    expect(await sessionSettings(bot)).toMatchObject({ workProject: projectId })
    const botInfo = await lock(bot)
    expect(botInfo.systemPrompt).toContain('<bot_profile>')
    expect(carries(botInfo, DB)).toBe(false)
  })

  it('DA-08 默认档案删除后项目仍读回原名，新锁回落 work；同名恢复后重新命中', async () => {
    writeAgentMd(app, REMOVABLE, removableSeed)
    const projectId = await project('removed-default', REMOVABLE)
    const original = await lock(await createSession({ projectId }))
    expect(original.systemPrompt.startsWith(REMOVABLE_BODY)).toBe(true)
    expect(await removeProfile(REMOVABLE)).toEqual(SUCCESS)
    expect(
      await app.main.eval(`window.api.project.getById(${JSON.stringify(projectId)})`)
    ).toMatchObject({
      settings: { defaultAgent: REMOVABLE }
    })
    const workBody = 'WORK FALLBACK PROFILE.'
    writeAgentMd(app, 'work', {
      description: 'Work fallback control',
      body: workBody,
      tools: 'read'
    })
    try {
      const fallback = await lock(await createSession({ projectId }))
      expect(fallback.systemPrompt.startsWith(workBody)).toBe(true)
      expect(carries(fallback, DB)).toBe(false)
    } finally {
      expect(await removeProfile('work')).toEqual(SUCCESS)
    }

    writeAgentMd(app, REMOVABLE, removableSeed)
    const restored = await lock(await createSession({ projectId }))
    expect(restored.systemPrompt.startsWith(REMOVABLE_BODY)).toBe(true)
    expect(carries(restored, DB)).toBe(true)
  })

  it('DA-08 档案删除后，旧锁工具清单仍应标记运行时已有的默认工具', async () => {
    const name = 'project-agent-for-tool-list'
    writeAgentMd(app, name, removableSeed)
    const projectId = await project('locked-tool-list', name)
    const sid = await createSession({ projectId })
    const marks = async (): Promise<{ read?: boolean; database?: string }> => {
      const rows = await toolsOf(sid)
      return {
        read: rows.find((row) => row.name === 'read')?.defaultEnabled,
        database: declaredBy(rows, DB)
      }
    }
    expect(carries(await lock(sid), DB)).toBe(true)
    expect(await marks()).toEqual({ read: true, database: 'Removable' })
    expect(await removeProfile(name)).toEqual(SUCCESS)
    const locked = await getInfo(sid)
    expect(locked?.tools.map(({ name }) => name)).toContain('read')
    expect(locked && carries(locked, DB)).toBe(true)

    expect(await marks()).toEqual({ read: true, database: 'Removable' })
  })

  it('DA-09 旧档案删除并切换默认后，重配旧锁的模型不装入新档案的 MCP', async () => {
    const name = 'project-agent-for-reconfigure'
    writeAgentMd(app, name, removableSeed)
    const projectId = await project('locked-reconfigure', name)
    const sid = await createSession({ projectId })
    const before = await lock(sid)
    expect(before.model.id).toBe(MODEL_GLOBAL)
    expect(carries(before, DB)).toBe(true)
    expect(carries(before, BROWSER)).toBe(false)

    expect(await removeProfile(name)).toEqual(SUCCESS)
    expect(await updateProject({ id: projectId, defaultAgent: B })).toEqual(SUCCESS)
    expect(await setModel(sid, MODEL_PROJECT)).toEqual(SUCCESS)
    const reconfigured = await getInfo(sid)
    if (!reconfigured) throw new Error('Reconfiguring the model destroyed the old lock')
    expect(reconfigured.model.id).toBe(MODEL_PROJECT)
    expect(carries(reconfigured, DB)).toBe(true)
    expect(carries(reconfigured, BROWSER)).toBe(false)
    expect(carries(await lock(await createSession({ projectId })), BROWSER)).toBe(true)
  })
})
