/**
 * 上下文快照计算与组装（CS-01..13）：
 *
 *   - CS-01：`estimateTextTokens`（空串/null/undefined、单字符、ASCII、CJK、中英混排）
 *   - CS-02：`estimateToolTokens`（name + description + parameters + 20；undefined / 循环引用不抛错）
 *   - CS-03：`estimateMessageTokens`（string content、数组混含 text/thinking/toolCall/image、跳过未知/null 块）
 *   - CS-04：`calibrateBreakdown`（最大余数法归一化、<=0 归零、raw 全 0 归 messages、负值钳位至 0）
 *   - CS-05：`computeSessionContextStatus` 空会话返回全零快照
 *   - CS-06：活上下文存在真实 usage（`measured: true`、取最新非 error/aborted、四桶之和严格等于 usedTokens）
 *   - CS-07：`error`/`aborted` assistant 跳过；全被排除或无 usage 时回落估算（`measured: false`）
 *   - CS-08：`breakdown` 桶分类正确性（systemPrompt / tools + toolCount / messages / toolResults）
 *   - CS-09：Prompt Cache 统计（hitRate 计算、最新轮无缓存不回溯返回 null、仅 cacheWrite > 0 时 hitRate: 0）
 *   - CS-10：压缩边界（`entry.head !== undefined` 停止活上下文）与跨页扫描（>200 条）统计所有 `CompactionEntry`
 *   - CS-11：`promptSections` 按 `SYSTEM_PROMPT_SECTION_ORDER` 排序，合并冻结估算与 stale（含文件提取及新增待加入段落）
 *   - CS-12：`autoCompactThreshold` 计算（启用/未传 reserveTokens 回落 `compactionReserveTokens` / 禁用或窗口 0 返回 null）
 *   - CS-13：未锁定小窗口模型（32k）`DurableSession.contextStatus()` 按实际 `contextWindow` 计算 `autoCompactThreshold`
 */
import {
  AssistantEntry,
  CompactionEntry,
  ROOT_CONVERSATION_ID,
  UserEntry,
  type Cursor,
  type EntryRecord,
  type Harness,
  type Registry,
  type ToolRegistration
} from '@earendil-works/pi-durable'
import type { AssistantMessage, Message, Usage } from '@earendil-works/pi-ai'
import {
  SYSTEM_PROMPT_SECTION_ORDER,
  type SystemPromptStatus
} from '@shuvix/chat-protocol/systemPromptStatus'
import { describe, expect, it, vi } from 'vitest'
import {
  calibrateBreakdown,
  computeSessionContextStatus,
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolTokens,
  type ComputeContextStatusDeps
} from '../contextStatus'
import type { AgentStateRecord } from '../docs'
import { SHUVIX_BUILTIN_EXTENSION, type LockRecord } from '../lock'
import { compactionReserveTokens } from '../settings'
import { fauxKit } from './support/faux'
import { makeHost, registerHostCleanup } from './support/host'

registerHostCleanup()

const CONV_ID = ROOT_CONVERSATION_ID

function makeUsage(overrides: Partial<Usage> = {}): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...overrides
  }
}

function makeAssistantMessage(options: {
  text?: string
  stopReason?: AssistantMessage['stopReason']
  usage?: Partial<Usage>
}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: options.text ?? 'ok' }],
    api: 'openai-completions',
    provider: 'test',
    model: 'test-model',
    usage: options.usage ? makeUsage(options.usage) : makeUsage(),
    stopReason: options.stopReason ?? 'stop',
    timestamp: Date.now()
  }
}

function makeEntry(
  partial: Partial<EntryRecord> & { kind: string; model?: Message[] }
): EntryRecord {
  return {
    id: 'e-' + Math.random().toString(36).slice(2, 8),
    seq: 1,
    timestamp: Date.now(),
    ...partial
  } as EntryRecord
}

function makeRegistry(
  extensions: Record<string, ToolRegistration[]> = {}
): Registry<ToolRegistration> {
  return {
    snapshot: () => ({
      extension: (name: string) => {
        const tools = extensions[name]
        return tools ? { tools } : undefined
      }
    })
  } as unknown as Registry<ToolRegistration>
}

function makeHarness(options: {
  agentState?: Partial<AgentStateRecord> | undefined
  entries?: EntryRecord[] | null
}): Harness {
  const { agentState, entries } = options
  const conversation =
    entries === null || entries === undefined
      ? undefined
      : {
          entries: vi.fn(async (_filter: unknown, limit: number, cursor?: Cursor) => {
            const start =
              cursor && typeof (cursor as Record<string, unknown>).offset === 'number'
                ? ((cursor as Record<string, unknown>).offset as number)
                : 0
            const items = entries.slice(start, start + limit)
            const next =
              start + limit < entries.length
                ? ({ offset: start + limit } as unknown as Cursor)
                : undefined
            return { items, next }
          })
        }

  return {
    snapshot: vi.fn(async () => agentState),
    conversation: vi.fn(async () => conversation)
  } as unknown as Harness
}

function makeLock(overrides: Partial<LockRecord> = {}): LockRecord {
  return {
    conversationId: CONV_ID,
    profileName: 'work',
    kind: 'root',
    model: { provider: 'faux', modelId: 'faux-1' },
    thinkingLevel: 'low',
    toolNames: [],
    extensions: [],
    sandboxed: false,
    mcp: {},
    skills: [],
    createdAt: Date.now(),
    ...overrides
  }
}

function baseDeps(overrides: Partial<ComputeContextStatusDeps> = {}): ComputeContextStatusDeps {
  return {
    harness: makeHarness({}),
    conversationId: CONV_ID,
    registry: makeRegistry(),
    lock: undefined,
    promptStatus: { frozen: false, stale: [] },
    contextWindow: 200_000,
    compactionEnabled: true,
    ...overrides
  }
}

describe('contextStatus 纯估算与归一化函数', () => {
  it('CS-01 estimateTextTokens：空串/null/undefined 返回 0；BPE 精确计数且含特殊标记字面量不抛错', () => {
    expect(estimateTextTokens('')).toBe(0)
    expect(estimateTextTokens(null)).toBe(0)
    expect(estimateTextTokens(undefined)).toBe(0)

    expect(estimateTextTokens('a')).toBe(1)
    expect(estimateTextTokens('中')).toBe(1)

    // 真实 BPE（o200k_base）下英文、中文、JSON 均给出合理非零计数，且重复调用命中缓存结果一致
    const enSample = 'Hello world, this is a realistic English sentence for BPE counting.'
    const zhSample = '这是一段用于测试上下文 token 计数的中文句子。'
    const jsonSample = JSON.stringify({ type: 'object', properties: { path: { type: 'string' } } })
    expect(estimateTextTokens(enSample)).toBeGreaterThan(8)
    expect(estimateTextTokens(enSample)).toBeLessThan(25)
    expect(estimateTextTokens(zhSample)).toBeGreaterThan(5)
    expect(estimateTextTokens(zhSample)).toBeLessThan(35)
    expect(estimateTextTokens(jsonSample)).toBeGreaterThan(10)
    // 命中缓存结果严格一致
    expect(estimateTextTokens(enSample)).toBe(estimateTextTokens(enSample))
    // 含特殊 token 字面量（如 <|endoftext|>）按普通文本计数、不抛错
    expect(estimateTextTokens('prefix <|endoftext|> suffix')).toBeGreaterThan(2)
  })

  it('CS-02 estimateToolTokens：含 name + description + parameters + 20；parameters 为 undefined 或循环引用不抛错', () => {
    const params = { type: 'object', properties: { path: { type: 'string' } } }
    const expectedRaw = 'read\nRead a file\n' + JSON.stringify(params)
    expect(
      estimateToolTokens({
        name: 'read',
        description: 'Read a file',
        parameters: params as ToolRegistration['parameters']
      })
    ).toBe(estimateTextTokens(expectedRaw) + 20)

    // parameters 为 undefined
    expect(
      estimateToolTokens({
        name: 'ping',
        description: 'Ping server',
        parameters: undefined as unknown as ToolRegistration['parameters']
      })
    ).toBe(estimateTextTokens('ping\nPing server') + 20)

    // parameters 循环引用不抛错
    const circular: Record<string, unknown> = { type: 'object' }
    circular.self = circular
    expect(() =>
      estimateToolTokens({
        name: 'circ',
        description: 'Circular schema',
        parameters: circular as unknown as ToolRegistration['parameters']
      })
    ).not.toThrow()
    expect(
      estimateToolTokens({
        name: 'circ',
        description: 'Circular schema',
        parameters: circular as unknown as ToolRegistration['parameters']
      })
    ).toBe(estimateTextTokens('circ\nCircular schema') + 20)
  })

  it('CS-03 estimateMessageTokens：string content、数组混含 text/thinking/toolCall/image(1200)、跳过未知/null 块', () => {
    const strMsg = { role: 'user', content: 'hello world!', timestamp: 1 } as Message
    expect(estimateMessageTokens(strMsg)).toBe(estimateTextTokens('hello world!'))

    const circularArgs: Record<string, unknown> = {}
    circularArgs.self = circularArgs

    const mixedMsg = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'a'.repeat(40) },
        { type: 'thinking', thinking: '中'.repeat(20) },
        { type: 'toolCall', id: 'tc1', name: 'bash', arguments: { cmd: 'ls' } },
        { type: 'toolCall', id: 'tc2', name: 'bad', arguments: circularArgs },
        { type: 'image', data: 'base64...', mimeType: 'image/png' },
        { type: 'unknown_future_block', foo: 'bar' },
        null,
        42
      ],
      timestamp: 1
    } as unknown as Message

    const expected =
      estimateTextTokens('a'.repeat(40)) +
      estimateTextTokens('中'.repeat(20)) +
      estimateTextTokens('bash ' + JSON.stringify({ cmd: 'ls' })) +
      8 +
      estimateTextTokens('bad ') +
      8 +
      1200

    expect(estimateMessageTokens(mixedMsg)).toBe(expected)

    // 非 string / 非数组 content → 0
    expect(estimateMessageTokens({ role: 'user', content: null } as unknown as Message)).toBe(0)
  })

  it('CS-04 calibrateBreakdown：最大余数法归一化、<=0 全归零、raw 全 0 归 messages、负值钳位至 0', () => {
    // 任意正整数严格等于 targetTotal
    for (const target of [1, 7, 100, 9999, 123_457]) {
      const res = calibrateBreakdown(
        { systemPrompt: 13, tools: 29, messages: 41, toolResults: 17 },
        target
      )
      expect(res.systemPrompt + res.tools + res.messages + res.toolResults).toBe(target)
      expect(res.systemPrompt).toBeGreaterThanOrEqual(0)
      expect(res.tools).toBeGreaterThanOrEqual(0)
      expect(res.messages).toBeGreaterThanOrEqual(0)
      expect(res.toolResults).toBeGreaterThanOrEqual(0)
    }

    // 最大余数法：1:1:1:0 分配 10 → 3.333, 3.333, 3.333, 0 → 4, 3, 3, 0
    const even = calibrateBreakdown({ systemPrompt: 1, tools: 1, messages: 1, toolResults: 0 }, 10)
    expect(even.systemPrompt + even.tools + even.messages + even.toolResults).toBe(10)
    expect(even.toolResults).toBe(0)

    // targetTotal <= 0 全归零
    expect(
      calibrateBreakdown({ systemPrompt: 10, tools: 20, messages: 30, toolResults: 40 }, 0)
    ).toEqual({ systemPrompt: 0, tools: 0, messages: 0, toolResults: 0 })
    expect(
      calibrateBreakdown({ systemPrompt: 10, tools: 20, messages: 30, toolResults: 40 }, -50)
    ).toEqual({ systemPrompt: 0, tools: 0, messages: 0, toolResults: 0 })

    // raw 全 0 且 targetTotal > 0 → 全归 messages
    expect(
      calibrateBreakdown({ systemPrompt: 0, tools: 0, messages: 0, toolResults: 0 }, 500)
    ).toEqual({ systemPrompt: 0, tools: 0, messages: 500, toolResults: 0 })

    // 负值钳位至 0
    expect(
      calibrateBreakdown({ systemPrompt: -100, tools: 50, messages: 50, toolResults: -20 }, 100)
    ).toEqual({ systemPrompt: 0, tools: 50, messages: 50, toolResults: 0 })
  })
})

describe('computeSessionContextStatus 组装逻辑', () => {
  it('CS-05 空会话（conversation 不存在、未冻结、无锁）返回全零快照', async () => {
    const status = await computeSessionContextStatus(
      baseDeps({
        harness: makeHarness({ agentState: undefined, entries: undefined }),
        contextWindow: 0,
        compactionEnabled: false
      })
    )

    expect(status).toEqual({
      usedTokens: 0,
      measured: false,
      contextWindow: 0,
      autoCompactThreshold: null,
      breakdown: { systemPrompt: 0, tools: 0, messages: 0, toolResults: 0 },
      cache: null,
      compactionCount: 0,
      toolCount: 0,
      promptFrozen: false,
      promptSections: [],
      systemPrompt: { frozen: false, stale: [] }
    })
  })

  it('CS-06 活上下文存在真实 usage：measured=true，usedTokens 取最新非 error/aborted，四桶之和严格等于 usedTokens', async () => {
    const entries: EntryRecord[] = [
      makeEntry({
        kind: AssistantEntry.kind,
        model: [
          makeAssistantMessage({
            text: 'latest answer ' + 'x'.repeat(200),
            stopReason: 'stop',
            usage: { totalTokens: 12_345, input: 10_000, output: 2_345 }
          })
        ]
      }),
      makeEntry({
        kind: UserEntry.kind,
        model: [{ role: 'user', content: 'question ' + 'y'.repeat(200), timestamp: 1 }]
      }),
      makeEntry({
        kind: AssistantEntry.kind,
        model: [
          makeAssistantMessage({
            text: 'older answer',
            stopReason: 'stop',
            usage: { totalTokens: 5_000, input: 4_000, output: 1_000 }
          })
        ]
      })
    ]

    const status = await computeSessionContextStatus(
      baseDeps({
        harness: makeHarness({
          agentState: { persona: 'You are a helpful assistant.' },
          entries
        }),
        promptStatus: { frozen: true, stale: [] }
      })
    )

    expect(status.measured).toBe(true)
    expect(status.usedTokens).toBe(12_345)
    const sum =
      status.breakdown.systemPrompt +
      status.breakdown.tools +
      status.breakdown.messages +
      status.breakdown.toolResults
    expect(sum).toBe(12_345)
  })

  it('CS-07 error/aborted assistant 跳过；全被排除或无 usage 但有内容时 measured=false，采用原始估算', async () => {
    // 场景 1：最新两条是 error / aborted，更早一条正常 → 取正常那条
    const entriesWithFallback: EntryRecord[] = [
      makeEntry({
        kind: AssistantEntry.kind,
        model: [
          makeAssistantMessage({
            text: 'err',
            stopReason: 'error',
            usage: { totalTokens: 99_999 }
          })
        ]
      }),
      makeEntry({
        kind: AssistantEntry.kind,
        model: [
          makeAssistantMessage({
            text: 'aborted',
            stopReason: 'aborted',
            usage: { totalTokens: 88_888 }
          })
        ]
      }),
      makeEntry({
        kind: AssistantEntry.kind,
        model: [
          makeAssistantMessage({
            text: 'valid',
            stopReason: 'stop',
            usage: { input: 3000, output: 500, cacheRead: 1000, cacheWrite: 200 }
          })
        ]
      })
    ]

    const s1 = await computeSessionContextStatus(
      baseDeps({ harness: makeHarness({ entries: entriesWithFallback }) })
    )
    expect(s1.measured).toBe(true)
    // totalTokens 为 0 时按 input + output + cacheRead + cacheWrite = 4700
    expect(s1.usedTokens).toBe(4700)

    // 场景 2：全部被排除且无有效 usage，但有活上下文内容 → measured: false，采用原始估算
    const onlyExcluded: EntryRecord[] = [
      makeEntry({
        kind: AssistantEntry.kind,
        model: [
          makeAssistantMessage({
            text: 'a'.repeat(400),
            stopReason: 'aborted',
            usage: { totalTokens: 99_999 }
          })
        ]
      }),
      makeEntry({
        kind: UserEntry.kind,
        model: [{ role: 'user', content: 'b'.repeat(400), timestamp: 1 }]
      })
    ]

    const s2 = await computeSessionContextStatus(
      baseDeps({ harness: makeHarness({ entries: onlyExcluded }) })
    )
    const expectedExcludedTokens =
      estimateTextTokens('a'.repeat(400)) + estimateTextTokens('b'.repeat(400))
    expect(s2.measured).toBe(false)
    expect(s2.usedTokens).toBe(expectedExcludedTokens)
    expect(s2.breakdown).toEqual({
      systemPrompt: 0,
      tools: 0,
      messages: expectedExcludedTokens,
      toolResults: 0
    })
  })

  it('CS-08 breakdown 桶分类正确性（systemPrompt / tools + toolCount / messages / toolResults）', async () => {
    const toolA = {
      name: 'read',
      description: 'Read a file from disk',
      parameters: { type: 'object', properties: { path: { type: 'string' } } }
    } as unknown as ToolRegistration
    const toolB = {
      name: 'mcp__srv__ping',
      description: 'Ping remote MCP server',
      parameters: { type: 'object' }
    } as unknown as ToolRegistration

    const personaText = 'a'.repeat(400) // 100 tokens
    const userText = 'b'.repeat(400) // 100 tokens
    const toolResultText = 'c'.repeat(800) // 200 tokens

    const entries: EntryRecord[] = [
      makeEntry({
        kind: 'toolResult',
        model: [
          {
            role: 'toolResult',
            toolCallId: 'tc1',
            toolName: 'read',
            content: [{ type: 'text', text: toolResultText }],
            isError: false,
            timestamp: 2
          } as Message
        ]
      }),
      makeEntry({
        kind: UserEntry.kind,
        model: [{ role: 'user', content: userText, timestamp: 1 }]
      })
    ]

    const status = await computeSessionContextStatus(
      baseDeps({
        harness: makeHarness({ agentState: { persona: personaText }, entries }),
        registry: makeRegistry({
          [SHUVIX_BUILTIN_EXTENSION]: [toolA],
          'mcp:srv': [toolB]
        }),
        lock: makeLock({
          toolNames: ['read', 'mcp__srv__ping'],
          extensions: ['mcp:srv']
        }),
        promptStatus: { frozen: true, stale: [] }
      })
    )

    expect(status.measured).toBe(false)
    expect(status.toolCount).toBe(2)
    expect(status.breakdown.systemPrompt).toBe(estimateTextTokens(personaText))
    expect(status.breakdown.tools).toBe(estimateToolTokens(toolA) + estimateToolTokens(toolB))
    expect(status.breakdown.messages).toBe(estimateTextTokens(userText))
    expect(status.breakdown.toolResults).toBe(estimateTextTokens(toolResultText))
    expect(status.usedTokens).toBe(
      status.breakdown.systemPrompt +
        status.breakdown.tools +
        status.breakdown.messages +
        status.breakdown.toolResults
    )
  })

  it('CS-09 Prompt Cache 统计：正常命中率、最新轮无缓存不回溯返回 null、仅 cacheWrite > 0 时 hitRate=0', async () => {
    // 1. 正常命中率：cacheRead=6000, input=2000, cacheWrite=2000 → 6000 / 10000 = 0.6
    const sHit = await computeSessionContextStatus(
      baseDeps({
        harness: makeHarness({
          entries: [
            makeEntry({
              kind: AssistantEntry.kind,
              model: [
                makeAssistantMessage({
                  usage: { input: 2000, output: 300, cacheRead: 6000, cacheWrite: 2000 }
                })
              ]
            })
          ]
        })
      })
    )
    expect(sHit.cache).toEqual({
      input: 2000,
      cacheRead: 6000,
      cacheWrite: 2000,
      hitRate: 0.6
    })

    // 2. 最新轮有 usage 但无缓存，不回溯更早有缓存的轮次 → cache: null
    const sNoBacktrack = await computeSessionContextStatus(
      baseDeps({
        harness: makeHarness({
          entries: [
            makeEntry({
              kind: AssistantEntry.kind,
              model: [makeAssistantMessage({ usage: { input: 1000, output: 200 } })]
            }),
            makeEntry({
              kind: AssistantEntry.kind,
              model: [
                makeAssistantMessage({
                  usage: { input: 500, output: 100, cacheRead: 5000, cacheWrite: 0 }
                })
              ]
            })
          ]
        })
      })
    )
    expect(sNoBacktrack.cache).toBeNull()

    // 3. 仅 cacheWrite > 0、cacheRead === 0 → hitRate: 0
    const sWriteOnly = await computeSessionContextStatus(
      baseDeps({
        harness: makeHarness({
          entries: [
            makeEntry({
              kind: AssistantEntry.kind,
              model: [
                makeAssistantMessage({
                  usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 3000 }
                })
              ]
            })
          ]
        })
      })
    )
    expect(sWriteOnly.cache).toEqual({
      input: 1000,
      cacheRead: 0,
      cacheWrite: 3000,
      hitRate: 0
    })
  })

  it('CS-10 压缩边界（entry.head !== undefined 停止活上下文统计）与跨页扫描（>200 条）统计所有 CompactionEntry', async () => {
    const entries: EntryRecord[] = []

    // 活上下文：1 条 user + 1 条带 head 的 CompactionEntry（压缩摘要）
    entries.push(
      makeEntry({
        kind: UserEntry.kind,
        model: [{ role: 'user', content: 'a'.repeat(400), timestamp: 300 }] // 100 tokens
      })
    )
    entries.push(
      makeEntry({
        kind: CompactionEntry.kind,
        head: { summary: 'compacted-1' } as unknown as EntryRecord['head'],
        model: [{ role: 'user', content: 'b'.repeat(200), timestamp: 299 }] // 50 tokens
      })
    )

    // 压缩边界之后的 250 条历史条目（跨 >200 的分页），含 2 条更早的 CompactionEntry 与一条很大 usage 的 assistant
    entries.push(
      makeEntry({
        kind: AssistantEntry.kind,
        model: [
          makeAssistantMessage({
            text: 'old huge message ' + 'z'.repeat(4000),
            usage: { totalTokens: 99_999, input: 90_000, cacheRead: 80_000 }
          })
        ]
      })
    )
    for (let i = 0; i < 248; i++) {
      entries.push(
        makeEntry({
          kind: i === 120 || i === 230 ? CompactionEntry.kind : UserEntry.kind,
          model: [{ role: 'user', content: 'old', timestamp: i }]
        })
      )
    }

    const harness = makeHarness({ entries })
    const status = await computeSessionContextStatus(baseDeps({ harness }))

    // 总共 3 条 CompactionEntry（1 条活上下文边界 + 2 条跨页历史）
    expect(status.compactionCount).toBe(3)
    // 历史里的 99_999 usage 与缓存不被计入活上下文
    expect(status.measured).toBe(false)
    expect(status.cache).toBeNull()
    const expectedActiveTokens =
      estimateTextTokens('a'.repeat(400)) + estimateTextTokens('b'.repeat(200))
    expect(status.usedTokens).toBe(expectedActiveTokens)
    expect(status.breakdown.messages).toBe(expectedActiveTokens)
  })

  it('CS-11 promptSections 严格按 SYSTEM_PROMPT_SECTION_ORDER 排序，合并冻结估算与 stale（含文件提取及新增待加入段落）', async () => {
    const claudeFrozen =
      '<project_instructions file="CLAUDE.md">\nFollow rules\n</project_instructions>'
    const agentsFrozen =
      '<project_instructions file="AGENTS.md">\nAgent guide\n</project_instructions>'
    const promptStatus: SystemPromptStatus = {
      frozen: true,
      stale: [
        // 刻意打乱顺序，验证输出仍按 SYSTEM_PROMPT_SECTION_ORDER 排序
        { key: 'bot_profile' }, // 未冻结的新增待加入段落 → tokens: 0, stale: true
        { key: 'claude_md', file: 'CLAUDE.local.md' }, // stale.file 覆盖冻结文本提取的 file
        { key: 'persona' }
      ]
    }

    const status = await computeSessionContextStatus(
      baseDeps({
        harness: makeHarness({
          agentState: {
            persona: 'Persona body',
            sections: {
              knowledge_bases: 'KB outline',
              agents_md: agentsFrozen,
              claude_md: claudeFrozen
            }
          }
        }),
        promptStatus
      })
    )

    expect(status.promptFrozen).toBe(true)
    const keys = status.promptSections.map((s) => s.key)
    expect(keys).toEqual(['persona', 'agents_md', 'claude_md', 'knowledge_bases', 'bot_profile'])

    // 验证次序严格是 SYSTEM_PROMPT_SECTION_ORDER 的子序列
    const orderIndices = keys.map((k) =>
      SYSTEM_PROMPT_SECTION_ORDER.indexOf(k as (typeof SYSTEM_PROMPT_SECTION_ORDER)[number])
    )
    expect(orderIndices).toEqual([...orderIndices].sort((a, b) => a - b))

    expect(status.promptSections).toEqual([
      { key: 'persona', stale: true, tokens: estimateTextTokens('Persona body') },
      {
        key: 'agents_md',
        file: 'AGENTS.md',
        stale: false,
        tokens: estimateTextTokens(agentsFrozen)
      },
      {
        key: 'claude_md',
        file: 'CLAUDE.local.md',
        stale: true,
        tokens: estimateTextTokens(claudeFrozen)
      },
      { key: 'knowledge_bases', stale: false, tokens: estimateTextTokens('KB outline') },
      { key: 'bot_profile', stale: true, tokens: 0 }
    ])
  })

  it('CS-11b persona 末尾的提示词块拆出独立展示，且冻结为 null 的空段落不占位', async () => {
    const body = 'You are ShuviX.'
    const drawingBlock = '<drawing>\nUse svg fences.\n</drawing>'
    const envBlock = '<environment>\nPlatform: darwin\n</environment>'
    const persona = `${body}\n\n${drawingBlock}\n\n${envBlock}`

    const status = await computeSessionContextStatus(
      baseDeps({
        harness: makeHarness({
          agentState: {
            persona,
            sections: {
              project_prompt: null,
              knowledge_bases: 'KB outline'
            }
          }
        }),
        promptStatus: { frozen: true, stale: [] }
      })
    )

    expect(status.promptSections).toEqual([
      { key: 'persona', stale: false, tokens: estimateTextTokens(body) },
      { key: 'drawing', stale: false, tokens: estimateTextTokens(drawingBlock) },
      { key: 'environment', stale: false, tokens: estimateTextTokens(envBlock) },
      { key: 'knowledge_bases', stale: false, tokens: estimateTextTokens('KB outline') }
    ])
  })

  it('CS-12 autoCompactThreshold 计算：启用+窗口>0、包含 backgroundTokens、关闭后台预压缩退回阻塞线、禁用或窗口 0 返回 null', async () => {
    // 显式传 reserveTokens + backgroundTokens
    const explicit = await computeSessionContextStatus(
      baseDeps({
        contextWindow: 100_000,
        compactionEnabled: true,
        reserveTokens: 20_000,
        backgroundTokens: 10_000
      })
    )
    expect(explicit.autoCompactThreshold).toBe(70_000)

    // 显式关闭后台预压缩（backgroundTokens = 0）→ 退回阻塞线 window - reserve
    const blockingOnly = await computeSessionContextStatus(
      baseDeps({
        contextWindow: 100_000,
        compactionEnabled: true,
        reserveTokens: 20_000,
        backgroundTokens: 0
      })
    )
    expect(blockingOnly.autoCompactThreshold).toBe(80_000)

    // 未传 reserveTokens / backgroundTokens → 均回落 compactionReserveTokens(contextWindow)
    const large = await computeSessionContextStatus(
      baseDeps({ contextWindow: 200_000, compactionEnabled: true })
    )
    expect(large.autoCompactThreshold).toBe(200_000 - 2 * compactionReserveTokens(200_000))
    expect(large.autoCompactThreshold).toBe(167_232)

    const w256k = await computeSessionContextStatus(
      baseDeps({ contextWindow: 256_000, compactionEnabled: true })
    )
    expect(w256k.autoCompactThreshold).toBe(223_232)

    const small = await computeSessionContextStatus(
      baseDeps({ contextWindow: 32_000, compactionEnabled: true })
    )
    expect(small.autoCompactThreshold).toBe(32_000 - 2 * compactionReserveTokens(32_000))
    expect(small.autoCompactThreshold).toBe(25_600)

    // 禁用自动压缩 → null
    const disabled = await computeSessionContextStatus(
      baseDeps({ contextWindow: 200_000, compactionEnabled: false })
    )
    expect(disabled.autoCompactThreshold).toBeNull()

    // 窗口为 0 → null
    const zeroWindow = await computeSessionContextStatus(
      baseDeps({ contextWindow: 0, compactionEnabled: true })
    )
    expect(zeroWindow.autoCompactThreshold).toBeNull()
  })

  it('CS-13 未锁定小窗口模型（32k）DurableSession.contextStatus() 按实际 contextWindow 计算 autoCompactThreshold，不被默认上限吃光', async () => {
    const t = await makeHost({
      kit: fauxKit({ contextWindow: 32_000 }),
      // 保留自动压缩开启（仅关闭重试）
      settingsOverrides: { retry: { enabled: false } }
    })
    const session = await t.open()
    expect(session.lock).toBeUndefined()

    const status = await session.contextStatus()
    expect(status.contextWindow).toBe(32_000)
    expect(status.autoCompactThreshold).toBe(25_600)
    expect(status.usedTokens).toBe(0)
    expect(status.measured).toBe(false)
  })
})
