/**
 * Codemode Phase 1 · 运行时集成、配置生命周期与 `callers: ['model']` 工具隔离：
 *
 *   - CM-RT-01..04：启用 / 默认启用 / 关闭 / 默认 models: false
 *   - CM-RT-05：并发子调用（成功 + 失败），脚本 try/catch 捕获后汇总，`details.calls` 同时记两条
 *   - CM-RT-06..07：开关切换（true → false、false → true）对已落锁会话与新会话 / 重建 agent 的影响
 *   - CM-RT-08：reconfigure（切模型、增删 MCP）后 `lock.toolNames` 中 `codemode` 恰好一份，不进 `shuvix.agent.<cid>`
 *   - CM-RT-09：`inlineBudget: 100` 透传到 `createCodemodeExtension` 并正常运行
 *   - CM-CL-01..03：`ask` / `suggest` / `next` / `tool_search` 的 `callers: ['model']` 声明、包装后保留、
 *     沙箱与提示词隔离、以及模型直调不受影响
 */
import { InlineCodemodeSandbox, loadQuickJSWasm } from '@earendil-works/pi-codemode'
import { defineTool, type EntryRecord, type ToolRegistration } from '@earendil-works/pi-durable'
import { arr, bool, obj, str } from '@earendil-works/pi-schema'
import { describe, expect, it } from 'vitest'
import { createAskTool } from '../../askTool'
import { createSuggestTool } from '../../suggestTool'
import { NextTool } from '../../subagent/nextTool'
import { wrapDurableOutput } from '../../toolOutput/wrapDurableOutput'
import { backgroundContext as BG } from '../context'
import { SessionStateDoc } from '../docs'
import type { DurableSession } from '../durableSession'
import { parseLockRecord, type LockRecord } from '../lock'
import type { AgentToolsRequest, ToolHost } from '../seams'
import { defaultAgentConfig, testProfile } from './support/agentConfig'
import { answer, callTool, fauxKit, requestTools, stalled } from './support/faux'
import { makeHost, registerHostCleanup } from './support/host'
import { mcpDecl } from './support/mcpFake'
import { makeTestToolHost, type TestToolHost, type TestToolHostOptions } from './support/toolHost'
import { allEntries } from './support/transcript'
import { withTimeout } from './support/wait'

registerHostCleanup()

const TIMEOUT = 20000
const SID = 'cm'
const wasm = loadQuickJSWasm()
const makeSandbox = (): InlineCodemodeSandbox => new InlineCodemodeSandbox({ wasm })

interface CodemodeCallRecord {
  readonly id?: string
  readonly name: string
  readonly args?: string
  readonly status: string
  readonly durationMs?: number
  readonly error?: string
}

interface CodemodeDetails {
  readonly calls?: CodemodeCallRecord[]
}

function makeEchoTool(name = 'echo'): ToolRegistration {
  return defineTool({
    name,
    description: `Echo text via ${name}`,
    parameters: obj({ text: str({ description: 'Text to echo' }) }),
    execute: async (args) => ({
      output: [{ type: 'text', text: `echo:${(args as { text: string }).text}` }]
    })
  })
}

function makeFailTool(name = 'boom'): ToolRegistration {
  return defineTool({
    name,
    description: 'Always fails with an error',
    parameters: obj({ reason: str({ description: 'Failure reason' }) }),
    execute: async (args) => ({
      isError: true,
      output: [{ type: 'text', text: `failed:${(args as { reason: string }).reason}` }]
    })
  })
}

async function toolResultEntries(session: DurableSession): Promise<EntryRecord[]> {
  return (await allEntries(await session.currentConversation())).filter(
    (entry) => entry.kind === 'pi.tool-result'
  )
}

function toolResultText(entry: EntryRecord): string {
  const msg = entry.model?.[0]
  if (msg?.role !== 'toolResult') return ''
  return msg.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
}

function toolResultDetails(entry: EntryRecord): CodemodeDetails | undefined {
  const msg = entry.model?.[0]
  if (msg?.role !== 'toolResult') return undefined
  return (msg as { details?: CodemodeDetails }).details
}

async function storedLockOf(session: DurableSession): Promise<LockRecord | undefined> {
  const doc = await session.harness.snapshot(SessionStateDoc, BG)
  return parseLockRecord(doc?.lock)
}

describe('Codemode Phase 1 · A. Runtime 集成与配置生命周期', () => {
  it(
    'CM-RT-01 启用 codemode：模型拿到 codemode 工具与系统提示词区块，执行 JS 子调用并完整记录 details.calls',
    async () => {
      const t = await makeHost({
        ephemeral: [SID],
        tools: [makeEchoTool()],
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true
        }
      })
      const session = await t.open(SID)
      t.kit.queue(
        callTool(
          'codemode',
          { code: `const r = await tools.echo({ text: 'hi' }); return r;` },
          'cm-1'
        ),
        answer('done')
      )

      expect(await withTimeout(session.submitUser('run echo'), TIMEOUT, 'submit')).toEqual({})

      const req0 = t.kit.requests[0]!
      expect(req0.tools.map((tool) => tool.name)).toContain('codemode')
      expect(req0.systemPrompt).toMatch(/codemode/i)
      // 精简段落不再重复展开已在顶层声明的内置工具
      expect(req0.systemPrompt).not.toContain('### `echo`')

      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      expect(toolResultText(results[0]!)).toContain('echo:hi')
      const details = toolResultDetails(results[0]!)
      expect(details?.calls).toBeDefined()
      expect(details!.calls).toHaveLength(1)
      expect(details!.calls![0]).toMatchObject({
        name: 'echo',
        status: 'ok'
      })
      expect(typeof details!.calls![0]!.durationMs).toBe('number')
    },
    TIMEOUT
  )

  it(
    'CM-RT-02 省略 isEnabled 时默认启用，模型拿到 codemode 工具',
    async () => {
      const t = await makeHost({
        ephemeral: [SID],
        tools: [makeEchoTool()],
        codemode: { sandbox: makeSandbox() }
      })
      const session = await t.open(SID)
      t.kit.queue(answer('ok'))

      expect(await withTimeout(session.submitUser('hello'), TIMEOUT, 'submit')).toEqual({})
      expect(requestTools(t.kit, 0).map((tool) => tool.name)).toContain('codemode')
    },
    TIMEOUT
  )

  it(
    'CM-RT-03 codemode 为 undefined 或 isEnabled 返回 false 时，模型拿不到 codemode 且系统提示词不含 codemode 区块',
    async () => {
      // (1) codemode: undefined
      const tOff = await makeHost({
        ephemeral: ['off-1'],
        tools: [makeEchoTool()]
      })
      const sOff = await tOff.open('off-1')
      tOff.kit.queue(answer('ok'))
      expect(await withTimeout(sOff.submitUser('hi'), TIMEOUT, 'submit off')).toEqual({})
      expect(tOff.kit.requests[0]!.tools.map((tool) => tool.name)).not.toContain('codemode')
      expect(tOff.kit.requests[0]!.systemPrompt).not.toMatch(/codemode/i)

      // (2) isEnabled: () => false
      const tDisabled = await makeHost({
        ephemeral: ['off-2'],
        tools: [makeEchoTool()],
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => false
        }
      })
      const sDisabled = await tDisabled.open('off-2')
      tDisabled.kit.queue(answer('ok'))
      expect(await withTimeout(sDisabled.submitUser('hi'), TIMEOUT, 'submit disabled')).toEqual({})
      expect(tDisabled.kit.requests[0]!.tools.map((tool) => tool.name)).not.toContain('codemode')
      expect(tDisabled.kit.requests[0]!.systemPrompt).not.toMatch(/codemode/i)
    },
    TIMEOUT
  )

  it(
    'CM-RT-04 省略 models 时默认等效 models: false（脚本中 typeof models === "undefined"）',
    async () => {
      const t = await makeHost({
        ephemeral: [SID],
        tools: [makeEchoTool()],
        codemode: { sandbox: makeSandbox() }
      })
      const session = await t.open(SID)
      t.kit.queue(
        callTool('codemode', { code: `return { kind: typeof models };` }, 'cm-models'),
        answer('done')
      )

      expect(await withTimeout(session.submitUser('check models'), TIMEOUT, 'submit')).toEqual({})
      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      expect(toolResultText(results[0]!)).toContain('undefined')
    },
    TIMEOUT
  )

  it(
    'CM-RT-05 Promise.all 并发调用两个工具（一成一败），脚本 try/catch 捕获后汇总，details.calls 记录两条及各自状态',
    async () => {
      const t = await makeHost({
        ephemeral: [SID],
        tools: [makeEchoTool(), makeFailTool()],
        codemode: { sandbox: makeSandbox() }
      })
      const session = await t.open(SID)
      const code = `
        const [okRes, errRes] = await Promise.all([
          tools.echo({ text: 'good' }),
          tools.boom({ reason: 'bad' }).catch((err) => ({ caught: String(err) }))
        ]);
        return { okRes, errRes };
      `
      t.kit.queue(callTool('codemode', { code }, 'cm-par'), answer('done'))

      expect(await withTimeout(session.submitUser('run both'), TIMEOUT, 'submit')).toEqual({})
      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      const text = toolResultText(results[0]!)
      expect(text).toContain('echo:good')
      expect(text).toContain('caught')

      const calls = toolResultDetails(results[0]!)?.calls ?? []
      expect(calls).toHaveLength(2)
      const echoCall = calls.find((c) => c.name === 'echo')
      const boomCall = calls.find((c) => c.name === 'boom')
      expect(echoCall).toMatchObject({ name: 'echo', status: 'ok' })
      expect(boomCall).toMatchObject({ name: 'boom', status: 'error' })
    },
    TIMEOUT
  )

  it(
    'CM-RT-06 开关 true → false：已落锁会话 reopen 后仍可执行 codemode，但新建会话不会获得 codemode',
    async () => {
      let enabled = true
      const first = await makeHost({
        tools: [makeEchoTool()],
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => enabled
        }
      })
      const sOld = await first.open('old')
      first.kit.queue(answer('first'))
      expect(await withTimeout(sOld.submitUser('init'), TIMEOUT, 'init')).toEqual({})
      expect(requestTools(first.kit, 0).map((tool) => tool.name)).toContain('codemode')

      // 关掉开关并关闭旧会话（同进程 reopen 保留锁）
      enabled = false
      await withTimeout(first.host.close('old'), TIMEOUT, 'close old')

      // 旧会话重开：仍持有锁里的 codemode 并可正常执行
      const reopened = await first.open('old')
      first.kit.queue(
        callTool(
          'codemode',
          { code: `return await tools.echo({ text: 'still-works' });` },
          'cm-reopen'
        ),
        answer('reopened-ok')
      )
      expect(await withTimeout(reopened.submitUser('run again'), TIMEOUT, 'reopen run')).toEqual({})
      expect(requestTools(first.kit, 1).map((tool) => tool.name)).toContain('codemode')
      const results = await toolResultEntries(reopened)
      expect(results).toHaveLength(1)
      expect(toolResultText(results[0]!)).toContain('echo:still-works')

      // 新建会话：不获得 codemode
      const sNew = await first.open('fresh')
      first.kit.queue(answer('fresh-ok'))
      expect(await withTimeout(sNew.submitUser('hello fresh'), TIMEOUT, 'fresh run')).toEqual({})
      const freshReq = first.kit.requests.at(-1)!
      expect(freshReq.tools.map((tool) => tool.name)).not.toContain('codemode')
    },
    TIMEOUT
  )

  it(
    'CM-RT-07 开关 false → true：已锁定旧会话 reopen 与 reconfigure 后仍不获得 codemode；销毁重建 agent 或新建会话后获得',
    async () => {
      let enabled = false
      const config = defaultAgentConfig()
      const first = await makeHost({
        makeKit: () => fauxKit({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] }),
        agentConfig: config,
        tools: [makeEchoTool()],
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => enabled
        }
      })
      const sOld = await first.open('old')
      first.kit.queue(answer('first'))
      expect(await withTimeout(sOld.submitUser('init'), TIMEOUT, 'init')).toEqual({})
      expect(requestTools(first.kit, 0).map((tool) => tool.name)).not.toContain('codemode')

      // 打开开关并关闭再重开旧会话（同进程 reopen 保留旧锁）
      enabled = true
      await withTimeout(first.host.close('old'), TIMEOUT, 'close old')
      const reopened = await first.open('old')
      first.kit.queue(answer('after-reopen'))
      expect(await withTimeout(reopened.submitUser('turn 2'), TIMEOUT, 'turn 2')).toEqual({})
      expect(requestTools(first.kit, 1).map((tool) => tool.name)).not.toContain('codemode')

      // reconfigure（切换模型）：旧锁不会凭空多出 codemode
      config.model = { provider: 'faux', modelId: 'faux-2' }
      const reconf = await withTimeout(reopened.reconfigureAgent(), TIMEOUT, 'reconfigure')
      expect(reconf.applied).toBe(true)
      first.kit.queue(answer('after-reconf'))
      expect(await withTimeout(reopened.submitUser('turn 3'), TIMEOUT, 'turn 3')).toEqual({})
      expect(requestTools(first.kit, 2).map((tool) => tool.name)).not.toContain('codemode')

      // 销毁并重建 agent 后获得 codemode
      await withTimeout(reopened.destroyAgent(), TIMEOUT, 'destroy')
      first.kit.queue(answer('after-recreate'))
      expect(await withTimeout(reopened.submitUser('turn 4'), TIMEOUT, 'turn 4')).toEqual({})
      expect(requestTools(first.kit, 3).map((tool) => tool.name)).toContain('codemode')

      // 新建会话同样获得 codemode
      const sNew = await first.open('fresh')
      first.kit.queue(answer('fresh-ok'))
      expect(await withTimeout(sNew.submitUser('hello'), TIMEOUT, 'fresh')).toEqual({})
      expect(first.kit.requests.at(-1)!.tools.map((tool) => tool.name)).toContain('codemode')
    },
    TIMEOUT
  )

  it(
    'CM-RT-08 reconfigure（切模型、新增 MCP、移除 MCP）：lock.toolNames 中 codemode 恰留一份、不进 shuvix.agent.<cid> 且仍可执行',
    async () => {
      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:alpha']
      const t = await makeHost({
        ephemeral: [SID],
        kit: fauxKit({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] }),
        agentConfig: config,
        toolHost: {
          agentTools: [makeEchoTool()],
          mcp: {
            alpha: [mcpDecl('one', 'alpha one')],
            beta: [mcpDecl('two', 'beta two')]
          }
        },
        codemode: { sandbox: makeSandbox() }
      })

      const session = await t.open(SID)
      t.kit.queue(answer('r1'))
      expect(await withTimeout(session.submitUser('init'), TIMEOUT, 'init')).toEqual({})

      const assertCodemodeUnique = async (): Promise<void> => {
        const lock = await storedLockOf(session)
        expect(lock).toBeDefined()
        expect(lock!.toolNames.filter((name) => name === 'codemode')).toHaveLength(1)
        const agentExt = t
          .registryOf(SID)
          ?.snapshot()
          .extension(`shuvix.agent.${lock!.conversationId}`)
        expect(agentExt?.tools?.map((tool) => tool.name) ?? []).not.toContain('codemode')
      }
      await assertCodemodeUnique()

      // 1) 切换模型 + 新增 MCP beta
      config.model = { provider: 'faux', modelId: 'faux-2' }
      config.toolOverlay = ['mcp:alpha', 'mcp:beta']
      expect((await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconf 1')).applied).toBe(
        true
      )
      await assertCodemodeUnique()

      // 2) 移除 MCP alpha
      config.toolOverlay = ['mcp:beta']
      expect((await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconf 2')).applied).toBe(
        true
      )
      await assertCodemodeUnique()

      // 3) reconfigure 后仍可正常执行 codemode（并能调到新增的 mcp__beta__two）
      t.kit.queue(
        callTool(
          'codemode',
          { code: `return await tools.echo({ text: 'after-reconf' });` },
          'cm-after'
        ),
        answer('done')
      )
      expect(await withTimeout(session.submitUser('run after reconf'), TIMEOUT, 'run')).toEqual({})
      const lastTools = t.kit.requests[1]!.tools.map((tool) => tool.name)
      expect(lastTools.filter((name) => name === 'codemode')).toHaveLength(1)
      expect(lastTools).toContain('mcp__beta__two')
      expect(lastTools).not.toContain('mcp__alpha__one')

      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      expect(toolResultText(results[0]!)).toContain('echo:after-reconf')
    },
    TIMEOUT
  )

  it(
    'CM-RT-09 传入 inlineBudget: 100 能正常透传并运行无报错',
    async () => {
      const t = await makeHost({
        ephemeral: [SID],
        tools: [makeEchoTool()],
        codemode: {
          sandbox: makeSandbox(),
          inlineBudget: 100
        }
      })
      const session = await t.open(SID)
      t.kit.queue(
        callTool('codemode', { code: `return await tools.echo({ text: 'budget' });` }, 'cm-b'),
        answer('ok')
      )

      expect(await withTimeout(session.submitUser('budget test'), TIMEOUT, 'submit')).toEqual({})
      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      expect(toolResultText(results[0]!)).toContain('echo:budget')
    },
    TIMEOUT
  )
})

describe('Codemode Phase 1 · B. callers: ["model"] 工具隔离', () => {
  function makeModelOnlyTools(): {
    ask: ToolRegistration
    suggest: ToolRegistration
    next: ToolRegistration
    toolSearch: ToolRegistration
    ping: ToolRegistration
  } {
    const ask = createAskTool({
      requestUserInput: async () => ({ kind: 'choice', selections: ['Yes'] })
    })
    const suggest = createSuggestTool()
    const next = new NextTool({
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer']
    })
    const toolSearch = defineTool({
      name: 'tool_search',
      description: 'Search and enable extensions',
      parameters: obj({ query: str({ description: 'Search query' }) }),
      callers: ['model'],
      execute: async (args) => ({
        output: [{ type: 'text', text: `searched:${(args as { query: string }).query}` }]
      })
    })
    const ping = defineTool({
      name: 'ping',
      description: 'Return pong',
      parameters: obj({ msg: str({ description: 'Message' }) }),
      execute: async (args) => ({
        output: [{ type: 'text', text: `pong:${(args as { msg: string }).msg}` }]
      })
    })
    return { ask, suggest, next, toolSearch, ping }
  }

  it('CM-CL-01（runtime 侧）ask / suggest / next 均声明 callers: ["model"]，经 wrapDurableOutput 包装后仍完整保留', () => {
    const ask = createAskTool({
      requestUserInput: async () => ({ kind: 'choice', selections: ['A'] })
    })
    const suggest = createSuggestTool()
    const next = new NextTool({
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok']
    })

    for (const tool of [ask, suggest, next] as const) {
      expect(tool.callers).toEqual(['model'])
      const wrapped = wrapDurableOutput(tool, { spill: false })
      expect(wrapped.callers).toEqual(['model'])
    }
  })

  it(
    'CM-CL-02 启用 codemode 时，系统提示词与沙箱 tools 仅暴露 ping，不暴露 ask/suggest/next/tool_search，脚本调用它们会失败',
    async () => {
      const { ask, suggest, next, toolSearch, ping } = makeModelOnlyTools()
      const t = await makeHost({
        ephemeral: [SID],
        tools: [ask, suggest, next, toolSearch, ping],
        codemode: { sandbox: makeSandbox() }
      })
      const session = await t.open(SID)

      const probeCode = `
        const keys = Object.keys(tools).sort();
        const attempts = {};
        for (const name of ['ask', 'suggest', 'next', 'tool_search']) {
          try {
            await tools[name]({});
            attempts[name] = 'unexpected-ok';
          } catch (err) {
            attempts[name] = 'failed:' + String(err);
          }
        }
        const pingOut = await tools.ping({ msg: 'ok' });
        return { keys, attempts, pingOut };
      `
      t.kit.queue(callTool('codemode', { code: probeCode }, 'cm-iso'), answer('done'))

      expect(await withTimeout(session.submitUser('probe tools'), TIMEOUT, 'submit')).toEqual({})

      // 系统提示词里的 codemode 段落不应把 model-only 工具声明进 tools 命名空间，也不再重复展开顶层内置工具
      const sysPrompt = t.kit.requests[0]!.systemPrompt
      expect(sysPrompt).toContain('<codemode>')
      expect(sysPrompt).not.toContain('### `ping`')
      expect(sysPrompt).not.toMatch(/tools\.ask\b|\bask\s*\(/)
      expect(sysPrompt).not.toMatch(/tools\.suggest\b|\bsuggest\s*\(/)
      expect(sysPrompt).not.toMatch(/tools\.next\b|\bnext\s*\(/)
      expect(sysPrompt).not.toMatch(/tools\.tool_search\b|\btool_search\s*\(/)

      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      const text = toolResultText(results[0]!)
      expect(text).toContain('"keys":["ping"]')
      expect(text).toContain('pong:ok')
      for (const name of ['ask', 'suggest', 'next', 'tool_search']) {
        expect(text).toMatch(new RegExp(`"${name}":"failed:`))
        expect(text).not.toContain(`"${name}":"unexpected-ok"`)
      }
    },
    TIMEOUT
  )

  it(
    'CM-CL-03 模型直接发起对 ask / suggest / next / tool_search 的普通 toolCall 仍正常工作不受影响',
    async () => {
      const { ask, suggest, next, toolSearch, ping } = makeModelOnlyTools()
      const t = await makeHost({
        ephemeral: [SID],
        tools: [ask, suggest, next, toolSearch, ping],
        codemode: { sandbox: makeSandbox() }
      })
      const session = await t.open(SID)

      t.kit.queue(
        callTool(
          'ask',
          {
            question: 'Proceed?',
            options: [
              { label: 'Yes', description: 'Continue' },
              { label: 'No', description: 'Stop' }
            ]
          },
          'c-ask'
        ),
        callTool(
          'suggest',
          { suggestions: [{ title: 'Run tests', message: 'Please run tests' }] },
          'c-suggest'
        ),
        callTool('tool_search', { query: 'browser' }, 'c-search'),
        callTool('next', { answer: 'final-answer' }, 'c-next'),
        answer('all done')
      )

      expect(await withTimeout(session.submitUser('call model-only'), TIMEOUT, 'submit')).toEqual(
        {}
      )

      const results = await toolResultEntries(session)
      expect(results).toHaveLength(4)
      for (const entry of results) {
        const msg = entry.model?.[0]
        expect(msg?.role).toBe('toolResult')
        if (msg?.role === 'toolResult') {
          expect(msg.isError, `${msg.toolName}: ${toolResultText(entry)}`).toBe(false)
        }
      }
      expect(toolResultText(results[0]!)).toContain('Yes')
      expect(toolResultText(results[1]!)).toBeTruthy()
      expect(toolResultText(results[2]!)).toContain('searched:browser')
      expect(toolResultText(results[3]!)).toContain('Result recorded')
    },
    TIMEOUT
  )
})

describe('Codemode Phase 2 · MCP 工具收拢进代码模式', () => {
  it(
    'CM2-RT-01 双开主路径：模型原生工具隐藏 mcp__srv__ping、提示词含声明、沙箱可调且记入 details.calls、resolveCalls 与锁记录正确',
    async () => {
      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:srv']
      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          agentTools: [makeEchoTool()],
          mcp: { srv: [mcpDecl('ping', 'Ping remote server')] }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          mcpToolsOnly: () => true
        }
      })

      const session = await t.open(SID)
      t.kit.queue(
        callTool(
          'codemode',
          { code: `const r = await tools.mcp__srv__ping({}); return r;` },
          'cm2-1'
        ),
        answer('done')
      )

      expect(await withTimeout(session.submitUser('call mcp ping'), TIMEOUT, 'submit')).toEqual({})

      // ① 模型原生 tools 不含 mcp__srv__ping，但含内置/agent 工具与 codemode
      const req0 = t.kit.requests[0]!
      const nativeNames = req0.tools.map((tool) => tool.name)
      expect(nativeNames).not.toContain('mcp__srv__ping')
      expect(nativeNames).toContain('echo')
      expect(nativeNames).toContain('codemode')

      // ② systemPrompt 包含 srv 命名空间概览，不再展开单个工具签名
      expect(req0.systemPrompt).toContain('## srv')
      expect(req0.systemPrompt).not.toContain('### `mcp__srv__ping`')

      // ③ codemode 脚本调用成功且 details.calls 记录该调用
      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      expect(toolResultText(results[0]!)).toContain('srv.ping')
      const calls = toolResultDetails(results[0]!)?.calls ?? []
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ name: 'mcp__srv__ping', status: 'ok' })

      // ④ resolveCalls[0].mcpCallers 为 ['tools']
      expect(t.toolHost.resolveCalls).toHaveLength(1)
      expect(t.toolHost.resolveCalls[0]!.mcpCallers).toEqual(['tools'])

      // ⑤ 锁记录 codemodeMcpOnly === true
      const lock = await storedLockOf(session)
      expect(lock?.codemodeMcpOnly).toBe(true)
    },
    TIMEOUT
  )

  it(
    'CM2-RT-02 isEnabled: true 但 mcpToolsOnly 省略或返回 false → 模型原生工具同时包含 mcp__srv__ping 与 codemode，mcpCallers 为 undefined，锁无 codemodeMcpOnly',
    async () => {
      for (const [label, codemode] of [
        ['omitted', { sandbox: makeSandbox(), isEnabled: () => true }],
        ['false', { sandbox: makeSandbox(), isEnabled: () => true, mcpToolsOnly: () => false }]
      ] as const) {
        const config = defaultAgentConfig()
        config.toolOverlay = ['mcp:srv']
        const sid = `cm2-02-${label}`
        const t = await makeHost({
          ephemeral: [sid],
          agentConfig: config,
          toolHost: {
            agentTools: [makeEchoTool()],
            mcp: { srv: [mcpDecl('ping', 'Ping remote server')] }
          },
          codemode
        })
        const session = await t.open(sid)
        t.kit.queue(answer('ok'))
        expect(await withTimeout(session.submitUser('hi'), TIMEOUT, `submit-${label}`)).toEqual({})

        const nativeNames = requestTools(t.kit, 0).map((tool) => tool.name)
        expect(nativeNames).toContain('mcp__srv__ping')
        expect(nativeNames).toContain('codemode')
        expect(t.toolHost.resolveCalls[0]!.mcpCallers).toBeUndefined()
        const lock = await storedLockOf(session)
        expect(lock?.codemodeMcpOnly).toBeUndefined()
        expect('codemodeMcpOnly' in (lock ?? {})).toBe(false)
      }
    },
    TIMEOUT
  )

  it(
    'CM2-RT-03 防工具黑洞：isEnabled: false 且 mcpToolsOnly: true → 模型原生工具不含 codemode 但仍包含 mcp__srv__ping，mcpCallers 为 undefined，锁无 codemodeMcpOnly',
    async () => {
      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:srv']
      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          agentTools: [makeEchoTool()],
          mcp: { srv: [mcpDecl('ping', 'Ping remote server')] }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => false,
          mcpToolsOnly: () => true
        }
      })
      const session = await t.open(SID)
      t.kit.queue(answer('ok'))
      expect(await withTimeout(session.submitUser('hi'), TIMEOUT, 'submit')).toEqual({})

      const nativeNames = requestTools(t.kit, 0).map((tool) => tool.name)
      expect(nativeNames).not.toContain('codemode')
      expect(nativeNames).toContain('mcp__srv__ping')
      expect(t.toolHost.resolveCalls[0]!.mcpCallers).toBeUndefined()
      const lock = await storedLockOf(session)
      expect(lock?.codemodeMcpOnly).toBeUndefined()
      expect('codemodeMcpOnly' in (lock ?? {})).toBe(false)
    },
    TIMEOUT
  )

  it(
    'CM2-RT-04 省略 isEnabled 且 mcpToolsOnly: () => true → 等效双开',
    async () => {
      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:srv']
      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          agentTools: [makeEchoTool()],
          mcp: { srv: [mcpDecl('ping', 'Ping remote server')] }
        },
        codemode: {
          sandbox: makeSandbox(),
          mcpToolsOnly: () => true
        }
      })
      const session = await t.open(SID)
      t.kit.queue(
        callTool('codemode', { code: `return await tools.mcp__srv__ping({});` }, 'cm2-4'),
        answer('ok')
      )
      expect(await withTimeout(session.submitUser('hi'), TIMEOUT, 'submit')).toEqual({})

      const nativeNames = requestTools(t.kit, 0).map((tool) => tool.name)
      expect(nativeNames).toContain('codemode')
      expect(nativeNames).not.toContain('mcp__srv__ping')
      expect(t.toolHost.resolveCalls[0]!.mcpCallers).toEqual(['tools'])
      expect((await storedLockOf(session))?.codemodeMcpOnly).toBe(true)

      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      expect(toolResultText(results[0]!)).toContain('srv.ping')
    },
    TIMEOUT
  )

  it(
    'CM2-RT-05 同进程 Reopen 沿用锁记录，不受全局 mcpToolsOnly 翻转影响（true → false 与 false → true 双方向）',
    async () => {
      // 方向 1：true → false
      {
        let mcpOnly = true
        const config = defaultAgentConfig()
        config.toolOverlay = ['mcp:srv']
        const t = await makeHost({
          agentConfig: config,
          toolHost: {
            agentTools: [makeEchoTool()],
            mcp: { srv: [mcpDecl('ping', 'Ping server')] }
          },
          codemode: {
            sandbox: makeSandbox(),
            isEnabled: () => true,
            mcpToolsOnly: () => mcpOnly
          }
        })
        const s1 = await t.open('reopen-t2f')
        t.kit.queue(answer('first'))
        expect(await withTimeout(s1.submitUser('turn 1'), TIMEOUT, 't2f-1')).toEqual({})
        expect(requestTools(t.kit, 0).map((tool) => tool.name)).not.toContain('mcp__srv__ping')

        mcpOnly = false
        await withTimeout(t.host.close('reopen-t2f'), TIMEOUT, 'close t2f')
        const s2 = await t.open('reopen-t2f')
        t.kit.queue(
          callTool('codemode', { code: `return await tools.mcp__srv__ping({});` }, 'cm2-reopen'),
          answer('second')
        )
        expect(await withTimeout(s2.submitUser('turn 2'), TIMEOUT, 't2f-2')).toEqual({})

        expect(requestTools(t.kit, 1).map((tool) => tool.name)).not.toContain('mcp__srv__ping')
        expect((await storedLockOf(s2))?.codemodeMcpOnly).toBe(true)
        const results = await toolResultEntries(s2)
        expect(results).toHaveLength(1)
        expect(toolResultText(results[0]!)).toContain('srv.ping')
      }

      // 方向 2：false → true
      {
        let mcpOnly = false
        const config = defaultAgentConfig()
        config.toolOverlay = ['mcp:srv']
        const t = await makeHost({
          agentConfig: config,
          toolHost: {
            agentTools: [makeEchoTool()],
            mcp: { srv: [mcpDecl('ping', 'Ping server')] }
          },
          codemode: {
            sandbox: makeSandbox(),
            isEnabled: () => true,
            mcpToolsOnly: () => mcpOnly
          }
        })
        const s1 = await t.open('reopen-f2t')
        t.kit.queue(answer('first'))
        expect(await withTimeout(s1.submitUser('turn 1'), TIMEOUT, 'f2t-1')).toEqual({})
        expect(requestTools(t.kit, 0).map((tool) => tool.name)).toContain('mcp__srv__ping')

        mcpOnly = true
        await withTimeout(t.host.close('reopen-f2t'), TIMEOUT, 'close f2t')
        const s2 = await t.open('reopen-f2t')
        t.kit.queue(answer('second'))
        expect(await withTimeout(s2.submitUser('turn 2'), TIMEOUT, 'f2t-2')).toEqual({})

        expect(requestTools(t.kit, 1).map((tool) => tool.name)).toContain('mcp__srv__ping')
        expect((await storedLockOf(s2))?.codemodeMcpOnly).toBeUndefined()
      }
    },
    TIMEOUT
  )

  it(
    'CM2-RT-06 Reconfigure 新增 MCP 服务器沿用锁记录的 codemodeMcpOnly 口径（双方向）',
    async () => {
      // 方向 1：锁为 true，全局翻 false，新加 srv2 仍获 mcpCallers: ['tools']、隐藏出模型直调列表但沙箱可调
      {
        let mcpOnly = true
        const config = defaultAgentConfig()
        config.toolOverlay = ['mcp:srv1']
        const t = await makeHost({
          ephemeral: ['reconf-t2f'],
          agentConfig: config,
          toolHost: {
            agentTools: [makeEchoTool()],
            mcp: {
              srv1: [mcpDecl('one', 'One')],
              srv2: [mcpDecl('two', 'Two')]
            }
          },
          codemode: {
            sandbox: makeSandbox(),
            isEnabled: () => true,
            mcpToolsOnly: () => mcpOnly
          }
        })
        const session = await t.open('reconf-t2f')
        t.kit.queue(answer('init'))
        expect(await withTimeout(session.submitUser('init'), TIMEOUT, 'init')).toEqual({})

        mcpOnly = false
        config.toolOverlay = ['mcp:srv1', 'mcp:srv2']
        expect((await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconf')).applied).toBe(
          true
        )

        const reconfCall = t.toolHost.reconfigureCalls.at(-1)!
        expect(reconfCall.request.servers).toEqual(['srv2'])
        expect(reconfCall.request.mcpCallers).toEqual(['tools'])
        expect((await storedLockOf(session))?.codemodeMcpOnly).toBe(true)

        t.kit.queue(
          callTool('codemode', { code: `return await tools.mcp__srv2__two({});` }, 'cm2-srv2'),
          answer('done')
        )
        expect(await withTimeout(session.submitUser('call srv2'), TIMEOUT, 'run')).toEqual({})
        const nativeNames = requestTools(t.kit, 1).map((tool) => tool.name)
        expect(nativeNames).not.toContain('mcp__srv1__one')
        expect(nativeNames).not.toContain('mcp__srv2__two')
        const results = await toolResultEntries(session)
        expect(results).toHaveLength(1)
        expect(toolResultText(results[0]!)).toContain('srv2.two')
      }

      // 方向 2：锁为 false，全局翻 true，新加 srv2 仍获 mcpCallers: undefined、进模型直调列表
      {
        let mcpOnly = false
        const config = defaultAgentConfig()
        config.toolOverlay = ['mcp:srv1']
        const t = await makeHost({
          ephemeral: ['reconf-f2t'],
          agentConfig: config,
          toolHost: {
            agentTools: [makeEchoTool()],
            mcp: {
              srv1: [mcpDecl('one', 'One')],
              srv2: [mcpDecl('two', 'Two')]
            }
          },
          codemode: {
            sandbox: makeSandbox(),
            isEnabled: () => true,
            mcpToolsOnly: () => mcpOnly
          }
        })
        const session = await t.open('reconf-f2t')
        t.kit.queue(answer('init'))
        expect(await withTimeout(session.submitUser('init'), TIMEOUT, 'init')).toEqual({})

        mcpOnly = true
        config.toolOverlay = ['mcp:srv1', 'mcp:srv2']
        expect((await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconf')).applied).toBe(
          true
        )

        const reconfCall = t.toolHost.reconfigureCalls.at(-1)!
        expect(reconfCall.request.servers).toEqual(['srv2'])
        expect(reconfCall.request.mcpCallers).toBeUndefined()
        expect((await storedLockOf(session))?.codemodeMcpOnly).toBeUndefined()

        t.kit.queue(answer('done'))
        expect(await withTimeout(session.submitUser('check tools'), TIMEOUT, 'run')).toEqual({})
        const nativeNames = requestTools(t.kit, 1).map((tool) => tool.name)
        expect(nativeNames).toContain('mcp__srv1__one')
        expect(nativeNames).toContain('mcp__srv2__two')
      }
    },
    TIMEOUT
  )

  it(
    'CM2-RT-07 Reconfigure 移除 MCP 服务器不丢失 codemodeMcpOnly: true 标记',
    async () => {
      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:srv1', 'mcp:srv2']
      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          agentTools: [makeEchoTool()],
          mcp: {
            srv1: [mcpDecl('one', 'One')],
            srv2: [mcpDecl('two', 'Two')]
          }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          mcpToolsOnly: () => true
        }
      })
      const session = await t.open(SID)
      t.kit.queue(answer('init'))
      expect(await withTimeout(session.submitUser('init'), TIMEOUT, 'init')).toEqual({})
      expect((await storedLockOf(session))?.codemodeMcpOnly).toBe(true)

      // 移除 srv2
      config.toolOverlay = ['mcp:srv1']
      expect((await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconf')).applied).toBe(true)

      const lock = await storedLockOf(session)
      expect(lock?.codemodeMcpOnly).toBe(true)
      expect(Object.keys(lock?.mcp ?? {})).toEqual(['srv1'])

      t.kit.queue(answer('after'))
      expect(await withTimeout(session.submitUser('after'), TIMEOUT, 'after')).toEqual({})
      const nativeNames = requestTools(t.kit, 1).map((tool) => tool.name)
      expect(nativeNames).not.toContain('mcp__srv1__one')
      expect(nativeNames).not.toContain('mcp__srv2__two')
    },
    TIMEOUT
  )

  it(
    'CM2-RT-08 destroyAgent() 后重新发送按此刻开关重新决定（双方向翻转）',
    async () => {
      let mcpOnly = true
      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:srv']
      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          agentTools: [makeEchoTool()],
          mcp: { srv: [mcpDecl('ping', 'Ping server')] }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          mcpToolsOnly: () => mcpOnly
        }
      })
      const session = await t.open(SID)

      // 初始为 true → 隐藏
      t.kit.queue(answer('t1'))
      expect(await withTimeout(session.submitUser('turn 1'), TIMEOUT, 't1')).toEqual({})
      expect(requestTools(t.kit, 0).map((tool) => tool.name)).not.toContain('mcp__srv__ping')
      expect((await storedLockOf(session))?.codemodeMcpOnly).toBe(true)

      // 翻为 false 并销毁重建 → 暴露给模型直调
      mcpOnly = false
      await withTimeout(session.destroyAgent(), TIMEOUT, 'destroy-1')
      t.kit.queue(answer('t2'))
      expect(await withTimeout(session.submitUser('turn 2'), TIMEOUT, 't2')).toEqual({})
      expect(requestTools(t.kit, 1).map((tool) => tool.name)).toContain('mcp__srv__ping')
      expect((await storedLockOf(session))?.codemodeMcpOnly).toBeUndefined()

      // 翻回 true 并销毁重建 → 重新隐藏
      mcpOnly = true
      await withTimeout(session.destroyAgent(), TIMEOUT, 'destroy-2')
      t.kit.queue(answer('t3'))
      expect(await withTimeout(session.submitUser('turn 3'), TIMEOUT, 't3')).toEqual({})
      expect(requestTools(t.kit, 2).map((tool) => tool.name)).not.toContain('mcp__srv__ping')
      expect((await storedLockOf(session))?.codemodeMcpOnly).toBe(true)
    },
    TIMEOUT
  )
})

describe('Codemode · 结构化输出（SO-08..09）', () => {
  it(
    'SO-08 带 structuredOutputSchema 的工具在沙箱内直接 resolve 为 JS 对象，普通 echo 仍为字符串，describeTool 仍返回对象返回类型签名',
    async () => {
      const listFiles = defineTool({
        name: 'list_files',
        description: 'List project files',
        parameters: obj({ dir: str({ description: 'Directory' }) }),
        structuredOutputSchema: obj({
          files: arr(str()),
          truncated: bool()
        }),
        execute: async () => ({
          output: [{ type: 'text', text: 'a.ts\nb.ts' }],
          structuredOutput: { files: ['a.ts', 'b.ts'], truncated: false }
        })
      })

      const t = await makeHost({
        ephemeral: [SID],
        tools: [listFiles, makeEchoTool()],
        codemode: { sandbox: makeSandbox() }
      })
      const session = await t.open(SID)

      const code = `
        const sig = await describeTool('list_files');
        const listed = await tools.list_files({ dir: '.' });
        const echoed = await tools.echo({ text: 'hello' });
        return {
          sig,
          listedType: typeof listed,
          isArray: Array.isArray(listed.files),
          files: listed.files,
          truncated: listed.truncated,
          echoType: typeof echoed,
          echoed
        };
      `
      t.kit.queue(callTool('codemode', { code }, 'cm-so-08'), answer('done'))

      expect(await withTimeout(session.submitUser('structured test'), TIMEOUT, 'submit')).toEqual(
        {}
      )

      // 精简段落不再在首轮 systemPrompt 重复展开顶层内置工具
      const sysPrompt = t.kit.requests[0]!.systemPrompt
      expect(sysPrompt).toContain('<codemode>')
      expect(sysPrompt).not.toContain('### `list_files`')

      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      const text = toolResultText(results[0]!)
      // describeTool 返回完整 TypeScript 对象返回类型签名（含 files / truncated）
      expect(text).toMatch(/files\s*:\s*(?:Array<string>|string\[\])/)
      expect(text).toMatch(/truncated\s*:\s*boolean/)
      expect(text).toContain('"listedType":"object"')
      expect(text).toContain('"isArray":true')
      expect(text).toContain('"files":["a.ts","b.ts"]')
      expect(text).toContain('"truncated":false')
      expect(text).toContain('"echoType":"string"')
      expect(text).toContain('"echoed":"echo:hello"')
    },
    TIMEOUT
  )

  it(
    'SO-09 带 structuredOutputSchema 的工具返回 isError: true（无 structuredOutput）时，沙箱内 reject 且可被 try/catch 捕获，details.calls 记为 status: "error"',
    async () => {
      const brokenList = defineTool({
        name: 'broken_list',
        description: 'List files that always fails',
        parameters: obj({ dir: str({ description: 'Directory' }) }),
        structuredOutputSchema: obj({
          files: arr(str()),
          truncated: bool()
        }),
        execute: async () => ({
          isError: true,
          output: [{ type: 'text', text: 'Path not found: /missing' }]
        })
      })

      const t = await makeHost({
        ephemeral: [SID],
        tools: [brokenList],
        codemode: { sandbox: makeSandbox() }
      })
      const session = await t.open(SID)

      const code = `
        try {
          await tools.broken_list({ dir: '/missing' });
          return { caught: false };
        } catch (err) {
          return { caught: true, message: String(err) };
        }
      `
      t.kit.queue(callTool('codemode', { code }, 'cm-so-09'), answer('done'))

      expect(await withTimeout(session.submitUser('structured err'), TIMEOUT, 'submit')).toEqual({})

      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      const text = toolResultText(results[0]!)
      expect(text).toContain('"caught":true')
      expect(text).toContain('Path not found: /missing')

      const calls = toolResultDetails(results[0]!)?.calls ?? []
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({
        name: 'broken_list',
        status: 'error'
      })
    },
    TIMEOUT
  )
})

describe('Codemode · 按 MCP 服务器划分 Extension.namespace（CM-NS-01..03）', () => {
  it(
    'CM-NS-01 启用 codemode 时每台 MCP 服务器注册独立 namespace 扩展；systemPrompt 仅列命名空间概览、不展开冗长工具声明',
    async () => {
      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:browser', 'mcp:ssh']
      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          mcp: {
            // 模拟 browser：大量极短描述工具
            browser: Array.from({ length: 12 }, (_, i) =>
              mcpDecl(`b${i}`, `Short browser op ${i}`)
            ),
            // 模拟 ssh：少量工具，其中 exec 描述很长
            ssh: [
              mcpDecl('list_hosts', 'List hosts'),
              mcpDecl(
                'exec',
                'Run a shell command on a remote machine. ' + 'Detailed documentation. '.repeat(25)
              )
            ]
          }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true
        }
      })
      const session = await t.open(SID)

      t.kit.queue(answer('ok'))
      expect(await withTimeout(session.submitUser('check prompt'), TIMEOUT, 'submit')).toEqual({})

      const lock = await storedLockOf(session)
      expect(lock?.extensions.some((name) => name.includes('.browser'))).toBe(true)
      expect(lock?.extensions.some((name) => name.includes('.ssh'))).toBe(true)

      const sys = t.kit.requests[0]?.systemPrompt ?? ''
      expect(sys).toContain('## browser')
      expect(sys).toContain('## ssh')
      expect(sys).not.toContain('### `mcp__ssh__exec`')
      expect(sys).not.toContain('### `mcp__browser__b0`')
    },
    TIMEOUT
  )

  it(
    'CM-NS-02 沙箱内 describeNamespace 与 searchTools({ namespace }) 可按 MCP 服务器名检索工具',
    async () => {
      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:ssh', 'mcp:db']
      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          mcp: {
            ssh: [mcpDecl('exec', 'Run remote command')],
            db: [mcpDecl('query', 'Run SQL query')]
          }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true
        }
      })
      const session = await t.open(SID)

      const code = `
        const ns = await describeNamespace('ssh');
        const found = await searchTools('Run', { namespace: 'db' });
        return { nsTools: ns?.tools, foundNames: found.map((x) => x.name) };
      `
      t.kit.queue(callTool('codemode', { code }, 'cm-ns-02'), answer('done'))
      expect(await withTimeout(session.submitUser('discover'), TIMEOUT, 'submit')).toEqual({})

      const results = await toolResultEntries(session)
      const text = toolResultText(results[0]!)
      expect(text).toContain('mcp__ssh__exec')
      expect(text).toContain('mcp__db__query')
    },
    TIMEOUT
  )

  it(
    'CM-NS-03 Reconfigure 增删 MCP 服务器时同步更新锁里的 shuvix.mcp.<cid>.<server> 扩展',
    async () => {
      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:srv1']
      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          mcp: {
            srv1: [mcpDecl('one', 'One')],
            srv2: [mcpDecl('two', 'Two')]
          }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true
        }
      })
      const session = await t.open(SID)

      t.kit.queue(answer('t1'))
      expect(await withTimeout(session.submitUser('turn 1'), TIMEOUT, 't1')).toEqual({})
      const lock1 = await storedLockOf(session)
      expect(lock1?.extensions.some((name) => name.endsWith('.srv1'))).toBe(true)
      expect(lock1?.extensions.some((name) => name.endsWith('.srv2'))).toBe(false)

      // 增接 srv2、移除 srv1
      config.toolOverlay = ['mcp:srv2']
      const reconfig = await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconfig')
      expect(reconfig.applied).toBe(true)
      const lock2 = await storedLockOf(session)
      expect(lock2?.extensions.some((name) => name.endsWith('.srv1'))).toBe(false)
      expect(lock2?.extensions.some((name) => name.endsWith('.srv2'))).toBe(true)

      t.kit.queue(answer('t2'))
      expect(await withTimeout(session.submitUser('turn 2'), TIMEOUT, 't2')).toEqual({})
      const sys2 = t.kit.requests[1]?.systemPrompt ?? ''
      expect(sys2).not.toContain('## srv1')
      expect(sys2).toContain('## srv2')
    },
    TIMEOUT
  )
})

describe('Codemode · AgentLock 透传 codemodeActive 给 ToolHost（CM-07）', () => {
  it(
    'CM-07 isEnabled() === true 时 create / preview / reconfigure 均向 ToolHost 透传 codemodeActive: true',
    async () => {
      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:srv1']
      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          agentTools: [makeEchoTool()],
          mcp: {
            srv1: [mcpDecl('one', 'One')],
            srv2: [mcpDecl('two', 'Two')]
          }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          mcpToolsOnly: () => false
        }
      })
      const session = await t.open(SID)

      // 1) create（首轮 submitUser 触发 resolveAgentTools）
      t.kit.queue(answer('init'))
      expect(await withTimeout(session.submitUser('init'), TIMEOUT, 'init')).toEqual({})
      expect(t.toolHost.resolveCalls).toHaveLength(1)
      expect(t.toolHost.resolveCalls[0]?.codemodeActive).toBe(true)
      expect(t.toolHost.resolveCalls[0]?.mcpCallers).toBeUndefined()

      // 2) preview（新增 srv2 → reconfigureAgentTools connect: false）
      const nextConfig = { ...config, toolOverlay: ['mcp:srv1', 'mcp:srv2'] }
      await withTimeout(session.previewAgentChange(nextConfig), TIMEOUT, 'preview')
      expect(t.toolHost.reconfigureCalls).toHaveLength(1)
      expect(t.toolHost.reconfigureCalls[0]?.connect).toBe(false)
      expect(t.toolHost.reconfigureCalls[0]?.request.codemodeActive).toBe(true)
      expect(t.toolHost.reconfigureCalls[0]?.request.mcpCallers).toBeUndefined()

      // 3) reconfigure（新增 srv2 → reconfigureAgentTools connect: true）
      config.toolOverlay = ['mcp:srv1', 'mcp:srv2']
      const reconfig = await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconfig')
      expect(reconfig.applied).toBe(true)
      expect(t.toolHost.reconfigureCalls).toHaveLength(2)
      expect(t.toolHost.reconfigureCalls[1]?.connect).toBe(true)
      expect(t.toolHost.reconfigureCalls[1]?.request.codemodeActive).toBe(true)
      expect(t.toolHost.reconfigureCalls[1]?.request.mcpCallers).toBeUndefined()
    },
    TIMEOUT
  )

  it(
    'CM-07 isEnabled() === false 时 create / preview / reconfigure 不传 codemodeActive，即使 mcpToolsOnly() === true 也不传 mcpCallers',
    async () => {
      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:srv1']
      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          agentTools: [makeEchoTool()],
          mcp: {
            srv1: [mcpDecl('one', 'One')],
            srv2: [mcpDecl('two', 'Two')]
          }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => false,
          mcpToolsOnly: () => true
        }
      })
      const session = await t.open(SID)

      // 1) create
      t.kit.queue(answer('init'))
      expect(await withTimeout(session.submitUser('init'), TIMEOUT, 'init')).toEqual({})
      expect(t.toolHost.resolveCalls).toHaveLength(1)
      expect(t.toolHost.resolveCalls[0]?.codemodeActive).toBeUndefined()
      expect(t.toolHost.resolveCalls[0]?.mcpCallers).toBeUndefined()

      // 2) preview
      const nextConfig = { ...config, toolOverlay: ['mcp:srv1', 'mcp:srv2'] }
      await withTimeout(session.previewAgentChange(nextConfig), TIMEOUT, 'preview')
      expect(t.toolHost.reconfigureCalls).toHaveLength(1)
      expect(t.toolHost.reconfigureCalls[0]?.connect).toBe(false)
      expect(t.toolHost.reconfigureCalls[0]?.request.codemodeActive).toBeUndefined()
      expect(t.toolHost.reconfigureCalls[0]?.request.mcpCallers).toBeUndefined()

      // 3) reconfigure
      config.toolOverlay = ['mcp:srv1', 'mcp:srv2']
      const reconfig = await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconfig')
      expect(reconfig.applied).toBe(true)
      expect(t.toolHost.reconfigureCalls).toHaveLength(2)
      expect(t.toolHost.reconfigureCalls[1]?.connect).toBe(true)
      expect(t.toolHost.reconfigureCalls[1]?.request.codemodeActive).toBeUndefined()
      expect(t.toolHost.reconfigureCalls[1]?.request.mcpCallers).toBeUndefined()
    },
    TIMEOUT
  )
})

describe('Codemode · 精简段落与命名空间描述集成（CC-10..CC-11）', () => {
  it(
    'CC-10 未归属 namespace 的 callers: ["tools"] 工具：模型顶层不可见、<codemode> 段落列出该工具名，且沙箱内 describeTool 与 tools.<name> 均可调用',
    async () => {
      const hiddenTool = defineTool({
        name: 'secret_echo',
        description: 'Hidden codemode-only echo',
        parameters: obj({ text: str({ description: 'Text to echo' }) }),
        callers: ['tools'],
        execute: async (args) => ({
          output: [{ type: 'text', text: `secret:${(args as { text: string }).text}` }]
        })
      })

      const t = await makeHost({
        ephemeral: [SID],
        tools: [makeEchoTool(), hiddenTool],
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true
        }
      })
      const session = await t.open(SID)

      const code = `
        const info = await describeTool('secret_echo');
        const out = await tools.secret_echo({ text: 'hello' });
        return { info, out };
      `
      t.kit.queue(callTool('codemode', { code }, 'cc-10'), answer('done'))
      expect(await withTimeout(session.submitUser('call hidden tool'), TIMEOUT, 'submit')).toEqual(
        {}
      )

      const req0 = t.kit.requests[0]!
      const topLevelNames = req0.tools.map((tool) => tool.name)
      expect(topLevelNames).toContain('codemode')
      expect(topLevelNames).toContain('echo')
      expect(topLevelNames).not.toContain('secret_echo')

      const codemodeBlock = req0.systemPrompt.match(/<codemode>[\s\S]*?<\/codemode>/)?.[0] ?? ''
      expect(codemodeBlock).toContain('Additional codemode-only tools')
      expect(codemodeBlock).toContain('`secret_echo`')
      expect(codemodeBlock).not.toContain('`echo`')

      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      const text = toolResultText(results[0]!)
      expect(text).toContain('secret_echo')
      expect(text).toContain('Hidden codemode-only echo')
      expect(text).toContain('secret:hello')
    },
    TIMEOUT
  )

  it(
    'CC-11 MCP 命名空间描述在创建 → reconfigure → 同进程 reopen 间保持逐字一致（含无描述服务器默认回退）',
    async () => {
      const sid = 'cc-11-reopen'
      const descriptions: Readonly<Record<string, string>> = {
        srv1: 'Server 1 custom namespace description.',
        srv2: 'Server 2 custom namespace description.'
      }
      const withDescriptions = <T extends { server: string }>(
        entries: readonly T[] | undefined
      ): Array<T & { description?: string }> | undefined =>
        entries?.map((entry) => {
          const description = descriptions[entry.server]
          return description === undefined ? entry : { ...entry, description }
        })

      const config = defaultAgentConfig()
      config.toolOverlay = ['mcp:srv1', 'mcp:srv3']

      const t = await makeHost({
        agentConfig: config,
        makeToolHost: (): ToolHost => {
          const base = makeTestToolHost(
            {
              mcp: {
                srv1: [mcpDecl('one', 'One')],
                srv2: [mcpDecl('two', 'Two')],
                srv3: [mcpDecl('three', 'Three')]
              }
            },
            () => {}
          )
          return {
            buildBuiltinTools: (req) => base.buildBuiltinTools(req),
            resolveAgentTools: async (req, ctx) => {
              const resolved = await base.resolveAgentTools(req, ctx)
              return { ...resolved, mcp: withDescriptions(resolved.mcp) }
            },
            reconfigureAgentTools: async (req, ctx) => {
              const reconfigured = await base.reconfigureAgentTools!(req, ctx)
              return { ...reconfigured, mcp: withDescriptions(reconfigured.mcp) ?? [] }
            },
            rebuildAgentTools: async (record, ctx) => {
              const rebuilt = await base.rebuildAgentTools(record, ctx)
              return { ...rebuilt, mcp: withDescriptions(rebuilt.mcp) }
            }
          }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true
        }
      })

      const expectedSrv1 = '## srv1\nServer 1 custom namespace description.'
      const expectedSrv2 = '## srv2\nServer 2 custom namespace description.'
      const expectedSrv3 = '## srv3\nTools provided by the "srv3" MCP server.'

      // 1) 首次创建（srv1 + srv3）
      const session = await t.open(sid)
      t.kit.queue(answer('t1'))
      expect(await withTimeout(session.submitUser('turn 1'), TIMEOUT, 't1')).toEqual({})
      const sys1 = t.kit.requests[0]?.systemPrompt ?? ''
      expect(sys1).toContain(expectedSrv1)
      expect(sys1).toContain(expectedSrv3)
      expect(sys1).not.toContain('## srv2')

      // 2) reconfigure（保留 srv1、srv3，新增 srv2）
      config.toolOverlay = ['mcp:srv1', 'mcp:srv2', 'mcp:srv3']
      const reconfig = await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconfig')
      expect(reconfig.applied).toBe(true)

      t.kit.queue(answer('t2'))
      expect(await withTimeout(session.submitUser('turn 2'), TIMEOUT, 't2')).toEqual({})
      const sys2 = t.kit.requests[1]?.systemPrompt ?? ''
      expect(sys2).toContain(expectedSrv1)
      expect(sys2).toContain(expectedSrv2)
      expect(sys2).toContain(expectedSrv3)

      // 3) 同进程 close + reopen 从锁重建
      await withTimeout(t.host.close(sid), TIMEOUT, 'close')
      const reopened = await t.open(sid)

      t.kit.queue(answer('t3'))
      expect(await withTimeout(reopened.submitUser('turn 3'), TIMEOUT, 't3')).toEqual({})
      const sys3 = t.kit.requests[2]?.systemPrompt ?? ''
      expect(sys3).toContain(expectedSrv1)
      expect(sys3).toContain(expectedSrv2)
      expect(sys3).toContain(expectedSrv3)
    },
    TIMEOUT
  )
})

describe('Codemode · defaultMcpServers 自动挂载与生命周期（CM-DM-01..13）', () => {
  const DEFAULT_SERVERS = ['browser', 'ssh', 'database'] as const
  const BUILTIN_SET = new Set<string>(DEFAULT_SERVERS)

  const builtinMcpDecls = (): NonNullable<TestToolHostOptions['mcp']> => ({
    browser: [mcpDecl('open', 'Open URL in built-in browser')],
    ssh: [mcpDecl('exec', 'Execute command on SSH host')],
    database: [mcpDecl('query', 'Query configured SQL database')]
  })

  /**
   * 模拟桌面端 callers 分流语义：
   *  - codemode 启用（resolve/reconfigure 收到 codemodeActive: true，或 root 锁含 codemode 扩展）时，
   *    browser / ssh / database 收拢为 callers: ['tools']，其余按 mcpCallers / codemodeMcpOnly。
   */
  function makeDesktopLikeToolHost(
    options: TestToolHostOptions,
    onBuild?: (base: TestToolHost) => void
  ): { toolHost: ToolHost; base: TestToolHost } {
    const base = makeTestToolHost(options, () => {})
    onBuild?.(base)
    const applyCallers = <T extends { server: string; tools: readonly ToolRegistration[] }>(
      entries: readonly T[] | undefined,
      codemodeActive: boolean,
      mcpCallers?: ToolRegistration['callers']
    ): T[] | undefined =>
      entries?.map((entry) => {
        const callers =
          mcpCallers ?? (codemodeActive && BUILTIN_SET.has(entry.server) ? ['tools'] : undefined)
        if (callers === undefined) return entry
        return {
          ...entry,
          tools: entry.tools.map((tool) => ({ ...tool, callers }))
        }
      })

    const toolHost: ToolHost = {
      buildBuiltinTools: (req) => base.buildBuiltinTools(req),
      resolveAgentTools: async (req, ctx) => {
        const resolved = await base.resolveAgentTools(req, ctx)
        return {
          ...resolved,
          mcp: applyCallers(resolved.mcp, req.codemodeActive === true, req.mcpCallers)
        }
      },
      reconfigureAgentTools: async (req, ctx) => {
        const reconfigured = await base.reconfigureAgentTools!(req, ctx)
        return {
          ...reconfigured,
          mcp: applyCallers(reconfigured.mcp, req.codemodeActive === true, req.mcpCallers) ?? []
        }
      },
      rebuildAgentTools: async (record, ctx) => {
        const rebuilt = await base.rebuildAgentTools(record, ctx)
        const active = record.kind === 'root' && record.extensions.includes('codemode')
        const callers: ToolRegistration['callers'] | undefined = record.codemodeMcpOnly
          ? ['tools']
          : undefined
        return {
          ...rebuilt,
          mcp: applyCallers(rebuilt.mcp, active, callers)
        }
      }
    }
    return { toolHost, base }
  }

  it(
    'CM-DM-01 开启 codemode 自动挂载 defaultMcpServers 并收拢进沙箱：names 含三台内置 MCP、顶层不暴露、codemode 段落列出命名空间且沙箱可发现调用',
    async () => {
      const config = defaultAgentConfig()
      config.profile = testProfile({ name: 'work', tools: ['read'] })
      config.toolOverlay = []

      let desktopBase!: TestToolHost
      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        makeToolHost: () => {
          const built = makeDesktopLikeToolHost({
            scenario: 'w',
            mcp: builtinMcpDecls()
          })
          desktopBase = built.base
          return built.toolHost
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          mcpToolsOnly: () => false,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })
      const session = await t.open(SID)

      const code = `
        const found = await searchTools('Open URL');
        const ns = await describeNamespace('browser');
        const res = await tools.mcp__browser__open({ url: 'https://example.com' });
        return { foundNames: found.map((x) => x.name), nsTools: ns?.tools, res };
      `
      t.kit.queue(callTool('codemode', { code }, 'cm-dm-01'), answer('done'))
      expect(await withTimeout(session.submitUser('open page'), TIMEOUT, 'submit')).toEqual({})

      // 1) resolveAgentTools 收到 defaultMcpServers 与 codemodeActive: true
      expect(desktopBase.resolveCalls).toHaveLength(1)
      const resolveReq = desktopBase.resolveCalls[0]!
      expect(resolveReq.codemodeActive).toBe(true)
      expect(resolveReq.names).toContain('mcp:browser')
      expect(resolveReq.names).toContain('mcp:ssh')
      expect(resolveReq.names).toContain('mcp:database')

      // 2) 顶层 req.tools 不含三台内置 MCP 工具；<codemode> 段落列出三个命名空间
      const req0 = t.kit.requests[0]!
      const topLevel = req0.tools.map((tool) => tool.name)
      expect(topLevel).toContain('codemode')
      expect(topLevel).toContain('read')
      expect(topLevel.some((name) => name.startsWith('mcp__browser__'))).toBe(false)
      expect(topLevel.some((name) => name.startsWith('mcp__ssh__'))).toBe(false)
      expect(topLevel.some((name) => name.startsWith('mcp__database__'))).toBe(false)

      const codemodeBlock = req0.systemPrompt.match(/<codemode>[\s\S]*?<\/codemode>/)?.[0] ?? ''
      expect(codemodeBlock).toContain('## browser')
      expect(codemodeBlock).toContain('## ssh')
      expect(codemodeBlock).toContain('## database')

      // 3) 锁记录包含三台内置 MCP 及各自命名空间扩展
      const lock = await storedLockOf(session)
      expect(Object.keys(lock?.mcp ?? {})).toEqual(['browser', 'ssh', 'database'])
      expect(lock?.extensions).toContain(`shuvix.mcp.${lock!.conversationId}.browser`)
      expect(lock?.extensions).toContain(`shuvix.mcp.${lock!.conversationId}.ssh`)
      expect(lock?.extensions).toContain(`shuvix.mcp.${lock!.conversationId}.database`)

      // 4) 沙箱内 searchTools / describeNamespace / tools.mcp__browser__open 均可发现并执行成功
      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      const text = toolResultText(results[0]!)
      expect(text).toContain('mcp__browser__open')
      expect(text).toContain('browser.open:')
      expect(toolResultDetails(results[0]!)?.calls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'mcp__browser__open', status: 'ok' })
        ])
      )
    },
    TIMEOUT
  )

  it(
    'CM-DM-02 mcpToolsOnly: false 下自动挂载内置 MCP 与第三方 MCP 分流共存：内置收拢仅沙箱、第三方保持顶层直调且沙箱可调',
    async () => {
      const config = defaultAgentConfig()
      config.profile = testProfile({ name: 'work', tools: ['read'] })
      config.toolOverlay = ['mcp:github']

      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        makeToolHost: () =>
          makeDesktopLikeToolHost({
            scenario: 'w',
            mcp: {
              ...builtinMcpDecls(),
              github: [mcpDecl('list_issues', 'List GitHub issues')]
            }
          }).toolHost,
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          mcpToolsOnly: () => false,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })
      const session = await t.open(SID)

      const code = `
        const ns = await describeNamespace('browser');
        const b = await tools.mcp__browser__open({});
        const g = await tools.mcp__github__list_issues({});
        return { nsTools: ns?.tools, b, g };
      `
      t.kit.queue(callTool('codemode', { code }, 'cm-dm-02'), answer('done'))
      expect(await withTimeout(session.submitUser('mix mcp'), TIMEOUT, 'submit')).toEqual({})

      const topLevel = t.kit.requests[0]!.tools.map((tool) => tool.name)
      expect(topLevel).toContain('mcp__github__list_issues')
      expect(topLevel.some((name) => name.startsWith('mcp__browser__'))).toBe(false)
      expect(topLevel.some((name) => name.startsWith('mcp__ssh__'))).toBe(false)
      expect(topLevel.some((name) => name.startsWith('mcp__database__'))).toBe(false)

      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      const text = toolResultText(results[0]!)
      expect(text).toContain('mcp__browser__open')
      expect(text).toContain('browser.open:')
      expect(text).toContain('github.list_issues:')
    },
    TIMEOUT
  )

  it(
    'CM-DM-03 部分内置 MCP 在设置中停用时静默跳过：browser/database 正常挂载、ssh 不在 lock 中、无 error 广播',
    async () => {
      const config = defaultAgentConfig()
      config.profile = testProfile({ name: 'work', tools: ['read'] })
      config.toolOverlay = []

      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          scenario: 'w',
          // 仅启用 browser 和 database；ssh 未启用（不在 servers 中 → 静默跳过）
          mcp: {
            browser: [mcpDecl('open', 'Open URL')],
            database: [mcpDecl('query', 'Query DB')]
          }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          mcpToolsOnly: () => false,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })
      const session = await t.open(SID)

      t.kit.queue(answer('ok'))
      expect(await withTimeout(session.submitUser('hi'), TIMEOUT, 'submit')).toEqual({})

      const lock = await storedLockOf(session)
      expect(Object.keys(lock?.mcp ?? {})).toEqual(['browser', 'database'])
      expect(lock?.extensions).toContain(`shuvix.mcp.${lock!.conversationId}.browser`)
      expect(lock?.extensions).toContain(`shuvix.mcp.${lock!.conversationId}.database`)
      expect(lock?.extensions.some((name) => name.endsWith('.ssh'))).toBe(false)
      expect(t.broadcastsOf('error')).toEqual([])
    },
    TIMEOUT
  )

  it(
    'CM-DM-05 关闭 codemode 时不自动挂载 defaultMcpServers；自定义档案显式声明 mcp:browser 时仅连 browser 且顶层直调',
    async () => {
      // (1) 档案未声明 mcp:* → 不自动挂载 defaultMcpServers
      const configPlain = defaultAgentConfig()
      configPlain.profile = testProfile({ name: 'work', tools: ['read'] })
      configPlain.toolOverlay = []

      const tPlain = await makeHost({
        ephemeral: ['cm-dm-05-a'],
        agentConfig: configPlain,
        toolHost: {
          scenario: 'w',
          mcp: builtinMcpDecls()
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => false,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })
      const sPlain = await tPlain.open('cm-dm-05-a')
      tPlain.kit.queue(answer('plain ok'))
      expect(await withTimeout(sPlain.submitUser('hi'), TIMEOUT, 'plain')).toEqual({})

      expect(tPlain.toolHost.resolveCalls).toHaveLength(1)
      expect(tPlain.toolHost.resolveCalls[0]!.codemodeActive).toBeUndefined()
      expect(tPlain.toolHost.resolveCalls[0]!.names).not.toContain('mcp:browser')
      expect(tPlain.toolHost.resolveCalls[0]!.names).not.toContain('mcp:ssh')
      expect(tPlain.toolHost.resolveCalls[0]!.names).not.toContain('mcp:database')
      expect(Object.keys((await storedLockOf(sPlain))?.mcp ?? {})).toEqual([])

      // (2) 自定义档案显式声明 mcp:browser → 仅连接 browser，直调进顶层 req.tools
      const configExplicit = defaultAgentConfig()
      configExplicit.profile = testProfile({ name: 'custom', tools: ['read', 'mcp:browser'] })
      configExplicit.toolOverlay = []

      const tExplicit = await makeHost({
        ephemeral: ['cm-dm-05-b'],
        agentConfig: configExplicit,
        toolHost: {
          scenario: 'w',
          mcp: builtinMcpDecls()
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => false,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })
      const sExplicit = await tExplicit.open('cm-dm-05-b')
      tExplicit.kit.queue(answer('explicit ok'))
      expect(await withTimeout(sExplicit.submitUser('hi'), TIMEOUT, 'explicit')).toEqual({})

      expect(tExplicit.toolHost.resolveCalls).toHaveLength(1)
      expect(tExplicit.toolHost.resolveCalls[0]!.codemodeActive).toBeUndefined()
      expect(tExplicit.toolHost.resolveCalls[0]!.names).toContain('mcp:browser')
      expect(tExplicit.toolHost.resolveCalls[0]!.names).not.toContain('mcp:ssh')
      expect(tExplicit.toolHost.resolveCalls[0]!.names).not.toContain('mcp:database')
      expect(Object.keys((await storedLockOf(sExplicit))?.mcp ?? {})).toEqual(['browser'])
      expect(tExplicit.kit.requests[0]!.tools.map((tool) => tool.name)).toContain(
        'mcp__browser__open'
      )
      expect(tExplicit.kit.requests[0]!.tools.map((tool) => tool.name)).not.toContain('codemode')
    },
    TIMEOUT
  )

  it(
    'CM-DM-07 派生 agent（spawned）不自动挂载 defaultMcpServers，且 codemodeActive 为 undefined',
    async () => {
      const config = defaultAgentConfig()
      config.profile = testProfile({ name: 'work', tools: ['read'] })
      config.toolOverlay = []

      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          scenario: 'w',
          mcp: builtinMcpDecls()
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })
      const session = await t.open(SID)

      // 先让根会话落锁
      t.kit.queue(answer('root ok'))
      expect(await withTimeout(session.submitUser('init root'), TIMEOUT, 'root')).toEqual({})

      // 派生一个未声明 mcp:* 的子 agent
      t.kit.queue(answer('child ok'))
      const outcome = await withTimeout(
        session.agents.spawn(
          {
            owner: { anchor: true },
            profile: testProfile({ name: 'explore', tools: ['read'] }),
            prompt: 'inspect repo',
            description: 'inspect'
          },
          BG
        ),
        TIMEOUT,
        'spawn'
      )
      expect(outcome.error).toBeUndefined()

      const spawnedReq = t.toolHost.resolveCalls.find(
        (call): call is AgentToolsRequest => call.kind === 'spawned'
      )
      expect(spawnedReq).toBeDefined()
      expect(spawnedReq!.kind).toBe('spawned')
      expect(spawnedReq!.codemodeActive).toBeUndefined()
      expect(spawnedReq!.names).not.toContain('mcp:browser')
      expect(spawnedReq!.names).not.toContain('mcp:ssh')
      expect(spawnedReq!.names).not.toContain('mcp:database')
    },
    TIMEOUT
  )

  it(
    'CM-DM-08 兼容自定义 md 手动声明 mcp:ssh / mcp:browser：保序去重（ssh → browser → database）、每台只连一次、锁与提示词无重复',
    async () => {
      const config = defaultAgentConfig()
      config.profile = testProfile({ name: 'custom', tools: ['read', 'mcp:ssh', 'mcp:browser'] })
      config.toolOverlay = []

      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          scenario: 'w',
          mcp: builtinMcpDecls()
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })
      const session = await t.open(SID)

      t.kit.queue(answer('ok'))
      expect(await withTimeout(session.submitUser('check dedup'), TIMEOUT, 'submit')).toEqual({})

      // 1) resolveAgentTools 收到的 mcp:* 各仅一次且保留顺序：ssh → browser → database
      const mcpNames = t.toolHost.resolveCalls[0]!.names.filter((n) => n.startsWith('mcp:'))
      expect(mcpNames).toEqual(['mcp:ssh', 'mcp:browser', 'mcp:database'])

      // 2) 每台服务器只连一次
      expect(t.toolHost.mcp('ssh').connects).toBe(1)
      expect(t.toolHost.mcp('browser').connects).toBe(1)
      expect(t.toolHost.mcp('database').connects).toBe(1)

      // 3) lock.toolNames / lock.extensions / <codemode> 均无重复
      const lock = (await storedLockOf(session))!
      expect(new Set(lock.toolNames).size).toBe(lock.toolNames.length)
      expect(new Set(lock.extensions).size).toBe(lock.extensions.length)
      expect(Object.keys(lock.mcp)).toEqual(['ssh', 'browser', 'database'])

      const codemodeBlock =
        t.kit.requests[0]!.systemPrompt.match(/<codemode>[\s\S]*?<\/codemode>/)?.[0] ?? ''
      expect(codemodeBlock.match(/## ssh\b/g)).toHaveLength(1)
      expect(codemodeBlock.match(/## browser\b/g)).toHaveLength(1)
      expect(codemodeBlock.match(/## database\b/g)).toHaveLength(1)
    },
    TIMEOUT
  )

  it(
    'CM-DM-09 中途重配（切模型 / 增删第三方 MCP）不误移除自动挂载的内置 MCP，下一轮提示词与沙箱调用正常',
    async () => {
      const config = defaultAgentConfig()
      config.profile = testProfile({ name: 'work', tools: ['read'] })
      config.toolOverlay = []

      const t = await makeHost({
        ephemeral: [SID],
        makeKit: () => fauxKit({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] }),
        agentConfig: config,
        toolHost: {
          scenario: 'w',
          mcp: {
            ...builtinMcpDecls(),
            srv1: [mcpDecl('one', 'One')]
          }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })
      const session = await t.open(SID)

      t.kit.queue(answer('t1'))
      expect(await withTimeout(session.submitUser('turn 1'), TIMEOUT, 't1')).toEqual({})

      const assertDefaultsIntact = (lock: LockRecord | undefined): void => {
        expect(lock).toBeDefined()
        for (const s of DEFAULT_SERVERS) {
          expect(lock!.mcp[s]).toBeDefined()
          expect(lock!.extensions).toContain(`shuvix.mcp.${lock!.conversationId}.${s}`)
        }
        expect(lock!.toolNames).toContain('mcp__browser__open')
        expect(lock!.toolNames).toContain('mcp__ssh__exec')
        expect(lock!.toolNames).toContain('mcp__database__query')
      }

      assertDefaultsIntact(await storedLockOf(session))

      // 1) 切模型
      config.model = { provider: 'faux', modelId: 'faux-2' }
      const r1 = await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconfig model')
      expect(r1.applied).toBe(true)
      assertDefaultsIntact(await storedLockOf(session))

      // 2) 新增第三方 MCP srv1
      config.toolOverlay = ['mcp:srv1']
      const r2 = await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconfig add srv1')
      expect(r2.applied).toBe(true)
      const lockWithSrv1 = await storedLockOf(session)
      assertDefaultsIntact(lockWithSrv1)
      expect(lockWithSrv1?.mcp.srv1).toBeDefined()

      // 3) 移除第三方 MCP srv1
      config.toolOverlay = []
      const r3 = await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconfig drop srv1')
      expect(r3.applied).toBe(true)
      const lockAfterDrop = await storedLockOf(session)
      assertDefaultsIntact(lockAfterDrop)
      expect(lockAfterDrop?.mcp.srv1).toBeUndefined()

      // 4) 下一轮 <codemode> 仍含三台内置 MCP，且沙箱内可正常调用
      const code = `return await tools.mcp__browser__open({});`
      t.kit.queue(callTool('codemode', { code }, 'cm-dm-09'), answer('t2'))
      expect(await withTimeout(session.submitUser('turn 2'), TIMEOUT, 't2')).toEqual({})

      const req = t.kit.requests[1]!
      expect(req.modelId).toBe('faux-2')
      const codemodeBlock = req.systemPrompt.match(/<codemode>[\s\S]*?<\/codemode>/)?.[0] ?? ''
      expect(codemodeBlock).toContain('## browser')
      expect(codemodeBlock).toContain('## ssh')
      expect(codemodeBlock).toContain('## database')
      expect(codemodeBlock).not.toContain('## srv1')

      const results = await toolResultEntries(session)
      expect(results).toHaveLength(1)
      expect(toolResultText(results[0]!)).toContain('browser.open:')
    },
    TIMEOUT
  )

  it(
    'CM-DM-10 未连上的内置 MCP 在无关重配与预判时不反复重试：reconfigureCalls.servers 与 preview.pending 均不含 ssh',
    async () => {
      const config = defaultAgentConfig()
      config.profile = testProfile({ name: 'work', tools: ['read'] })
      config.toolOverlay = []

      const t = await makeHost({
        ephemeral: [SID],
        makeKit: () => fauxKit({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] }),
        agentConfig: config,
        toolHost: {
          scenario: 'w',
          mcp: {
            ...builtinMcpDecls(),
            srv1: [mcpDecl('one', 'One')]
          }
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })
      // 模拟 ssh 在创建时连不上 / 停用未挂载
      t.toolHost.mcp('ssh').failConnect('ssh disabled')
      const session = await t.open(SID)

      t.kit.queue(answer('t1'))
      expect(await withTimeout(session.submitUser('init'), TIMEOUT, 'init')).toEqual({})
      expect(Object.keys((await storedLockOf(session))?.mcp ?? {})).toEqual(['browser', 'database'])
      expect(t.toolHost.mcp('ssh').connects).toBe(1)

      // 1) 切模型预判与重配：不应把 ssh 放进 servers（也不应因 ssh 误报 tools 变更）
      const modelNext = { ...config, model: { provider: 'faux', modelId: 'faux-2' } }
      const previewModel = await withTimeout(
        session.previewAgentChange(modelNext),
        TIMEOUT,
        'preview model'
      )
      expect(previewModel.locked).toBe(true)
      expect(previewModel.reasons).not.toContain('tools')

      config.model = { provider: 'faux', modelId: 'faux-2' }
      const reconfigModel = await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconfig model')
      expect(reconfigModel.applied).toBe(true)

      // 2) 新增第三方 srv1 预判与重配：servers 仅含 srv1，不含 ssh
      const addSrv1Next = { ...config, toolOverlay: ['mcp:srv1'] }
      const previewAdd = await withTimeout(
        session.previewAgentChange(addSrv1Next),
        TIMEOUT,
        'preview add srv1'
      )
      expect(previewAdd.locked).toBe(true)

      config.toolOverlay = ['mcp:srv1']
      const reconfigAdd = await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconfig add')
      expect(reconfigAdd.applied).toBe(true)

      const previewCalls = t.toolHost.reconfigureCalls.filter((c) => !c.connect)
      expect(previewCalls.some((c) => c.request.servers.includes('srv1'))).toBe(true)
      for (const call of t.toolHost.reconfigureCalls) {
        expect(call.request.servers).not.toContain('ssh')
      }
      expect(t.toolHost.mcp('ssh').connects).toBe(1)
    },
    TIMEOUT
  )

  it(
    'CM-DM-11 边界：toolOverlay 为 undefined（lock.selection === undefined）时仅切模型触发 preview / reconfigure 不重试未连上的内置 MCP',
    async () => {
      const config = defaultAgentConfig()
      config.profile = testProfile({ name: 'work', tools: ['read'] })
      config.toolOverlay = undefined

      const t = await makeHost({
        ephemeral: [SID],
        makeKit: () => fauxKit({ models: [{ id: 'faux-1' }, { id: 'faux-2' }] }),
        agentConfig: config,
        toolHost: {
          scenario: 'w',
          mcp: builtinMcpDecls()
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })
      t.toolHost.mcp('ssh').failConnect('ssh disabled')
      const session = await t.open(SID)

      t.kit.queue(answer('t1'))
      expect(await withTimeout(session.submitUser('init'), TIMEOUT, 'init')).toEqual({})
      const lock = await storedLockOf(session)
      expect(lock?.selection).toBeUndefined()
      expect(Object.keys(lock?.mcp ?? {})).toEqual(['browser', 'database'])
      expect(t.toolHost.mcp('ssh').connects).toBe(1)

      const modelNext = { ...config, model: { provider: 'faux', modelId: 'faux-2' } }
      const preview = await withTimeout(session.previewAgentChange(modelNext), TIMEOUT, 'preview')
      expect(preview.locked).toBe(true)
      expect(preview.reasons).not.toContain('tools')

      config.model = { provider: 'faux', modelId: 'faux-2' }
      const reconfig = await withTimeout(session.reconfigureAgent(), TIMEOUT, 'reconfig')
      expect(reconfig.applied).toBe(true)

      for (const call of t.toolHost.reconfigureCalls) {
        expect(call.request.servers).toEqual([])
      }
      expect(t.toolHost.mcp('ssh').connects).toBe(1)
    },
    TIMEOUT
  )

  it(
    'CM-DM-12 同进程重开（LRU reopen）与重启后有可续工作（resumable: true）按锁重建：保持 callers: ["tools"] 与 shuvix.mcp.<cid>.*，沙箱可用且顶层不泄漏',
    async () => {
      const sid = 'cm-dm-12-sqlite'
      const config = defaultAgentConfig()
      config.profile = testProfile({ name: 'work', tools: ['read'] })
      config.toolOverlay = []

      const t = await makeHost({
        agentConfig: config,
        makeToolHost: () =>
          makeDesktopLikeToolHost({
            scenario: 'w',
            mcp: builtinMcpDecls()
          }).toolHost,
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          mcpToolsOnly: () => false,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })

      // 1) 首轮创建锁
      const s1 = await t.open(sid)
      t.kit.queue(answer('t1'))
      expect(await withTimeout(s1.submitUser('turn 1'), TIMEOUT, 't1')).toEqual({})

      // 2) 同进程 close + reopen（LRU reopen）
      await withTimeout(t.host.close(sid), TIMEOUT, 'close for reopen')
      const reopened = await t.open(sid)
      const reopenLock = await storedLockOf(reopened)
      expect(Object.keys(reopenLock?.mcp ?? {})).toEqual(['browser', 'ssh', 'database'])
      for (const s of DEFAULT_SERVERS) {
        expect(reopenLock?.extensions).toContain(`shuvix.mcp.${reopenLock!.conversationId}.${s}`)
      }

      const probeCode = `
        const ns = await describeNamespace('browser');
        const found = await searchTools('Open URL');
        const res = await tools.mcp__browser__open({});
        return { nsTools: ns?.tools, foundNames: found.map((x) => x.name), res };
      `
      t.kit.queue(callTool('codemode', { code: probeCode }, 'cm-dm-12-reopen'), answer('t2'))
      expect(await withTimeout(reopened.submitUser('turn 2'), TIMEOUT, 't2')).toEqual({})

      const reqReopen = t.kit.requests[1]!
      const topReopen = reqReopen.tools.map((tool) => tool.name)
      expect(topReopen.some((name) => name.startsWith('mcp__browser__'))).toBe(false)
      expect(topReopen.some((name) => name.startsWith('mcp__ssh__'))).toBe(false)
      expect(topReopen.some((name) => name.startsWith('mcp__database__'))).toBe(false)
      const resultsReopen = await toolResultEntries(reopened)
      expect(toolResultText(resultsReopen.at(-1)!)).toContain('browser.open:')

      // 3) 模拟进程崩溃重启（制造未完成 run → resumable: true）
      const stall = stalled()
      t.kit.queue(stall.step)
      void reopened.submitUser('interrupted turn')
      await stall.reached

      const t2 = await t.restart()
      const resumed = await t2.open(sid)
      expect(resumed.isInterrupted()).toBe(true)

      const restartLock = await storedLockOf(resumed)
      expect(Object.keys(restartLock?.mcp ?? {})).toEqual(['browser', 'ssh', 'database'])
      for (const s of DEFAULT_SERVERS) {
        expect(restartLock?.extensions).toContain(`shuvix.mcp.${restartLock!.conversationId}.${s}`)
      }

      t2.kit.queue(callTool('codemode', { code: probeCode }, 'cm-dm-12-restart'), answer('resumed'))
      expect(await withTimeout(resumed.continue(), TIMEOUT, 'continue after restart')).toEqual({})

      const reqRestart = t2.kit.requests[0]!
      const topRestart = reqRestart.tools.map((tool) => tool.name)
      expect(topRestart).toContain('codemode')
      expect(topRestart.some((name) => name.startsWith('mcp__browser__'))).toBe(false)
      expect(topRestart.some((name) => name.startsWith('mcp__ssh__'))).toBe(false)
      expect(topRestart.some((name) => name.startsWith('mcp__database__'))).toBe(false)
      const codemodeBlock =
        reqRestart.systemPrompt.match(/<codemode>[\s\S]*?<\/codemode>/)?.[0] ?? ''
      expect(codemodeBlock).toContain('## browser')
      expect(codemodeBlock).toContain('## ssh')
      expect(codemodeBlock).toContain('## database')

      const resultsRestart = await toolResultEntries(resumed)
      const lastText = toolResultText(resultsRestart.at(-1)!)
      expect(lastText).toContain('mcp__browser__open')
      expect(lastText).toContain('browser.open:')
    },
    TIMEOUT
  )

  it(
    'CM-DM-13 冻结系统提示词比对（systemPromptStatus）不因自动挂载 defaultMcpServers 误报 persona stale',
    async () => {
      const config = defaultAgentConfig()
      config.profile = testProfile({ name: 'work', tools: ['read'] })
      config.toolOverlay = []

      const t = await makeHost({
        ephemeral: [SID],
        agentConfig: config,
        toolHost: {
          scenario: 'w',
          mcp: builtinMcpDecls()
        },
        codemode: {
          sandbox: makeSandbox(),
          isEnabled: () => true,
          defaultMcpServers: DEFAULT_SERVERS
        }
      })
      const session = await t.open(SID)

      t.kit.queue(answer('ok'))
      expect(await withTimeout(session.submitUser('freeze prompt'), TIMEOUT, 'submit')).toEqual({})

      const status = await withTimeout(session.systemPromptStatus(), TIMEOUT, 'promptStatus')
      expect(status).toEqual({ frozen: true, stale: [] })
    },
    TIMEOUT
  )
})
