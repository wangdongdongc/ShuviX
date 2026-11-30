import { describe, expect, it } from 'vitest'
import { fileNameOf } from './toolSummaryHelpers'
import { buildToolSummary } from './toolSummaries'

describe('fileNameOf —— 文件路径工具摘要', () => {
  it.each<[string, string, string]>([
    ['POSIX 深层路径', '/a/b/c/file.ts', 'file.ts'],
    ['POSIX 根目录文件', '/file.ts', 'file.ts'],
    ['Windows 盘符反斜杠', 'C:\\Users\\me\\proj\\index.ts', 'index.ts'],
    ['Windows 盘符正斜杠', 'c:/Users/me/index.ts', 'index.ts'],
    ['UNC 网络路径', '\\\\server\\share\\dir\\file.ts', 'file.ts'],
    ['前导空白的绝对路径', ' /a/b/c.ts', 'c.ts']
  ])('FN-1 绝对路径取末段文件名：%s', (_label, input, expected) => {
    expect(fileNameOf(input)).toBe(expected)
  })

  it.each<[string, string, string]>([
    ['http URL', 'http://example.com/a/b/c/d.html', 'http://example.com/a/b/c/d.html'],
    ['https URL 带查询参数', 'https://example.com/a/b/c?x=1', 'https://example.com/a/b/c?x=1'],
    ['大写协议 HTTPS', 'HTTPS://Example.com/a/b/c', 'HTTPS://Example.com/a/b/c'],
    ['前导空白的 URL', ' https://example.com/a/b/c', 'https://example.com/a/b/c']
  ])('FN-2 HTTP/HTTPS URL 原样保留：%s', (_label, input, expected) => {
    expect(fileNameOf(input)).toBe(expected)
  })

  it.each<[string, string]>([
    ['单文件名', 'foo.ts'],
    ['两段相对路径', 'src/foo.ts'],
    ['带 ./ 前缀的单文件', './foo.ts'],
    ['带 ./ 前缀的两段路径', './src/foo.ts'],
    ['带 .\\ 前缀的 Windows 相对路径', '.\\src\\foo.ts'],
    ['中间含 /./ 的两段路径', 'src/./foo.ts']
  ])('FN-3 短相对路径（去除 . 段后 ≤ 2 段）原样保留：%s', (_label, input) => {
    expect(fileNameOf(input)).toBe(input)
  })

  it.each<[string, string, string]>([
    ['三段相对路径', 'a/b/c.ts', '…/b/c.ts'],
    ['多层嵌套路径', 'wps-comate/src/ksogit.kingsoft.net/x/hooks/llmcall.go', '…/hooks/llmcall.go'],
    ['带 ./ 前缀的三段路径', './a/b/c.ts', '…/b/c.ts'],
    ['反斜杠深层路径', 'a\\b\\c\\d.ts', '…/c/d.ts'],
    ['混合斜杠深层路径', 'a/b\\c/d.ts', '…/c/d.ts']
  ])('FN-4 深层相对路径（> 2 段）压缩为 …/<父目录>/<文件名>：%s', (_label, input, expected) => {
    expect(fileNameOf(input)).toBe(expected)
  })

  it('FN-5 44 字符长度阈值：恰 44 保留父目录，恰 45 及文件名超长退化为 …/<file>', () => {
    // '…/' (2) + parent (20) + '/' (1) + file (21) = 44
    const parent20 = 'p'.repeat(20)
    const file21 = 'f'.repeat(21)
    const exact44 = `…/${parent20}/${file21}`
    expect(exact44).toHaveLength(44)
    expect(fileNameOf(`root/${parent20}/${file21}`)).toBe(exact44)

    // '…/' (2) + parent (20) + '/' (1) + file (22) = 45 → 退化为 '…/<file>'
    const file22 = 'f'.repeat(22)
    expect(`…/${parent20}/${file22}`).toHaveLength(45)
    expect(fileNameOf(`root/${parent20}/${file22}`)).toBe(`…/${file22}`)

    // 文件名本身超过 44 字符 → 退化为 '…/<file>'
    const longFile = 'x'.repeat(50)
    expect(fileNameOf(`root/dir/${longFile}`)).toBe(`…/${longFile}`)
  })

  it('FN-6 路径边界与空值：空值返回 undefined，尾斜杠/连续斜杠/特殊段处理正确', () => {
    for (const empty of [undefined, null, '', '   ', {}]) {
      expect(fileNameOf(empty)).toBeUndefined()
    }
    expect(fileNameOf('/a/b/dir/')).toBe('dir')
    expect(fileNameOf('a/b/c/dir/')).toBe('…/c/dir')
    expect(fileNameOf('a//b///c.ts')).toBe('…/b/c.ts')
    expect(fileNameOf('/')).toBe('/')
    expect(fileNameOf('.')).toBe('.')
    expect(fileNameOf('./')).toBe('./')
    expect(fileNameOf('../a/b.ts')).toBe('…/a/b.ts')
    expect(fileNameOf('../foo.ts')).toBe('../foo.ts')
  })

  it('FN-7 消费接缝抽检（buildToolSummary）：文件工具与 move 复用压缩规则', () => {
    for (const toolName of ['read', 'write', 'edit', 'delete', 'ls']) {
      expect(buildToolSummary(toolName, { path: 'x/y/z/file.ts' }), toolName).toBe('…/z/file.ts')
    }
    expect(buildToolSummary('move', { from: 'x/a/old.ts', to: 'y/b/new.ts' })).toBe(
      '…/a/old.ts → …/b/new.ts'
    )
  })
})
