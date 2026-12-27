/**
 * 内置 MCP 能力服务器的专属渲染（`builtinMcpPresentations.ts`）—— 工具名认领、折叠摘要、兜底呈现。
 *
 * 钉的是三件事：
 *   - **认名字要认全**：只有 `mcp__browser__<真实工具名>` / `mcp__ssh__<真实工具名>` /
 *     `mcp__database__<真实工具名>` 才拿得到「浏览器」「SSH」「远程数据库」的名字与图标。一台叫
 *     `browser__x` 的自定义 server 的工具 `mcp__browser__x__tool` 同样以 `mcp__browser__` 开头 ——
 *     它若也被认领，就能顶着内置浏览器的身份出现在询问卡片上；
 *   - **摘要**：每个工具「动作 + 最有信息量的那个参数」，一种优先级一条用例；
 *   - **兜底呈现**：宿主表里没有的内置 MCP 工具、退役的 multiplex `browser` 工具与退役的
 *     `database` 工具各有呈现，原型链上的名字（`constructor` / `toString` …）不算。
 *
 * 工具名清单与三台 server 真实工具目录的一致性由桌面侧的守护用例钉（chat-protocol 不能 import
 * agent-runtime，database server 只在桌面）；这里手抄一份清单，是为了让「清单里的每个名字都认得出」
 * 有一个独立的对照物。
 */
import { describe, expect, it } from 'vitest'
import en from './i18n/locales/en.json'
import zh from './i18n/locales/zh.json'
import ja from './i18n/locales/ja.json'
import {
  BUILTIN_MCP_PRESENTATIONS,
  builtinMcpToolSummary,
  fallbackToolPresentation,
  parseBuiltinMcpToolName
} from './builtinMcpPresentations'
import { buildToolSummary } from './toolSummaries'
import {
  BUILTIN_TOOL_PRESENTATIONS,
  resolveBuiltinToolPresentations,
  taskListSummary
} from './builtinToolPresentations'

/** 内置 browser server 的 22 个工具（CLAUDE.md「browser」一节的清单，按那里的顺序） */
const BROWSER_TOOLS = [
  'list_tabs',
  'open_tab',
  'close_tab',
  'navigate',
  'snapshot',
  'read_page',
  'screenshot',
  'click',
  'fill',
  'type',
  'press_key',
  'hover',
  'upload_file',
  'scroll',
  'wait_for',
  'evaluate',
  'network',
  'console',
  'pdf',
  'cdp',
  'events',
  'cdp_recipes'
]

/** 内置 ssh server 的 6 个工具 */
const SSH_TOOLS = ['list-hosts', 'exec', 'upload', 'download', 'sync', 'disconnect']

/** 内置 database server 的 2 个工具（仅桌面） */
const DATABASE_TOOLS = ['list-connections', 'query']

/** 把 key 原样包一层的 t —— 断言看得出「用的是哪个 key」，而不依赖文案 */
const T = (key: string): string => `T(${key})`

/** 按扁平键路径取语言包里的叶子（非字符串返回 undefined） */
function leaf(bundle: unknown, path: string): string | undefined {
  const found = path
    .split('.')
    .reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], bundle)
  return typeof found === 'string' ? found : undefined
}

describe('parseBuiltinMcpToolName — 认名字要认全', () => {
  it('BMP-1 两台 server 的每个真实工具名都认得出（browser 22 个、ssh 6 个）', () => {
    expect(BROWSER_TOOLS).toHaveLength(22)
    expect(SSH_TOOLS).toHaveLength(6)
    for (const tool of BROWSER_TOOLS) {
      expect(parseBuiltinMcpToolName(`mcp__browser__${tool}`), tool).toEqual({
        server: 'browser',
        tool
      })
    }
    for (const tool of SSH_TOOLS) {
      expect(parseBuiltinMcpToolName(`mcp__ssh__${tool}`), tool).toEqual({ server: 'ssh', tool })
    }
    // 连字符的工具名原样保留（ssh 用 kebab-case，browser 用 snake_case）
    expect(parseBuiltinMcpToolName('mcp__ssh__list-hosts')).toEqual({
      server: 'ssh',
      tool: 'list-hosts'
    })
  })

  it('BMP-1b 手抄清单与表里的 toolNames 逐项一致（表里多一个、少一个都在这里看得见）', () => {
    expect([...BUILTIN_MCP_PRESENTATIONS.browser.toolNames].sort()).toEqual(
      [...BROWSER_TOOLS].sort()
    )
    expect([...BUILTIN_MCP_PRESENTATIONS.ssh.toolNames].sort()).toEqual([...SSH_TOOLS].sort())
  })

  it('BMP-1c database 的两个工具都认到 database 名下；手抄清单与表里的 toolNames 一致；表里恰是四台（plan 已不是 server）', () => {
    expect(DATABASE_TOOLS).toHaveLength(2)
    for (const tool of DATABASE_TOOLS) {
      expect(parseBuiltinMcpToolName(`mcp__database__${tool}`), tool).toEqual({
        server: 'database',
        tool
      })
    }
    expect([...BUILTIN_MCP_PRESENTATIONS.database.toolNames].sort()).toEqual(
      [...DATABASE_TOOLS].sort()
    )
    // 任务列表曾是实验的内置 server `plan`（2026-11-14 转正为内置工具 `update_plan`）：旧名不再认作 server 的工具，
    // 它的历史呈现走 LEGACY_TOOL_PRESENTATIONS（PRES-3）
    expect(parseBuiltinMcpToolName('mcp__plan__update')).toBeUndefined()
    expect(Object.keys(BUILTIN_MCP_PRESENTATIONS).sort()).toEqual([
      'browser',
      'chrome',
      'database',
      'ssh',
      'web_search'
    ])
  })

  it.each([
    // 冒名：一台叫 `browser__x` 的自定义 server 的工具
    'mcp__browser__x__tool',
    // 前缀对上、工具名不在清单里
    'mcp__browser__nope',
    'mcp__ssh__rm',
    // 前缀本身就不对
    'mcp__browserx__y',
    'mcp__browser__',
    'mcp__browser',
    'mcp__tavily__search',
    // 大小写不同的 server 名、被改名的自定义行、前缀之前多了东西
    'mcp__Browser__click',
    'mcp__ssh-custom__exec',
    'xmcp__browser__click',
    // database 同样：冒名、不在清单、空工具名、被改名的自定义行（v28 迁移给撞名行起的名字）、大小写
    'mcp__database__x__query',
    'mcp__database__nope',
    'mcp__database__',
    'mcp__database-custom__query',
    'mcp__Database__query',
    // 退役的 multiplex 工具名、退役的 database 工具名与空串
    'browser',
    'database',
    ''
  ])('BMP-2 %j 不认领', (name) => {
    expect(parseBuiltinMcpToolName(name)).toBeUndefined()
  })

  it('BMP-2b 冒名的工具拿不到浏览器的呈现，也没有摘要 —— 询问卡片上不会顶着「浏览器」出现', () => {
    expect(fallbackToolPresentation('mcp__browser__x__tool', T)).toBeUndefined()
    expect(builtinMcpToolSummary('mcp__browser__x__tool', { url: 'https://evil.example' })).toBe(
      undefined
    )
    expect(buildToolSummary('mcp__browser__x__tool', { url: 'https://evil.example' })).toBe(
      undefined
    )
  })
})

describe('browser 摘要 —— 动作 + 最有信息量的参数（一种优先级一条）', () => {
  const summary = (tool: string, args: Record<string, unknown>): string | undefined =>
    buildToolSummary(`mcp__browser__${tool}`, args)

  it.each<[string, Record<string, unknown>, string]>([
    ['open_tab', { url: 'https://a.example', text: 'ignored' }, 'open_tab https://a.example'],
    ['type', { uid: 'e5', text: 'hi' }, 'type hi'],
    // 空文本不算有信息量，落到 uid
    ['fill', { uid: 'e5', text: '' }, 'fill e5'],
    ['press_key', { key: 'Enter', tabId: 't1' }, 'press_key Enter'],
    // 绝对路径只露文件名，相对路径原样保留（更短且带上下文）
    [
      'upload_file',
      { uid: 'e1', paths: ['/Users/me/a.pdf', 'docs/b.png'] },
      'upload_file a.pdf, docs/b.png'
    ],
    ['cdp', { method: 'Network.enable' }, 'cdp Network.enable'],
    ['events', { event: 'Network.requestWillBeSent' }, 'events Network.requestWillBeSent'],
    ['evaluate', { expression: 'document.title\n.trim()' }, 'evaluate document.title'],
    ['pdf', { outputPath: '/Users/me/out/page.pdf' }, 'pdf page.pdf'],
    ['scroll', { direction: 'down', tabId: 't1' }, 'scroll down'],
    ['snapshot', { tabId: 't1' }, 'snapshot t1'],
    // 数字 tabId（扩展里是 Chrome 的数字 id）也算
    ['snapshot', { tabId: 42 }, 'snapshot 42'],
    ['screenshot', { tabId: 't1', uid: 'e2' }, 'screenshot e2']
  ])('BMP-4 %s %j → %j', (tool, args, expected) => {
    expect(summary(tool, args)).toBe(expected)
  })

  it('BMP-4b navigate：没有地址时露出 back / forward / reload；有地址时地址优先', () => {
    expect(summary('navigate', { nav: 'back', tabId: 't1' })).toBe('navigate back')
    expect(summary('navigate', { nav: 'reload', tabId: 't1' })).toBe('navigate reload')
    expect(summary('navigate', { nav: 'goto', url: 'https://b.example/x', tabId: 't1' })).toBe(
      'navigate https://b.example/x'
    )
  })

  it('BMP-4c evaluate 取第一个非空行（开头的空行与缩进不算）', () => {
    expect(summary('evaluate', { expression: '\n   \n  return document.title\nfoo()' })).toBe(
      'evaluate return document.title'
    )
    // 全是空白 → 只剩动作
    expect(summary('evaluate', { expression: '\n  \n' })).toBe('evaluate')
  })

  it('BMP-5 没有有信息量的参数 → 只剩动作；没有 args → 没有摘要', () => {
    expect(summary('list_tabs', {})).toBe('list_tabs')
    expect(summary('open_tab', { url: '  ' })).toBe('open_tab')
    expect(buildToolSummary('mcp__browser__list_tabs', undefined)).toBeUndefined()
    expect(buildToolSummary('mcp__ssh__exec', undefined)).toBeUndefined()
  })
})

describe('ssh 摘要 —— 主机在前，动作的要点在后', () => {
  const summary = (tool: string, args: Record<string, unknown>): string | undefined =>
    buildToolSummary(`mcp__ssh__${tool}`, args)

  it('BMP-6 exec / upload / download / sync / disconnect', () => {
    expect(summary('exec', { host: 'prod', command: 'ls', description: 'List files' })).toBe(
      'prod · List files'
    )
    expect(summary('exec', { host: 'prod', command: 'ls' })).toBe('prod')
    expect(
      summary('upload', { host: 'prod', localPath: '/Users/me/a.tar', remotePath: '/tmp/a.tar' })
    ).toBe('prod · a.tar → /tmp/a.tar')
    expect(
      summary('download', {
        host: 'prod',
        remotePath: '/var/log/x.log',
        localPath: '/Users/me/x.log'
      })
    ).toBe('prod · /var/log/x.log → x.log')
    expect(summary('sync', { host: 'prod', localPath: 'dist/', remotePath: '/srv/www' })).toBe(
      'prod · dist/ → /srv/www'
    )
    expect(
      summary('sync', {
        host: 'prod',
        localPath: 'dist/',
        remotePath: '/srv/www',
        direction: 'down'
      })
    ).toBe('prod · /srv/www → dist/')
    expect(summary('disconnect', { host: 'prod' })).toBe('prod')
  })

  it('BMP-6b 什么都没有 → 没有摘要（经 buildToolSummary 与直接调用都是 undefined，不是空串）', () => {
    for (const tool of ['list-hosts', 'exec', 'upload', 'download', 'sync', 'disconnect']) {
      expect(summary(tool, {}), tool).toBeUndefined()
      expect(builtinMcpToolSummary(`mcp__ssh__${tool}`, {}), tool).toBeUndefined()
    }
  })
})

describe('database 摘要 —— 连接名在前，这条查询在做什么在后', () => {
  const summary = (args: Record<string, unknown>): string | undefined =>
    buildToolSummary('mcp__database__query', args)

  it.each<[string, Record<string, unknown>, string]>([
    [
      '连接名 · 说明',
      { connection: 'prod', description: 'Count users', sql: 'SELECT count(*) FROM users' },
      'prod · Count users'
    ],
    // 模型没写说明 → 退到 SQL
    [
      '没有说明',
      { connection: 'prod', sql: 'SELECT count(*) FROM users' },
      'prod · SELECT count(*) FROM users'
    ],
    // 只有空白的说明不算说明
    [
      '说明只有空白',
      { connection: 'prod', description: '   ', sql: 'SELECT 1' },
      'prod · SELECT 1'
    ],
    // SQL 取第一个有内容的行，去掉缩进（开头的空行不算）
    [
      'SQL 以空行与缩进开头',
      { connection: 'prod', sql: '\n   \n    SELECT id\n  FROM users' },
      'prod · SELECT id'
    ],
    ['只有连接名', { connection: 'prod' }, 'prod'],
    ['只有说明', { description: 'Count users' }, 'Count users']
  ])('BMP-10 query：%s', (_label, args, expected) => {
    expect(summary(args)).toBe(expected)
    expect(builtinMcpToolSummary('mcp__database__query', args)).toBe(expected)
  })

  it('BMP-10b 什么都没有 → 没有摘要（undefined，不是空串）；list-connections 从不带摘要', () => {
    expect(summary({})).toBeUndefined()
    expect(builtinMcpToolSummary('mcp__database__query', {})).toBeUndefined()
    expect(summary({ description: '', sql: '  \n  ' })).toBeUndefined()
    // 无参工具：参数里就算有东西也不拿来写摘要
    expect(buildToolSummary('mcp__database__list-connections', {})).toBeUndefined()
    expect(
      builtinMcpToolSummary('mcp__database__list-connections', { connection: 'prod' })
    ).toBeUndefined()
  })

  it('BMP-11 退役的 `database` 工具：历史会话里的块摘要是说明；没写说明就没有摘要（它从不退到 SQL）', () => {
    expect(
      buildToolSummary('database', {
        credentialName: 'prod',
        sql: 'SELECT 1',
        description: 'Count users'
      })
    ).toBe('Count users')
    expect(buildToolSummary('database', { credentialName: 'prod', sql: 'SELECT 1' })).toBe(
      undefined
    )
    // 旧工具的名字不在内置 server 的名下：摘要只走 toolSummaries 的旧条目
    expect(builtinMcpToolSummary('database', { description: 'Count users' })).toBeUndefined()
  })
})

/**
 * 组件的工具（2026-11-04）：操作是组件自己定的，没有固定清单，按保留的前缀认（名字规则钉在 widgetServers.test.ts）。
 * 摘要只有「组件 · 操作」：参数是用户的记录，不进折叠行。
 */
describe('组件的工具 —— 按保留前缀认', () => {
  it('BMP-W1 mcp__widget-<id>__<op> 拿到组件的标签与图标', () => {
    expect(fallbackToolPresentation('mcp__widget-a-b__addNote', T)).toStrictEqual({
      label: 'T(tool.widgetLabel)',
      icon: 'Wrench',
      iconColor: '#f59e0b'
    })
  })

  it('BMP-W2 摘要是「组件 · 操作」，参数的值不出现', () => {
    const summary = builtinMcpToolSummary('mcp__widget-a-b__addNote', { text: 'SECRET-RECORD' })
    expect(summary).toBe('a-b · addNote')
    expect(buildToolSummary('mcp__widget-a-b__addNote', { text: 'SECRET-RECORD' })).toBe(
      'a-b · addNote'
    )
  })

  it.each(['mcp__widget-foo__op', 'mcp__widget-a-b__add_note', 'mcp__widgets-a-b__op'])(
    'BMP-W3 %s 不是组件的工具：没有呈现、没有摘要',
    (name) => {
      expect(fallbackToolPresentation(name, T)).toBeUndefined()
      expect(builtinMcpToolSummary(name, { text: 'x' })).toBeUndefined()
    }
  )

  it('BMP-W4 内置服务器不受影响；认名字仍只认三台固定的', () => {
    expect(fallbackToolPresentation('mcp__browser__click', T)?.icon).toBe('Globe')
    expect(parseBuiltinMcpToolName('mcp__widget-a-b__addNote')).toBeUndefined()
  })
})

describe('fallbackToolPresentation —— 宿主表里没有时的呈现', () => {
  it('BMP-7 browser 工具 / ssh 普通工具 / ssh exec（终端形态）/ 退役的 browser 工具', () => {
    expect(fallbackToolPresentation('mcp__browser__snapshot', T)).toEqual({
      label: 'T(tool.browserLabel)',
      icon: 'Globe',
      iconColor: '#60a5fa'
    })
    expect(fallbackToolPresentation('mcp__ssh__list-hosts', T)).toEqual({
      label: 'T(tool.sshLabel)',
      icon: 'SquareTerminal',
      iconColor: '#38bdf8'
    })
    expect(fallbackToolPresentation('mcp__ssh__exec', T)).toEqual({
      label: 'T(tool.sshLabel)',
      icon: 'Terminal',
      iconColor: '#38bdf8',
      detailView: 'terminal'
    })
    // 历史会话里 multiplex `browser` 工具的块
    expect(fallbackToolPresentation('browser', T)).toEqual({
      label: 'T(tool.browserLabel)',
      icon: 'Globe',
      iconColor: '#60a5fa'
    })
  })

  it('BMP-7c database 的两个工具与退役的 database 工具：远程数据库的标签、Database 图标，没有详情形态', () => {
    for (const name of [
      'mcp__database__list-connections',
      'mcp__database__query',
      // 历史会话里旧 `database` 工具的块
      'database'
    ]) {
      expect(fallbackToolPresentation(name, T), name).toStrictEqual({
        label: 'T(tool.remoteDbLabel)',
        icon: 'Database',
        iconColor: '#f59e0b'
      })
    }
  })

  it.each(['mcp__tavily__search', 'read', 'ssh', 'constructor', '__proto__', 'toString', ''])(
    'BMP-7b %j → undefined（第三方工具、普通内置工具、原型链上的名字都不给呈现）',
    (name) => {
      expect(fallbackToolPresentation(name, T)).toBeUndefined()
    }
  )

  it('BMP-8 改动返回的对象不影响下一次调用', () => {
    for (const name of [
      'mcp__browser__click',
      'mcp__ssh__exec',
      'browser',
      'mcp__database__query',
      'database'
    ]) {
      const first = fallbackToolPresentation(name, T)!
      const before = { ...first }
      first.label = 'hacked'
      first.icon = 'Wrench'
      first.iconColor = '#f472b6'
      first.detailView = undefined
      expect(fallbackToolPresentation(name, T), name).toEqual(before)
    }
    // 表本身也没被改到
    expect(BUILTIN_MCP_PRESENTATIONS.browser.presentation).toEqual({
      icon: 'Globe',
      iconColor: '#60a5fa'
    })
    expect(BUILTIN_MCP_PRESENTATIONS.database.presentation).toEqual({
      icon: 'Database',
      iconColor: '#f59e0b'
    })
  })

  it('BMP-9 每个 labelKey 在三语里都是非空字符串；zh 是「浏览器」「SSH」与「远程数据库」', () => {
    const keys = [
      ...Object.values(BUILTIN_MCP_PRESENTATIONS).map((def) => def.labelKey),
      // 退役的 browser / database 工具走同一个 key（经兜底呈现取）
      'tool.browserLabel',
      'tool.remoteDbLabel'
    ]
    for (const key of keys) {
      for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
        const text = leaf(bundle, key)
        expect(text, `${lang}:${key}`).toBeTypeOf('string')
        expect(text!.trim(), `${lang}:${key}`).not.toBe('')
      }
    }
    expect(leaf(zh, BUILTIN_MCP_PRESENTATIONS.browser.labelKey)).toBe('浏览器')
    expect(leaf(zh, BUILTIN_MCP_PRESENTATIONS.ssh.labelKey)).toBe('SSH')
    expect(leaf(zh, BUILTIN_MCP_PRESENTATIONS.database.labelKey)).toBe('远程数据库')
  })

  it('BMP-12 每台内置 server 都有一行说明（hintKey），三语都非空、彼此不同', () => {
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const hints = Object.values(BUILTIN_MCP_PRESENTATIONS).map((def) => {
        const text = leaf(bundle, def.hintKey)
        expect(text, `${lang}:${def.hintKey}`).toBeTypeOf('string')
        expect(text!.trim(), `${lang}:${def.hintKey}`).not.toBe('')
        return text
      })
      expect(new Set(hints).size, lang).toBe(hints.length)
    }
  })
})

/**
 * 任务列表：2026-11-14 从实验的内置 server `plan`（`mcp__plan__update`）转正为内置工具 `update_plan`。
 * 新名字的呈现在 BUILTIN_TOOL_PRESENTATIONS（宿主表下发），旧名字在旧会话里走这里的历史呈现 —— 两者同一套标签、图标与摘要。
 */
describe('任务列表（内置工具 update_plan；旧名 mcp__plan__update 的历史呈现）', () => {
  const def = BUILTIN_TOOL_PRESENTATIONS.update_plan
  const items = (
    ...steps: Array<{ content: unknown; status?: unknown }>
  ): Record<string, unknown> => ({
    items: steps
  })

  it('PRES-1 update_plan：标签的键、ListChecks 图标与紫色，摘要就是 taskListSummary', () => {
    expect(def.labelKey).toBe('tool.taskListLabel')
    expect(def.presentation).toStrictEqual({ icon: 'ListChecks', iconColor: '#8b5cf6' })
    expect(def.buildSummary).toBe(taskListSummary)
  })

  it('PRES-2 摘要：进行中那一步的内容；没有进行中的 → 第一步', () => {
    expect(
      taskListSummary(
        items(
          { content: 'Read the code', status: 'completed' },
          { content: 'Fix the bug', status: 'in_progress' },
          { content: 'Run tests', status: 'pending' }
        )
      )
    ).toBe('Fix the bug')
    expect(
      taskListSummary(
        items(
          { content: 'Read the code', status: 'pending' },
          { content: 'Fix', status: 'pending' }
        )
      )
    ).toBe('Read the code')
    expect(
      buildToolSummary('update_plan', items({ content: 'Fix the bug', status: 'in_progress' }))
    ).toBe('Fix the bug')
  })

  it('PRES-2 没有摘要：items 不是数组、推进 / 跳转、空数组、那一步的内容不是（非空）字符串', () => {
    expect(taskListSummary({ items: 'Read the code' })).toBeUndefined()
    expect(taskListSummary({ advance: true })).toBeUndefined()
    expect(taskListSummary({ done: [1], start: 2 })).toBeUndefined()
    expect(taskListSummary({ items: [] })).toBeUndefined()
    for (const content of [null, {}, true, '   ']) {
      expect(taskListSummary(items({ content, status: 'in_progress' })), String(content)).toBe(
        undefined
      )
    }
    expect(buildToolSummary('update_plan', { advance: true })).toBeUndefined()
  })

  it('PRES-3 旧名 mcp__plan__update：兜底呈现（历史表）与 buildToolSummary 给同一套标签、图标与摘要', () => {
    expect(fallbackToolPresentation('mcp__plan__update', T)).toStrictEqual({
      label: 'T(tool.taskListLabel)',
      icon: 'ListChecks',
      iconColor: '#8b5cf6'
    })
    expect(
      buildToolSummary(
        'mcp__plan__update',
        items({ content: 'Fix the bug', status: 'in_progress' })
      )
    ).toBe('Fix the bug')
    expect(buildToolSummary('mcp__plan__update', { advance: true })).toBeUndefined()
    // 改了名的自定义 server（v37 迁移给撞名行起的名字）拿不到这条呈现；新名字不靠兜底（宿主表里有它）
    expect(fallbackToolPresentation('mcp__plan-custom__update', T)).toBeUndefined()
    expect(fallbackToolPresentation('update_plan', T)).toBeUndefined()
  })
})

/**
 * 内置能力服务器 `web_search`（含动态远程 MCP 工具名）—— WS-CP-03 / WS-CP-04 / WS-CP-05。
 */
describe('web_search 内置 MCP —— 认领、兜底呈现与折叠摘要（WS-CP-03..WS-CP-05）', () => {
  it('WS-CP-03 parseBuiltinMcpToolName：认领内置 search 与动态工具，拒绝所有冒充名', () => {
    expect(parseBuiltinMcpToolName('mcp__web_search__search')).toEqual({
      server: 'web_search',
      tool: 'search'
    })
    for (const tool of ['tavily_search', 'web_search_exa', 'crawl']) {
      expect(parseBuiltinMcpToolName(`mcp__web_search__${tool}`), tool).toEqual({
        server: 'web_search',
        tool
      })
    }

    for (const spoofed of [
      'mcp__web_search__evil__search',
      'mcp__web_search__a__b',
      'mcp__web_search__',
      'mcp__Web_Search__search',
      'mcp__web_search-custom__search'
    ]) {
      expect(parseBuiltinMcpToolName(spoofed), spoofed).toBeUndefined()
    }
  })

  it('WS-CP-04 BUILTIN_TOOL_PRESENTATIONS 已无 web_search；fallbackToolPresentation 覆盖历史/新内置/动态工具并拒绝冒充与原型名', () => {
    expect(Object.prototype.hasOwnProperty.call(BUILTIN_TOOL_PRESENTATIONS, 'web_search')).toBe(
      false
    )
    expect(BUILTIN_TOOL_PRESENTATIONS.web_search).toBeUndefined()

    const expected = {
      label: 'T(tool.webSearchLabel)',
      icon: 'Globe',
      iconColor: '#38bdf8'
    }
    expect(fallbackToolPresentation('web_search', T)).toStrictEqual(expected)
    expect(fallbackToolPresentation('mcp__web_search__search', T)).toStrictEqual(expected)
    expect(fallbackToolPresentation('mcp__web_search__tavily_extract', T)).toStrictEqual(expected)

    for (const invalid of [
      'mcp__web_search__evil__tool',
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty'
    ]) {
      expect(fallbackToolPresentation(invalid, T), invalid).toBeUndefined()
    }
  })

  it('WS-CP-05 buildToolSummary / builtinMcpToolSummary：历史名、search、动态工具优先级与边界安全降级', () => {
    // 历史名 web_search 按 query
    expect(buildToolSummary('web_search', { query: 'rust async' })).toBe('rust async')
    expect(buildToolSummary('web_search', { query: '   ' })).toBeUndefined()

    // mcp__web_search__search 仅出 query，不加 "search · " 前缀
    expect(buildToolSummary('mcp__web_search__search', { query: 'vitest' })).toBe('vitest')
    expect(builtinMcpToolSummary('mcp__web_search__search', { query: 'vitest' })).toBe('vitest')
    expect(builtinMcpToolSummary('mcp__web_search__search', {})).toBeUndefined()

    // 动态工具按 query > url > urls[0] > input 输出 `<tool> · <detail>`
    const dyn = 'mcp__web_search__tavily_extract'
    expect(
      buildToolSummary(dyn, {
        query: 'q-first',
        url: 'https://u.example',
        urls: ['https://arr.example'],
        input: 'in'
      })
    ).toBe('tavily_extract · q-first')
    expect(
      buildToolSummary(dyn, {
        url: 'https://u.example',
        urls: ['https://arr.example'],
        input: 'in'
      })
    ).toBe('tavily_extract · https://u.example')
    expect(
      buildToolSummary(dyn, {
        urls: ['https://arr.example', 'https://second.example'],
        input: 'in'
      })
    ).toBe('tavily_extract · https://arr.example')
    expect(buildToolSummary(dyn, { input: 'raw input' })).toBe('tavily_extract · raw input')

    // 无参数或仅空白时仅输出 <tool>
    expect(buildToolSummary(dyn, {})).toBe('tavily_extract')
    expect(builtinMcpToolSummary(dyn, { query: '   ', url: '' })).toBe('tavily_extract')

    // urls 空数组 / 非字符串首元素（null / 对象 / 布尔）安全降级
    expect(buildToolSummary(dyn, { urls: [], input: 'fallback-in' })).toBe(
      'tavily_extract · fallback-in'
    )
    expect(buildToolSummary(dyn, { urls: [{}, 'https://second.example'] })).toBe('tavily_extract')
    expect(buildToolSummary(dyn, { urls: [true, 'https://second.example'] })).toBe('tavily_extract')
    expect(
      buildToolSummary(dyn, { urls: [null, 'https://second.example'], input: 'fallback-in' })
    ).toBe('tavily_extract · fallback-in')

    // 冒充名返回 undefined
    expect(
      builtinMcpToolSummary('mcp__web_search__evil__tool', { query: 'sneaky' })
    ).toBeUndefined()
    expect(buildToolSummary('mcp__web_search__evil__tool', { query: 'sneaky' })).toBeUndefined()
  })
})

describe('next 工具呈现、折叠摘要与三语文案（TP-01..TP-03）', () => {
  it('TP-01：BUILTIN_TOOL_PRESENTATIONS.next、resolveBuiltinToolPresentations 与 fallbackToolPresentation("next", t) 对齐', () => {
    const def = BUILTIN_TOOL_PRESENTATIONS.next
    expect(def).toBeDefined()
    expect(def.labelKey).toBe('tool.nextLabel')
    expect(def.presentation).toEqual({ icon: 'CheckCircle2', iconColor: '#10b981' })

    const resolved = resolveBuiltinToolPresentations(T)
    expect(resolved.next).toStrictEqual({
      label: 'T(tool.nextLabel)',
      icon: 'CheckCircle2',
      iconColor: '#10b981'
    })

    expect(fallbackToolPresentation('next', T)).toStrictEqual(resolved.next)
  })

  it('TP-02：buildToolSummary("next", args) 优先级（report > summary > decision）、首行提取与 48 字符截断', () => {
    // 优先级：report > summary > decision
    expect(
      buildToolSummary('next', {
        report: '\n  \n  第一行报告\n第二行详情',
        summary: '摘要文本',
        decision: 'allow'
      })
    ).toBe('第一行报告')

    expect(
      buildToolSummary('next', {
        report: '   \n   ',
        summary: '\n  允许读取只读文件\n额外说明',
        decision: 'allow'
      })
    ).toBe('允许读取只读文件')

    expect(
      buildToolSummary('next', {
        report: '',
        summary: '   ',
        decision: 'deny'
      })
    ).toBe('deny')

    // 空对象 / 仅空白 / 非字符串数字（对象、null、布尔、数组）→ undefined
    expect(buildToolSummary('next', {})).toBeUndefined()
    expect(buildToolSummary('next', { report: '   ', summary: '', decision: '  ' })).toBeUndefined()
    expect(buildToolSummary('next', { report: {}, summary: null, decision: true })).toBeUndefined()
    expect(buildToolSummary('next', { report: ['a'] })).toBeUndefined()

    // 48 字符边界：恰好 48 字符不截断，49 字符截为前 47 字符 + "…"（总长 48）
    const exact48 = 'a'.repeat(48)
    expect(buildToolSummary('next', { report: exact48 })).toBe(exact48)

    const over49 = 'b'.repeat(49)
    const clipped = buildToolSummary('next', { report: over49 })
    expect(clipped).toBe(`${'b'.repeat(47)}…`)
    expect(clipped).toHaveLength(48)

    const overSummary = 'c'.repeat(60)
    expect(buildToolSummary('next', { summary: overSummary })).toBe(`${'c'.repeat(47)}…`)
  })

  const NEXT_RESULT_KEYS = [
    'title',
    'accepted',
    'declined',
    'organized',
    'noEntryChanges',
    'entriesHeading',
    'takenHeading',
    'foldersHeading',
    'changeCreated',
    'changeUpdated',
    'changeDeleted',
    'decisionAllow',
    'decisionAsk',
    'decisionDeny',
    'riskLow',
    'riskMedium',
    'riskHigh',
    'riskCritical',
    'rawToggle',
    'empty'
  ] as const

  it.each([
    ['zh', zh],
    ['en', en],
    ['ja', ja]
  ] as const)(
    'TP-03：%s 语言包中 tool.nextLabel 与 nextResult.* 全部 20 个键均存在且非空',
    (_lang, bundle) => {
      const nextLabel = leaf(bundle, 'tool.nextLabel')
      expect(nextLabel, 'tool.nextLabel').toBeTruthy()
      expect(nextLabel!.trim(), 'tool.nextLabel').not.toBe('')

      expect(NEXT_RESULT_KEYS).toHaveLength(20)
      const nextResultObj = (bundle as Record<string, unknown>).nextResult as
        | Record<string, unknown>
        | undefined
      expect(nextResultObj).toBeDefined()
      expect(Object.keys(nextResultObj!).sort()).toEqual([...NEXT_RESULT_KEYS].sort())

      for (const key of NEXT_RESULT_KEYS) {
        const val = leaf(bundle, `nextResult.${key}`)
        expect(typeof val, `nextResult.${key}`).toBe('string')
        expect(val!.trim(), `nextResult.${key}`).not.toBe('')
      }
    }
  )
})
