/**
 * 收件箱的分节（纯函数，node）—— 在跑的两种（S1，2026-11-11）：
 *
 *   INB-1 一条会话归哪一节、带什么 `run`：等你回答 > agent 在干活 > 新回复 > 只剩后台命令；询问数为负按 0 算
 *   INB-2 表里有、会话列表里没有的会话不收
 *   INB-3 运行中：agent 在干活的在前，只剩后台命令的在后，各自最近动过的在前；同一时刻按建立时间，再按 id
 *   INB-4 等你回答不看在跑的种类，只按最近动过
 *   INB-5 只剩后台命令、命令表里没有它（或不给命令表）→ commands 为空
 *   INB-6 不给未读表 → 只剩后台命令的照样在运行中
 *   INB-7 归家：一家在运行中的次序跟着家里最靠前的那条会话；根停着时 rootItem 为 null
 *   INB-8 只剩后台命令、又有新回复的子会话进家里的「新回复」，这一家归新回复
 *
 * 已读历史（`read`，session_unread.readAt 持久留存）：
 *
 *   INR-1 inboxSectionsOf 区分 unread / read（read: true），各自按 since 倒序 + id 升序，忽略不在 sessions 中的已读 id
 *   INR-2 冲突优先级：asks + read → waiting；streaming/bg agent + read → running(agent)；bg resident + read → running(resident)；同时在 unread 与 read → 仅 unread
 *   INR-3 inboxFamiliesOf 混排与归类顺序：独立未读/已读按 since 倒序混排；家庭跨类优先级 waiting > running > replies
 *   INR-4 父子会话归家（已读/未读子会话按 since 倒序挂在 family.unread，仅有已读子会话时也归家）
 *   INR-5 孤儿已读子会话自成一家；read 缺省不报错且 sections.read 为 []
 *
 * 摘录与询问摘要纯函数（`lastReplyText` / `requestSummaryOf`）：
 *
 *   IS-01 lastReplyText 正常路径与去 Markdown，忽略其后 user / system_notify
 *   IS-02 lastReplyText 剥离后为空（空串/空白/闭合与未闭合围栏/图片/分隔线/表格分隔行）连续向前回退
 *   IS-03 lastReplyText 跳过压缩摘要（metadata.isCompactionSummary === true）；全为压缩摘要返回 null
 *   IS-04 lastReplyText 空数组/仅用户/全空/非字符串 content 均不抛错返回 null
 *   IS-05 requestSummaryOf 处理 choice / form / ask（有 description 去 Markdown；缺或纯空白原样返回 command）
 *   IS-06 requestSummaryOf 剥离归空兜底（ask 回退 command；choice / form 回退原始 question）
 */
import { describe, expect, it } from 'vitest'
import type { Session, SessionRunKind } from '@shuvix/chat-ui'
import type {
  AssistantMessage,
  ChatMessage,
  ErrorEventMessage,
  UserTextMessage
} from '@shuvix/chat-protocol/types/chatMessage'
import type {
  AskInputRequest,
  ChoiceInputRequest,
  FormInputRequest
} from '@shuvix/chat-protocol/types/inputRequest'
import type { SessionUnread } from '@shuvix/chat-protocol/sessionUnread'
import {
  inboxFamiliesOf,
  inboxSectionsOf,
  lastReplyText,
  requestSummaryOf,
  type InboxInput,
  type InboxSections
} from './inboxItems'

function session(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    title: `Title ${id}`,
    projectId: null,
    parentId: null,
    settings: {},
    createdAt: 1,
    updatedAt: 1,
    lastActiveAt: 1,
    ...over
  }
}
const unreadEntry = (since = 1, failed = false): SessionUnread => ({
  since,
  failed,
  manual: false
})

function sections(input: Partial<InboxInput> & { sessions: Session[] }): InboxSections {
  return inboxSectionsOf({ streaming: {}, askCounts: {}, backgroundRunKinds: {}, ...input })
}

const ids = (items: Array<{ session: { id: string } }>): string[] => items.map((i) => i.session.id)

describe('INB-1 classification', () => {
  interface Case {
    streaming?: Record<string, boolean>
    asks?: number
    bg?: SessionRunKind
    commands?: string[]
    unread?: boolean
  }
  interface Expected {
    section: 'absent' | 'waiting' | 'running' | 'unread'
    run?: SessionRunKind | null
    asks?: number
    commands?: string[]
  }
  it.each<[string, Case, Expected]>([
    ['nothing', {}, { section: 'absent' }],
    ['streaming', { streaming: { s: true } }, { section: 'running', run: 'agent' }],
    [
      'streaming false + bg resident',
      { streaming: { s: false }, bg: 'resident' },
      { section: 'running', run: 'resident' }
    ],
    ['bg agent', { bg: 'agent' }, { section: 'running', run: 'agent' }],
    [
      'bg resident + commands',
      { bg: 'resident', commands: ['a'] },
      { section: 'running', run: 'resident', commands: ['a'] }
    ],
    [
      'streaming + bg resident',
      { streaming: { s: true }, bg: 'resident' },
      { section: 'running', run: 'agent' }
    ],
    ['asks 2', { asks: 2 }, { section: 'waiting', run: null, asks: 2 }],
    [
      'asks + streaming',
      { asks: 1, streaming: { s: true } },
      { section: 'waiting', run: 'agent', asks: 1 }
    ],
    ['asks + resident', { asks: 1, bg: 'resident' }, { section: 'waiting', run: 'resident' }],
    ['asks + unread', { asks: 1, unread: true }, { section: 'waiting', run: null }],
    [
      'streaming + unread',
      { streaming: { s: true }, unread: true },
      { section: 'running', run: 'agent' }
    ],
    ['bg agent + unread', { bg: 'agent', unread: true }, { section: 'running', run: 'agent' }],
    ['resident + unread', { bg: 'resident', unread: true }, { section: 'unread' }],
    ['unread only', { unread: true }, { section: 'unread' }],
    ['askCount -1 alone', { asks: -1 }, { section: 'absent' }],
    [
      'askCount -1 + resident',
      { asks: -1, bg: 'resident' },
      { section: 'running', run: 'resident', asks: 0 }
    ]
  ])('INB-1 %s', (_label, c, expected) => {
    const result = sections({
      sessions: [session('s')],
      streaming: c.streaming ?? {},
      askCounts: c.asks === undefined ? {} : { s: c.asks },
      backgroundRunKinds: c.bg ? { s: c.bg } : {},
      backgroundCommands: c.commands ? { s: c.commands } : {},
      unread: c.unread ? { s: unreadEntry() } : {}
    })
    const where = {
      waiting: ids(result.waiting).includes('s'),
      running: ids(result.running).includes('s'),
      unread: ids(result.unread).includes('s')
    }
    expect(where).toEqual({
      waiting: expected.section === 'waiting',
      running: expected.section === 'running',
      unread: expected.section === 'unread'
    })
    const item = [...result.waiting, ...result.running].find((i) => i.session.id === 's')
    if (expected.section === 'waiting' || expected.section === 'running') {
      expect(item).toBeDefined()
      if (expected.run !== undefined) expect(item!.run).toBe(expected.run)
      if (expected.asks !== undefined) expect(item!.asks).toBe(expected.asks)
      if (expected.commands !== undefined) expect(item!.commands).toEqual(expected.commands)
    }
  })
})

describe('INB-2 sessions missing from the list', () => {
  it('INB-2 an id in the maps but not in sessions lands nowhere', () => {
    const result = sections({
      sessions: [session('present')],
      streaming: { ghost: true },
      askCounts: { ghost: 2 },
      backgroundRunKinds: { ghost: 'resident' },
      backgroundCommands: { ghost: ['x'] },
      unread: { ghost: unreadEntry() },
      read: { ghost: { ...unreadEntry(), readAt: 10 } }
    })
    expect(result).toEqual({ waiting: [], unread: [], running: [], read: [] })
  })
})

describe('INB-3 running order', () => {
  it('INB-3 agent first, then resident; most recent first; createdAt breaks a tie', () => {
    const result = sections({
      sessions: [
        session('R1', { lastActiveAt: 900, createdAt: 3 }),
        session('A1', { lastActiveAt: 100 }),
        session('R2', { lastActiveAt: 900, createdAt: 5 }),
        session('A2', { lastActiveAt: 500 })
      ],
      streaming: { A1: true },
      backgroundRunKinds: { A2: 'agent', R1: 'resident', R2: 'resident' }
    })
    expect(ids(result.running)).toEqual(['A2', 'A1', 'R2', 'R1'])
  })

  it('INB-3 equal lastActiveAt and createdAt → id ascending', () => {
    const result = sections({
      sessions: [session('c'), session('a'), session('b')],
      backgroundRunKinds: { a: 'resident', b: 'resident', c: 'resident' }
    })
    expect(ids(result.running)).toEqual(['a', 'b', 'c'])
  })
})

describe('INB-4 waiting ignores the run kind', () => {
  it('INB-4 most recent first, whatever is running', () => {
    const result = sections({
      sessions: [session('W2', { lastActiveAt: 100 }), session('W1', { lastActiveAt: 900 })],
      streaming: { W2: true },
      askCounts: { W1: 1, W2: 1 },
      backgroundRunKinds: { W1: 'resident' }
    })
    expect(ids(result.waiting)).toEqual(['W1', 'W2'])
  })
})

describe('INB-5 commands', () => {
  it('INB-5 resident with no key in backgroundCommands → []', () => {
    const result = sections({
      sessions: [session('s')],
      backgroundRunKinds: { s: 'resident' },
      backgroundCommands: { other: ['x'] }
    })
    expect(result.running[0].commands).toEqual([])
  })

  it('INB-5 backgroundCommands omitted → []', () => {
    const result = inboxSectionsOf({
      sessions: [session('s')],
      streaming: {},
      askCounts: {},
      backgroundRunKinds: { s: 'resident' }
    })
    expect(result.running[0].commands).toEqual([])
  })
})

describe('INB-6 no unread map', () => {
  it('INB-6 unread omitted → resident stays in running', () => {
    const result = inboxSectionsOf({
      sessions: [session('s')],
      streaming: {},
      askCounts: {},
      backgroundRunKinds: { s: 'resident' }
    })
    expect(ids(result.running)).toEqual(['s'])
    expect(result.unread).toEqual([])
  })
})

describe('INB-7 families', () => {
  it('INB-7 a family is ranked by its foremost member; an idle root has no rootItem', () => {
    const sessions = [
      session('X', { lastActiveAt: 900 }),
      session('Y', { lastActiveAt: 50 }),
      session('C', { parentId: 'Y', lastActiveAt: 100 })
    ]
    const result = sections({
      sessions,
      streaming: { C: true },
      backgroundRunKinds: { X: 'resident' }
    })
    const families = inboxFamiliesOf(result, sessions)
    expect(families.running.map((f) => f.root.id)).toEqual(['Y', 'X'])
    const [y, x] = families.running
    expect(y.rootItem).toBeNull()
    expect(y.running.map((i) => [i.session.id, i.run])).toEqual([['C', 'agent']])
    expect(x.rootItem?.run).toBe('resident')
  })
})

describe('INB-8 a resident child with a new reply', () => {
  it('INB-8 the child sits in family.unread; the family lands in unread', () => {
    const sessions = [session('P'), session('K', { parentId: 'P' })]
    const result = sections({
      sessions,
      backgroundRunKinds: { K: 'resident' },
      unread: { K: unreadEntry() }
    })
    const families = inboxFamiliesOf(result, sessions)
    expect(families.unread.map((f) => f.root.id)).toEqual(['P'])
    expect(families.running).toEqual([])
    const [p] = families.unread
    expect(ids(p.unread)).toEqual(['K'])
    expect(p.running).toEqual([])
  })
})

const readEntry = (since = 1, readAt = 100, failed = false): SessionUnread => ({
  since,
  failed,
  manual: false,
  readAt
})

describe('INR-1 unread and read sections', () => {
  it('INR-1 separates unread and read (read: true), sorted by since desc then id asc, ignoring missing sessions', () => {
    const u1 = unreadEntry(200)
    const u2 = unreadEntry(200)
    const u3 = unreadEntry(300)
    const r1 = readEntry(150, 500)
    const r2 = readEntry(150, 600)
    const r3 = readEntry(250, 700)

    const result = sections({
      sessions: [
        session('ub'),
        session('ua'),
        session('uc'),
        session('rb'),
        session('ra'),
        session('rc')
      ],
      unread: { ub: u1, ua: u2, uc: u3 },
      read: { rb: r1, ra: r2, rc: r3, ghost: readEntry(999, 1000) }
    })

    expect(ids(result.unread)).toEqual(['uc', 'ua', 'ub'])
    expect(ids(result.read)).toEqual(['rc', 'ra', 'rb'])
    for (const item of result.unread) {
      expect(Object.prototype.hasOwnProperty.call(item, 'read'), item.session.id).toBe(false)
    }
    for (const item of result.read) {
      expect(item.read, item.session.id).toBe(true)
    }
  })
})

describe('INR-2 conflict precedence with read history', () => {
  interface Case {
    streaming?: Record<string, boolean>
    askCounts?: Record<string, number>
    bg?: Record<string, SessionRunKind>
    unread?: Record<string, SessionUnread>
  }
  interface Expected {
    section: 'waiting' | 'running' | 'unread'
    run?: SessionRunKind
  }
  it.each<[string, Case, Expected]>([
    ['asks + read → waiting', { askCounts: { S: 1 } }, { section: 'waiting' }],
    [
      'streaming + read → running(agent)',
      { streaming: { S: true } },
      { section: 'running', run: 'agent' }
    ],
    [
      'bg agent + read → running(agent)',
      { bg: { S: 'agent' } },
      { section: 'running', run: 'agent' }
    ],
    [
      'bg resident + read → running(resident)',
      { bg: { S: 'resident' } },
      { section: 'running', run: 'resident' }
    ],
    [
      'both unread and read → unread only',
      { unread: { S: unreadEntry(500) } },
      { section: 'unread' }
    ]
  ])('INR-2 %s', (_label, c, expected) => {
    const result = sections({
      sessions: [session('S')],
      streaming: c.streaming ?? {},
      askCounts: c.askCounts ?? {},
      backgroundRunKinds: c.bg ?? {},
      unread: c.unread ?? {},
      read: { S: readEntry(200, 300) }
    })
    expect({
      waiting: ids(result.waiting),
      running: ids(result.running),
      unread: ids(result.unread),
      read: ids(result.read)
    }).toEqual({
      waiting: expected.section === 'waiting' ? ['S'] : [],
      running: expected.section === 'running' ? ['S'] : [],
      unread: expected.section === 'unread' ? ['S'] : [],
      read: []
    })
    if (expected.run) expect(result.running[0].run).toBe(expected.run)
    if (expected.section === 'unread') {
      expect(result.unread[0].unread.since).toBe(500)
      expect(Object.prototype.hasOwnProperty.call(result.unread[0], 'read')).toBe(false)
    }
  })
})

describe('INR-3 inboxFamiliesOf mixing and cross-section priority', () => {
  it('INR-3 mixes standalone unread and read by since desc; family priority is waiting > running > replies', () => {
    const sessions = [
      session('U1'),
      session('R1'),
      session('U2'),
      session('R2'),
      // 家庭 W：根已读，子在等 → 归 waiting
      session('PW'),
      session('CW', { parentId: 'PW' }),
      // 家庭 A：根已读，子在跑 → 归 running
      session('PA'),
      session('CA', { parentId: 'PA' })
    ]
    const result = sections({
      sessions,
      askCounts: { CW: 1 },
      streaming: { CA: true },
      unread: { U1: unreadEntry(400), U2: unreadEntry(200) },
      read: {
        R1: readEntry(300, 350),
        R2: readEntry(100, 150),
        PW: readEntry(500, 550),
        PA: readEntry(450, 480)
      }
    })
    const families = inboxFamiliesOf(result, sessions)
    expect(families.waiting.map((f) => f.root.id)).toEqual(['PW'])
    expect(families.waiting[0].rootUnread?.read).toBe(true)
    expect(ids(families.waiting[0].waiting)).toEqual(['CW'])

    expect(families.running.map((f) => f.root.id)).toEqual(['PA'])
    expect(families.running[0].rootUnread?.read).toBe(true)
    expect(ids(families.running[0].running)).toEqual(['CA'])

    expect(families.unread.map((f) => f.root.id)).toEqual(['U1', 'R1', 'U2', 'R2'])
    expect(families.unread.map((f) => !!f.rootUnread?.read)).toEqual([false, true, false, true])
  })
})

describe('INR-4 parent-child family grouping with read children', () => {
  it('INR-4 unread and read children sort by since desc in family.unread; read-only child still groups under idle parent', () => {
    const sessions = [
      session('P1'),
      session('K1', { parentId: 'P1' }),
      session('K2', { parentId: 'P1' }),
      session('K3', { parentId: 'P1' }),
      session('P2'),
      session('M1', { parentId: 'P2' })
    ]
    const result = sections({
      sessions,
      unread: { K2: unreadEntry(200) },
      read: { K1: readEntry(300, 310), K3: readEntry(100, 110), M1: readEntry(50, 60) }
    })
    const families = inboxFamiliesOf(result, sessions)
    expect(families.unread.map((f) => f.root.id)).toEqual(['P1', 'P2'])
    const [p1, p2] = families.unread
    expect(p1.rootUnread).toBeNull()
    expect(p1.rootItem).toBeNull()
    expect(ids(p1.unread)).toEqual(['K1', 'K2', 'K3'])
    expect(p1.unread.map((i) => !!i.read)).toEqual([true, false, true])

    expect(p2.rootUnread).toBeNull()
    expect(p2.rootItem).toBeNull()
    expect(ids(p2.unread)).toEqual(['M1'])
    expect(p2.unread[0].read).toBe(true)
  })
})

describe('INR-5 orphan read child and omitted read map', () => {
  it('INR-5 orphan read child forms its own family; omitting read yields empty sections.read without throwing', () => {
    const orphan = session('O', { parentId: 'deleted-parent' })
    const result = inboxSectionsOf({
      sessions: [orphan],
      streaming: {},
      askCounts: {},
      backgroundRunKinds: {},
      read: { O: readEntry(200, 300) }
    })
    const families = inboxFamiliesOf(result, [orphan])
    expect(families.unread).toHaveLength(1)
    expect(families.unread[0].root.id).toBe('O')
    expect(families.unread[0].rootUnread?.read).toBe(true)
    expect(families.unread[0].unread).toEqual([])

    const withoutRead = inboxSectionsOf({
      sessions: [session('S')],
      streaming: {},
      askCounts: {},
      backgroundRunKinds: {}
    })
    expect(withoutRead.read).toEqual([])
  })
})

// ─── 摘录与询问摘要（IS-01..06） ──────────────────────────────────────────────────

const userMsg = (id: string, content: string): UserTextMessage => ({
  id,
  sessionId: 'S',
  role: 'user',
  type: 'text',
  content,
  model: '',
  createdAt: 0,
  metadata: null
})

const assistantMsg = (
  id: string,
  content: string,
  metadata: AssistantMessage['metadata'] = null
): AssistantMessage => ({
  id,
  sessionId: 'S',
  role: 'assistant',
  type: 'message',
  content,
  model: 'm',
  createdAt: 0,
  blocks: content ? [{ type: 'text', text: content }] : [],
  metadata
})

const notifyMsg = (id: string, content: string): ErrorEventMessage => ({
  id,
  sessionId: 'S',
  role: 'system_notify',
  type: 'error_event',
  content,
  model: '',
  createdAt: 0,
  metadata: null
})

const askReq = (command: string, description?: string): AskInputRequest => ({
  id: 'req-ask',
  kind: 'ask',
  toolName: 'bash',
  command,
  description,
  createdAt: 0
})

const choiceReq = (question: string): ChoiceInputRequest => ({
  id: 'req-choice',
  kind: 'choice',
  toolName: 'ask',
  question,
  options: [{ label: 'A', description: '' }],
  createdAt: 0
})

const formReq = (question: string): FormInputRequest => ({
  id: 'req-form',
  kind: 'form',
  toolName: 'ask',
  question,
  fields: [{ key: 'k', label: 'K', type: 'text' }],
  createdAt: 0
})

describe('IS-01 lastReplyText normal path and Markdown stripping', () => {
  it('IS-01 returns stripped single-line text of last assistant message and ignores trailing user/system_notify', () => {
    const messages: ChatMessage[] = [
      userMsg('u1', '请总结'),
      assistantMsg('a1', '旧回复'),
      assistantMsg(
        'a2',
        '## **已完成**\n- 查看 [报告](https://example.com)\n- 凭证 `{{REDACTED_API_KEY_k3v7x2mq}}`'
      ),
      userMsg('u2', '用户追问'),
      notifyMsg('n1', 'system error notice')
    ]
    expect(lastReplyText(messages)).toBe('已完成 查看 报告 凭证 {{REDACTED_API_KEY_k3v7x2mq}}')
  })
})

describe('IS-02 lastReplyText falls back past empty-after-strip assistant messages', () => {
  it.each<[string, string]>([
    ['empty string', ''],
    ['whitespace only', '  \n\t  '],
    ['closed code fence only', '```ts\nconst x = 1\n```'],
    ['unclosed code fence only', '```ts\nconst x = 1'],
    ['image only', '![diagram](a.png)'],
    ['horizontal rule only', '---'],
    ['table separator only', '| --- | :---: |']
  ])('IS-02 falls back past %s to earlier assistant message', (_label, emptyLike) => {
    const messages: ChatMessage[] = [
      assistantMsg('a1', '**有效** 的早期回复'),
      assistantMsg('a2', emptyLike)
    ]
    expect(lastReplyText(messages)).toBe('有效 的早期回复')
  })

  it('IS-02 continuously skips multiple empty-after-strip assistant messages', () => {
    const messages: ChatMessage[] = [
      assistantMsg('a1', '> 最初有效回复'),
      assistantMsg('a2', '---'),
      assistantMsg('a3', '![](pic.png)'),
      assistantMsg('a4', '```sh\necho 1\n```'),
      assistantMsg('a5', '   ')
    ]
    expect(lastReplyText(messages)).toBe('最初有效回复')
  })
})

describe('IS-03 lastReplyText skips compaction summaries', () => {
  it('IS-03 skips trailing compaction summary and returns earlier assistant reply', () => {
    const messages: ChatMessage[] = [
      assistantMsg('a1', '**真实回复**'),
      assistantMsg('a2', '这是压缩摘要内容', { isCompactionSummary: true })
    ]
    expect(lastReplyText(messages)).toBe('真实回复')
  })

  it('IS-03 returns null when every assistant message is a compaction summary', () => {
    const messages: ChatMessage[] = [
      assistantMsg('a1', '摘要一', { isCompactionSummary: true }),
      assistantMsg('a2', '摘要二', { isCompactionSummary: true })
    ]
    expect(lastReplyText(messages)).toBeNull()
  })
})

describe('IS-04 lastReplyText empty and malformed fallbacks', () => {
  it('IS-04 returns null for empty array, user-only, or all empty-after-strip assistant messages', () => {
    expect(lastReplyText([])).toBeNull()
    expect(lastReplyText([userMsg('u1', 'hello'), notifyMsg('n1', 'err')])).toBeNull()
    expect(
      lastReplyText([
        assistantMsg('a1', '```js\n1\n```'),
        assistantMsg('a2', '![](a.png)'),
        assistantMsg('a3', '---')
      ])
    ).toBeNull()
  })

  it('IS-04 does not throw when assistant content is non-string and returns null or falls back', () => {
    const malformedUndefined = {
      ...assistantMsg('a-undef', ''),
      content: undefined
    } as unknown as ChatMessage
    const malformedNull = {
      ...assistantMsg('a-null', ''),
      content: null
    } as unknown as ChatMessage
    const malformedNum = {
      ...assistantMsg('a-num', ''),
      content: 42
    } as unknown as ChatMessage

    expect(lastReplyText([malformedUndefined, malformedNull, malformedNum])).toBeNull()
    expect(lastReplyText([assistantMsg('a1', '**正常文本**'), malformedNull])).toBe('正常文本')
  })
})

describe('IS-05 requestSummaryOf across InputRequest kinds', () => {
  it('IS-05 strips Markdown from choice and form questions', () => {
    expect(requestSummaryOf(choiceReq('请选择 **方案 A** 或 [方案 B](https://example.com)'))).toBe(
      '请选择 方案 A 或 方案 B'
    )
    expect(requestSummaryOf(formReq('请填写 `API_KEY`（_必填_）'))).toBe('请填写 API_KEY（必填）')
  })

  it('IS-05 strips Markdown from ask description when present and non-empty', () => {
    expect(requestSummaryOf(askReq('rm -rf dist', '清理 **构建目录** 中的 `dist`'))).toBe(
      '清理 构建目录 中的 dist'
    )
  })

  it('IS-05 returns raw command verbatim when ask description is missing or whitespace-only', () => {
    const cmd = 'python my_file.py --glob "**/*.ts" | grep {{REDACTED_KEY_abcd1234}}'
    expect(requestSummaryOf(askReq(cmd))).toBe(cmd)
    expect(requestSummaryOf(askReq(cmd, '   \n\t '))).toBe(cmd)
  })
})

describe('IS-06 requestSummaryOf fallback when Markdown strips to empty', () => {
  it('IS-06 ask with empty-after-strip description falls back to raw command', () => {
    const cmd = 'cat my_file.py | grep "**foo**"'
    expect(requestSummaryOf(askReq(cmd, '---'))).toBe(cmd)
    expect(requestSummaryOf(askReq(cmd, '![](a.png)'))).toBe(cmd)
  })

  it('IS-06 choice and form with empty-after-strip question fall back to raw question', () => {
    expect(requestSummaryOf(choiceReq('---'))).toBe('---')
    expect(requestSummaryOf(choiceReq('![](a.png)'))).toBe('![](a.png)')
    expect(requestSummaryOf(formReq('---'))).toBe('---')
    expect(requestSummaryOf(formReq('```sh\n```'))).toBe('```sh\n```')
  })
})
