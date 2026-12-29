/**
 * 对话流 markdown 生产插件管线的 CJK 友好强调与删除线测试（C-01…C-12）。
 *
 * 直接跑 `markdownPlugins.ts` 导出的生产表 `markdownRemarkPlugins` 与 `markdownRehypePlugins`，
 * 断言落在最终 hast 上：
 * - 验证插件表顺序契约（`remarkGfm` 在两个 CJK 插件之前），并用剔除两个 CJK 插件的对照组做非空证；
 * - 覆盖闭侧/开侧 CJK 标点、内侧 ASCII 标点、下划线规范、多语种/Unicode 边界、CommonMark 负面边界、
 *   嵌套与多段、GFM 容器、TeX 公式与单 `$` 守卫、以及裸 HTML 白名单安全闸共存。
 */
import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough/parseOnly'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified } from 'unified'
import { describe, it, expect } from 'vitest'
import { markdownRemarkPlugins, markdownRehypePlugins } from './markdownPlugins'
import { remarkMathDollarGuard } from './remarkMathDollarGuard'

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

type RemarkPlugins = typeof markdownRemarkPlugins
type Render = (md: string) => HastNode

function createPipeline(remarkPlugins: RemarkPlugins): Render {
  const proc = unified()
    .use(remarkParse)
    .use(remarkPlugins)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(markdownRehypePlugins)
  return (md) => proc.runSync(proc.parse(md), md) as unknown as HastNode
}

/** 生产管线 */
const renderProd = createPipeline(markdownRemarkPlugins)
/** 剔除两个 CJK 插件的对照组（按引用过滤，防静默假绿） */
const remarkPluginsWithoutCjk = markdownRemarkPlugins.filter(
  (p) => p !== remarkCjkFriendly && p !== remarkCjkFriendlyGfmStrikethrough
) as RemarkPlugins
const renderWithoutCjk = createPipeline(remarkPluginsWithoutCjk)

// ─── hast 遍历与取值工具 ──────────────────────────────

function walk(node: HastNode, visit: (n: HastNode) => void): void {
  visit(node)
  node.children?.forEach((c) => walk(c, visit))
}

function findAll(node: HastNode, tag: string): HastNode[] {
  const out: HastNode[] = []
  walk(node, (n) => {
    if (n.type === 'element' && n.tagName === tag) out.push(n)
  })
  return out
}

function findFirst(node: HastNode, tag: string): HastNode | undefined {
  return findAll(node, tag)[0]
}

function textOf(node: HastNode | undefined): string {
  if (!node) return ''
  let out = ''
  walk(node, (n) => {
    if (n.type === 'text') out += n.value ?? ''
  })
  return out
}

function allTags(node: HastNode): string[] {
  const out: string[] = []
  walk(node, (n) => {
    if (n.type === 'element' && n.tagName) out.push(n.tagName)
  })
  return out
}

function hasClass(node: HastNode, cls: string): boolean {
  const value = node.properties?.className
  return Array.isArray(value) && value.includes(cls)
}

function findByClass(node: HastNode, cls: string): HastNode[] {
  const out: HastNode[] = []
  walk(node, (n) => {
    if (n.type === 'element' && hasClass(n, cls)) out.push(n)
  })
  return out
}

function propKeys(node: HastNode): string[] {
  const out = new Set<string>()
  walk(node, (n) => Object.keys(n.properties ?? {}).forEach((k) => out.add(k)))
  return [...out]
}

function propsJson(node: HastNode): string {
  const out: string[] = []
  walk(node, (n) => {
    if (n.properties) out.push(JSON.stringify(n.properties))
  })
  return out.join(' ')
}

const TYPICAL_BOLD_SAMPLE =
  '在**完全禁止 `unshare` 等四个系统调用、无 `NET_ADMIN`、非 root（UID `10235`）**的 Pool 2 容器中'
const TYPICAL_STRIKE_SAMPLE = '在~~旧版（已废弃）~~后文'

// ══════════════════════════════════════════════════════
// C-01 · 插件表顺序契约（防静默失效）
// ══════════════════════════════════════════════════════

describe('C-01 插件表顺序契约（防静默失效）', () => {
  it('markdownRemarkPlugins 精确包含且按序排列五个插件（remarkGfm 在两个 CJK 插件之前）', () => {
    expect(markdownRemarkPlugins).toEqual([
      remarkGfm,
      remarkCjkFriendly,
      remarkCjkFriendlyGfmStrikethrough,
      remarkMath,
      remarkMathDollarGuard
    ])
    const gfmIndex = markdownRemarkPlugins.indexOf(remarkGfm)
    const cjkIndex = markdownRemarkPlugins.indexOf(remarkCjkFriendly)
    const cjkStrikeIndex = markdownRemarkPlugins.indexOf(remarkCjkFriendlyGfmStrikethrough)
    expect(gfmIndex).toBeGreaterThanOrEqual(0)
    expect(cjkIndex).toBeGreaterThan(gfmIndex)
    expect(cjkStrikeIndex).toBeGreaterThan(gfmIndex)
    expect(remarkPluginsWithoutCjk).toHaveLength(markdownRemarkPlugins.length - 2)
  })

  it('非空证：剔除两个 CJK 插件的对照组无法在典型 ** 与 ~~ 样例上产出 <strong> / <del>', () => {
    const controlBold = renderWithoutCjk(TYPICAL_BOLD_SAMPLE)
    expect(findAll(controlBold, 'strong')).toHaveLength(0)
    expect(textOf(controlBold)).toContain('**')

    const controlStrike = renderWithoutCjk(TYPICAL_STRIKE_SAMPLE)
    expect(findAll(controlStrike, 'del')).toHaveLength(0)
    expect(textOf(controlStrike)).toContain('~~')

    // 生产管线确实能够产出对应标签
    expect(findAll(renderProd(TYPICAL_BOLD_SAMPLE), 'strong')).toHaveLength(1)
    expect(findAll(renderProd(TYPICAL_STRIKE_SAMPLE), 'del')).toHaveLength(1)
  })
})

// ══════════════════════════════════════════════════════
// C-02 · 典型触发样例（含行内代码）
// ══════════════════════════════════════════════════════

describe('C-02 典型触发样例（含行内代码）', () => {
  it('产出 <strong> 及内部 3 个 <code>，前后文本完整且不残余 **', () => {
    const tree = renderProd(TYPICAL_BOLD_SAMPLE)
    const strong = findFirst(tree, 'strong')
    expect(strong).toBeDefined()

    const codes = findAll(strong!, 'code')
    expect(codes.map((c) => textOf(c))).toEqual(['unshare', 'NET_ADMIN', '10235'])

    const p = findFirst(tree, 'p')
    expect(p).toBeDefined()
    const children = p!.children ?? []
    expect(children[0]).toMatchObject({ type: 'text', value: '在' })
    expect(children[1]).toBe(strong)
    expect(children[2]).toMatchObject({ type: 'text', value: '的 Pool 2 容器中' })

    const fullText = textOf(tree)
    expect(fullText).toBe(
      '在完全禁止 unshare 等四个系统调用、无 NET_ADMIN、非 root（UID 10235）的 Pool 2 容器中'
    )
    expect(fullText).not.toContain('**')
  })
})

// ══════════════════════════════════════════════════════
// C-03 · 闭侧 CJK 标点矩阵（** / * / *** / ~~）
// ══════════════════════════════════════════════════════

describe('C-03 闭侧 CJK 标点矩阵（** / * / *** / ~~）', () => {
  it.each<[string, string, string, string]>([
    ['全角括号 **', '在**测试（注）**后文', 'strong', '测试（注）'],
    ['书名号 **', '在**《书名》**后文', 'strong', '《书名》'],
    ['单直角引号 **', '在**「引号」**后文', 'strong', '「引号」'],
    ['双直角引号 **', '在**『双引』**后文', 'strong', '『双引』'],
    ['顿号 **', '在**甲、**乙', 'strong', '甲、'],
    ['句号 **', '在**结束。**后文', 'strong', '结束。'],
    ['冒号 **', '在**提示：**内容', 'strong', '提示：'],
    ['叹号 **', '在**警告！**后文', 'strong', '警告！'],
    ['问号 **', '在**疑问？**后文', 'strong', '疑问？'],
    ['书名号 *', '这是*《书名》*说明', 'em', '《书名》'],
    ['全角括号 *', '在*测试（注）*后文', 'em', '测试（注）'],
    ['句号 *', '在*结束。*后文', 'em', '结束。'],
    ['全角括号 ~~', '在~~旧版（已废弃）~~后文', 'del', '旧版（已废弃）'],
    ['书名号 ~~', '在~~《旧书》~~后文', 'del', '《旧书》'],
    ['单直角引号 ~~', '在~~「已删」~~后文', 'del', '「已删」'],
    ['句号 ~~', '在~~结束。~~后文', 'del', '结束。'],
    ['冒号 ~~', '在~~旧项：~~后文', 'del', '旧项：'],
    ['叹号 ~~', '在~~警告！~~后文', 'del', '警告！'],
    ['问号 ~~', '在~~疑问？~~后文', 'del', '疑问？']
  ])('%s：%s → <%s>', (_label, md, tag, expectedInner) => {
    const tree = renderProd(md)
    const el = findFirst(tree, tag)
    expect(el).toBeDefined()
    expect(textOf(el)).toBe(expectedInner)
    expect(textOf(tree)).not.toMatch(/[*~]/)
  })

  it('*** 闭侧 CJK 标点产出嵌套 <em> + <strong>', () => {
    const tree1 = renderProd('在***重要（全）***后文')
    const em1 = findFirst(tree1, 'em')
    const strong1 = findFirst(tree1, 'strong')
    expect(em1).toBeDefined()
    expect(strong1).toBeDefined()
    expect(textOf(strong1)).toBe('重要（全）')
    expect(textOf(em1)).toBe('重要（全）')
    expect(textOf(tree1)).toBe('在重要（全）后文')

    // 3 开 + 2 闭（紧贴中文冒号）+ 1 闭：完整配对
    const tree2 = renderProd('在***重要：**内容*后')
    const em2 = findFirst(tree2, 'em')
    const strong2 = findFirst(tree2, 'strong')
    expect(em2).toBeDefined()
    expect(strong2).toBeDefined()
    expect(textOf(strong2)).toBe('重要：')
    expect(textOf(em2)).toBe('重要：内容')
    expect(textOf(tree2)).toBe('在重要：内容后')

    // 清单字面样例：3 开 + 2 闭（紧贴冒号）+ 3 闭（消耗 1 剩 2 字面 *）
    const tree3 = renderProd('在***重要：**内容***后')
    const em3 = findFirst(tree3, 'em')
    const strong3 = findFirst(tree3, 'strong')
    expect(em3).toBeDefined()
    expect(strong3).toBeDefined()
    expect(textOf(strong3)).toBe('重要：')
    expect(textOf(em3)).toBe('重要：内容')
    expect(textOf(tree3)).toBe('在重要：内容**后')
  })
})

// ══════════════════════════════════════════════════════
// C-04 · 开侧 CJK 标点对称矩阵
// ══════════════════════════════════════════════════════

describe('C-04 开侧 CJK 标点对称矩阵', () => {
  it.each<[string, string, string]>([
    ['这是**「测试」**文本', 'strong', '「测试」'],
    ['这是**（括号）**后文', 'strong', '（括号）'],
    ['这是**『双引』**正文', 'strong', '『双引』'],
    ['这是*「斜体」*文本', 'em', '「斜体」'],
    ['这是~~「删除」~~文本', 'del', '「删除」'],
    ['abc**（括号）**def', 'strong', '（括号）']
  ])('%s → <%s>', (md, tag, expectedInner) => {
    const tree = renderProd(md)
    const el = findFirst(tree, tag)
    expect(el).toBeDefined()
    expect(textOf(el)).toBe(expectedInner)
    expect(textOf(tree)).not.toMatch(/[*~]/)
  })
})

// ══════════════════════════════════════════════════════
// C-05 · 内侧 ASCII / 弯引号标点 + 外侧 CJK
// ══════════════════════════════════════════════════════

describe('C-05 内侧 ASCII / 弯引号标点 + 外侧 CJK', () => {
  it.each<[string, string, string]>([
    ['这是**(括号)**后文', 'strong', '(括号)'],
    ['这是**"引号"**后文', 'strong', '"引号"'],
    ['这是**[方括号]**后文', 'strong', '[方括号]'],
    ['这是**“中文弯引号”**后文', 'strong', '“中文弯引号”'],
    ['这是*(注)*后文', 'em', '(注)'],
    ['这是~~(旧)~~后文', 'del', '(旧)']
  ])('%s → <%s>', (md, tag, expectedInner) => {
    const tree = renderProd(md)
    const el = findFirst(tree, tag)
    expect(el).toBeDefined()
    expect(textOf(el)).toBe(expectedInner)
    expect(textOf(tree)).not.toMatch(/[*~]/)
  })
})

// ══════════════════════════════════════════════════════
// C-06 · 下划线 _ / __ 规范行为（正反对照）
// ══════════════════════════════════════════════════════

describe('C-06 下划线 _ / __ 规范行为（正反对照）', () => {
  it.each<[string, string, string]>([
    ['这是 __「测试」__ 文本', 'strong', '「测试」'],
    ['中文，__（括号）__。', 'strong', '（括号）'],
    ['《_书名_》', 'em', '书名'],
    ['__（括号）__', 'strong', '（括号）']
  ])('正例：%s → <%s>', (md, tag, expectedInner) => {
    const tree = renderProd(md)
    const el = findFirst(tree, tag)
    expect(el).toBeDefined()
    expect(textOf(el)).toBe(expectedInner)
    expect(textOf(tree)).not.toContain('_')
  })

  it.each<string>(['foo_bar_baz', 'my__var__name', '中文_测试_中文', '中文__（括号）__中文'])(
    '反例（词内不误触发）：%s 保持原文',
    (md) => {
      const tree = renderProd(md)
      expect(findAll(tree, 'em')).toHaveLength(0)
      expect(findAll(tree, 'strong')).toHaveLength(0)
      expect(textOf(tree)).toBe(md)
    }
  )
})

// ══════════════════════════════════════════════════════
// C-07 · 多语种 CJK 与 Unicode 边界
// ══════════════════════════════════════════════════════

describe('C-07 多语种 CJK 与 Unicode 边界', () => {
  it.each<[string, string, string]>([
    ['日文平假名 + 直角引号', 'これは**「テスト」**です', '「テスト」'],
    ['日文片假名 + ASCII 括号', 'カタカナ**(注)**テスト', '(注)'],
    ['韩文谚文 + 直角引号', '이것은**「테스트」**입니다', '「테스트」'],
    ['韩文谚文 + ASCII 括号', '한글**(주)**텍스트', '(주)'],
    ['非 BMP 扩展汉字 + 全角括号', '𠮷**（注）**𠮷', '（注）'],
    ['非 BMP 扩展汉字 + ASCII 括号', '𠮷**(注)**𠮷', '(注)'],
    ['半角片假名 + ASCII 括号', 'ｱ**(注)**ｲ', '(注)'],
    ['IVS 变体选择符', '葛\u{E0100}**(注)**后文', '(注)']
  ])('%s：%s → <strong>', (_label, md, expectedInner) => {
    const tree = renderProd(md)
    const strong = findFirst(tree, 'strong')
    expect(strong).toBeDefined()
    expect(textOf(strong)).toBe(expectedInner)
    expect(textOf(tree)).not.toContain('**')
  })

  it('全角弯引号 SVS（U+FE01）成粗体，无 VS 对照保持原样', () => {
    const withVs = renderProd('**测试”\uFE01**bar')
    const strong = findFirst(withVs, 'strong')
    expect(strong).toBeDefined()
    expect(textOf(strong)).toBe('测试”\uFE01')
    expect(textOf(withVs)).toBe('测试”\uFE01bar')

    const withoutVs = renderProd('**测试”**bar')
    expect(findAll(withoutVs, 'strong')).toHaveLength(0)
    expect(textOf(withoutVs)).toBe('**测试”**bar')
  })
})

// ══════════════════════════════════════════════════════
// C-08 · CommonMark / GFM 负面边界（严禁误判）
// ══════════════════════════════════════════════════════

describe('C-08 CommonMark / GFM 负面边界（严禁误判）', () => {
  it.each<[string, string]>([
    ['内侧 ASCII 空白 **', '** 文字 **'],
    ['内侧 ASCII 空白 + CJK 外侧', '在** 完全禁止 **的容器中'],
    ['内侧全角空格 U+3000', '在**　全角空格　**中'],
    ['内侧 ASCII 空白 ~~', '~~ 文本 ~~'],
    ['非 CJK 词 + ASCII 括号 **', 'foo**(bar)**baz'],
    ['非 CJK 词 + ASCII 括号 *', 'a*(b)*c'],
    ['非 CJK 词 + ASCII 括号 ~~', 'foo~~(bar)~~baz'],
    ['三波浪线', '~~~文本~~~'],
    ['三波浪线 + CJK 标点', '这是~~~「测试」~~~文本'],
    ['反斜杠转义 **', '这是\\*\\*「测试」\\*\\*文本'],
    ['反斜杠转义 ~~', '这是\\~\\~「测试」\\~\\~文本'],
    ['行内代码内', '`在**测试（注）**中`'],
    ['围栏代码块内', '```\n在**测试（注）**中\n```']
  ])('%s 不产生 <strong> / <em> / <del>', (_label, md) => {
    const tree = renderProd(md)
    expect(findAll(tree, 'strong')).toHaveLength(0)
    expect(findAll(tree, 'em')).toHaveLength(0)
    expect(findAll(tree, 'del')).toHaveLength(0)
  })
})

// ══════════════════════════════════════════════════════
// C-09 · 嵌套、多段与未闭合边界
// ══════════════════════════════════════════════════════

describe('C-09 嵌套、多段与未闭合边界', () => {
  it('嵌套强调：<strong> 内嵌 <em>', () => {
    const tree = renderProd('在**外层（含*「斜体」*）**后文')
    const strong = findFirst(tree, 'strong')
    expect(strong).toBeDefined()
    const em = findFirst(strong!, 'em')
    expect(em).toBeDefined()
    expect(textOf(em)).toBe('「斜体」')
    expect(textOf(strong)).toBe('外层（含「斜体」）')
    expect(textOf(tree)).toBe('在外层（含「斜体」）后文')
  })

  it('嵌套删除线与加粗：<strong> 内嵌 <del> 与 <del> 内嵌 <strong>', () => {
    const tree1 = renderProd('在**~~（旧）~~**后文')
    const strong1 = findFirst(tree1, 'strong')
    expect(strong1).toBeDefined()
    const del1 = findFirst(strong1!, 'del')
    expect(del1).toBeDefined()
    expect(textOf(del1)).toBe('（旧）')
    expect(textOf(tree1)).toBe('在（旧）后文')

    const tree2 = renderProd('在~~**（旧）**~~后文')
    const del2 = findFirst(tree2, 'del')
    expect(del2).toBeDefined()
    const strong2 = findFirst(del2!, 'strong')
    expect(strong2).toBeDefined()
    expect(textOf(strong2)).toBe('（旧）')
    expect(textOf(tree2)).toBe('在（旧）后文')
  })

  it('同行多段混合强调与删除线互不串扰', () => {
    const tree = renderProd('先**（甲）**再~~（乙）~~后*（丙）*完')
    expect(findAll(tree, 'strong').map(textOf)).toEqual(['（甲）'])
    expect(findAll(tree, 'del').map(textOf)).toEqual(['（乙）'])
    expect(findAll(tree, 'em').map(textOf)).toEqual(['（丙）'])
    expect(textOf(tree)).toBe('先（甲）再（乙）后（丙）完')
  })

  it('未闭合定界符保留字面 **', () => {
    const md = '在**测试（注）后文'
    const tree = renderProd(md)
    expect(findAll(tree, 'strong')).toHaveLength(0)
    expect(findAll(tree, 'em')).toHaveLength(0)
    expect(textOf(tree)).toBe(md)
  })
})

// ══════════════════════════════════════════════════════
// C-10 · 与 remark-gfm 容器共存
// ══════════════════════════════════════════════════════

describe('C-10 与 remark-gfm 容器共存', () => {
  it('GFM 表格单元格内正常渲染 CJK 加粗与删除线', () => {
    const md = ['| 列A | 列B |', '| --- | --- |', '| 在**测试（注）**后 | 这是~~「旧」~~新 |'].join(
      '\n'
    )
    const tree = renderProd(md)
    expect(findAll(tree, 'table')).toHaveLength(1)
    const cells = findAll(tree, 'td')
    expect(cells).toHaveLength(2)
    expect(textOf(findFirst(cells[0], 'strong'))).toBe('测试（注）')
    expect(textOf(cells[0])).toBe('在测试（注）后')
    expect(textOf(findFirst(cells[1], 'del'))).toBe('「旧」')
    expect(textOf(cells[1])).toBe('这是「旧」新')
  })

  it('任务列表项内正常渲染 CJK 加粗', () => {
    const tree = renderProd('- [x] 在**完成（v1）**后归档')
    const checkbox = findFirst(tree, 'input')
    expect(checkbox?.properties?.type).toBe('checkbox')
    const li = findFirst(tree, 'li')
    expect(li).toBeDefined()
    const strong = findFirst(li!, 'strong')
    expect(strong).toBeDefined()
    expect(textOf(strong)).toBe('完成（v1）')
    expect(textOf(li)).not.toContain('**')
  })

  it('链接文本内正常渲染 CJK 加粗', () => {
    const tree = renderProd('[**（说明）**](https://example.com)')
    const link = findFirst(tree, 'a')
    expect(link).toBeDefined()
    expect(link!.properties?.href).toBe('https://example.com')
    const strong = findFirst(link!, 'strong')
    expect(strong).toBeDefined()
    expect(textOf(strong)).toBe('（说明）')
  })
})

// ══════════════════════════════════════════════════════
// C-11 · 与 remark-math + remarkMathDollarGuard 共存回归
// ══════════════════════════════════════════════════════

describe('C-11 与 remark-math + remarkMathDollarGuard 共存回归', () => {
  it('数学公式内 * / ** 不触发强调且渲染 KaTeX', () => {
    for (const md of ['$a * b$', '$x**（注）**y$']) {
      const tree = renderProd(md)
      expect(findAll(tree, 'strong')).toHaveLength(0)
      expect(findAll(tree, 'em')).toHaveLength(0)
      expect(findByClass(tree, 'katex').length).toBeGreaterThan(0)
    }
  })

  it('CJK 加粗包裹或紧邻公式时同时产出 <strong> 与 KaTeX 节点', () => {
    for (const md of ['在**公式（$x^2$）**后文', '在**$x^2$**后文']) {
      const tree = renderProd(md)
      const strong = findFirst(tree, 'strong')
      expect(strong).toBeDefined()
      expect(findByClass(strong!, 'katex').length).toBeGreaterThan(0)
      expect(textOf(tree)).not.toContain('**')
    }
  })

  it('单 $ 金额守卫不回归：金额退回纯文本且后续 CJK 加粗正常渲染', () => {
    const tree = renderProd('价格 $5 和 $10，注意**（含税）**说明')
    expect(findByClass(tree, 'katex')).toHaveLength(0)
    const strong = findFirst(tree, 'strong')
    expect(strong).toBeDefined()
    expect(textOf(strong)).toBe('（含税）')
    expect(textOf(tree)).toBe('价格 $5 和 $10，注意（含税）说明')
  })
})

// ══════════════════════════════════════════════════════
// C-12 · 与 rehypeSanitizeRawHtml 安全闸共存（安全回归）
// ══════════════════════════════════════════════════════

describe('C-12 与 rehypeSanitizeRawHtml 安全闸共存（安全回归）', () => {
  it('CJK 加粗内夹带 <script>：保留 <strong> 同时连内容剥离 <script>', () => {
    const tree = renderProd('在**<script>alert(1)</script>（注）**后文')
    const strong = findFirst(tree, 'strong')
    expect(strong).toBeDefined()
    expect(allTags(tree)).not.toContain('script')
    expect(textOf(tree)).not.toContain('alert(1)')
    expect(textOf(strong)).toBe('（注）')
    expect(textOf(tree)).toBe('在（注）后文')
  })

  it('CJK 加粗内夹带 <img onerror=...>：保留 <strong> 同时剥离所有 on* 事件属性', () => {
    const tree = renderProd('这是**「<img src=x onerror=alert(1)>」**文本')
    const strong = findFirst(tree, 'strong')
    expect(strong).toBeDefined()
    const keys = propKeys(tree).map((k) => k.toLowerCase())
    expect(keys.filter((k) => k.startsWith('on'))).toEqual([])
    expect(textOf(tree)).not.toContain('**')
  })

  it('CJK 删除线内夹带 javascript: 链接：保留 <del> 同时安全闸拦截危险 href', () => {
    const tree = renderProd('这是~~<a href="javascript:alert(1)">点我（旧）</a>~~后文')
    const del = findFirst(tree, 'del')
    expect(del).toBeDefined()
    expect(textOf(del)).toContain('点我（旧）')
    expect(propsJson(tree).toLowerCase()).not.toContain('javascript:')
    expect(textOf(tree)).not.toContain('~~')
  })
})
