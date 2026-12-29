/**
 * plainPreview 纯函数测试（node）：
 *
 *   PP-01 行内强调与删除线（含单字符、跨单换行、中英混排）
 *   PP-02 下划线强调（词边界，含内部下划线的双/三下划线强调）
 *   PP-03 行内代码与代码围栏（反引号、闭合/未闭合 ``` 与 ~~~ 围栏）
 *   PP-04 图片与链接（含嵌套格式与链接套图）
 *   PP-05 块级语法（标题、引用、无序列表、任务列表、分隔线与多行折叠）
 *   PP-06 表格语法（标准分隔行、无外框、GFM 短横线/单列表格分隔行与数据行）
 *   PP-07 流式中断未闭合开头星号
 *   PP-08 非 Markdown 字符原样保留（词中下划线、自动脱敏占位符、乘号、C#/F#/issue #123）
 *   PP-09 复合嵌套与空结果边界
 *   PP-10 多语言与 Unicode（中文、日文、Emoji surrogate pair）
 *   PP-11 Windows `\r\n` 行尾与 `\n` 一致性
 */
import { describe, expect, it } from 'vitest'
import { plainPreview } from './plainPreview'

describe('PP-01 inline emphasis and strikethrough', () => {
  it.each<[string, string, string]>([
    ['bold', '**粗体**', '粗体'],
    ['italic', '*斜体*', '斜体'],
    ['bold italic', '***粗斜体***', '粗斜体'],
    ['strikethrough', '~~删除线~~', '删除线'],
    ['single char bold', '**a**', 'a'],
    ['single char italic', '*a*', 'a'],
    ['single char strikethrough', '~~a~~', 'a'],
    ['bold across single newline', '**多行\n粗体**', '多行 粗体'],
    ['mixed CJK and English', '**完成**了，结果是*好的*', '完成了，结果是好的']
  ])('PP-01 %s', (_label, input, expected) => {
    expect(plainPreview(input)).toBe(expected)
  })
})

describe('PP-02 underscore emphasis at word boundaries', () => {
  it.each<[string, string, string]>([
    ['single underscore italic', '_斜体_', '斜体'],
    ['double underscore bold', '__粗体__', '粗体'],
    ['triple underscore bold italic', '___粗斜体___', '粗斜体'],
    ['wrapped in CJK punctuation', '（_注_）', '（注）'],
    ['double underscore containing inner underscore', '__my_file.py__', 'my_file.py'],
    ['triple underscore containing inner underscore', '___foo_bar___', 'foo_bar']
  ])('PP-02 %s', (_label, input, expected) => {
    expect(plainPreview(input)).toBe(expected)
  })
})

describe('PP-03 inline code and fenced code blocks', () => {
  it.each<[string, string, string]>([
    ['single backticks', '运行 `npm test` 完成', '运行 npm test 完成'],
    ['double backticks', '使用 ``code`` 片段', '使用 code 片段'],
    ['closed backtick fence', '```ts\nconst x = 1\n```', ''],
    ['closed tilde fence', '~~~bash\necho hi\n~~~', ''],
    [
      'multiple fences interleaved with prose',
      '前文\n```ts\nconst a = 1\n```\n中段\n~~~sh\necho hi\n~~~\n后文',
      '前文 中段 后文'
    ],
    ['unclosed backtick fence strips to end', '总结如下\n```json\n{"a": 1}\n未闭合', '总结如下'],
    ['unclosed tilde fence strips to end', '结果如下\n~~~txt\nline1\nline2', '结果如下']
  ])('PP-03 %s', (_label, input, expected) => {
    expect(plainPreview(input)).toBe(expected)
  })
})

describe('PP-04 images and links', () => {
  it.each<[string, string, string]>([
    ['image with alt', '![alt](https://example.com/a.png)', ''],
    ['image without alt', '![](img.png)', ''],
    ['image alongside text', '见下图 ![示意图](a.png) 已更新', '见下图 已更新'],
    ['plain link', '[链接文字](https://example.com)', '链接文字'],
    ['nested bold inside link', '[**粗体链接**](https://example.com)', '粗体链接'],
    ['image wrapped in link collapses to empty', '[![alt](img.png)](https://example.com)', '']
  ])('PP-04 %s', (_label, input, expected) => {
    expect(plainPreview(input)).toBe(expected)
  })
})

describe('PP-05 block-level syntax', () => {
  it.each<[string, string, string]>([
    [
      'h1 to h6 headings',
      '# 一级\n## 二级\n### 三级\n#### 四级\n##### 五级\n###### 六级',
      '一级 二级 三级 四级 五级 六级'
    ],
    ['heading with 0-3 leading spaces and bare # line', '   ## 缩进标题\n#\n正文', '缩进标题 正文'],
    ['single and nested blockquotes', '> 引用一\n>> 嵌套引用', '引用一 嵌套引用'],
    ['unordered lists (-, *, +)', '- 项一\n* 项二\n+ 项三', '项一 项二 项三'],
    ['task lists', '- [ ] 待办\n- [x] 已完\n- [X] 大写已完', '待办 已完 大写已完'],
    ['horizontal rules', '上文\n---\n中段\n***\n下段\n___', '上文 中段 下段']
  ])('PP-05 %s', (_label, input, expected) => {
    expect(plainPreview(input)).toBe(expected)
  })
})

describe('PP-06 table syntax', () => {
  it.each<[string, string, string]>([
    [
      'standard aligned table',
      '| 列一 | 列二 | 列三 |\n| --- | :---: | ---: |\n| A | B | C |',
      '列一 列二 列三 A B C'
    ],
    ['borderless table separator', 'A | B\n---|---\n1 | 2', 'A B 1 2'],
    ['GFM single-hyphen separator', '| A | B |\n| - | - |\n| 1 | 2 |', 'A B 1 2'],
    ['GFM double-hyphen separator', '| A | B |\n| -- | -- |\n| 1 | 2 |', 'A B 1 2'],
    ['single-column table separator', '| 项 |\n| --- |\n| 值 |', '项 值']
  ])('PP-06 %s', (_label, input, expected) => {
    expect(plainPreview(input)).toBe(expected)
  })
})

describe('PP-07 streaming unclosed leading asterisks', () => {
  it.each<[string, string, string]>([
    ['leading double asterisk', '**正在总结', '正在总结'],
    ['leading triple asterisk', '***未闭合', '未闭合'],
    ['indented leading double asterisk', '  **缩进未闭合', '缩进未闭合'],
    ['double asterisk followed by space keeps body intact', '** 后面有空格', '** 后面有空格']
  ])('PP-07 %s', (_label, input, expected) => {
    expect(plainPreview(input)).toBe(expected)
  })
})

describe('PP-08 non-Markdown characters and redaction placeholders preserved', () => {
  it.each<[string, string, string]>([
    ['snake_case filename', 'my_file.py', 'my_file.py'],
    ['snake_case identifier', 'snake_case_name', 'snake_case_name'],
    [
      'REDACTED placeholder',
      '凭证 {{REDACTED_API_KEY_k3v7x2mq}} 已配置',
      '凭证 {{REDACTED_API_KEY_k3v7x2mq}} 已配置'
    ],
    ['short placeholder', '使用 {{API_KEY_k3v7x2mq}} 连接', '使用 {{API_KEY_k3v7x2mq}} 连接'],
    [
      'placeholder wrapped in bold',
      '**{{REDACTED_TOKEN_abcd2345}}**',
      '{{REDACTED_TOKEN_abcd2345}}'
    ],
    ['simple multiplication', '2*3', '2*3'],
    ['spaced multiplication', '2 * 3 + 4 * 5', '2 * 3 + 4 * 5'],
    ['tight multiplication sum', '2*3 + 4*5', '2*3 + 4*5'],
    ['chained multiplication', '2*3*4', '2*3*4'],
    ['C# / F# / issue #123', 'C# 与 F# 修复 issue #123', 'C# 与 F# 修复 issue #123']
  ])('PP-08 %s', (_label, input, expected) => {
    expect(plainPreview(input)).toBe(expected)
  })
})

describe('PP-09 composite nesting and empty-result boundaries', () => {
  it.each<[string, string]>([
    ['empty string', ''],
    ['whitespace / tabs / newlines', '  \t\n\n  \t '],
    ['code fence only', '```js\nconsole.log(1)\n```'],
    ['unclosed code fence only', '```js\nconsole.log(1)'],
    ['image only', '![cover](cover.png)'],
    ['horizontal rule only', '---'],
    ['table separator only', '| --- | :---: |']
  ])('PP-09 empty result: %s', (_label, input) => {
    expect(plainPreview(input)).toBe('')
  })

  it('PP-09 composite markdown collapses cleanly into a trimmed single line', () => {
    const md = [
      '  ## **发布**说明',
      '> 参考 [变更日志](https://example.com/changelog)',
      '- [x] 运行 `npm run build`',
      '- 处理 ***关键*** 路径',
      '---'
    ].join('\n')
    expect(plainPreview(md)).toBe('发布说明 参考 变更日志 运行 npm run build 处理 关键 路径')
  })
})

describe('PP-10 multilingual and Unicode', () => {
  it('PP-10 Chinese emphasis', () => {
    expect(plainPreview('**重要**：请检查 _配置_ 文件')).toBe('重要：请检查 配置 文件')
  })

  it('PP-10 Japanese bold and underscore emphasis at punctuation/space boundaries', () => {
    expect(plainPreview('重要な**更新**（_メモ_）')).toBe('重要な更新（メモ）')
    expect(plainPreview('重要な**更新**と _メモ_')).toBe('重要な更新と メモ')
  })

  // CommonMark 词内下划线保护（\p{L}\p{N}）：紧邻汉字/假名的下划线不误剥，避免破坏 `报告_2026_终版.md` 等文件名
  it('PP-10 CJK intraword underscores stay intact per CommonMark', () => {
    expect(plainPreview('查看 报告_2026_终版.md')).toBe('查看 报告_2026_终版.md')
    expect(plainPreview('重要な**更新**と_メモ_')).toBe('重要な更新と_メモ_')
  })

  it('PP-10 Emoji surrogate pairs remain intact', () => {
    expect(plainPreview('**完了** 🎉')).toBe('完了 🎉')
  })
})

describe('PP-11 Windows CRLF line endings', () => {
  it.each<[string, string, string]>([
    ['HR followed by text', '---\r\n正文', '正文'],
    ['table with CRLF', '| A | B |\r\n| --- | --- |\r\n| 1 | 2 |', 'A B 1 2'],
    ['bare heading line with CRLF', '#\r\n正文', '正文']
  ])('PP-11 %s', (_label, input, expected) => {
    expect(plainPreview(input)).toBe(expected)
    expect(plainPreview(input)).toBe(plainPreview(input.replace(/\r\n/g, '\n')))
  })

  it('PP-11 bold markers split across blank line do not span paragraphs (CRLF matches LF)', () => {
    const crlf = '**段一\r\n\r\n段二**'
    const lf = '**段一\n\n段二**'
    expect(plainPreview(crlf)).toBe(plainPreview(lf))
    expect(plainPreview(crlf)).not.toBe('段一 段二')

    const midCrlf = '前缀 **段一\r\n\r\n段二**'
    const midLf = '前缀 **段一\n\n段二**'
    expect(plainPreview(midCrlf)).toBe('前缀 **段一 段二**')
    expect(plainPreview(midCrlf)).toBe(plainPreview(midLf))
  })
})
