/**
 * `buildVisibleItems` —— 消息列表 → 对话流的项。
 *
 * 钉的是**分组**：连续的 assistant 消息收成一张卡（遇终答 / 用户消息 / 列表结束收口），
 * 代表消息 `msg` 取组**末**条。助手卡的 key **按轮次起**（`turn:<用户消息条数>.<本轮第几张卡>`），
 * 不取任何一条消息的 id —— 流式到落定之间卡里的消息 id 会换三次（见 K 组），key 一次都不能跟着换，
 * 否则整张卡重挂载。用户消息 / 压缩摘要 / 错误行仍按自己的 id。压缩摘要是边界标记，自成一项。
 *
 * 另有一组钉**项的复用**（IR 组）：内容没变的项交回上一次的同一个对象（助手项连同同一个 msgs 数组），
 * 卡的 memo 才拦得住 —— 缓存按消息对象记（模块级 WeakMap），所以 IR 组每条用例都用自己新造的消息对象。
 *
 * KP 组钉 `keyPrefix`（压缩前的历史一段一段单独建，`compacted:<压缩摘要 id>:`）：助手卡 key 带前缀、轮次从这一段
 * 自己数起，与不带前缀的当前上下文不撞；单条项照旧按 id；再往上接一段，已经接上的那段项（对象与 key）不变。
 */
import { describe, it, expect } from 'vitest'
import type {
  AssistantBlock,
  AssistantMessage,
  AssistantToolBlock,
  ChatMessage,
  ErrorEventMessage,
  UserTextMessage
} from '@shuvix/chat-protocol/types/chatMessage'
import {
  DATE_NOTICE_KIND,
  EMPTY_REPLY_NOTICE_KIND,
  ENV_CHANGE_NOTICE_KIND,
  GOAL_NOTICE_TAGS
} from '@shuvix/chat-protocol/systemNoticeContract'
import {
  BACKGROUND_NOTICE_TOOL_NAME,
  backgroundNoticeOfArgs,
  buildVisibleItems,
  isBackgroundNoticeMessage,
  isEnvChangeNoticeMessage,
  newContentIndex
} from '../conversationItems'
import { STREAMING_PLACEHOLDER_ID } from '../MessageRenderer'
import { PENDING_PROMPT_ID, pendingPromptMessage } from '../../../stores/chatStore'
import { groupConsecutiveSteps, uniformToolName, type StepBlock } from '../stepGrouping'
import { buildUserHistoryEntries } from '../userHistoryIndex'

const SID = 'sess-1'

const base = (id: string): { id: string; sessionId: string; model: string; createdAt: number } => ({
  id,
  sessionId: SID,
  model: '',
  createdAt: 0
})

/** 普通助手消息：`tools` 条工具块（有工具块 = 不收口），没有则是一条终答 */
function agentMsg(id: string, opts: { tools?: number } = {}): AssistantMessage {
  const blocks: AssistantBlock[] = []
  for (let i = 0; i < (opts.tools ?? 0); i++) {
    blocks.push({ type: 'tool', toolCallId: `${id}-t${i}`, toolName: 'read' })
  }
  if (!blocks.length) blocks.push({ type: 'text', text: 'answer' })
  return {
    ...base(id),
    role: 'assistant',
    type: 'message',
    content: 'answer',
    blocks,
    metadata: null
  }
}

function userMsg(id: string): UserTextMessage {
  return { ...base(id), role: 'user', type: 'text', content: 'hi', metadata: null }
}

function errMsg(id: string): ErrorEventMessage {
  return {
    ...base(id),
    role: 'system_notify',
    type: 'error_event',
    content: 'boom',
    metadata: null
  }
}

/**
 * 压缩摘要 —— 形状对齐 `projection.ts` 对 compaction entry 的投影：
 * 单个 text 块的 assistant 消息 + `metadata.isCompactionSummary`。
 */
function compactionMsg(id: string, summary = '此前对话的摘要'): AssistantMessage {
  return {
    ...base(id),
    role: 'assistant',
    type: 'message',
    content: summary,
    blocks: [{ type: 'text', text: summary }],
    metadata: { isCompactionSummary: true }
  }
}

describe('buildVisibleItems —— 分组', () => {
  it('G-1 带工具块的消息不收口，与紧随的终答合成一项：key 按轮次、msg 取组末', () => {
    const items = buildVisibleItems(
      [agentMsg('m1', { tools: 1 }), agentMsg('m2'), agentMsg('m3')],
      false
    )
    expect(items).toHaveLength(2)
    expect(items[0].key).toBe('turn:0.0')
    expect(items[0].msg.id).toBe('m2')
    expect(items[0].msgs?.map((m) => m.id)).toEqual(['m1', 'm2'])
    expect(items[1].key).toBe('turn:0.1')
  })

  it('G-2 用户消息与 error_event 各自成项，并把前后的助手消息隔开', () => {
    const items = buildVisibleItems(
      [agentMsg('m1', { tools: 1 }), userMsg('u1'), agentMsg('m2'), errMsg('e1'), agentMsg('m3')],
      false
    )
    expect(items.map((i) => i.msg.id)).toEqual(['m1', 'u1', 'm2', 'e1', 'm3'])
  })

  it('G-3 非 error 的 system_notify 根本不成项 —— 它两侧的助手消息仍在同一组', () => {
    // 类型上今天已经没有这种消息了（ChatMessage 只有 error_event 一种 system_notify），
    // 但那个 continue 分支还在，钉住它：「跳过它」和「它把两侧隔开」是两种截然不同的结果
    const notice = {
      ...base('n1'),
      role: 'system_notify',
      type: 'notice',
      content: '一条提示',
      metadata: null
    } as unknown as ChatMessage
    const items = buildVisibleItems([agentMsg('m1', { tools: 1 }), notice, agentMsg('m2')], false)
    expect(items.map((i) => i.key)).toEqual(['turn:0.0'])
    expect(items[0].msgs?.map((m) => m.id)).toEqual(['m1', 'm2'])
  })

  it('G-4 流式 + 末项已收口 → 占位自成一项，metadata 为 null，前面的项不受影响', () => {
    const items = buildVisibleItems([agentMsg('m1'), agentMsg('m2')], true)
    expect(items).toHaveLength(3)
    expect(items.slice(0, 2).map((i) => i.key)).toEqual(['turn:0.0', 'turn:0.1'])
    expect(items[2].key).toBe('turn:0.2')
    expect(items[2].msg.id).toBe(STREAMING_PLACEHOLDER_ID)
    expect(items[2].msg.metadata).toBeNull()
    expect(items[2].isStreamingPlaceholder).toBe(true)
  })

  it('G-5 流式 + 空 messages → 只有占位项一项，不抛', () => {
    const items = buildVisibleItems([], true)
    expect(items).toHaveLength(1)
    expect(items[0].msg.id).toBe(STREAMING_PLACEHOLDER_ID)
    expect(items[0].msg.sessionId).toBe('')
  })

  it('G-6 纯函数：连调两次结果一致，且不改写传入的 ChatMessage', () => {
    // 项是另造的对象（没变的项会被复用，见 IR 组），派生字段从不挂到消息对象上 —— 若哪天挂上去，
    // store 里的消息会被一次渲染悄悄改脏，而 zustand 的浅比较看不出来
    const messages: ChatMessage[] = [agentMsg('m1', { tools: 1 }), agentMsg('m2'), userMsg('u1')]
    const snapshot = JSON.parse(JSON.stringify(messages)) as ChatMessage[]
    const once = buildVisibleItems(messages, false)
    const twice = buildVisibleItems(messages, false)
    expect(twice).toEqual(once)
    expect(messages).toEqual(snapshot)
  })
})

describe('buildVisibleItems —— 空回复追问', () => {
  it('ER-G-1 u → 工具 → 只有思考的空回复 → 追问（系统写的 user 消息）→ 终答：空回复收口第一张卡，追问自成一项，终答另起一张卡', () => {
    const thinkingOnly: AssistantMessage = {
      ...agentMsg('m2'),
      content: '',
      blocks: [{ type: 'thinking', text: 'I will read it' }]
    }
    const notice: UserTextMessage = {
      ...userMsg('n1'),
      content: '<empty-reply>\nYour previous reply had no visible text.\n</empty-reply>',
      metadata: { isSystemNotice: true, noticeKind: 'empty-reply' }
    }
    const items = buildVisibleItems(
      [userMsg('u1'), agentMsg('m1', { tools: 1 }), thinkingOnly, notice, agentMsg('m3')],
      false
    )
    expect(items.map((i) => i.msg.id)).toEqual(['u1', 'm2', 'n1', 'm3'])
    expect(items[1].msgs?.map((m) => m.id)).toEqual(['m1', 'm2'])
    expect(items[2].key).toBe('n1')
    expect(items[2].msgs).toBeUndefined()
    expect(items[3].msgs?.map((m) => m.id)).toEqual(['m3'])
  })
})

/**
 * 压缩摘要虽然也是 assistant 消息，却是**边界标记**而不是哪一轮的终答：自成一项，
 * 不并入前后任何一张卡。并进去的话，一段没有终答的过程（中止 / steer）会把摘要
 * 当成自己的「结论」画在正文位上。
 */
describe('buildVisibleItems —— 压缩摘要自成一项', () => {
  it('C-1 只有一条压缩摘要 → 一项：key 是它的 id，msg 是它，没有 msgs 也没有占位标记', () => {
    const c = compactionMsg('c')
    const items = buildVisibleItems([c], false)
    expect(items).toHaveLength(1)
    expect(items[0].key).toBe('c')
    expect(items[0].msg).toBe(c)
    expect(items[0].msgs).toBeUndefined()
    expect(items[0].isStreamingPlaceholder).toBeUndefined()
  })

  it('C-2 未收口的组（带工具块、没有终答）后面来了压缩摘要 → 先 flush 那张卡，摘要另成一项', () => {
    // 回归：摘要若并入前一组，那张没有终答的卡会拿摘要当终答
    const m1 = agentMsg('m1', { tools: 1 })
    const c = compactionMsg('c')
    const items = buildVisibleItems([m1, c], false)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ key: 'turn:0.0', msgs: [m1] })
    expect(items[1].key).toBe('c')
    expect(items[1].msgs).toBeUndefined()
  })

  it('C-3 压缩摘要之后的终答另起一项：msgs 只有它，key 是一张卡的 key 而不是摘要的 id', () => {
    // 回归：摘要若留在 group 里当组首，后面终答那张卡会把摘要卷进 msgs
    const c = compactionMsg('c')
    const m2 = agentMsg('m2')
    const items = buildVisibleItems([c, m2], false)
    expect(items).toHaveLength(2)
    expect(items[1]).toMatchObject({ key: 'turn:0.0', msgs: [m2] })
    expect(items[1].msg.id).toBe('m2')
  })

  it('C-4 u1 → m1(工具) → c → m2(工具) → m3(终答)：keys 为 u1 / 第 1 轮第 0 张 / c / 第 1 轮第 1 张，末项 msgs=[m2,m3]', () => {
    const m2 = agentMsg('m2', { tools: 1 })
    const m3 = agentMsg('m3')
    const items = buildVisibleItems(
      [userMsg('u1'), agentMsg('m1', { tools: 1 }), compactionMsg('c'), m2, m3],
      false
    )
    expect(items.map((i) => i.key)).toEqual(['u1', 'turn:1.0', 'c', 'turn:1.1'])
    expect(items[3].msgs).toEqual([m2, m3])
    expect(items[3].msg.id).toBe('m3')
  })

  it('C-5 流式 + 末尾是压缩摘要 → [摘要项, 占位项]：占位自成一组，不把摘要卷进来', () => {
    // 摘要 flush 后 group 为空，占位卡另起一组；sessionId 从列表末条（摘要）兜底取
    const c = compactionMsg('c')
    const items = buildVisibleItems([c], true)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ key: 'c', msg: c })
    expect(items[1].key).toBe('turn:0.0')
    expect(items[1].isStreamingPlaceholder).toBe(true)
    expect(items[1].msgs).not.toContain(c)
    expect(items[1].msgs?.map((m) => m.id)).toEqual([STREAMING_PLACEHOLDER_ID])
    expect(items[1].msg.sessionId).toBe(c.sessionId)
  })

  it('C-6 metadata 为 null / 没有该标记 / 标记为 false → 按普通助手消息分组（并入前面的工具卡）', () => {
    // 判据是 `metadata?.isCompactionSummary` 的真值：三种「不是摘要」的写法都走普通分组
    const variants: Array<AssistantMessage['metadata']> = [null, {}, { isCompactionSummary: false }]
    for (const metadata of variants) {
      const m1 = agentMsg('m1', { tools: 1 })
      const m2: AssistantMessage = { ...agentMsg('m2'), metadata }
      const items = buildVisibleItems([m1, m2], false)
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({ key: 'turn:0.0', msgs: [m1, m2] })
      expect(items[0].msg.id).toBe('m2')
    }
  })
})

/**
 * 乐观占位（`pending`）—— 正在发送、后端还没落库的那条用户消息。
 *
 * 它在列表里的位置是一条呈现契约：**末尾、流式占位卡之前**，且**不并进上一张没收口的
 * 助手卡**。并进去的话，新一轮的那句话会画在上一轮的过程区里；排在流式卡之后则会
 * 变成「答完了才显示问题」。
 */
describe('buildVisibleItems —— 乐观占位', () => {
  it('UIF-U-1 排在末尾、流式卡之前，且不并入上一张没收口的助手卡', () => {
    const a1 = agentMsg('a1', { tools: 1 })
    const pending = pendingPromptMessage(SID, '新的一句')
    const items = buildVisibleItems([userMsg('u1'), a1], true, pending)

    expect(items.map((i) => i.key)).toEqual(['u1', 'turn:1.0', PENDING_PROMPT_ID, 'turn:2.0'])
    // a1 那张卡在占位之前就收口了：它是上一轮的，既不是流式卡也不该把占位卷进去
    expect(items[1].isStreamingPlaceholder).toBeUndefined()
    expect(items[1].msgs?.map((m) => m.id)).toEqual(['a1'])
    // 占位自成一项，msg 就是它本身
    expect(items[2].msg).toBe(pending)
    expect(items[2].msgs).toBeUndefined()
    // 流式卡另起一组，只有它自己
    expect(items[3].isStreamingPlaceholder).toBe(true)
    expect(items[3].msgs).toHaveLength(1)
    expect(items[3].msgs?.[0].id).toBe(STREAMING_PLACEHOLDER_ID)
  })

  it('UIF-U-2 不传 pending 时逐项与改前一致（null / undefined / 不传三者等价）', () => {
    // 回归：第三个参数是后加的，「没有占位」这条主路径上一个字节都不该变
    const msgs: ChatMessage[] = [
      userMsg('u1'),
      agentMsg('m1', { tools: 1 }),
      agentMsg('m2'),
      compactionMsg('c'),
      errMsg('e1')
    ]
    const bare = buildVisibleItems(msgs, false)
    expect(buildVisibleItems(msgs, false, null)).toEqual(bare)
    expect(buildVisibleItems(msgs, false, undefined)).toEqual(bare)

    expect(bare.map((i) => i.key)).toEqual(['u1', 'turn:1.0', 'c', 'e1'])
    expect(bare.map((i) => i.msg.id)).toEqual(['u1', 'm2', 'c', 'e1'])
  })

  it('UIF-U-3 非流式时占位就是最后一项，不凭空造出流式卡', () => {
    const items = buildVisibleItems(
      [userMsg('u1'), agentMsg('m1')],
      false,
      pendingPromptMessage(SID, '刚发出去')
    )
    expect(items.at(-1)?.key).toBe(PENDING_PROMPT_ID)
    expect(items.map((i) => i.msg.id)).not.toContain(STREAMING_PLACEHOLDER_ID)
  })

  it('UIF-U-4 消息列表为空时，流式占位卡的 sessionId 取自 pending', () => {
    // 空列表 + 流式：sessionId 只剩 pending 这一个来源（G-5 里没有它时回落空串），
    // 而 AssistantBubble 要靠它读本会话的流式状态
    const items = buildVisibleItems([], true, pendingPromptMessage(SID, '会话里的第一句'))
    expect(items.map((i) => i.key)).toEqual([PENDING_PROMPT_ID, 'turn:1.0'])
    expect(items[1].msg.sessionId).toBe(SID)
  })
})

/**
 * 一张助手卡从「刚按下发送」到「这一轮写完」，里面的消息 id 要换三次；它的 key 一次都不能换 ——
 * 换了就是整张卡重挂载：展开的工具卡 / 思考块被折回去，卡里的交互图（```interactive）整块重载。
 * 从前 key 取组首消息 id，纯文字回复收尾那一刻占位本身就是组首，于是恰好在第 3 步换了 key
 * （chat-interactive e2e 的 E-4b）。
 */
describe('buildVisibleItems —— 助手卡的 key 从流式到落定不变', () => {
  const cardKey = (items: ReturnType<typeof buildVisibleItems>): string | undefined =>
    items.find((i) => i.msgs !== undefined)?.key

  it('K-1 纯文字的一轮：乐观占位 → 落库的用户消息 → 流式占位 → 真实终答，卡的 key 始终一样', () => {
    const history: ChatMessage[] = [userMsg('u0'), agentMsg('a0')]
    const sending = buildVisibleItems(history, true, pendingPromptMessage(SID, '问一句'))
    const accepted = buildVisibleItems([...history, userMsg('u1')], true)
    const settled = buildVisibleItems([...history, userMsg('u1'), agentMsg('a1')], false)
    const last = (items: ReturnType<typeof buildVisibleItems>): string => items.at(-1)!.key
    expect(last(sending)).toBe(last(accepted))
    expect(last(accepted)).toBe(last(settled))
    // 上一轮那张卡的 key 在三个时刻都没动
    expect(cardKey(sending)).toBe(cardKey(settled))
  })

  it('K-2 带工具的一轮：第一条落库的助手消息并进流式卡、再到终答，key 不变', () => {
    const history: ChatMessage[] = [userMsg('u1')]
    const placeholderOnly = buildVisibleItems(history, true)
    const withTool = buildVisibleItems([...history, agentMsg('m1', { tools: 1 })], true)
    const settled = buildVisibleItems(
      [...history, agentMsg('m1', { tools: 1 }), agentMsg('m2')],
      false
    )
    expect(placeholderOnly.at(-1)!.key).toBe(withTool.at(-1)!.key)
    expect(withTool.at(-1)!.key).toBe(settled.at(-1)!.key)
    expect(settled.at(-1)!.msgs?.map((m) => m.id)).toEqual(['m1', 'm2'])
  })

  it('K-3 key 互不相同：同一轮里收口后又来的卡、各轮之间、与消息 id 都不撞', () => {
    const items = buildVisibleItems(
      [
        userMsg('u1'),
        agentMsg('m1'),
        agentMsg('m2'),
        errMsg('e1'),
        agentMsg('m3'),
        userMsg('u2'),
        agentMsg('m4')
      ],
      true
    )
    const keys = items.map((i) => i.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toEqual([
      'u1',
      'turn:1.0',
      'turn:1.1',
      'e1',
      'turn:1.2',
      'u2',
      'turn:2.0',
      'turn:2.1'
    ])
  })
})

/**
 * 运行中的会话每落盘一步整张列表都要重建；没变的项若每次都是新对象，每张助手卡的 memo 全数失效、屏幕上每张卡都
 * 重新解析自己的 markdown。按身份缓存之后只有真变了的那几项是新的。命中的条件：同一条消息对象（助手项看组首），
 * 且 key、流式标记、组内消息逐个相同 —— 少一条都会把旧项错当成新项交出去（key 错了是重挂载，msgs 错了是画旧内容）。
 */
describe('buildVisibleItems —— 项的复用', () => {
  type Items = ReturnType<typeof buildVisibleItems>

  it('IR-1 同一份 messages 连建两次：每一项都是上一次的同一个对象，助手项的 msgs 也是同一个数组', () => {
    const messages: ChatMessage[] = [
      userMsg('ir1-u1'),
      agentMsg('ir1-m1', { tools: 1 }),
      agentMsg('ir1-m2'),
      errMsg('ir1-e1'),
      compactionMsg('ir1-c'),
      userMsg('ir1-u2'),
      agentMsg('ir1-m3')
    ]
    const first = buildVisibleItems(messages, false)
    const second = buildVisibleItems(messages, false)
    expect(second).toHaveLength(first.length)
    second.forEach((item, i) => {
      expect(item, `第 ${i} 项`).toBe(first[i])
      expect(item.msgs, `第 ${i} 项的 msgs`).toBe(first[i].msgs)
    })
  })

  it('IR-2 末尾追加一条用户消息（新数组、原来的对象）：之前的项都复用，新那一项是新的', () => {
    const u1 = userMsg('ir2-u1')
    const m1 = agentMsg('ir2-m1', { tools: 1 })
    const m2 = agentMsg('ir2-m2')
    const before = buildVisibleItems([u1, m1, m2], false)
    const u2 = userMsg('ir2-u2')
    const after = buildVisibleItems([u1, m1, m2, u2], false)
    expect(after).toHaveLength(3)
    expect(after[0]).toBe(before[0])
    expect(after[1]).toBe(before[1])
    expect(after[2].msg).toBe(u2)
    expect(before).not.toContain(after[2])
  })

  it('IR-3 组末条换成同 id 的新对象（块变了）：卡是新项、msgs 是新数组，末条与 msg 都是新对象，key 不变', () => {
    const u1 = userMsg('ir3-u1')
    const m1 = agentMsg('ir3-m1', { tools: 1 })
    const m2 = agentMsg('ir3-m2')
    const before = buildVisibleItems([u1, m1, m2], false)
    const m2b: AssistantMessage = { ...m2, blocks: [{ type: 'text', text: 'changed' }] }
    const after = buildVisibleItems([u1, m1, m2b], false)
    expect(after[0]).toBe(before[0])
    expect(after[1]).not.toBe(before[1])
    expect(after[1].msgs).not.toBe(before[1].msgs)
    expect(after[1].msgs![0]).toBe(m1)
    expect(after[1].msgs![1]).toBe(m2b)
    expect(after[1].msg).toBe(m2b)
    expect(after[1].key).toBe('turn:1.0')
    expect(after[1].key).toBe(before[1].key)
  })

  it('IR-4 组首换成同 id 的新对象：新项，msgs[0] 是新对象', () => {
    const u1 = userMsg('ir4-u1')
    const m1 = agentMsg('ir4-m1', { tools: 1 })
    const m2 = agentMsg('ir4-m2')
    const before = buildVisibleItems([u1, m1, m2], false)
    const m1b: AssistantMessage = { ...m1, blocks: [...m1.blocks] }
    const after = buildVisibleItems([u1, m1b, m2], false)
    expect(after[1]).not.toBe(before[1])
    expect(after[1].msgs![0]).toBe(m1b)
    expect(after[1].msgs![1]).toBe(m2)
    expect(after[1].key).toBe(before[1].key)
  })

  it('IR-5 [u1, m1(工具)] → [u1, m1, m2(终答)]：卡是新项（msgs [m1, m2]、msg m2）；旧项没被改写（msgs 仍是 [m1]）', () => {
    const u1 = userMsg('ir5-u1')
    const m1 = agentMsg('ir5-m1', { tools: 1 })
    const before = buildVisibleItems([u1, m1], false)
    const oldCard = before[1]
    const m2 = agentMsg('ir5-m2')
    const after = buildVisibleItems([u1, m1, m2], false)
    expect(after[0]).toBe(before[0])
    expect(after[1]).not.toBe(oldCard)
    expect(after[1].msgs).toEqual([m1, m2])
    expect(after[1].msg).toBe(m2)
    expect(oldCard.msgs).toEqual([m1])
    expect(oldCard.msgs![0]).toBe(m1)
    expect(oldCard.msg).toBe(m1)
  })

  it('IR-6 [u1, m1(工具), m2] → [u1, m1]（末条撤回）：卡是新项，msgs 只剩 [m1]', () => {
    const u1 = userMsg('ir6-u1')
    const m1 = agentMsg('ir6-m1', { tools: 1 })
    const m2 = agentMsg('ir6-m2')
    const before = buildVisibleItems([u1, m1, m2], false)
    const after = buildVisibleItems([u1, m1], false)
    expect(after[1]).not.toBe(before[1])
    expect(after[1].msgs).toEqual([m1])
    expect(after[1].msg).toBe(m1)
  })

  it('IR-7 同一个组首、key 变了（前面多了一条用户消息 / 同一轮里前面的卡没了）：交出的是带新 key 的新项', () => {
    const u0 = userMsg('ir7-u0')
    const u1 = userMsg('ir7-u1')
    const m1 = agentMsg('ir7-m1')
    const shortList = buildVisibleItems([u1, m1], false)
    expect(shortList[1].key).toBe('turn:1.0')
    const longer = buildVisibleItems([u0, u1, m1], false)
    expect(longer[2].key).toBe('turn:2.0')
    expect(longer[2]).not.toBe(shortList[1])
    expect(longer[2].msg).toBe(m1)

    const v1 = userMsg('ir7-v1')
    const n1 = agentMsg('ir7-n1')
    const n2 = agentMsg('ir7-n2')
    const both = buildVisibleItems([v1, n1, n2], false)
    expect(both[2].key).toBe('turn:1.1')
    const onlySecond = buildVisibleItems([v1, n2], false)
    expect(onlySecond[1].key).toBe('turn:1.0')
    expect(onlySecond[1]).not.toBe(both[2])
    expect(onlySecond[1].msg).toBe(n2)
  })

  it('IR-8 流式标记不同就不复用：流式 → 落定 → 落定 → 流式，只有两次落定之间复用', () => {
    const u1 = userMsg('ir8-u1')
    const m1 = agentMsg('ir8-m1', { tools: 1 })
    const messages: ChatMessage[] = [u1, m1]
    const last = (items: Items): Items[number] => items.at(-1)!

    const A = last(buildVisibleItems(messages, true))
    expect(A.isStreamingPlaceholder).toBe(true)

    const B = last(buildVisibleItems(messages, false))
    expect(B.key).toBe(A.key)
    expect('isStreamingPlaceholder' in B).toBe(false)
    expect(B.msgs).toEqual([m1])
    expect(B).not.toBe(A)

    const C = last(buildVisibleItems(messages, false))
    expect(C).toBe(B)

    const D = last(buildVisibleItems(messages, true))
    expect(D.isStreamingPlaceholder).toBe(true)
    expect(D).not.toBe(B)
    expect(D.key).toBe(B.key)
  })

  it('IR-9 单条项（用户 / 错误 / 压缩摘要 / 乐观占位）：同一个对象 → 同一个项；同 id 的新对象 → 新项、msg 是新对象、key 不变', () => {
    const u1 = userMsg('ir9-u1')
    const e1 = errMsg('ir9-e1')
    const c1 = compactionMsg('ir9-c')
    const pending = pendingPromptMessage(SID, 'sending')
    const before = buildVisibleItems([u1, e1, c1], false, pending)
    const again = buildVisibleItems([u1, e1, c1], false, pending)
    again.forEach((item, i) => expect(item, `第 ${i} 项`).toBe(before[i]))

    const u1b: UserTextMessage = { ...u1 }
    const pendingB = pendingPromptMessage(SID, 'sending')
    const after = buildVisibleItems([u1b, e1, c1], false, pendingB)
    expect(after[0]).not.toBe(before[0])
    expect(after[0].msg).toBe(u1b)
    expect(after[0].key).toBe(before[0].key)
    expect(after[1]).toBe(before[1])
    expect(after[2]).toBe(before[2])
    expect(after[3]).not.toBe(before[3])
    expect(after[3].msg).toBe(pendingB)
    expect(after[3].key).toBe(PENDING_PROMPT_ID)
  })

  it('IR-10 两份列表来回交替：每次 key 都对，旧项不会串到另一份里', () => {
    const u0 = userMsg('ir10-u0')
    const u1 = userMsg('ir10-u1')
    const m1 = agentMsg('ir10-m1')
    const keysOf = (items: Items): string[] => items.map((i) => i.key)
    for (let round = 0; round < 3; round++) {
      const long = buildVisibleItems([u0, u1, m1], false)
      expect(keysOf(long), `第 ${round} 轮 · 长`).toEqual(['ir10-u0', 'ir10-u1', 'turn:2.0'])
      expect(long[2].msgs).toEqual([m1])
      const short = buildVisibleItems([u1, m1], false)
      expect(keysOf(short), `第 ${round} 轮 · 短`).toEqual(['ir10-u1', 'turn:1.0'])
      expect(short[1].msgs).toEqual([m1])
      expect(short[1]).not.toBe(long[2])
    }
  })

  it('IR-11 缓存热了之后，输出与一份深拷贝（全是新对象）建出来的逐项相等', () => {
    const messages: ChatMessage[] = [
      userMsg('ir11-u1'),
      agentMsg('ir11-m1', { tools: 2 }),
      agentMsg('ir11-m2'),
      compactionMsg('ir11-c'),
      errMsg('ir11-e1'),
      userMsg('ir11-u2'),
      agentMsg('ir11-m3', { tools: 1 })
    ]
    buildVisibleItems(messages, true)
    const warm = buildVisibleItems(messages, false)
    const cold = buildVisibleItems(structuredClone(messages), false)
    expect(warm).toEqual(cold)
    expect(warm[1]).not.toBe(cold[1])
  })
})

describe('buildVisibleItems —— 排队气泡', () => {
  const q = (
    submissionId: number,
    mode: 'steer' | 'followUp',
    text: string,
    imageCount = 0
  ): { submissionId: number; mode: 'steer' | 'followUp'; text: string; imageCount: number } => ({
    submissionId,
    mode,
    text,
    imageCount
  })

  it('QB-1 排在最末尾（流式占位卡之后），立即在前、追加在后，档内按收件箱次序', () => {
    const items = buildVisibleItems(
      [userMsg('qb1-u'), agentMsg('qb1-m', { tools: 1 })],
      true,
      null,
      [q(3, 'followUp', 'b'), q(4, 'steer', 'a'), q(5, 'steer', 'c')]
    )
    expect(items.map((i) => i.key)).toEqual([
      'qb1-u',
      'turn:1.0',
      'queued:4',
      'queued:5',
      'queued:3'
    ])
    expect(items[1].isStreamingPlaceholder).toBe(true)
    expect(items.slice(2).map((i) => i.queued?.submissionId)).toEqual([4, 5, 3])
  })

  it('QB-2 占位消息：用户文本形状、id 即 key、createdAt 0（不招来「新内容」分隔线）', () => {
    const [u, item] = buildVisibleItems([userMsg('qb2-u')], false, null, [q(7, 'steer', 'hi', 2)])
    expect(u.queued).toBeUndefined()
    expect(item.msg).toMatchObject({
      id: 'queued:7',
      sessionId: SID,
      role: 'user',
      type: 'text',
      content: 'hi',
      createdAt: 0
    })
    expect(item.queued).toEqual(q(7, 'steer', 'hi', 2))
  })

  it('QB-3 不算轮次：排着的气泡不改助手卡的 key；空队列与不给一样', () => {
    const messages = [userMsg('qb3-u'), agentMsg('qb3-m', { tools: 1 })]
    const withQueue = buildVisibleItems(messages, true, null, [q(8, 'steer', 'x')])
    const without = buildVisibleItems(messages, true)
    expect(withQueue.slice(0, 2).map((i) => i.key)).toEqual(without.map((i) => i.key))
    expect(buildVisibleItems(messages, true, null, [])).toEqual(without)
  })

  it('QB-4 同一条排队输入（内容没变的新对象）交回同一个项；文字或档位变了是新项', () => {
    const first = buildVisibleItems([], false, null, [q(9, 'steer', 'same')])[0]
    expect(buildVisibleItems([], false, null, [q(9, 'steer', 'same')])[0]).toBe(first)
    const edited = buildVisibleItems([], false, null, [q(9, 'steer', 'changed')])[0]
    expect(edited).not.toBe(first)
    expect(edited.msg.content).toBe('changed')
    expect(buildVisibleItems([], false, null, [q(9, 'followUp', 'changed')])[0]).not.toBe(edited)
  })
})

describe('buildVisibleItems —— keyPrefix（压缩前的历史）', () => {
  it('KP-1 助手卡的 key 带前缀、轮次从这一段自己数；用户消息 / 压缩摘要仍按 id；不给前缀 = 从前的 key', () => {
    const seg = [userMsg('kp1-u1'), agentMsg('kp1-a1'), userMsg('kp1-u2'), agentMsg('kp1-a2')]
    const items = buildVisibleItems(seg, false, null, undefined, 'compacted:9:')
    expect(items.map((i) => i.key)).toEqual([
      'kp1-u1',
      'compacted:9:turn:1.0',
      'kp1-u2',
      'compacted:9:turn:2.0'
    ])
    const plain = buildVisibleItems(structuredClone(seg), false)
    expect(plain.map((i) => i.key)).toEqual(['kp1-u1', 'turn:1.0', 'kp1-u2', 'turn:2.0'])
  })

  it('KP-2 两段压缩前的历史 + 当前上下文接在一起：所有 key 互不相同', () => {
    const older = [userMsg('kp2-u1'), agentMsg('kp2-a1', { tools: 1 }), agentMsg('kp2-a1b')]
    const newer = [
      compactionMsg('kp2-c1'),
      userMsg('kp2-u2'),
      agentMsg('kp2-a2'),
      agentMsg('kp2-a2b')
    ]
    const current = [compactionMsg('kp2-c2'), userMsg('kp2-u3'), agentMsg('kp2-a3')]
    const items = [
      ...buildVisibleItems(older, false, null, undefined, 'compacted:kp2-c1:'),
      ...buildVisibleItems(newer, false, null, undefined, 'compacted:kp2-c2:'),
      ...buildVisibleItems(current, false)
    ]
    const keys = items.map((i) => i.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toEqual([
      'kp2-u1',
      'compacted:kp2-c1:turn:1.0',
      'kp2-c1',
      'kp2-u2',
      'compacted:kp2-c2:turn:1.0',
      'compacted:kp2-c2:turn:1.1',
      'kp2-c2',
      'kp2-u3',
      'turn:1.0'
    ])
  })

  it('KP-3 一段以助手消息开头（轮次 0）也带前缀：不与当前上下文开头的 turn:0.x 撞', () => {
    const seg = [agentMsg('kp3-a0'), userMsg('kp3-u1'), agentMsg('kp3-a1')]
    const items = buildVisibleItems(seg, false, null, undefined, 'compacted:7:')
    expect(items[0].key).toBe('compacted:7:turn:0.0')
    const current = buildVisibleItems([agentMsg('kp3-cur')], false)
    expect(current[0].key).toBe('turn:0.0')
  })

  it('KP-4 往上再接一段：已经接上的那段交回同一批项对象（key 不变），新的一段在最前', () => {
    const newer = [compactionMsg('kp4-c1'), userMsg('kp4-u2'), agentMsg('kp4-a2')]
    const older = [userMsg('kp4-u1'), agentMsg('kp4-a1')]
    const build = (
      segments: { id: string; messages: ChatMessage[] }[]
    ): ReturnType<typeof buildVisibleItems> =>
      segments.flatMap((s) =>
        buildVisibleItems(s.messages, false, null, undefined, `compacted:${s.id}:`)
      )
    const first = build([{ id: 'kp4-c2', messages: newer }])
    const second = build([
      { id: 'kp4-c1', messages: older },
      { id: 'kp4-c2', messages: newer }
    ])
    expect(second.slice(older.length)).toHaveLength(first.length)
    second.slice(older.length).forEach((item, i) => {
      expect(item).toBe(first[i])
      expect(item.key).toBe(first[i].key)
    })
    expect(second.slice(0, older.length).map((i) => i.key)).toEqual([
      'kp4-u1',
      'compacted:kp4-c1:turn:1.0'
    ])
  })
})

function bgNoticeMsg(
  id: string,
  opts: {
    content?: string
    noticeKind?: NonNullable<UserTextMessage['metadata']>['noticeKind']
    createdAt?: number
  } = {}
): UserTextMessage {
  return {
    ...base(id),
    createdAt: opts.createdAt ?? 0,
    role: 'user',
    type: 'text',
    content:
      opts.content ?? `<background-task pid="${id}" status="done">echo ${id}</background-task>`,
    metadata: {
      isSystemNotice: true,
      ...(opts.noticeKind !== undefined ? { noticeKind: opts.noticeKind } : {})
    }
  }
}

function systemNoticeMsg(
  id: string,
  noticeKind: NonNullable<UserTextMessage['metadata']>['noticeKind'],
  content = 'notice'
): UserTextMessage {
  return {
    ...base(id),
    role: 'user',
    type: 'text',
    content,
    metadata: { isSystemNotice: true, noticeKind }
  }
}

function hiddenSystemNotify(id: string): ChatMessage {
  return {
    ...base(id),
    role: 'system_notify',
    type: 'notice',
    content: 'hidden',
    metadata: null
  } as unknown as ChatMessage
}

function wrappedToolBlockOf(msg: AssistantMessage): AssistantToolBlock {
  expect(msg.blocks).toHaveLength(1)
  const block = msg.blocks[0]
  expect(block.type).toBe('tool')
  return block as AssistantToolBlock
}

describe('buildVisibleItems —— 后台通知识别与对话流收纳（BG-I-01…BG-I-11）', () => {
  it('BG-I-01 夹在助手步骤之间合并为同一张卡，noticeKind 为 undefined 与 background 均生效', () => {
    for (const noticeKind of [undefined, 'background'] as const) {
      const u1 = userMsg(`bg1-u1-${String(noticeKind)}`)
      const a1 = agentMsg(`bg1-a1-${String(noticeKind)}`, { tools: 1 })
      const bg = bgNoticeMsg(`bg1-n-${String(noticeKind)}`, { noticeKind })
      const a2 = agentMsg(`bg1-a2-${String(noticeKind)}`)

      expect(isBackgroundNoticeMessage(bg)).toBe(true)

      const items = buildVisibleItems([u1, a1, bg, a2], false)
      expect(items).toHaveLength(2)
      expect(items[0].key).toBe(u1.id)
      expect(items[1].key).toBe('turn:1.0')
      expect(items[1].msg).toBe(a2)
      expect(items[1].msgs).toHaveLength(3)
      expect(items[1].msgs![0]).toBe(a1)
      expect(items[1].msgs![2]).toBe(a2)

      const wrapped = items[1].msgs![1]
      const block = wrappedToolBlockOf(wrapped)
      expect(block.toolName).toBe(BACKGROUND_NOTICE_TOOL_NAME)
      expect(backgroundNoticeOfArgs(block.args)).toBe(bg)
    }
  })

  it('BG-I-02 连续多条后台通知一并收纳并各自可还原原消息', () => {
    const u1 = userMsg('bg2-u1')
    const a1 = agentMsg('bg2-a1', { tools: 1 })
    const bg1 = bgNoticeMsg('bg2-n1')
    const bg2 = bgNoticeMsg('bg2-n2', { noticeKind: 'background' })
    const a2 = agentMsg('bg2-a2')

    const items = buildVisibleItems([u1, a1, bg1, bg2, a2], false)
    expect(items).toHaveLength(2)
    expect(items[1].key).toBe('turn:1.0')
    expect(items[1].msg).toBe(a2)
    expect(items[1].msgs).toHaveLength(4)
    expect(items[1].msgs![0]).toBe(a1)
    expect(items[1].msgs![3]).toBe(a2)
    expect(backgroundNoticeOfArgs(wrappedToolBlockOf(items[1].msgs![1]).args)).toBe(bg1)
    expect(backgroundNoticeOfArgs(wrappedToolBlockOf(items[1].msgs![2]).args)).toBe(bg2)
  })

  it('BG-I-03 前有终答或用户消息、后跟助手回复时收纳进后续助手卡开头且不递增轮次', () => {
    const u1 = userMsg('bg3-u1')
    const bg1 = bgNoticeMsg('bg3-n1')
    const a1 = agentMsg('bg3-a1')

    const afterUser = buildVisibleItems([u1, bg1, a1], false)
    expect(afterUser).toHaveLength(2)
    expect(afterUser[0].key).toBe(u1.id)
    expect(afterUser[1].key).toBe('turn:1.0')
    expect(afterUser[1].msg).toBe(a1)
    expect(afterUser[1].msgs).toHaveLength(2)
    expect(backgroundNoticeOfArgs(wrappedToolBlockOf(afterUser[1].msgs![0]).args)).toBe(bg1)
    expect(afterUser[1].msgs![1]).toBe(a1)

    const u2 = userMsg('bg3-u2')
    const a0 = agentMsg('bg3-a0')
    const bg2 = bgNoticeMsg('bg3-n2')
    const a2 = agentMsg('bg3-a2')

    const afterFinal = buildVisibleItems([u2, a0, bg2, a2], false)
    expect(afterFinal).toHaveLength(3)
    expect(afterFinal.map((i) => i.key)).toEqual([u2.id, 'turn:1.0', 'turn:1.1'])
    expect(afterFinal[1].msgs).toEqual([a0])
    expect(afterFinal[2].msgs).toHaveLength(2)
    expect(backgroundNoticeOfArgs(wrappedToolBlockOf(afterFinal[2].msgs![0]).args)).toBe(bg2)
    expect(afterFinal[2].msgs![1]).toBe(a2)
  })

  it('BG-I-04 流式续跑中收纳（含前有工具步与紧跟用户消息两种形态）', () => {
    const u1 = userMsg('bg4-u1')
    const a1 = agentMsg('bg4-a1', { tools: 1 })
    const bg1 = bgNoticeMsg('bg4-n1')

    const withPrev = buildVisibleItems([u1, a1, bg1], true)
    expect(withPrev).toHaveLength(2)
    expect(withPrev[1].key).toBe('turn:1.0')
    expect(withPrev[1].isStreamingPlaceholder).toBe(true)
    expect(withPrev[1].msg.id).toBe(STREAMING_PLACEHOLDER_ID)
    expect(withPrev[1].msgs).toHaveLength(3)
    expect(withPrev[1].msgs![0]).toBe(a1)
    expect(backgroundNoticeOfArgs(wrappedToolBlockOf(withPrev[1].msgs![1]).args)).toBe(bg1)
    expect(withPrev[1].msgs![2].id).toBe(STREAMING_PLACEHOLDER_ID)

    const u2 = userMsg('bg4-u2')
    const bg2 = bgNoticeMsg('bg4-n2')
    const onlyBg = buildVisibleItems([u2, bg2], true)
    expect(onlyBg).toHaveLength(2)
    expect(onlyBg[1].key).toBe('turn:1.0')
    expect(onlyBg[1].isStreamingPlaceholder).toBe(true)
    expect(onlyBg[1].msgs).toHaveLength(2)
    expect(backgroundNoticeOfArgs(wrappedToolBlockOf(onlyBg[1].msgs![0]).args)).toBe(bg2)
    expect(onlyBg[1].msgs![1].id).toBe(STREAMING_PLACEHOLDER_ID)
  })

  it('BG-I-05 穿透隐藏的 system_notify 判断后续助手回复与流式续跑', () => {
    const u1 = userMsg('bg5-u1')
    const a1 = agentMsg('bg5-a1', { tools: 1 })
    const bg1 = bgNoticeMsg('bg5-n1')
    const hidden1 = hiddenSystemNotify('bg5-h1')
    const a2 = agentMsg('bg5-a2')

    const settled = buildVisibleItems([u1, a1, bg1, hidden1, a2], false)
    expect(settled).toHaveLength(2)
    expect(settled[1].key).toBe('turn:1.0')
    expect(settled[1].msgs).toHaveLength(3)
    expect(settled[1].msgs![0]).toBe(a1)
    expect(backgroundNoticeOfArgs(wrappedToolBlockOf(settled[1].msgs![1]).args)).toBe(bg1)
    expect(settled[1].msgs![2]).toBe(a2)

    const bg2 = bgNoticeMsg('bg5-n2')
    const hidden2 = hiddenSystemNotify('bg5-h2')
    const streaming = buildVisibleItems([u1, a1, bg2, hidden2], true)
    expect(streaming).toHaveLength(2)
    expect(streaming[1].isStreamingPlaceholder).toBe(true)
    expect(streaming[1].msgs).toHaveLength(3)
    expect(backgroundNoticeOfArgs(wrappedToolBlockOf(streaming[1].msgs![1]).args)).toBe(bg2)
    expect(streaming[1].msgs![2].id).toBe(STREAMING_PLACEHOLDER_ID)
  })

  it('BG-I-06 末尾孤立后台通知在非流式状态下不强行并入前卡', () => {
    const u1 = userMsg('bg6-u1')
    const a1 = agentMsg('bg6-a1', { tools: 1 })
    const bg1 = bgNoticeMsg('bg6-n1')

    const items = buildVisibleItems([u1, a1, bg1], false)
    expect(items).toHaveLength(3)
    expect(items[0].msg).toBe(u1)
    expect(items[1].key).toBe('turn:1.0')
    expect(items[1].msgs).toEqual([a1])
    expect(items[2].key).toBe(bg1.id)
    expect(items[2].msg).toBe(bg1)
    expect(items[2].msgs).toBeUndefined()
  })

  it('BG-I-07 后台通知后紧跟普通用户消息 / error_event / 压缩摘要时保持独立顶层项', () => {
    const u1 = userMsg('bg7-u1')
    const u2 = userMsg('bg7-u2')
    const a1 = agentMsg('bg7-a1', { tools: 1 })
    const a2 = agentMsg('bg7-a2')
    const bgUser = bgNoticeMsg('bg7-n-user')

    const withUser = buildVisibleItems([u1, a1, bgUser, u2, a2], false)
    expect(withUser.map((i) => i.msg.id)).toEqual([u1.id, a1.id, bgUser.id, u2.id, a2.id])
    expect(withUser[2].msgs).toBeUndefined()

    const bgErr = bgNoticeMsg('bg7-n-err')
    const err1 = errMsg('bg7-e1')
    const withErr = buildVisibleItems([a1, bgErr, err1, a2], false)
    expect(withErr.map((i) => i.msg.id)).toEqual([a1.id, bgErr.id, err1.id, a2.id])
    expect(withErr[1].msgs).toBeUndefined()

    const bgComp = bgNoticeMsg('bg7-n-comp')
    const comp = compactionMsg('bg7-c1')
    const withComp = buildVisibleItems([a1, bgComp, comp, a2], false)
    expect(withComp.map((i) => i.msg.id)).toEqual([a1.id, bgComp.id, comp.id, a2.id])
    expect(withComp[1].msgs).toBeUndefined()
  })

  it('BG-I-08 后台通知后紧跟其他系统通知（如 date）再跟助手回复时保持独立顶层项', () => {
    const a1 = agentMsg('bg8-a1', { tools: 1 })
    const bg1 = bgNoticeMsg('bg8-n1')
    const dateNotice = systemNoticeMsg('bg8-date', DATE_NOTICE_KIND, '<date>2026-12-01</date>')
    const a2 = agentMsg('bg8-a2')

    const items = buildVisibleItems([a1, bg1, dateNotice, a2], false)
    expect(items.map((i) => i.msg.id)).toEqual([a1.id, bg1.id, dateNotice.id, a2.id])
    expect(items[1].msgs).toBeUndefined()
    expect(items[2].msgs).toBeUndefined()
    expect(items[3].msgs).toEqual([a2])
  })

  it('BG-I-09 其他系统通知与指令注入回归：isBackgroundNoticeMessage 为 false 并分割助手卡', () => {
    const nonBgNotices: UserTextMessage[] = [
      systemNoticeMsg('bg9-date', DATE_NOTICE_KIND),
      systemNoticeMsg('bg9-empty', EMPTY_REPLY_NOTICE_KIND),
      ...GOAL_NOTICE_TAGS.map((tag) => systemNoticeMsg(`bg9-${tag}`, tag)),
      {
        ...base('bg9-inst'),
        role: 'user',
        type: 'text',
        content: 'instruction',
        metadata: { isInstructionInjection: true }
      },
      userMsg('bg9-plain')
    ]

    for (const notice of nonBgNotices) {
      expect(isBackgroundNoticeMessage(notice)).toBe(false)
      const a1 = agentMsg(`bg9-a1-${notice.id}`, { tools: 1 })
      const a2 = agentMsg(`bg9-a2-${notice.id}`)
      const items = buildVisibleItems([a1, notice, a2], false)
      expect(items).toHaveLength(3)
      expect(items[0].msgs).toEqual([a1])
      expect(items[1].msg).toBe(notice)
      expect(items[1].msgs).toBeUndefined()
      expect(items[2].msgs).toEqual([a2])
    }
  })

  it('BG-I-10 存在乐观占位 pending + isStreaming=true 时的末尾孤立后台通知保持独立顶层项', () => {
    const u1 = userMsg('bg10-u1')
    const a1 = agentMsg('bg10-a1')
    const bg1 = bgNoticeMsg('bg10-n1')
    const pending = pendingPromptMessage(SID, 'next question')

    const items = buildVisibleItems([u1, a1, bg1], true, pending)
    expect(items.map((i) => i.msg.id)).toEqual([
      u1.id,
      a1.id,
      bg1.id,
      PENDING_PROMPT_ID,
      STREAMING_PLACEHOLDER_ID
    ])
    expect(items[2].msg).toBe(bg1)
    expect(items[2].msgs).toBeUndefined()
    expect(items[4].isStreamingPlaceholder).toBe(true)
    expect(items[4].msgs).toHaveLength(1)
    expect(items[4].msgs![0].id).toBe(STREAMING_PLACEHOLDER_ID)
  })

  it('BG-I-11 合成步骤块契约与 WeakMap 引用稳定，且不原地修改原通知消息', () => {
    const u1 = userMsg('bg11-u1')
    const a1 = agentMsg('bg11-a1', { tools: 1 })
    const bg1 = bgNoticeMsg('bg11-n1', { createdAt: 12345 })
    const bgSnapshot = structuredClone(bg1)
    const a2 = agentMsg('bg11-a2')

    const first = buildVisibleItems([u1, a1, bg1, a2], false)
    const second = buildVisibleItems([u1, a1, bg1, a2], false)

    expect(second[1]).toBe(first[1])
    expect(second[1].msgs).toBe(first[1].msgs)

    const wrapped = first[1].msgs![1]
    expect(wrapped.id).toBe(bg1.id)
    expect(wrapped.createdAt).toBe(bg1.createdAt)
    expect(wrapped.role).toBe('assistant')
    expect(wrapped.type).toBe('message')

    const block = wrappedToolBlockOf(wrapped)
    expect(block.toolCallId).toBe(`bg-notice:${bg1.id}`)
    expect(block.toolName).toBe(BACKGROUND_NOTICE_TOOL_NAME)
    expect(block.result).toBe('')
    expect(backgroundNoticeOfArgs(block.args)).toBe(bg1)

    const bg1Clone = structuredClone(bg1)
    const third = buildVisibleItems([u1, a1, bg1Clone, a2], false)
    expect(third[1]).not.toBe(first[1])
    expect(third[1].msgs![1]).not.toBe(wrapped)
    expect(backgroundNoticeOfArgs(wrappedToolBlockOf(third[1].msgs![1]).args)).toBe(bg1Clone)

    expect(bg1).toEqual(bgSnapshot)
  })
})

describe('后台通知步骤分组与历史/定位回归（BG-G-01…BG-G-02, BG-R-01…BG-R-02）', () => {
  it('BG-G-01 收纳后的后台通知参与相邻步骤分组，遇文本或运行中工具则独立成步', () => {
    const bg1 = bgNoticeMsg('bgg1-n1')
    const bg2 = bgNoticeMsg('bgg1-n2')
    const aEnd = agentMsg('bgg1-end')
    const items = buildVisibleItems([bg1, bg2, aEnd], false)
    const bgBlock1 = wrappedToolBlockOf(items[0].msgs![0])
    const bgBlock2 = wrappedToolBlockOf(items[0].msgs![1])
    const thinkingBlock: AssistantBlock = { type: 'thinking', text: 'checking' }
    const settledTool: AssistantToolBlock = {
      type: 'tool',
      toolCallId: 't-done',
      toolName: 'read',
      args: { path: 'a.ts' },
      result: 'ok'
    }
    const runningTool: AssistantToolBlock = {
      type: 'tool',
      toolCallId: 't-run',
      toolName: 'read',
      args: { path: 'b.ts' }
    }

    const mixedGroups = groupConsecutiveSteps([thinkingBlock, bgBlock1, settledTool])
    expect(mixedGroups).toHaveLength(1)
    expect(mixedGroups[0].kind).toBe('stepGroup')
    if (mixedGroups[0].kind === 'stepGroup') {
      expect(mixedGroups[0].blocks).toEqual([thinkingBlock, bgBlock1, settledTool])
    }

    const pureBgGroups = groupConsecutiveSteps([bgBlock1, bgBlock2])
    expect(pureBgGroups).toHaveLength(1)
    expect(pureBgGroups[0].kind).toBe('stepGroup')
    if (pureBgGroups[0].kind === 'stepGroup') {
      expect(pureBgGroups[0].blocks).toEqual([bgBlock1, bgBlock2])
    }

    const textSandwiched = groupConsecutiveSteps([
      { type: 'text', text: 'before' },
      bgBlock1,
      { type: 'text', text: 'after' }
    ])
    expect(textSandwiched.map((g) => g.kind)).toEqual(['single', 'single', 'single'])
    if (textSandwiched[1].kind === 'single') {
      expect(textSandwiched[1].block).toBe(bgBlock1)
    }

    const withRunning = groupConsecutiveSteps([bgBlock1, runningTool])
    expect(withRunning.map((g) => g.kind)).toEqual(['stepGroup'])
    const withRunningSeparate = groupConsecutiveSteps([bgBlock1, runningTool], {
      keepRunningSeparate: true
    })
    expect(withRunningSeparate.map((g) => g.kind)).toEqual(['single', 'single'])
    if (withRunningSeparate[0].kind === 'single') {
      expect(withRunningSeparate[0].block).toBe(bgBlock1)
    }
  })

  it('BG-G-02 uniformToolName 判定：纯后台通知返回合成工具名，混排返回 null', () => {
    const bg1 = bgNoticeMsg('bgg2-n1')
    const bg2 = bgNoticeMsg('bgg2-n2')
    const items = buildVisibleItems([bg1, bg2, agentMsg('bgg2-end')], false)
    const bgBlock1: StepBlock = wrappedToolBlockOf(items[0].msgs![0])
    const bgBlock2: StepBlock = wrappedToolBlockOf(items[0].msgs![1])
    const thinkingBlock: StepBlock = { type: 'thinking', text: 'hmm' }
    const readBlock: StepBlock = {
      type: 'tool',
      toolCallId: 'bgg2-r1',
      toolName: 'read',
      result: 'ok'
    }

    expect(uniformToolName([bgBlock1, bgBlock2])).toBe(BACKGROUND_NOTICE_TOOL_NAME)
    expect(uniformToolName([thinkingBlock, bgBlock1])).toBeNull()
    expect(uniformToolName([bgBlock1, readBlock])).toBeNull()
  })

  it('BG-R-01 用户历史索引跳过独立与已收纳的后台通知，ordinal 与 itemIndex 准确', () => {
    const u1 = userMsg('bgr1-u1')
    const a1 = agentMsg('bgr1-a1', { tools: 1 })
    const bg1 = bgNoticeMsg('bgr1-bg1')
    const a2 = agentMsg('bgr1-a2')
    const bg2 = bgNoticeMsg('bgr1-bg2')
    const u2 = userMsg('bgr1-u2')
    const a3 = agentMsg('bgr1-a3')

    const items = buildVisibleItems([u1, a1, bg1, a2, bg2, u2, a3], false)
    expect(items.map((i) => i.msg.id)).toEqual([u1.id, a2.id, bg2.id, u2.id, a3.id])

    const entries = buildUserHistoryEntries(items, 0, [])
    expect(entries.map((e) => e.id)).toEqual([u1.id, u2.id])
    expect(entries.map((e) => e.ordinal)).toEqual([1, 2])
    expect(entries.map((e) => e.itemIndex)).toEqual([0, 3])
  })

  it('BG-R-02 按消息 ID 查找可见项与新内容锚点均可命中含后台通知的助手卡', () => {
    const u1: UserTextMessage = { ...userMsg('bgr2-u1'), createdAt: 100 }
    const a1: AssistantMessage = { ...agentMsg('bgr2-a1', { tools: 1 }), createdAt: 150 }
    const bg1 = bgNoticeMsg('bgr2-bg1', { createdAt: 200 })
    const a2: AssistantMessage = { ...agentMsg('bgr2-a2'), createdAt: 300 }

    const items = buildVisibleItems([u1, a1, bg1, a2], false)
    const indexOfMessage = (id: string): number =>
      items.findIndex((item) => item.msg.id === id || item.msgs?.some((m) => m.id === id))

    expect(indexOfMessage(bg1.id)).toBe(1)
    expect(indexOfMessage(a1.id)).toBe(1)
    expect(indexOfMessage(a2.id)).toBe(1)

    const cardStartsWithBg = buildVisibleItems([u1, bg1, a2], false)
    expect(cardStartsWithBg).toHaveLength(2)
    expect(cardStartsWithBg[1].msgs![0].createdAt).toBe(200)
    expect(newContentIndex(cardStartsWithBg, 200)).toBe(1)
    expect(newContentIndex(cardStartsWithBg, 201)).toBe(-1)
  })
})

function dateNoticeMsg(id: string, noticeDate = '2026-12-02'): UserTextMessage {
  return {
    ...base(id),
    role: 'user',
    type: 'text',
    content: `<date-change>Today is ${noticeDate}.</date-change>`,
    metadata: {
      isSystemNotice: true,
      noticeKind: DATE_NOTICE_KIND,
      noticeDate
    }
  }
}

describe('buildVisibleItems —— 日期变更通知与用户消息合并（DN-I-01…DN-I-05）', () => {
  it('DN-I-01 [dateNotice, userMsg] 合并为单个 VisibleItem，中间夹杂忽略的 system_notify 仍正常合并', () => {
    const d1 = dateNoticeMsg('dn1-d1')
    const u1 = userMsg('dn1-u1')
    const merged = buildVisibleItems([d1, u1], false)
    expect(merged).toHaveLength(1)
    expect(merged[0].key).toBe(u1.id)
    expect(merged[0].msg).toBe(u1)
    expect(merged[0].dateNotice).toBe(d1)

    const d2 = dateNoticeMsg('dn1-d2')
    const hidden = hiddenSystemNotify('dn1-h1')
    const u2 = userMsg('dn1-u2')
    const withHidden = buildVisibleItems([d2, hidden, u2], false)
    expect(withHidden).toHaveLength(1)
    expect(withHidden[0].key).toBe(u2.id)
    expect(withHidden[0].msg).toBe(u2)
    expect(withHidden[0].dateNotice).toBe(d2)
  })

  it('DN-I-02 乐观占位 pending 合并日期通知，且三阶段后续助手卡 key（turn:2.0）稳定不变', () => {
    const u1 = userMsg('dn2-u1')
    const a1 = agentMsg('dn2-a1')
    const d1 = dateNoticeMsg('dn2-d1')
    const u2 = userMsg('dn2-u2')
    const pending = pendingPromptMessage(SID, 'good morning')

    const stage1 = buildVisibleItems([u1, a1], true, pending)
    const stage2 = buildVisibleItems([u1, a1, d1], true, pending)
    const stage3 = buildVisibleItems([u1, a1, d1, u2], true)

    expect(stage2.map((i) => i.key)).toEqual([u1.id, 'turn:1.0', PENDING_PROMPT_ID, 'turn:2.0'])
    expect(stage2[2].msg).toBe(pending)
    expect(stage2[2].dateNotice).toBe(d1)

    expect(stage1.at(-1)!.key).toBe('turn:2.0')
    expect(stage2.at(-1)!.key).toBe('turn:2.0')
    expect(stage3.at(-1)!.key).toBe('turn:2.0')
    expect(stage3[2].msg).toBe(u2)
    expect(stage3[2].dateNotice).toBe(d1)
  })

  it('DN-I-03 合并前先收口前序未收口助手卡，不吞掉也不错位', () => {
    const u1 = userMsg('dn3-u1')
    const a1 = agentMsg('dn3-a1', { tools: 1 })
    const d1 = dateNoticeMsg('dn3-d1')
    const u2 = userMsg('dn3-u2')
    const a2 = agentMsg('dn3-a2')

    const items = buildVisibleItems([u1, a1, d1, u2, a2], false)
    expect(items.map((i) => i.key)).toEqual([u1.id, 'turn:1.0', u2.id, 'turn:2.0'])
    expect(items[1].msgs).toEqual([a1])
    expect(items[2].msg).toBe(u2)
    expect(items[2].dateNotice).toBe(d1)
    expect(items[3].msgs).toEqual([a2])
  })

  it('DN-I-04 非普通用户消息前的日期通知回退为独立项（孤立末尾 / 助手 / 错误 / 其他通知 / 连续日期通知）', () => {
    // ① 孤立在末尾（非流式 & 流式无 pending）
    const dEnd = dateNoticeMsg('dn4-end')
    const settledEnd = buildVisibleItems([dEnd], false)
    expect(settledEnd).toHaveLength(1)
    expect(settledEnd[0].msg).toBe(dEnd)
    expect(settledEnd[0].dateNotice).toBeUndefined()

    const streamingEnd = buildVisibleItems([dEnd], true)
    expect(streamingEnd).toHaveLength(2)
    expect(streamingEnd[0].msg).toBe(dEnd)
    expect(streamingEnd[0].dateNotice).toBeUndefined()
    expect(streamingEnd[1].isStreamingPlaceholder).toBe(true)

    // ② 后跟助手消息
    const dAsst = dateNoticeMsg('dn4-asst')
    const a1 = agentMsg('dn4-a1')
    const withAsst = buildVisibleItems([dAsst, a1], false)
    expect(withAsst.map((i) => i.msg.id)).toEqual([dAsst.id, a1.id])
    expect(withAsst[0].dateNotice).toBeUndefined()
    expect(withAsst[1].msgs).toEqual([a1])

    // ③ 后跟 error_event
    const dErr = dateNoticeMsg('dn4-err')
    const e1 = errMsg('dn4-e1')
    const withErr = buildVisibleItems([dErr, e1], false)
    expect(withErr.map((i) => i.msg.id)).toEqual([dErr.id, e1.id])
    expect(withErr[0].dateNotice).toBeUndefined()
    expect(withErr[1].dateNotice).toBeUndefined()

    // ④ 后跟后台通知 / empty-reply / goal-* / isInstructionInjection
    const nonUserFollowers: UserTextMessage[] = [
      bgNoticeMsg('dn4-bg'),
      systemNoticeMsg('dn4-empty', EMPTY_REPLY_NOTICE_KIND),
      ...GOAL_NOTICE_TAGS.map((tag) => systemNoticeMsg(`dn4-${tag}`, tag)),
      {
        ...base('dn4-inst'),
        role: 'user',
        type: 'text',
        content: 'instructions',
        metadata: { isInstructionInjection: true }
      }
    ]
    for (const follower of nonUserFollowers) {
      const d = dateNoticeMsg(`dn4-before-${follower.id}`)
      const items = buildVisibleItems([d, follower], false)
      expect(items.map((i) => i.msg.id)).toEqual([d.id, follower.id])
      expect(items[0].dateNotice).toBeUndefined()
      expect(items[1].dateNotice).toBeUndefined()
    }

    // ⑤ 连续两条日期通知：[d1, d2, u1] → d1 独立、d2 与 u1 合并；[d1, d2] 孤立 → 两者均独立
    const d1 = dateNoticeMsg('dn4-c1', '2026-12-01')
    const d2 = dateNoticeMsg('dn4-c2', '2026-12-02')
    const u1 = userMsg('dn4-u1')
    const chained = buildVisibleItems([d1, d2, u1], false)
    expect(chained).toHaveLength(2)
    expect(chained[0].msg).toBe(d1)
    expect(chained[0].dateNotice).toBeUndefined()
    expect(chained[1].msg).toBe(u1)
    expect(chained[1].dateNotice).toBe(d2)

    const chainedTail = buildVisibleItems([d1, d2], false)
    expect(chainedTail).toHaveLength(2)
    expect(chainedTail[0].msg).toBe(d1)
    expect(chainedTail[0].dateNotice).toBeUndefined()
    expect(chainedTail[1].msg).toBe(d2)
    expect(chainedTail[1].dateNotice).toBeUndefined()
  })

  it('DN-I-05 用户历史索引、消息 ID 定位与 singleItemCache 引用稳定性', () => {
    const dSolo = dateNoticeMsg('dn5-dsolo', '2026-12-01')
    const a0 = agentMsg('dn5-a0')
    const dMerged = dateNoticeMsg('dn5-dmerged', '2026-12-02')
    const u1 = userMsg('dn5-u1')
    const a1 = agentMsg('dn5-a1')
    const u2 = userMsg('dn5-u2')

    const items = buildVisibleItems([dSolo, a0, dMerged, u1, a1, u2], false)
    // items: [dSolo, turn:1.0(a0), u1(dateNotice:dMerged), turn:2.0(a1), u2]
    expect(items.map((i) => i.msg.id)).toEqual([dSolo.id, a0.id, u1.id, a1.id, u2.id])

    // ① buildUserHistoryEntries 仅索引真实用户消息，ordinal 与 itemIndex 准确
    const entries = buildUserHistoryEntries(items, 0, [])
    expect(entries.map((e) => e.id)).toEqual([u1.id, u2.id])
    expect(entries.map((e) => e.ordinal)).toEqual([1, 2])
    expect(entries.map((e) => e.itemIndex)).toEqual([2, 4])

    // ② 合并项同时暴露 msg.id 与 dateNotice.id，按任一 ID 查项均命中同一项下标
    const findIndexById = (id: string): number =>
      items.findIndex(
        (item) =>
          item.msg.id === id || item.dateNotice?.id === id || item.msgs?.some((m) => m.id === id)
      )
    expect(items[2].msg.id).toBe(u1.id)
    expect(items[2].dateNotice?.id).toBe(dMerged.id)
    expect(findIndexById(u1.id)).toBe(2)
    expect(findIndexById(dMerged.id)).toBe(2)

    // ③ singleItemCache 引用稳定性
    const cacheU = userMsg('dn5-cache-u')
    const cacheD1 = dateNoticeMsg('dn5-cache-d1', '2026-12-02')
    const cacheD2 = dateNoticeMsg('dn5-cache-d2', '2026-12-03')
    const extraA = agentMsg('dn5-cache-a')

    const first = buildVisibleItems([cacheD1, cacheU], false)
    const second = buildVisibleItems([cacheD1, cacheU], false)
    const appended = buildVisibleItems([cacheD1, cacheU, extraA], false)
    expect(second[0]).toBe(first[0])
    expect(appended[0]).toBe(first[0])

    const oldItem = first[0]
    const replaced = buildVisibleItems([cacheD2, cacheU], false)
    expect(replaced[0]).not.toBe(oldItem)
    expect(replaced[0].dateNotice).toBe(cacheD2)
    expect(oldItem.dateNotice).toBe(cacheD1)

    const removed = buildVisibleItems([cacheU], false)
    expect(removed[0]).not.toBe(replaced[0])
    expect(removed[0].dateNotice).toBeUndefined()
    expect(oldItem.dateNotice).toBe(cacheD1)
  })
})

function envChangeNoticeMsg(
  id: string,
  opts: { envId?: string; envName?: string; content?: string } = {}
): UserTextMessage {
  const envId = opts.envId ?? 'env-alpine'
  const envName = opts.envName ?? 'Alpine Dev'
  return {
    ...base(id),
    role: 'user',
    type: 'text',
    content:
      opts.content ??
      `<environment-change>\nThe runtime environment for this conversation has switched to: ${envName}.\n</environment-change>`,
    metadata: {
      isSystemNotice: true,
      noticeKind: ENV_CHANGE_NOTICE_KIND,
      noticeEnvId: envId,
      noticeEnvName: envName
    }
  }
}

describe('buildVisibleItems —— 运行环境变更通知与用户消息合并（ECI-01…ECI-07）', () => {
  it('ECI-01 isEnvChangeNoticeMessage 与 isBackgroundNoticeMessage 类型判别隔离', () => {
    const envNotice = envChangeNoticeMsg('eci1-env')
    const dateNotice = dateNoticeMsg('eci1-date')
    const bgNotice = bgNoticeMsg('eci1-bg')
    const bgNoticeExplicit = bgNoticeMsg('eci1-bg2', { noticeKind: 'background' })
    const emptyReply = systemNoticeMsg('eci1-empty', EMPTY_REPLY_NOTICE_KIND)
    const goalNotice = systemNoticeMsg('eci1-goal', GOAL_NOTICE_TAGS[0])
    const plainUser = userMsg('eci1-u')
    const asst = agentMsg('eci1-a')
    const err = errMsg('eci1-err')

    expect(isEnvChangeNoticeMessage(envNotice)).toBe(true)
    expect(isBackgroundNoticeMessage(envNotice)).toBe(false)

    for (const nonEnv of [
      dateNotice,
      bgNotice,
      bgNoticeExplicit,
      emptyReply,
      goalNotice,
      plainUser,
      asst,
      err
    ]) {
      expect(isEnvChangeNoticeMessage(nonEnv)).toBe(false)
    }
    expect(isBackgroundNoticeMessage(bgNotice)).toBe(true)
    expect(isBackgroundNoticeMessage(bgNoticeExplicit)).toBe(true)
  })

  it('ECI-02 [envNotice, userMsg] 合并为单个 VisibleItem（含中间夹杂忽略的非 error system_notify）', () => {
    const e1 = envChangeNoticeMsg('eci2-e1')
    const u1 = userMsg('eci2-u1')
    const merged = buildVisibleItems([e1, u1], false)
    expect(merged).toHaveLength(1)
    expect(merged[0].key).toBe(u1.id)
    expect(merged[0].msg).toBe(u1)
    expect(merged[0].envChangeNotice).toBe(e1)
    expect(merged[0].dateNotice).toBeUndefined()

    const e2 = envChangeNoticeMsg('eci2-e2')
    const hidden = hiddenSystemNotify('eci2-h1')
    const u2 = userMsg('eci2-u2')
    const withHidden = buildVisibleItems([e2, hidden, u2], false)
    expect(withHidden).toHaveLength(1)
    expect(withHidden[0].key).toBe(u2.id)
    expect(withHidden[0].msg).toBe(u2)
    expect(withHidden[0].envChangeNotice).toBe(e2)
  })

  it('ECI-03 乐观占位 pending 合并 envNotice，三阶段助手卡 key（turn:2.0）保持稳定', () => {
    const u1 = userMsg('eci3-u1')
    const a1 = agentMsg('eci3-a1')
    const e1 = envChangeNoticeMsg('eci3-e1')
    const u2 = userMsg('eci3-u2')
    const pending = pendingPromptMessage(SID, 'running in alpine')

    const stage1 = buildVisibleItems([u1, a1], true, pending)
    const stage2 = buildVisibleItems([u1, a1, e1], true, pending)
    const stage3 = buildVisibleItems([u1, a1, e1, u2], true)

    expect(stage2.map((i) => i.key)).toEqual([u1.id, 'turn:1.0', PENDING_PROMPT_ID, 'turn:2.0'])
    expect(stage2[2].msg).toBe(pending)
    expect(stage2[2].envChangeNotice).toBe(e1)

    expect(stage1.at(-1)!.key).toBe('turn:2.0')
    expect(stage2.at(-1)!.key).toBe('turn:2.0')
    expect(stage3.at(-1)!.key).toBe('turn:2.0')
    expect(stage3[2].msg).toBe(u2)
    expect(stage3[2].envChangeNotice).toBe(e1)
  })

  it('ECI-04 合并前先收口前序未收口助手卡', () => {
    const u1 = userMsg('eci4-u1')
    const a1 = agentMsg('eci4-a1', { tools: 1 })
    const e1 = envChangeNoticeMsg('eci4-e1')
    const u2 = userMsg('eci4-u2')
    const a2 = agentMsg('eci4-a2')

    const items = buildVisibleItems([u1, a1, e1, u2, a2], false)
    expect(items.map((i) => i.key)).toEqual([u1.id, 'turn:1.0', u2.id, 'turn:2.0'])
    expect(items[1].msgs).toEqual([a1])
    expect(items[2].msg).toBe(u2)
    expect(items[2].envChangeNotice).toBe(e1)
    expect(items[3].msgs).toEqual([a2])
  })

  it('ECI-05 与日期变更通知共存：[date, env, user] 与 [env, date, user] 均附着到同一 userMsg；孤立时各自独立', () => {
    // ① [dateNotice, envNotice, userMsg]
    const d1 = dateNoticeMsg('eci5-d1')
    const e1 = envChangeNoticeMsg('eci5-e1')
    const u1 = userMsg('eci5-u1')
    const forward = buildVisibleItems([d1, e1, u1], false)
    expect(forward).toHaveLength(1)
    expect(forward[0].key).toBe(u1.id)
    expect(forward[0].msg).toBe(u1)
    expect(forward[0].dateNotice).toBe(d1)
    expect(forward[0].envChangeNotice).toBe(e1)

    // ② [envNotice, dateNotice, userMsg]
    const e2 = envChangeNoticeMsg('eci5-e2')
    const d2 = dateNoticeMsg('eci5-d2')
    const u2 = userMsg('eci5-u2')
    const reverse = buildVisibleItems([e2, d2, u2], false)
    expect(reverse).toHaveLength(1)
    expect(reverse[0].key).toBe(u2.id)
    expect(reverse[0].msg).toBe(u2)
    expect(reverse[0].dateNotice).toBe(d2)
    expect(reverse[0].envChangeNotice).toBe(e2)

    // ③ 孤立时两者各自独立
    const d3 = dateNoticeMsg('eci5-d3')
    const e3 = envChangeNoticeMsg('eci5-e3')
    const soloForward = buildVisibleItems([d3, e3], false)
    expect(soloForward).toHaveLength(2)
    expect(soloForward[0].msg).toBe(d3)
    expect(soloForward[0].dateNotice).toBeUndefined()
    expect(soloForward[0].envChangeNotice).toBeUndefined()
    expect(soloForward[1].msg).toBe(e3)
    expect(soloForward[1].dateNotice).toBeUndefined()
    expect(soloForward[1].envChangeNotice).toBeUndefined()

    const e4 = envChangeNoticeMsg('eci5-e4')
    const d4 = dateNoticeMsg('eci5-d4')
    const soloReverse = buildVisibleItems([e4, d4], false)
    expect(soloReverse).toHaveLength(2)
    expect(soloReverse.map((i) => i.msg)).toEqual([d4, e4])
    expect(soloReverse[0].dateNotice).toBeUndefined()
    expect(soloReverse[0].envChangeNotice).toBeUndefined()
    expect(soloReverse[1].dateNotice).toBeUndefined()
    expect(soloReverse[1].envChangeNotice).toBeUndefined()
  })

  it('ECI-06 孤立兜底与连续环境通知：后跟非普通用户消息落为独立项（不并入助手 StepGroup），[e1, e2, u1] 与 [e1, e2] 正确拆分', () => {
    // ① 末尾孤立（非流式 & 流式无 pending）
    const eEnd = envChangeNoticeMsg('eci6-end')
    const settledEnd = buildVisibleItems([eEnd], false)
    expect(settledEnd).toHaveLength(1)
    expect(settledEnd[0].msg).toBe(eEnd)
    expect(settledEnd[0].envChangeNotice).toBeUndefined()

    const streamingEnd = buildVisibleItems([eEnd], true)
    expect(streamingEnd).toHaveLength(2)
    expect(streamingEnd[0].msg).toBe(eEnd)
    expect(streamingEnd[0].envChangeNotice).toBeUndefined()
    expect(streamingEnd[1].isStreamingPlaceholder).toBe(true)

    // ② 夹在助手消息之间不并入 StepGroup
    const a1 = agentMsg('eci6-a1', { tools: 1 })
    const eMid = envChangeNoticeMsg('eci6-mid')
    const a2 = agentMsg('eci6-a2')
    const withAsst = buildVisibleItems([a1, eMid, a2], false)
    expect(withAsst).toHaveLength(3)
    expect(withAsst[0].msgs).toEqual([a1])
    expect(withAsst[1].msg).toBe(eMid)
    expect(withAsst[1].msgs).toBeUndefined()
    expect(withAsst[1].envChangeNotice).toBeUndefined()
    expect(withAsst[2].msgs).toEqual([a2])

    // ③ 后跟 error_event
    const eErr = envChangeNoticeMsg('eci6-err')
    const err1 = errMsg('eci6-e1')
    const withErr = buildVisibleItems([eErr, err1], false)
    expect(withErr.map((i) => i.msg.id)).toEqual([eErr.id, err1.id])
    expect(withErr[0].envChangeNotice).toBeUndefined()
    expect(withErr[1].envChangeNotice).toBeUndefined()

    // ④ 后跟后台通知 / empty-reply / goal-* / isInstructionInjection
    const nonUserFollowers: UserTextMessage[] = [
      bgNoticeMsg('eci6-bg'),
      systemNoticeMsg('eci6-empty', EMPTY_REPLY_NOTICE_KIND),
      ...GOAL_NOTICE_TAGS.map((tag) => systemNoticeMsg(`eci6-${tag}`, tag)),
      {
        ...base('eci6-inst'),
        role: 'user',
        type: 'text',
        content: 'instructions',
        metadata: { isInstructionInjection: true }
      }
    ]
    for (const follower of nonUserFollowers) {
      const e = envChangeNoticeMsg(`eci6-before-${follower.id}`)
      const items = buildVisibleItems([e, follower], false)
      expect(items.map((i) => i.msg.id)).toEqual([e.id, follower.id])
      expect(items[0].envChangeNotice).toBeUndefined()
      expect(items[1].envChangeNotice).toBeUndefined()
    }

    // ⑤ 连续两条环境通知：[e1, e2, u1] → e1 独立、e2 挂在 u1 上；[e1, e2] → 两者均独立
    const e1 = envChangeNoticeMsg('eci6-c1', { envId: 'env-1', envName: 'Env 1' })
    const e2 = envChangeNoticeMsg('eci6-c2', { envId: 'env-2', envName: 'Env 2' })
    const u1 = userMsg('eci6-u1')
    const chained = buildVisibleItems([e1, e2, u1], false)
    expect(chained).toHaveLength(2)
    expect(chained[0].msg).toBe(e1)
    expect(chained[0].envChangeNotice).toBeUndefined()
    expect(chained[1].msg).toBe(u1)
    expect(chained[1].envChangeNotice).toBe(e2)

    const chainedTail = buildVisibleItems([e1, e2], false)
    expect(chainedTail).toHaveLength(2)
    expect(chainedTail[0].msg).toBe(e1)
    expect(chainedTail[0].envChangeNotice).toBeUndefined()
    expect(chainedTail[1].msg).toBe(e2)
    expect(chainedTail[1].envChangeNotice).toBeUndefined()
  })

  it('ECI-07 buildUserHistoryEntries 跳过独立与已合并的环境变更通知；singleItemCache 引用稳定且不污染旧项', () => {
    const eSolo = envChangeNoticeMsg('eci7-esolo')
    const a0 = agentMsg('eci7-a0')
    const eMerged = envChangeNoticeMsg('eci7-emerged')
    const u1 = userMsg('eci7-u1')
    const a1 = agentMsg('eci7-a1')
    const u2 = userMsg('eci7-u2')

    const items = buildVisibleItems([eSolo, a0, eMerged, u1, a1, u2], false)
    expect(items.map((i) => i.msg.id)).toEqual([eSolo.id, a0.id, u1.id, a1.id, u2.id])

    const entries = buildUserHistoryEntries(items, 0, [])
    expect(entries.map((e) => e.id)).toEqual([u1.id, u2.id])
    expect(entries.map((e) => e.ordinal)).toEqual([1, 2])
    expect(entries.map((e) => e.itemIndex)).toEqual([2, 4])

    // singleItemCache 引用稳定性
    const cacheU = userMsg('eci7-cache-u')
    const cacheE1 = envChangeNoticeMsg('eci7-cache-e1', { envId: 'env-1', envName: 'Env 1' })
    const cacheE2 = envChangeNoticeMsg('eci7-cache-e2', { envId: 'env-2', envName: 'Env 2' })
    const extraA = agentMsg('eci7-cache-a')

    const first = buildVisibleItems([cacheE1, cacheU], false)
    const second = buildVisibleItems([cacheE1, cacheU], false)
    const appended = buildVisibleItems([cacheE1, cacheU, extraA], false)
    expect(second[0]).toBe(first[0])
    expect(appended[0]).toBe(first[0])

    const oldItem = first[0]
    const replaced = buildVisibleItems([cacheE2, cacheU], false)
    expect(replaced[0]).not.toBe(oldItem)
    expect(replaced[0].envChangeNotice).toBe(cacheE2)
    expect(oldItem.envChangeNotice).toBe(cacheE1)

    const removed = buildVisibleItems([cacheU], false)
    expect(removed[0]).not.toBe(replaced[0])
    expect(removed[0].envChangeNotice).toBeUndefined()
    expect(oldItem.envChangeNotice).toBe(cacheE1)
  })
})
