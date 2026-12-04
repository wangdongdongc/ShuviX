/**
 * `create-sub-session` 的 `agent_profile` —— 父级点名档案的全链路：
 * session 工具 → subSessionRunner.create → sessionService.pinAgentProfile（准入 / 落戳 / 档案
 * 声明的模型与思考档位种子）→ seedRunConfig（档案没意见的部分补回父级）。档案声明的 mcp:
 * 不写进勾选，经名单归一缺省生效；档案写了 `skill` 就带着侧栏里启用着的全部技能（2026-10-28 起技能不按
 * 档案点名、不按会话勾选）。
 *
 * pinAgentProfile 没有 IPC 面，这条链只能像 sub-session.e2e 那样把模型换成脚本化的假提供商，
 * 让父会话真的调一次工具。每条用例脚本化一次 create-sub-session、按标题认领子会话；只 create
 * 不 prompt（每个父会话最多 20 条子会话，这里远够用）。
 *
 * 钉的是：
 *   - 点名 coding：戳落下、body 换成 coding、工具含 bash；
 *   - 点名用户档案：档案声明的模型压过父模型、勾选留着父会话那份（父会话勾的 MCP 在）、档案声明的
 *     MCP 叠加生效、档案的 `skill` 带着启用着的技能、没声明思考档位 ⇒ 随父；
 *   - 点名 coding（不声明模型）：父级的 MCP 勾选原样留着；
 *   - 点名基座 / 只可派发 / 未知名：创建照常成功、不落戳、body 是父形态的基座（项目 → work）；
 *   - 不点名：不落戳、基座 body、工具随父；
 *   - 档案声明了不可用的模型：戳落下、body 生效、模型等于父模型（不写种子、不回落默认）；
 *   - 档案声明了 `shuvix-thinking`：子会话以它为初始档位（模型仍随父）；种子只参与一次 ——
 *     用户之后在子会话里改档，新建的根运行时按会话的选择跑，档案不在重建时把它还原。
 */
import { mkdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import { join } from 'node:path'
import { Server as McpSdkServer } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchApp, type E2EApp } from '../../harness/launch'
import { startFakeProvider, type FakeProvider } from '../../harness/fakeProvider'
import {
  autoAllowed,
  createProject,
  installAutoAllow,
  seedEnabledModel,
  seedFakeProvider,
  seedSkill,
  waitRendererReady,
  writeAgentMd
} from '../../harness/seed'

const MODEL = 'e2e-model'
/** 用户档案声明的模型（openai 目录里种一个合成 id，避免与同步进来的真实模型重名） */
const MODEL_A = 'e2e-model-a'
/** 父会话勾选的 MCP / 档案声明的 MCP —— 两台不同的第三方 HTTP MCP，「继承」与「声明」才分得开 */
const PARENT_MCP_NAME = 'e2eparent'
const PROFILE_MCP_NAME = 'e2eprofile'
const PARENT_MCP = `mcp:${PARENT_MCP_NAME}`
const PROFILE_MCP = `mcp:${PROFILE_MCP_NAME}`
/** 一个启用着的全局 skill：档案写了 `skill` 就在它的货架上，谁都不用勾 */
const SKILL_SEEDED = 'e2e-skill-seeded'
const PARENT_TITLE = 'SP-parent'
/** work 基座独有的锚点；coding 正文里的一句 */
const WORK_ANCHOR = "working in the user's project"
const CODING_ANCHOR = 'working as a software engineer'

interface SessionRow {
  id: string
  title: string
  parentId: string | null
}

interface ListedMessage {
  blocks?: Array<{ type: string; toolName?: string; result?: string; isError?: boolean }>
}

interface InitResult {
  provider: string
  model: string
  enabledTools: string[]
  modelMetadata: { thinkingLevel?: string }
}

interface RuntimeInfo {
  systemPrompt: string
  thinkingLevel: string
  tools: { name: string; description?: string }[]
}

let app: E2EApp
let provider: FakeProvider
let parentSid = ''
/** 父会话此刻的整套运行配置（模型 / 思考档位 / 工具勾选）—— 种子的来源与对照 */
let parentCfg: InitResult
let callSeq = 0

const sessions = (): Promise<SessionRow[]> => app.main.eval(`window.api.session.list()`)

const listMessages = (sid: string): Promise<ListedMessage[]> =>
  app.main.eval(`window.api.message.list(${JSON.stringify(sid)})`)

const init = (sid: string): Promise<InitResult> =>
  app.main.eval(`window.api.agent.init({ sessionId: ${JSON.stringify(sid)} })`)

const runtimeInfo = (sid: string): Promise<RuntimeInfo> =>
  app.main.eval(`window.api.agent.getInfo(${JSON.stringify(sid)}, { ensure: true })`)

const settingsOf = (sid: string): Promise<Record<string, unknown>> =>
  app.main.eval(`window.api.session.getById(${JSON.stringify(sid)}).then((s) => s.settings)`)

const promptParent = (text: string): Promise<unknown> =>
  app.main.eval(
    `window.api.agent.prompt({ sessionId: ${JSON.stringify(parentSid)}, text: ${JSON.stringify(text)} })`
  )

const byUserText =
  (text: string) =>
  (r: { lastUserText: string }): boolean =>
    r.lastUserText === text

/**
 * 让父会话的模型调一次 create-sub-session（可带 agent_profile），按标题认领建出的子会话，
 * 并交回父会话转写里那一块工具结果（带 id 的那块）。
 */
async function createSub(
  label: string,
  args: Record<string, unknown>
): Promise<{ id: string; result: string; isError: boolean }> {
  const title = `SP ${label}`
  const prompt = `开子会话 ${label}`
  provider.reset()
  provider.script(
    {
      toolCalls: [
        {
          id: `call_sp_${++callSeq}`,
          name: 'session',
          args: JSON.stringify({ action: 'create-sub-session', title, ...args })
        }
      ],
      when: byUserText(prompt)
    },
    { text: 'created.', when: byUserText(prompt) }
  )
  await promptParent(prompt)

  const row = (await sessions()).find((s) => s.title === title)
  expect(row, `sub-session "${title}" should exist`).toBeDefined()
  expect(row!.parentId).toBe(parentSid)
  const block = (await listMessages(parentSid))
    .flatMap((m) => (m.blocks ?? []).filter((b) => b.toolName === 'session'))
    .find((b) => (b.result ?? '').includes(row!.id))
  expect(block, 'tool result should carry the sub-session id').toBeDefined()
  // 开子会话出厂不问：「点允许」的安全网一次都没被用上
  expect(await autoAllowed(app.main), 'opening a sub-session must not ask').toEqual([])
  return { id: row!.id, result: block!.result ?? '', isError: !!block!.isError }
}

interface McpFixture {
  server: HttpServer
  port: number
}

function startLiveMcp(name: string, toolName: string): Promise<McpFixture> {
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
        tools: [
          { name: toolName, description: `${name} tool`, inputSchema: { type: 'object' as const } }
        ]
      }))
      mcp.setRequestHandler(CallToolRequestSchema, async (callReq) => ({
        content: [{ type: 'text' as const, text: `ok:${callReq.params.name}` }]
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

async function closeMcp(fixture: McpFixture | undefined): Promise<void> {
  if (!fixture) return
  fixture.server.closeAllConnections()
  await new Promise<void>((resolve) => fixture.server.close(() => resolve()))
}

let mcpParent: McpFixture | undefined
let mcpProfile: McpFixture | undefined

beforeAll(async () => {
  app = await launchApp()
  provider = await startFakeProvider()
  await seedFakeProvider(app.main, { baseUrl: provider.baseUrl, modelId: MODEL })
  await waitRendererReady(app.main)

  mcpParent = await startLiveMcp(PARENT_MCP_NAME, 'parent_ping')
  mcpProfile = await startLiveMcp(PROFILE_MCP_NAME, 'profile_ping')
  for (const [name, f] of [
    [PARENT_MCP_NAME, mcpParent],
    [PROFILE_MCP_NAME, mcpProfile]
  ] as const) {
    const added = await app.main.eval<{ success: boolean }>(
      `window.api.mcp.add(${JSON.stringify({ type: 'http', name, url: `http://127.0.0.1:${f.port}/mcp` })})`
    )
    expect(added.success, `mcp.add ${name}`).toBe(true)
  }

  // 档案模型解析只取已启用提供商的已启用模型：内置 openai 的种子数据是 isEnabled=0
  await seedEnabledModel(app.main, { providerId: 'openai', modelId: MODEL_A })
  // 启用着的 skill：带 skill 工具的档案不点名也带着它
  seedSkill(app, SKILL_SEEDED)
  writeAgentMd(app, 'e2e-sub-prof', {
    description: '声明模型、MCP 与 skill 工具的档案',
    tools: `read, skill, ${PROFILE_MCP}`,
    model: `openai/${MODEL_A}`,
    body: 'SUB PROF BODY.'
  })
  writeAgentMd(app, 'e2e-badmodel', {
    description: '声明当前不可用的模型',
    tools: 'read',
    model: 'openai/nope-not-there',
    body: 'BAD MODEL BODY.'
  })
  // 只声明思考档位、不声明模型：档位走档案，模型随父 —— 两行各管各的
  writeAgentMd(app, 'e2e-think-prof', {
    description: '只声明思考档位的档案',
    tools: 'read',
    rawLines: ['shuvix-thinking: low'],
    body: 'THINK PROF BODY.'
  })

  const projDir = join(app.home, 'proj-sub-profile')
  mkdirSync(projDir, { recursive: true })
  const project = await createProject(app.main, { name: 'SubProfProj', path: projDir })
  parentSid = await app.main.eval<string>(
    `window.api.session
      .create(${JSON.stringify({ title: PARENT_TITLE, projectId: project.id })})
      .then((s) => s.id)`
  )
  // 开子会话出厂不问（2026-10-01 删了 ask-on-sub-session）。「点允许一次」的桩只当安全网：
  // 真冒出一张卡也不会挂到超时，createSub 里断言它一次都没被用上
  await installAutoAllow(app.main)
  // 父会话勾选一台 MCP：子会话「继承」与「声明」的对照物
  const picked = await app.main.eval<{ success: boolean }>(
    `window.api.session.updateEnabledTools({ id: ${JSON.stringify(parentSid)}, enabledTools: [${JSON.stringify(PARENT_MCP)}] })`
  )
  expect(picked.success).toBe(true)
  parentCfg = await init(parentSid)
  // 前置条件自检：父会话跑在假提供商上、勾着那一台 MCP
  expect(parentCfg.model).toBe(MODEL)
  expect(parentCfg.enabledTools).toEqual([PARENT_MCP])
}, 60_000)

afterAll(async () => {
  await closeMcp(mcpParent)
  await closeMcp(mcpProfile)
  await provider.close()
  await app.stop()
})

describe('create-sub-session 的 agent_profile 钉档案', () => {
  it('SP-1 点名 coding：戳落下，body 换成 coding、工具含 bash，工具结果不报错且带子会话 id', async () => {
    const sub = await createSub('coding', { agent_profile: 'coding' })
    expect(sub.isError).toBe(false)
    expect(sub.result).toContain(sub.id)
    expect((await settingsOf(sub.id)).agentProfile).toBe('coding')

    const info = await runtimeInfo(sub.id)
    expect(info.systemPrompt).toContain(CODING_ANCHOR)
    expect(info.systemPrompt).not.toContain(WORK_ANCHOR)
    expect(info.tools.map((t) => t.name)).toContain('bash')
  })

  it('SP-2 点名用户档案：档案模型压过父模型；勾选留着父会话那份，档案声明的 MCP 叠加生效、skill 工具带着启用着的技能；没声明思考档位 ⇒ 随父', async () => {
    const sub = await createSub('prof', { agent_profile: 'e2e-sub-prof' })
    const cfg = await init(sub.id)
    expect({ provider: cfg.provider, model: cfg.model }).toEqual({
      provider: 'openai',
      model: MODEL_A
    })
    // 勾选不被替换：父会话勾的 PARENT_MCP 原样留着，档案声明的那台不写进勾选
    expect(cfg.enabledTools).toEqual(parentCfg.enabledTools)
    // 档案没声明思考档位 ⇒ 随父（seedRunConfig 补上父会话的那一档）
    expect(cfg.modelMetadata.thinkingLevel).toBe(parentCfg.modelMetadata.thinkingLevel)
    const info = await runtimeInfo(sub.id)
    expect(info.systemPrompt.startsWith('SUB PROF BODY.')).toBe(true)
    // 两台都真的连上了：继承的来自勾选，档案的来自声明（名单归一缺省生效）
    const names = info.tools.map((t) => t.name)
    expect(names.some((n) => n.startsWith(`mcp__${PARENT_MCP_NAME}__`))).toBe(true)
    expect(names.some((n) => n.startsWith(`mcp__${PROFILE_MCP_NAME}__`))).toBe(true)
    // 档案写了 `skill`：启用着的技能不用点名、不用勾就在架
    const skill = info.tools.find((t) => t.name === 'skill')?.description ?? ''
    expect(skill).toContain(`<name>${SKILL_SEEDED}</name>`)
  })

  it('SP-3 点名 coding（不声明模型）：父级的 MCP 勾选原样留着，模型等于父模型', async () => {
    // pin 那一步从不碰勾选，留着 create 从父会话抄来的那套 —— 若按「声明了就替换」，每条 coding
    // 子会话都会被摘掉项目的 MCP
    const sub = await createSub('coding2', { agent_profile: 'coding' })
    const cfg = await init(sub.id)
    expect(cfg.enabledTools).toEqual(parentCfg.enabledTools)
    expect({ provider: cfg.provider, model: cfg.model }).toEqual({
      provider: parentCfg.provider,
      model: parentCfg.model
    })
  })

  it.each(['work', 'chat', 'notebook'])(
    'SP-4 点名基座 %s：创建不失败、不落戳，body 是父形态的基座（项目 → work）',
    async (base) => {
      // 子会话不点名就自然落到自己形态的基座上；点名一个基座只会得到说不清的组合，
      // 被拒之后会话已经建好且可用 —— 拒绝不该让整个创建失败
      const sub = await createSub(`base-${base}`, { agent_profile: base })
      expect(sub.isError).toBe(false)
      expect(sub.result).toContain(sub.id)
      expect('agentProfile' in (await settingsOf(sub.id))).toBe(false)
      expect((await runtimeInfo(sub.id)).systemPrompt).toContain(WORK_ANCHOR)
    }
  )

  it('SP-5 点名未知名：同 SP-4（不落戳、基座 body、创建成功）', async () => {
    const sub = await createSub('rejected-unknown', { agent_profile: 'nope-not-there' })
    expect(sub.isError).toBe(false)
    expect(sub.result).toContain(sub.id)
    expect('agentProfile' in (await settingsOf(sub.id))).toBe(false)
    expect((await runtimeInfo(sub.id)).systemPrompt).toContain(WORK_ANCHOR)
  })

  it('SP-5b 宿主专用的 knowledge-writer 钉不上 —— 它只由 knowledge 工具的 submit 调起：同 SP-4（不落戳、基座 body、创建成功）', async () => {
    const sub = await createSub('writer', { agent_profile: 'knowledge-writer' })
    expect(sub.isError).toBe(false)
    expect('agentProfile' in (await settingsOf(sub.id))).toBe(false)
    expect((await runtimeInfo(sub.id)).systemPrompt).toContain(WORK_ANCHOR)
  })

  it('SP-6 不点名：不落戳、基座 body、工具勾选等于父会话的', async () => {
    const sub = await createSub('plain', {})
    expect('agentProfile' in (await settingsOf(sub.id))).toBe(false)
    expect((await runtimeInfo(sub.id)).systemPrompt).toContain(WORK_ANCHOR)
    expect((await init(sub.id)).enabledTools).toEqual(parentCfg.enabledTools)
  })

  it('SP-7 档案声明了不可用的模型：戳落下、body 生效，模型等于父模型（不写种子、不回落默认）', async () => {
    const sub = await createSub('badmodel', { agent_profile: 'e2e-badmodel' })
    expect((await settingsOf(sub.id)).agentProfile).toBe('e2e-badmodel')
    expect((await runtimeInfo(sub.id)).systemPrompt.startsWith('BAD MODEL BODY.')).toBe(true)
    const cfg = await init(sub.id)
    expect({ provider: cfg.provider, model: cfg.model }).toEqual({
      provider: parentCfg.provider,
      model: parentCfg.model
    })
  })

  it('SP-8 档案声明了 shuvix-thinking：子会话以它为初始档位、模型随父；用户改档后新建的根运行时按会话的选择跑', async () => {
    // 前置自检：父会话的档位有值且不是档案声明的那一档 —— 否则「以档案为准」与「随父」分不开
    expect(parentCfg.modelMetadata.thinkingLevel).toBeTruthy()
    expect(parentCfg.modelMetadata.thinkingLevel).not.toBe('low')

    const sub = await createSub('think', { agent_profile: 'e2e-think-prof' })
    expect(sub.isError).toBe(false)
    expect((await settingsOf(sub.id)).agentProfile).toBe('e2e-think-prof')

    // 档案的档位是种子：pin 写进子会话的树，seedRunConfig 不再拿父会话的那一档盖掉它
    const cfg = await init(sub.id)
    expect(cfg.modelMetadata.thinkingLevel).toBe('low')
    // 档案没声明模型 ⇒ 模型随父
    expect({ provider: cfg.provider, model: cfg.model }).toEqual({
      provider: parentCfg.provider,
      model: parentCfg.model
    })

    // 种子只参与一次：用户之后在子会话里改档（此刻还没有运行时，直接落树）
    await app.main.eval(
      `window.api.agent.setThinkingLevel({ sessionId: ${JSON.stringify(sub.id)}, level: 'high' })`
    )
    expect((await init(sub.id)).modelMetadata.thinkingLevel).toBe('high')
    // 子会话的根运行时此刻才建，跑的正是那份声明了 low 的档案 —— 档位仍以会话的选择为准
    const info = await runtimeInfo(sub.id)
    expect(info.systemPrompt.startsWith('THINK PROF BODY.')).toBe(true)
    expect(info.thinkingLevel).toBe('high')
  })
})
