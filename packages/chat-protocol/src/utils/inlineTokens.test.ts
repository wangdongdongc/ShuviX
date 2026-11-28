import { describe, it, expect } from 'vitest'
import type { ChatMessage, InlineToken } from '../types/chatMessage'
import { baseNameFromEntryPath } from '../knowledge'
import {
  atTokenRef,
  buildAtToken,
  buildCommandToken,
  buildPasteToken,
  inlineTokensToPlainText,
  isUserHistoryMessage,
  makeTokenMarker,
  mentionRefId,
  parseSlashCommandInput,
  rebuildDraftFromContent,
  resolveTokensForAgent,
  resolveTokensForCopy,
  segmentContent,
  sessionMentionPayload,
  summarizeUserMessageText,
  type AtMentionRef
} from './inlineTokens'
import { midRunNoteDisplay, midRunNoteToken } from '../midRunNote'

const atToken: InlineToken = {
  type: 'at',
  id: 'src/foo.ts',
  displayText: 'foo.ts',
  payload: '[workspace file: src/foo.ts]',
  name: 'foo.ts'
}

const pasteToken: InlineToken = buildPasteToken({
  payload: 'line1\nline2\nline3',
  displayText: '[粘贴文本 #1 · 3 行]',
  seq: 1,
  name: '粘贴文本 #1'
})

describe('buildAtToken —— 按 ref 分派 payload', () => {
  it('文件 ref：与存量 token 逐字一致（零迁移）', () => {
    expect(buildAtToken({ kind: 'file', rel: 'src/foo.ts', base: 'foo.ts' })).toEqual(atToken)
  })

  it('知识库 ref：payload 为 knowledge 工具指针（base + bundle 相对路径 + 标题）', () => {
    const token = buildAtToken({
      kind: 'knowledge',
      entryPath: 'knowledge/notes/auth/token-refresh.md',
      baseName: 'notes',
      bundlePath: '/auth/token-refresh.md',
      title: 'Token 刷新'
    })
    expect(token).toEqual({
      type: 'at',
      id: 'knowledge:knowledge/notes/auth/token-refresh.md',
      displayText: 'knowledge:Token 刷新',
      payload: '[knowledge entry: base notes, path /auth/token-refresh.md — Token 刷新]',
      name: 'Token 刷新'
    })
  })

  it('displayText 覆盖：消歧后缀随 token 存活（草稿回填逐字恢复）', () => {
    const token = buildAtToken(
      {
        kind: 'knowledge',
        entryPath: 'knowledge/work/配置中心.md',
        baseName: 'work',
        bundlePath: '/配置中心.md',
        title: '配置中心'
      },
      'knowledge:配置中心 (work)'
    )
    expect(token.displayText).toBe('knowledge:配置中心 (work)')
  })
})

describe('atTokenRef —— 从持久化 token 反推实体引用', () => {
  it('存量文件 token → file ref（id=相对路径，displayText=文件名）', () => {
    expect(atTokenRef(atToken)).toEqual({ kind: 'file', rel: 'src/foo.ts', base: 'foo.ts' })
  })

  it('知识库 token → knowledge ref（base/path 从条目 id 派生，发送时能重建等价 payload）', () => {
    const ref = {
      kind: 'knowledge' as const,
      entryPath: 'projects/p1/架构.md',
      baseName: 'project',
      bundlePath: '/架构.md',
      title: '架构'
    }
    const token = buildAtToken(ref, 'knowledge:架构 (项目A)')
    const back = atTokenRef(token)
    expect(back).toEqual(ref)
    // 反推的 ref 重建 payload 与原始 token 一致（displayText 照旧由调用方带）
    expect(buildAtToken(back, token.displayText).payload).toBe(token.payload)
  })

  it('payload 不是知识库指针的一律按文件 token 处理（哪怕 id 带 knowledge: 前缀）', () => {
    const weird: InlineToken = {
      type: 'at',
      id: 'knowledge:foo.ts',
      displayText: 'knowledge:foo.ts',
      payload: '[workspace file: knowledge:foo.ts]'
    }
    expect(atTokenRef(weird)).toEqual({
      kind: 'file',
      rel: 'knowledge:foo.ts',
      base: 'knowledge:foo.ts'
    })
  })
})

describe('mentionRefId —— 实体稳定标识', () => {
  it('文件用相对路径；知识条目用 `knowledge:` + 条目 id（两者不撞名）', () => {
    expect(mentionRefId({ kind: 'file', rel: 'a.ts', base: 'a.ts' })).toBe('a.ts')
    expect(
      mentionRefId({
        kind: 'knowledge',
        entryPath: 'knowledge/n/x.md',
        baseName: 'n',
        bundlePath: '/x.md',
        title: 'x'
      })
    ).toBe('knowledge:knowledge/n/x.md')
  })
})

describe('baseNameFromEntryPath —— 条目 id → 工具指针', () => {
  it('三类库名映射 + bundle 相对路径', () => {
    expect(baseNameFromEntryPath('knowledge/notes/auth/token-refresh.md')).toEqual({
      baseName: 'notes',
      bundlePath: '/auth/token-refresh.md'
    })
    expect(baseNameFromEntryPath('projects/p1/架构.md')).toEqual({
      baseName: 'project',
      bundlePath: '/架构.md'
    })
    expect(baseNameFromEntryPath('builtin/shuvix/agents.md')).toEqual({
      baseName: 'shuvix',
      bundlePath: '/agents.md'
    })
  })

  it('落不进任何形态（未知容器 / 只到库没有文件）返回 null', () => {
    expect(baseNameFromEntryPath('elsewhere/n/x.md')).toBeNull()
    expect(baseNameFromEntryPath('knowledge/notes')).toBeNull()
  })
})

describe('buildPasteToken', () => {
  it('构造 paste 类型 token', () => {
    expect(pasteToken).toEqual({
      type: 'paste',
      id: 'paste-1',
      displayText: '[粘贴文本 #1 · 3 行]',
      payload: 'line1\nline2\nline3',
      name: '粘贴文本 #1'
    })
  })
})

describe('parseSlashCommandInput', () => {
  const commands = [
    { commandId: 'review', name: 'review', template: 'Review this: $ARGUMENTS' },
    { commandId: 'explore', name: 'Explore', template: '', kind: 'agent' }
  ]

  it('普通命令构造 cmd token（payload 为展开模板）', () => {
    const r = parseSlashCommandInput('/review src/foo.ts', commands)
    expect(r?.command.commandId).toBe('review')
    expect(r?.inlineTokens['t0'].payload).toBe('Review this: src/foo.ts')
  })

  it("kind='agent' 的派发命令不构造 cmd token（视为未匹配，由派发链路在上游处理）", () => {
    expect(parseSlashCommandInput('/explore find the auth code', commands)).toBeNull()
  })

  it('未知命令返回 null', () => {
    expect(parseSlashCommandInput('/nope xxx', commands)).toBeNull()
  })
})

describe('resolveTokensForAgent', () => {
  it('无 tokens 时原样返回', () => {
    expect(resolveTokensForAgent('hello')).toBe('hello')
    expect(resolveTokensForAgent('hello', {})).toBe('hello')
  })

  it('at / paste 类型就地替换为 payload，保留周围文本', () => {
    const content = `看下 ${makeTokenMarker('a0')} 和这段：${makeTokenMarker('p0')} 谢谢`
    const out = resolveTokensForAgent(content, { a0: atToken, p0: pasteToken })
    expect(out).toBe('看下 [workspace file: src/foo.ts] 和这段：line1\nline2\nline3 谢谢')
  })

  it('cmd 类型整条替换为 payload', () => {
    const cmd: InlineToken = {
      type: 'cmd',
      id: 'review',
      displayText: '/review',
      payload: 'Please review the code.',
      name: 'Review'
    }
    const content = `${makeTokenMarker('t0')} extra args`
    expect(resolveTokensForAgent(content, { t0: cmd })).toBe('Please review the code.')
  })

  it('cmd payload 内嵌 paste 标记时做二次就地替换', () => {
    const cmd: InlineToken = {
      type: 'cmd',
      id: 'review',
      displayText: '/review',
      payload: `Review this:\n${makeTokenMarker('p0')}`,
      name: 'Review'
    }
    const content = `${makeTokenMarker('t0')} ${makeTokenMarker('p0')}`
    const out = resolveTokensForAgent(content, { t0: cmd, p0: pasteToken })
    expect(out).toBe('Review this:\nline1\nline2\nline3')
  })

  it('未知 uid 标记替换为空串', () => {
    expect(resolveTokensForAgent(`a ${makeTokenMarker('zz')} b`, { p0: pasteToken })).toBe('a  b')
  })
})

describe('resolveTokensForCopy', () => {
  it('paste 还原 payload，其余类型用 displayText', () => {
    const content = `前缀 ${makeTokenMarker('a0')} 中缀 ${makeTokenMarker('p0')} 后缀`
    const out = resolveTokensForCopy(content, { a0: atToken, p0: pasteToken })
    expect(out).toBe('前缀 foo.ts 中缀 line1\nline2\nline3 后缀')
  })

  it('无 tokens 时原样返回', () => {
    expect(resolveTokensForCopy('hello')).toBe('hello')
  })
})

describe('segmentContent（paste token）', () => {
  it('paste 标记拆分为 token 段', () => {
    const content = `请分析：${makeTokenMarker('p0')}`
    const segs = segmentContent(content, { p0: pasteToken })
    expect(segs).toEqual([
      { type: 'text', text: '请分析：' },
      { type: 'token', uid: 'p0', token: pasteToken }
    ])
  })
})

describe('rebuildDraftFromContent（回退草稿重建）', () => {
  it('paste → 占位明文并收集 token；at → @名并收集；周围文本保留', () => {
    const content = `看下 ${makeTokenMarker('a0')} 和 ${makeTokenMarker('p0')} 谢谢`
    const r = rebuildDraftFromContent(content, { a0: atToken, p0: pasteToken })
    expect(r.text).toBe('看下 @foo.ts 和 [粘贴文本 #1 · 3 行] 谢谢')
    expect(r.atTokens).toEqual([atToken])
    expect(r.pasteTokens).toEqual([pasteToken])
  })

  it('cmd → displayText 明文（发送时重新解析），不进登记列表', () => {
    const cmd: InlineToken = {
      type: 'cmd',
      id: 'review',
      displayText: '/review',
      payload: 'Please review.',
      name: 'Review'
    }
    const r = rebuildDraftFromContent(`${makeTokenMarker('t0')} src/`, { t0: cmd })
    expect(r.text).toBe('/review src/')
    expect(r.atTokens).toEqual([])
    expect(r.pasteTokens).toEqual([])
  })

  it('同 uid 多次出现只登记一次；无效标记丢弃；无 tokens 原样返回', () => {
    const content = `${makeTokenMarker('p0')} x ${makeTokenMarker('p0')} ${makeTokenMarker('zz')}`
    const r = rebuildDraftFromContent(content, { p0: pasteToken })
    expect(r.pasteTokens).toHaveLength(1)
    expect(r.text).toBe('[粘贴文本 #1 · 3 行] x [粘贴文本 #1 · 3 行] ')
    expect(rebuildDraftFromContent('plain text').text).toBe('plain text')
  })
})

/**
 * `@` 会话引用（2026-10-20）：输入框把另一条会话交给智能体 —— 胶囊显示 `session:<标题>`，交给智能体的是
 * `[session: id <id> — "<标题>"]`（`session` 工具照这个形状认 id）。
 *   XS-03 buildAtToken 的会话分支、displayText 覆盖、mentionRefId、resolveTokensForAgent 就地替换
 *   XS-04 sessionMentionPayload：标题里的换行压成一个空格、双引号换成单引号；空标题照样成形
 *   XS-05 atTokenRef 往返：会话 token → session ref（标题取 name，缺了退到 displayText）；payload 与 id 前缀
 *         缺一个都按存量文件 token 处理
 */
describe('@ 会话引用（session ref）', () => {
  const SESSION_REF: AtMentionRef = { kind: 'session', sessionId: 'S1', title: 'Fix tests' }
  const SESSION_TOKEN: InlineToken = {
    type: 'at',
    id: 'session:S1',
    displayText: 'session:Fix tests',
    payload: '[session: id S1 — "Fix tests"]',
    name: 'Fix tests'
  }

  it('XS-03 buildAtToken：id = session:<id>、displayText = session:<标题>、payload 带 id 与标题、name = 标题', () => {
    expect(buildAtToken(SESSION_REF)).toStrictEqual(SESSION_TOKEN)
  })

  it('XS-03 displayText 覆盖（消歧后缀）随 token 存活，其余字段不变', () => {
    expect(buildAtToken(SESSION_REF, 'session:Fix tests (proj)')).toStrictEqual({
      ...SESSION_TOKEN,
      displayText: 'session:Fix tests (proj)'
    })
  })

  it('XS-03 mentionRefId = session:<id>：与同名的文件 / 知识条目不撞', () => {
    expect(mentionRefId(SESSION_REF)).toBe('session:S1')
    // 标题不进标识：同一条会话改了标题仍是同一个实体
    expect(mentionRefId({ kind: 'session', sessionId: 'S1', title: 'other' })).toBe('session:S1')
    expect(mentionRefId({ kind: 'file', rel: 'S1', base: 'S1' })).toBe('S1')
  })

  it('XS-03 resolveTokensForAgent：会话 token 就地替换成 payload，周围文本与别的 at token 原样', () => {
    const content = `ask ${makeTokenMarker('s0')} about ${makeTokenMarker('a0')} please`
    expect(resolveTokensForAgent(content, { s0: SESSION_TOKEN, a0: atToken })).toBe(
      'ask [session: id S1 — "Fix tests"] about [workspace file: src/foo.ts] please'
    )
  })

  it('XS-04 sessionMentionPayload：连续的 \\r / \\n 压成一个空格、双引号换成单引号；空标题 → 空引号', () => {
    expect(sessionMentionPayload('S1', 'a\r\n\nb "q"')).toBe(`[session: id S1 — "a b 'q'"]`)
    expect(sessionMentionPayload('S1', '')).toBe('[session: id S1 — ""]')
    // buildAtToken 用同一个函数拼 payload；胶囊名 / 展示名保留原标题
    const token = buildAtToken({ kind: 'session', sessionId: 'S1', title: 'a\r\n\nb "q"' })
    expect(token.payload).toBe(`[session: id S1 — "a b 'q'"]`)
    expect(token.name).toBe('a\r\n\nb "q"')
    expect(token.displayText).toBe('session:a\r\n\nb "q"')
  })

  it('XS-05 atTokenRef 往返：会话 token → session ref；反推的 ref 重建出同一个 token', () => {
    const back = atTokenRef(SESSION_TOKEN)
    expect(back).toStrictEqual(SESSION_REF)
    expect(buildAtToken(back, SESSION_TOKEN.displayText)).toStrictEqual(SESSION_TOKEN)
  })

  it('XS-05 标题取 name；token 没有 name 时退到 displayText', () => {
    expect(atTokenRef({ ...SESSION_TOKEN, name: 'Renamed' })).toStrictEqual({
      kind: 'session',
      sessionId: 'S1',
      title: 'Renamed'
    })
    const { name: _name, ...withoutName } = SESSION_TOKEN
    expect(atTokenRef(withoutName)).toStrictEqual({
      kind: 'session',
      sessionId: 'S1',
      title: 'session:Fix tests'
    })
  })

  it('XS-05 id 带 session: 前缀、payload 不是会话指针 → 文件 ref；payload 是会话指针、id 没有 session: 前缀 → 文件 ref', () => {
    const fileLike: InlineToken = {
      type: 'at',
      id: 'session:x',
      displayText: 'session:x',
      payload: '[workspace file: session:x]'
    }
    expect(atTokenRef(fileLike)).toStrictEqual({
      kind: 'file',
      rel: 'session:x',
      base: 'session:x'
    })
    const noPrefix: InlineToken = {
      type: 'at',
      id: 'S1',
      displayText: 'Fix tests',
      payload: '[session: id S1 — "Fix tests"]',
      name: 'Fix tests'
    }
    expect(atTokenRef(noPrefix)).toStrictEqual({ kind: 'file', rel: 'S1', base: 'Fix tests' })
  })
})

describe('插话说明（midRunNote）在人读的出口里不出现', () => {
  const display = midRunNoteDisplay('S')
  const NOTE = midRunNoteToken().payload

  it('PT-1 inlineTokensToPlainText：说明 Token 的 displayText 是空串，只剩原文', () => {
    expect(inlineTokensToPlainText(display.content, display.tokens)).toBe('S')
  })

  it('PT-2 resolveTokensForCopy：复制原文不带说明', () => {
    const copied = resolveTokensForCopy(display.content, display.tokens)
    expect(copied).toBe('S')
    expect(copied).not.toContain(NOTE)
  })

  it('PT-3 rebuildDraftFromContent：回填只剩原文、不登记说明；同时带 @文件时只登记那枚 at', () => {
    expect(rebuildDraftFromContent(display.content, display.tokens)).toStrictEqual({
      text: 'S',
      atTokens: [],
      pasteTokens: []
    })
    const content = `S ${makeTokenMarker('a1')}${makeTokenMarker('midrun')}`
    expect(rebuildDraftFromContent(content, { a1: atToken, ...display.tokens })).toStrictEqual({
      text: 'S @foo.ts',
      atTokens: [atToken],
      pasteTokens: []
    })
  })
})

describe('添加的文件（path 引用）', () => {
  const ref = { kind: 'path' as const, path: '/Users/u/Downloads/a b.pdf', base: 'a b.pdf' }

  it('AF-T1 payload 带绝对路径，displayText = 文件名，id = 路径', () => {
    expect(buildAtToken(ref)).toEqual({
      type: 'at',
      id: '/Users/u/Downloads/a b.pdf',
      displayText: 'a b.pdf',
      payload: '[file: /Users/u/Downloads/a b.pdf]',
      name: 'a b.pdf'
    })
    expect(mentionRefId(ref)).toBe('/Users/u/Downloads/a b.pdf')
  })

  it('AF-T2 从 token 认回 path 引用（消歧后缀只在 displayText，不进文件名）', () => {
    expect(atTokenRef(buildAtToken(ref, 'a b.pdf (/Users/u/Downloads)'))).toEqual(ref)
  })

  it('AF-T3 工作区文件的 token 不受影响', () => {
    const file = { kind: 'file' as const, rel: 'src/a.ts', base: 'a.ts' }
    expect(atTokenRef(buildAtToken(file))).toEqual(file)
  })
})

describe('用户历史定位工具（isUserHistoryMessage / summarizeUserMessageText）', () => {
  const baseUser = (overrides: Record<string, unknown> = {}): ChatMessage =>
    ({
      id: 'm1',
      sessionId: 's1',
      role: 'user',
      type: 'text',
      content: 'hello',
      model: '',
      createdAt: 1000,
      metadata: null,
      ...overrides
    }) as ChatMessage

  it('UHI-PR-01 isUserHistoryMessage 识别全来源真实用户消息，排除指令注入/系统通知/助手/错误', () => {
    expect(isUserHistoryMessage(baseUser())).toBe(true)
    for (const origin of [
      { kind: 'remote', deviceId: 'd1', deviceName: 'iPad' },
      { kind: 'chrome', url: 'https://example.com', title: 'Example' },
      { kind: 'telegram', chatId: '1', from: 'u' },
      { kind: 'session', sessionId: 'parent', title: 'Parent' },
      { kind: 'trigger', triggerId: 't1', label: 'Cron' }
    ]) {
      expect(isUserHistoryMessage(baseUser({ metadata: { origin } })), origin.kind).toBe(true)
    }

    expect(isUserHistoryMessage(baseUser({ metadata: { isInstructionInjection: true } }))).toBe(
      false
    )
    expect(isUserHistoryMessage(baseUser({ metadata: { isSystemNotice: true } }))).toBe(false)
    expect(
      isUserHistoryMessage({
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        type: 'message',
        content: 'reply',
        model: 'm',
        createdAt: 1001,
        metadata: null
      } as ChatMessage)
    ).toBe(false)
    expect(
      isUserHistoryMessage({
        id: 'e1',
        sessionId: 's1',
        role: 'system_notify',
        type: 'error_event',
        content: 'err',
        model: '',
        createdAt: 1002,
        metadata: null
      } as ChatMessage)
    ).toBe(false)
  })

  it('UHI-PR-02 summarizeUserMessageText 仅展开 displayText、丢弃缺失 uid、保留脱敏占位符', () => {
    const cmd = buildCommandToken(
      { commandId: 'review', name: 'Review', template: 'SECRET_CMD_TEMPLATE $ARGUMENTS' },
      'pr-12',
      { uid: 'c1' }
    )
    const tokens: Record<string, InlineToken> = {
      ...cmd.inlineTokens,
      p1: buildPasteToken({
        payload: 'SUPER_LONG_SECRET_PASTE_PAYLOAD',
        displayText: '[粘贴文本 #1 · 12 行]',
        seq: 1
      }),
      a1: buildAtToken({ kind: 'file', rel: 'src/secret/path.ts', base: 'path.ts' })
    }
    const raw = `${makeTokenMarker('c1')} 看一下 ${makeTokenMarker('a1')} 和 ${makeTokenMarker('p1')} {{shuvixInlineToken:missing99}} 密钥 [REDACTED:api_key_1]`
    const out = summarizeUserMessageText(raw, tokens)
    expect(out).toBe('/review 看一下 path.ts 和 [粘贴文本 #1 · 12 行] 密钥 [REDACTED:api_key_1]')
    expect(out).not.toContain('SECRET_CMD_TEMPLATE')
    expect(out).not.toContain('SUPER_LONG_SECRET_PASTE_PAYLOAD')
    expect(out).not.toContain('src/secret/path.ts')
    expect(out).not.toContain('missing99')
  })

  it('UHI-PR-03 summarizeUserMessageText 空白折叠与截断边界', () => {
    expect(summarizeUserMessageText('  \n\t  \r\n  ')).toBe('')
    expect(summarizeUserMessageText('  第一行\n\t第二行   第三列 \r\n ')).toBe(
      '第一行 第二行 第三列'
    )

    const exact200 = 'a'.repeat(200)
    expect(summarizeUserMessageText(exact200)).toBe(exact200)
    expect(summarizeUserMessageText(exact200).length).toBe(200)

    const over200 = 'a'.repeat(201)
    const truncated = summarizeUserMessageText(over200)
    expect(truncated.length).toBe(200)
    expect(truncated).toBe(`${'a'.repeat(199)}…`)

    // 自定义 maxLength 同样遵守精确边界
    expect(summarizeUserMessageText('12345', undefined, 5)).toBe('12345')
    expect(summarizeUserMessageText('123456', undefined, 5)).toBe('1234…')
  })
})
