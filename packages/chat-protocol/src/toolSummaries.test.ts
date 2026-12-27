import { describe, expect, it } from 'vitest'
import { BUILTIN_TOOL_PRESENTATIONS } from './builtinToolPresentations'
import { TOOL_SUMMARY_BUILDERS, buildToolSummary } from './toolSummaries'
import en from './i18n/locales/en.json'
import ja from './i18n/locales/ja.json'
import zh from './i18n/locales/zh.json'

describe('buildToolSummary', () => {
  it('includes the bash timeout after its description', () => {
    expect(
      buildToolSummary('bash', {
        command: 'npm run build',
        description: 'Build the desktop app',
        timeout: 300
      })
    ).toBe('Build the desktop app · 300s')
  })

  it('keeps the bash description unchanged when timeout is omitted', () => {
    expect(
      buildToolSummary('bash', {
        command: 'pwd',
        description: 'Show the working directory'
      })
    ).toBe('Show the working directory')
  })
})

/** Windows 上的命令工具 `powershell` 与 bash 共用一个摘要：模型写的用途说明 + 自定义超时 */
describe('buildToolSummary — powershell', () => {
  it('F2 — 说明 + 超时；没有超时只有说明；空参数没有摘要', () => {
    expect(buildToolSummary('powershell', { description: 'List files', timeout: 30 })).toBe(
      'List files · 30s'
    )
    expect(buildToolSummary('powershell', { description: 'List files' })).toBe('List files')
    expect(buildToolSummary('powershell', {})).toBeUndefined()
  })

  it('F2 — 与 bash 的摘要逐条一致', () => {
    const table: Record<string, unknown>[] = [
      {},
      { command: 'Get-Date' },
      { description: 'Build' },
      { description: 'Build', timeout: 300 },
      { description: 'Build', timeout: 0 },
      { timeout: 45 },
      { description: '', timeout: '10' },
      { description: 'Tail log', run_in_background: true }
    ]
    for (const args of table) {
      expect(buildToolSummary('powershell', args), JSON.stringify(args)).toBe(
        buildToolSummary('bash', args)
      )
    }
  })
})

describe('buildToolSummary — knowledge', () => {
  it('TS-1 action + 该 action 最有信息量的参数（write 标题 / read 路径 / search 查询词）；只有动作时不带尾巴；无参数无摘要；图标与 labelKey', () => {
    expect(
      buildToolSummary('knowledge', { action: 'write', title: 'Token traps', path: '/g/x.md' })
    ).toBe('write · Token traps')
    expect(buildToolSummary('knowledge', { action: 'read', path: '/g/x.md' })).toBe(
      'read · /g/x.md'
    )
    expect(buildToolSummary('knowledge', { action: 'search', query: 'auth' })).toBe('search · auth')
    expect(buildToolSummary('knowledge', { action: 'list' })).toBe('list')
    // 2026-11-08 起：read / submit 按条目名，没点名条目的 submit 与 list 摆库名
    expect(
      buildToolSummary('knowledge', { action: 'read', base: 'project', entry: '/auth/x.md' })
    ).toBe('read · /auth/x.md')
    expect(
      buildToolSummary('knowledge', { action: 'submit', base: 'notes', content: 'long text' })
    ).toBe('submit · notes')
    expect(buildToolSummary('knowledge', { action: 'list', base: 'notes' })).toBe('list · notes')
    expect(buildToolSummary('knowledge', {})).toBeUndefined()
    expect(BUILTIN_TOOL_PRESENTATIONS.knowledge.presentation?.icon).toBe('BookOpen')
    expect(BUILTIN_TOOL_PRESENTATIONS.knowledge.labelKey).toBe('tool.knowledgeLabel')
  })
})

/** 组件工具（`widget`）：动作 · 组件 · 操作，一眼看出动的是哪个组件的哪个操作 */
describe('buildToolSummary — widget', () => {
  it('WT4-TL-30 action · widget · op；只有动作时只有动作；无参数无摘要；图标与 labelKey', () => {
    expect(
      buildToolSummary('widget', { action: 'call', widget: 'reading-list', op: 'addBook' })
    ).toBe('call · reading-list · addBook')
    expect(buildToolSummary('widget', { action: 'list' })).toBe('list')
    expect(buildToolSummary('widget', {})).toBeUndefined()
    // `test` 是今天唯一带 op 的动作；上面 `call` 那条是旧会话里的块，照样要能读
    expect(
      buildToolSummary('widget', { action: 'test', widget: 'reading-list', op: 'addBook' })
    ).toBe('test · reading-list · addBook')
    expect(BUILTIN_TOOL_PRESENTATIONS.widget.presentation?.icon).toBe('Wrench')
    expect(BUILTIN_TOOL_PRESENTATIONS.widget.labelKey).toBe('tool.widgetLabel')
  })
})

/** 提议（`suggest`，2026-10-25）：折叠行上摆第一条的标题，多条时带「+N」；卡片本身不在步骤组里 */
describe('buildToolSummary — suggest', () => {
  it('TS-SG-1 一条 → 它的标题；多条 → `标题 · +N`；没有可用的标题 → 没有摘要；图标与 labelKey', () => {
    const item = (title: unknown): Record<string, unknown> => ({ title, message: 'm' })
    expect(buildToolSummary('suggest', { suggestions: [item('Add tests')] })).toBe('Add tests')
    expect(buildToolSummary('suggest', { suggestions: [item('Add tests'), item('Docs')] })).toBe(
      'Add tests · +1'
    )
    expect(
      buildToolSummary('suggest', { suggestions: [item('Add tests'), item('Docs'), item('Ship')] })
    ).toBe('Add tests · +2')
    // 后面的项长什么样不影响计数
    expect(buildToolSummary('suggest', { suggestions: [item('Add tests'), null, 'x'] })).toBe(
      'Add tests · +2'
    )
    expect(buildToolSummary('suggest', { suggestions: [] })).toBeUndefined()
    expect(buildToolSummary('suggest', {})).toBeUndefined()
    expect(buildToolSummary('suggest', { suggestions: 'Add tests' })).toBeUndefined()
    // 第一条没有标题（空白 / 不是对象）→ 没有摘要，哪怕后面还有
    expect(buildToolSummary('suggest', { suggestions: [item('  '), item('Docs')] })).toBeUndefined()
    expect(buildToolSummary('suggest', { suggestions: [null, item('Docs')] })).toBeUndefined()
    expect(BUILTIN_TOOL_PRESENTATIONS.suggest.presentation?.icon).toBe('Lightbulb')
    expect(BUILTIN_TOOL_PRESENTATIONS.suggest.labelKey).toBe('tool.suggestLabel')
  })
})

/**
 * 给用户看图（`show_image`，2026-11-01）：落定的调用画成图片块，折叠行只给执行中 / 出错的那几次用 ——
 * 摆第一张的说明（没有说明就是文件名），多张时带「+N」。
 * TSum-1 / TSum-2
 */
describe('buildToolSummary — show_image', () => {
  it('TSum-1 第一张的文件名（POSIX 与 Windows 路径）；说明优先；多张 → `名字 · +N`；没有可用的第一项 → 没有摘要', () => {
    expect(buildToolSummary('show_image', { images: [{ path: '/a/b/chart.png' }] })).toBe(
      'chart.png'
    )
    expect(buildToolSummary('show_image', { images: [{ path: 'C:\\x\\y.png' }] })).toBe('y.png')
    expect(
      buildToolSummary('show_image', {
        images: [{ path: '/a/b/chart.png', caption: 'Revenue by month' }]
      })
    ).toBe('Revenue by month')
    expect(
      buildToolSummary('show_image', {
        images: [{ path: '/a/b/chart.png' }, { path: '/a/b/after.png' }]
      })
    ).toBe('chart.png · +1')
    expect(buildToolSummary('show_image', { images: [] })).toBeUndefined()
    expect(buildToolSummary('show_image', {})).toBeUndefined()
    expect(buildToolSummary('show_image', { images: '/a/b/chart.png' })).toBeUndefined()
    expect(buildToolSummary('show_image', { images: ['/a/b/chart.png'] })).toBeUndefined()
    expect(buildToolSummary('show_image', { images: [null, { path: '/a.png' }] })).toBeUndefined()
  })

  it("TSum-2 labelKey 'tool.showImageLabel'，图标 'Image'", () => {
    expect(BUILTIN_TOOL_PRESENTATIONS.show_image.labelKey).toBe('tool.showImageLabel')
    expect(BUILTIN_TOOL_PRESENTATIONS.show_image.presentation?.icon).toBe('Image')
  })
})

/**
 * 内置 MCP 能力服务器（`mcp__browser__*` / `mcp__ssh__*`）按前缀认、不逐个登记 —— 表里没有的
 * 名字才去问它；退役的 multiplex `browser` 工具仍按自己的条目给历史会话出摘要。
 */
describe('buildToolSummary — 内置 MCP 工具与退役的 browser 工具', () => {
  it('TS-MCP-1 内置 MCP 工具有摘要；第三方 MCP 工具与未知工具没有', () => {
    expect(buildToolSummary('mcp__browser__click', { uid: 'e1' })).toBe('click e1')
    expect(buildToolSummary('mcp__ssh__exec', { host: 'prod', description: 'Uptime' })).toBe(
      'prod · Uptime'
    )
    expect(buildToolSummary('mcp__tavily__search', { query: 'x' })).toBeUndefined()
    expect(buildToolSummary('unknown_tool', { url: 'https://a.example' })).toBeUndefined()
  })

  it('TS-MCP-2 退役的 multiplex browser 工具：历史会话里的摘要照旧（动作 + 参数）', () => {
    expect(buildToolSummary('browser', { action: 'click', uid: 'e5' })).toBe('click e5')
    expect(buildToolSummary('browser', { action: 'cdp', method: 'Fetch.enable' })).toBe(
      'cdp Fetch.enable'
    )
    expect(buildToolSummary('browser', {})).toBeUndefined()
  })

  it('TS-MCP-3 参数的 getter 抛错 → 没有摘要，不把异常抛进渲染', () => {
    const args = Object.defineProperty({}, 'url', {
      enumerable: true,
      get() {
        throw new Error('boom')
      }
    }) as Record<string, unknown>
    expect(() => buildToolSummary('mcp__browser__open_tab', args)).not.toThrow()
    expect(buildToolSummary('mcp__browser__open_tab', args)).toBeUndefined()
  })

  it('TS-MCP-4 表里为某个 MCP 名登记了摘要函数时，它优先于按前缀的兜底', () => {
    const name = 'mcp__browser__click'
    expect(Object.prototype.hasOwnProperty.call(TOOL_SUMMARY_BUILDERS, name)).toBe(false)
    TOOL_SUMMARY_BUILDERS[name] = () => 'registered'
    try {
      expect(buildToolSummary(name, { uid: 'e1' })).toBe('registered')
    } finally {
      delete TOOL_SUMMARY_BUILDERS[name]
    }
    // 还原后回到兜底
    expect(buildToolSummary(name, { uid: 'e1' })).toBe('click e1')
  })
})

/**
 * session 工具卡的折叠摘要 —— 旧会话的历史里还留着 2026-10-20 之前的动作名（`*-sub-session`），
 * 它们与现在的名字出同一种摘要（只有动作名本身不同）。
 * XS-63
 */
describe('buildToolSummary — session 的旧动作名', () => {
  const summary = (args: Record<string, unknown>): string | undefined =>
    buildToolSummary('session', args)

  it('XS-63 answer-sub-session：选项以逗号相连；用自己的话答时取首个非空行', () => {
    expect(summary({ action: 'answer-sub-session', selections: ['A', 'B'] })).toBe(
      'answer-sub-session · A, B'
    )
    expect(summary({ action: 'answer-sub-session', message: '\n  keep the shim\nmore' })).toBe(
      'answer-sub-session · keep the shim'
    )
  })

  it('XS-63 steer-sub-session：消息首行，超过 48 字截到 47 字加省略号，恰 48 字不截', () => {
    expect(summary({ action: 'steer-sub-session', message: 'x'.repeat(60) })).toBe(
      `steer-sub-session · ${'x'.repeat(47)}…`
    )
    expect(summary({ action: 'steer-sub-session', message: 'y'.repeat(48) })).toBe(
      `steer-sub-session · ${'y'.repeat(48)}`
    )
    expect(summary({ action: 'steer-sub-session', message: '  use v2\nthen rerun' })).toBe(
      'steer-sub-session · use v2'
    )
  })

  it('XS-63 prompt-sub-session 不显示 message（那是一整段派活）', () => {
    expect(summary({ action: 'prompt-sub-session', message: 'Refactor the parser' })).toBe(
      'prompt-sub-session'
    )
  })

  it('XS-63 新名 answer-session / steer-session / prompt-session 与旧名逐条同形', () => {
    expect(summary({ action: 'answer-session', selections: ['A', 'B'] })).toBe(
      'answer-session · A, B'
    )
    expect(summary({ action: 'steer-session', message: 'x'.repeat(60) })).toBe(
      `steer-session · ${'x'.repeat(47)}…`
    )
    expect(summary({ action: 'prompt-session', message: 'Refactor the parser' })).toBe(
      'prompt-session'
    )

    const table: Record<string, unknown>[] = [
      { selections: ['A', 'B'] },
      { selections: ['A', 3] },
      { message: '\n  keep the shim\nmore' },
      { message: 'x'.repeat(60) },
      { message: 'Refactor the parser' },
      {}
    ]
    for (const [legacy, current] of [
      ['answer-sub-session', 'answer-session'],
      ['steer-sub-session', 'steer-session'],
      ['prompt-sub-session', 'prompt-session']
    ]) {
      for (const args of table) {
        const label = `${legacy} ${JSON.stringify(args)}`
        const viaCurrent = summary({ ...args, action: current })
        expect(viaCurrent?.startsWith(current), label).toBe(true)
        expect(summary({ ...args, action: legacy }), label).toBe(
          `${legacy}${viaCurrent!.slice(current.length)}`
        )
      }
    }
  })
})

/** tool_search 的折叠摘要就是模型搜的词 */
describe('buildToolSummary — tool_search', () => {
  it('TS-S1 摘要 = query；没有 query → 没有摘要', () => {
    expect(buildToolSummary('tool_search', { query: 'browser' })).toBe('browser')
    expect(buildToolSummary('tool_search', { query: '浏览器 网页' })).toBe('浏览器 网页')
    expect(buildToolSummary('tool_search', {})).toBeUndefined()
  })

  it('TS-S2 呈现：标签键、Puzzle 图标', () => {
    const def = BUILTIN_TOOL_PRESENTATIONS.tool_search
    expect(def.labelKey).toBe('tool.toolSearchLabel')
    expect(def.presentation?.icon).toBe('Puzzle')
  })
})

/** 任务列表：新名 `update_plan` 与转正之前的旧名 `mcp__plan__update` 共用一份摘要 */
describe('任务列表的摘要（新名与旧名）', () => {
  const step = (content: string, status: string): { content: string; status: string } => ({
    content,
    status
  })
  it.each<[string, Record<string, unknown>, string | undefined]>([
    [
      '进行中那一步',
      { items: [step('Read', 'completed'), step('Fix', 'in_progress'), step('Test', 'pending')] },
      'Fix'
    ],
    ['没有进行中 → 第一步', { items: [step('Read', 'pending'), step('Fix', 'pending')] }, 'Read'],
    ['advance', { advance: true }, undefined],
    ['done', { done: [1], start: 2 }, undefined],
    ["items: 'x'", { items: 'x' }, undefined]
  ])('PR-1 %s：update_plan 与 mcp__plan__update 的摘要相同', (_label, args, expected) => {
    expect(buildToolSummary('update_plan', args)).toBe(expected)
    expect(buildToolSummary('mcp__plan__update', args)).toBe(expected)
  })
})

/** 网络搜索（`web_search`，2026-11-16）：折叠行就是搜索词；人机验证那张卡的两个选项靠文字区分 */
describe('buildToolSummary — web_search', () => {
  it('TS-WS-1 摘要是搜索词；没有 / 空的搜索词没有摘要', () => {
    expect(buildToolSummary('web_search', { query: 'rust async traits' })).toBe('rust async traits')
    expect(buildToolSummary('web_search', { query: 'q', max_results: 3 })).toBe('q')
    expect(buildToolSummary('web_search', {})).toBeUndefined()
    expect(buildToolSummary('web_search', { query: '' })).toBeUndefined()
    expect(buildToolSummary('web_search', { query: '   ' })).toBeUndefined()
    // 与用 asStr 的兄弟工具（tool_search）同一个口径
    expect(buildToolSummary('web_search', { query: 42 })).toBe(
      buildToolSummary('tool_search', { query: 42 })
    )
  })

  it("TS-WS-2 labelKey 'tool.webSearchLabel'，图标 'Globe'（已迁至内置 MCP，历史名仍保留摘要与兜底呈现）", () => {
    expect(BUILTIN_TOOL_PRESENTATIONS.web_search).toBeUndefined()
    expect(buildToolSummary('web_search', { query: 'legacy query' })).toBe('legacy query')
    expect(buildToolSummary('mcp__web_search__search', { query: 'mcp query' })).toBe('mcp query')
  })

  it.each([
    ['en', en],
    ['zh', zh],
    ['ja', ja]
  ] as const)(
    'TS-WS-3 %s：工具的三条文案齐全，占位符在；人机验证的卡的文案已删',
    (_lang, locale) => {
      const tool = locale.tool as unknown as Record<string, string>
      for (const key of ['webSearchLabel', 'webSearchHint', 'webSearchAskDescription']) {
        expect(typeof tool[key], key).toBe('string')
        expect(tool[key].trim(), key).not.toBe('')
      }
      expect(tool.webSearchAskDescription).toContain('{{engine}}')
      expect(tool.webSearchAskDescription).toContain('{{query}}')
      // 搜索不再出卡等用户：webSearchVerify* 一条都不留
      expect(Object.keys(tool).filter((key) => key.startsWith('webSearchVerify'))).toEqual([])
      expect(
        Object.keys(tool)
          .filter((key) => key.startsWith('webSearch'))
          .sort()
      ).toEqual(['webSearchAskDescription', 'webSearchHint', 'webSearchLabel'])
    }
  )
})
