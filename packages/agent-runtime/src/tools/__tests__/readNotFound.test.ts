/**
 * createFileToolSuite 的 read 文件不存在路径（RN-01 ~ RN-10）——
 * 验证不回显输入路径、同目录近似建议风格对齐、跨目录原样保留、多建议互斥、
 * 同目录兜底排序与 20 项截断、异常/空路径降级、尾部斜杠、文件库与悬空符号链接安全边界。
 */

import { describe, it, expect, vi, type Mock } from 'vitest'
import type { FileGuards, FileSystemPort } from '../../fileTools/port'
import type { AccessMode, SecurityContext } from '../../security/types'
import {
  createFileToolSuite,
  type FileToolDeps,
  type FileToolSuite,
  type LibraryReadDeps,
  type ReadDecoders
} from '../fileToolSuite'
import { executeTool, failureText } from '../testing/invokeTool'

const ROOT = '/ws'

interface ReadHarness {
  suite: FileToolSuite
  stat: Mock<FileSystemPort['stat']>
  readdir: Mock<FileSystemPort['readdir']>
  readLink: Mock<NonNullable<FileSystemPort['readLink']>>
  suggestSimilar?: Mock<NonNullable<ReadDecoders['suggestSimilar']>>
}

interface HarnessOptions {
  resolvePath?: (displayPath: string, mode: AccessMode) => string
  readdir?: FileSystemPort['readdir']
  readLink?: NonNullable<FileSystemPort['readLink']>
  suggestSimilar?: NonNullable<ReadDecoders['suggestSimilar']>
  library?: LibraryReadDeps
}

function makeHarness(opts: HarnessOptions = {}): ReadHarness {
  const stat = vi.fn<FileSystemPort['stat']>(async () => null)
  const readdir = vi.fn<FileSystemPort['readdir']>(
    opts.readdir ??
      (async (p) => {
        throw Object.assign(new Error(`ENOENT: no such file or directory, scandir '${p}'`), {
          code: 'ENOENT'
        })
      })
  )
  const readLink = vi.fn<NonNullable<FileSystemPort['readLink']>>(
    opts.readLink ?? (async () => null)
  )

  const port: FileSystemPort = {
    stat,
    readFile: async (p) => {
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
    },
    readTextLines: (p) => {
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
    },
    readBytes: async () => {
      throw new Error('not used')
    },
    writeFile: async () => {
      throw new Error('not used')
    },
    readdir,
    readLink
  }

  const guards: FileGuards = {
    hasReadTime: () => false,
    assertNotModifiedSinceRead: () => {},
    recordRead: () => {},
    withFileLock: (_p, fn) => fn()
  }

  const security = {
    enforcePath: vi.fn(async () => {}),
    enforceLibrary: vi.fn(async () => {}),
    enforceUrl: vi.fn(async () => {})
  } as unknown as SecurityContext

  const suggestSimilar = opts.suggestSimilar
    ? vi.fn<NonNullable<ReadDecoders['suggestSimilar']>>(opts.suggestSimilar)
    : undefined

  const deps: FileToolDeps = {
    port,
    guards,
    resolvePath:
      opts.resolvePath ??
      ((p) => {
        const stripped = p.startsWith('@') ? p.slice(1) : p
        if (stripped.startsWith('/') || /^[A-Za-z]:[\\/]/.test(stripped)) return stripped
        return `${ROOT}/${stripped}`
      }),
    security,
    decoders: suggestSimilar ? { suggestSimilar } : undefined,
    library: opts.library,
    labels: { read: 'Read', write: 'Write', edit: 'Edit' },
    descriptions: { read: 'read', write: 'write', edit: 'edit' }
  }

  return {
    suite: createFileToolSuite(deps),
    stat,
    readdir,
    readLink,
    suggestSimilar
  }
}

describe('read 文件不存在文案与兜底（RN-01 ~ RN-10）', () => {
  it.each([
    { label: '相对路径', input: 'missing/dir/target.go', portPath: '/ws/missing/dir/target.go' },
    { label: '绝对路径', input: '/abs/missing/target.go', portPath: '/abs/missing/target.go' }
  ])('RN-01 不回显输入路径（$label，无建议且父目录不存在）', async ({ input, portPath }) => {
    const { suite } = makeHarness({
      resolvePath: () => portPath,
      suggestSimilar: () => []
    })

    const msg = await failureText(executeTool(suite.read, 'rn-01', { path: input }))
    expect(msg).toBe('File not found.')
    expect(msg).not.toContain(input)
    expect(msg).not.toContain(portPath)
  })

  it.each([
    {
      label: '相对子目录',
      input: 'a/b/foo.go',
      portPath: '/ws/a/b/foo.go',
      suggestion: '/ws/a/b/bar.go',
      expected: 'a/b/bar.go'
    },
    {
      label: '纯文件名',
      input: 'foo.go',
      portPath: '/ws/foo.go',
      suggestion: '/ws/bar.go',
      expected: 'bar.go'
    },
    {
      label: './ 相对路径',
      input: './foo.go',
      portPath: '/ws/foo.go',
      suggestion: '/ws/bar.go',
      expected: './bar.go'
    },
    {
      label: '../ 相对路径',
      input: '../dir/foo.go',
      portPath: '/dir/foo.go',
      suggestion: '/dir/bar.go',
      expected: '../dir/bar.go'
    },
    {
      label: '~/ 路径',
      input: '~/notes/foo.md',
      portPath: '/home/u/notes/foo.md',
      suggestion: '/home/u/notes/bar.md',
      expected: '~/notes/bar.md'
    },
    {
      label: 'POSIX 绝对路径',
      input: '/abs/a/foo.go',
      portPath: '/abs/a/foo.go',
      suggestion: '/abs/a/bar.go',
      expected: '/abs/a/bar.go'
    },
    {
      label: 'POSIX 根目录',
      input: '/foo.go',
      portPath: '/foo.go',
      suggestion: '/bar.go',
      expected: '/bar.go'
    },
    {
      label: 'Windows 相对反斜杠',
      input: 'a\\b\\foo.go',
      portPath: 'C:\\ws\\a\\b\\foo.go',
      suggestion: 'C:\\ws\\a\\b\\bar.go',
      expected: 'a\\b\\bar.go'
    },
    {
      label: 'Windows 盘符绝对路径',
      input: 'C:\\work\\foo.go',
      portPath: 'C:\\work\\foo.go',
      suggestion: 'C:\\work\\bar.go',
      expected: 'C:\\work\\bar.go'
    },
    {
      label: 'Windows 盘符根',
      input: 'C:\\foo.go',
      portPath: 'C:\\foo.go',
      suggestion: 'C:\\bar.go',
      expected: 'C:\\bar.go'
    },
    {
      label: '带 @ 前缀的子目录路径',
      input: '@a/b/foo.go',
      portPath: '/ws/a/b/foo.go',
      suggestion: '/ws/a/b/bar.go',
      expected: 'a/b/bar.go'
    },
    {
      label: '带 @ 前缀的纯文件名',
      input: '@foo.go',
      portPath: '/ws/foo.go',
      suggestion: '/ws/bar.go',
      expected: 'bar.go'
    },
    {
      label: '混合斜杠（正斜杠 portPath vs 反斜杠建议）',
      input: 'C:/work/foo.go',
      portPath: 'C:/work/foo.go',
      suggestion: 'C:\\work\\bar.go',
      expected: 'C:/work/bar.go'
    },
    {
      label: '重复斜杠（连续 / 折叠后仍判同目录）',
      input: '/abs//a/foo.go',
      portPath: '/abs//a/foo.go',
      suggestion: '/abs/a/bar.go',
      expected: '/abs//a/bar.go'
    }
  ])('RN-02 近似建议路径风格对齐（$label）', async ({ input, portPath, suggestion, expected }) => {
    const { suite } = makeHarness({
      resolvePath: () => portPath,
      suggestSimilar: () => [suggestion]
    })

    const msg = await failureText(executeTool(suite.read, 'rn-02', { path: input }))
    expect(msg).toBe(`File not found. Did you mean:\n${expected}`)
    expect(msg).not.toContain(input)
  })

  it('RN-03 跨目录建议原样保留，不错误拼接输入前缀', async () => {
    const { suite } = makeHarness({
      resolvePath: () => '/ws/a/b/foo.go',
      suggestSimilar: () => ['/ws/other/dir/foo.go']
    })

    const msg = await failureText(executeTool(suite.read, 'rn-03', { path: 'a/b/foo.go' }))
    expect(msg).toBe('File not found. Did you mean:\n/ws/other/dir/foo.go')
    expect(msg).not.toContain('a/b/')
  })

  it('RN-04 多条近似建议逐行输出且不调用 port.readdir', async () => {
    const { suite, readdir } = makeHarness({
      resolvePath: () => '/ws/src/foo.ts',
      suggestSimilar: () => ['/ws/src/foo.tsx', '/ws/src/foobar.ts', '/ws/other/foo.ts'],
      readdir: async () => [{ name: 'index.ts', isDirectory: false }]
    })

    const msg = await failureText(executeTool(suite.read, 'rn-04', { path: 'src/foo.ts' }))
    expect(msg).toBe('File not found. Did you mean:\nsrc/foo.tsx\nsrc/foobar.ts\n/ws/other/foo.ts')
    expect(readdir).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'suggestSimilar 返回空数组', suggestSimilar: () => [] as string[] },
    { label: '未注入 suggestSimilar', suggestSimilar: undefined }
  ])('RN-05 无近似建议时的同目录兜底格式（$label）', async ({ suggestSimilar }) => {
    const { suite, readdir } = makeHarness({
      resolvePath: () => '/ws/pkg/missing.ts',
      suggestSimilar,
      readdir: async () => [
        { name: 'zebra.ts', isDirectory: false },
        { name: 'alpha', isDirectory: true },
        { name: 'beta.md', isDirectory: false },
        { name: 'docs', isDirectory: true }
      ]
    })

    const msg = await failureText(executeTool(suite.read, 'rn-05', { path: 'pkg/missing.ts' }))
    const expectedEntries = ['alpha/', 'beta.md', 'docs/', 'zebra.ts'].sort((a, b) =>
      a.localeCompare(b)
    )
    expect(msg).toBe(
      `File not found. Entries in the same directory:\n${expectedEntries.join(', ')}`
    )
    expect(msg).not.toContain('/ws/pkg')
    expect(msg).not.toContain('pkg/')
    expect(readdir).toHaveBeenCalledWith('/ws/pkg')
  })

  it('RN-06 同目录兜底截断边界：20 项不带计数，21 项显示 (20 of 21) 且截断', async () => {
    const makeEntries = (count: number): Array<{ name: string; isDirectory: boolean }> =>
      Array.from({ length: count }, (_, i) => ({
        name: `item-${String(count - i).padStart(2, '0')}.txt`,
        isDirectory: false
      }))

    // 恰好 20 项：无计数，全部展示
    const h20 = makeHarness({
      resolvePath: () => '/ws/d20/missing.txt',
      suggestSimilar: () => [],
      readdir: async () => makeEntries(20)
    })
    const expected20 = Array.from(
      { length: 20 },
      (_, i) => `item-${String(i + 1).padStart(2, '0')}.txt`
    ).sort((a, b) => a.localeCompare(b))
    const msg20 = await failureText(
      executeTool(h20.suite.read, 'rn-06-20', { path: 'd20/missing.txt' })
    )
    expect(msg20).toBe(`File not found. Entries in the same directory:\n${expected20.join(', ')}`)
    expect(msg20).not.toContain('(20 of 20)')

    // 21 项：带 (20 of 21)，第 21 项不出现
    const h21 = makeHarness({
      resolvePath: () => '/ws/d21/missing.txt',
      suggestSimilar: () => [],
      readdir: async () => makeEntries(21)
    })
    const sorted21 = Array.from(
      { length: 21 },
      (_, i) => `item-${String(i + 1).padStart(2, '0')}.txt`
    ).sort((a, b) => a.localeCompare(b))
    const msg21 = await failureText(
      executeTool(h21.suite.read, 'rn-06-21', { path: 'd21/missing.txt' })
    )
    expect(msg21).toBe(
      `File not found. Entries in the same directory (20 of 21):\n${sorted21.slice(0, 20).join(', ')}`
    )
    expect(msg21).not.toContain(sorted21[20])
  })

  describe('RN-07 父目录为空 / readdir 报错 / 空串 portPath 降级', () => {
    it('父目录为空时仅返回 File not found.', async () => {
      const { suite } = makeHarness({
        resolvePath: () => '/ws/empty/missing.txt',
        suggestSimilar: () => [],
        readdir: async () => []
      })

      const msg = await failureText(
        executeTool(suite.read, 'rn-07-empty', { path: 'empty/missing.txt' })
      )
      expect(msg).toBe('File not found.')
    })

    it.each(['EACCES', 'ENOTDIR'] as const)(
      'port.readdir 抛 %s 时静默降级为 File not found.',
      async (code) => {
        const { suite } = makeHarness({
          resolvePath: () => '/ws/blocked/missing.txt',
          suggestSimilar: () => [],
          readdir: async () => {
            throw Object.assign(new Error(`${code}: failed`), { code })
          }
        })

        const msg = await failureText(
          executeTool(suite.read, `rn-07-${code}`, { path: 'blocked/missing.txt' })
        )
        expect(msg).toBe('File not found.')
      }
    )

    it('resolvePath 返回空串时不调用 port.readdir（绝不误读根目录 /）', async () => {
      const { suite, readdir } = makeHarness({
        resolvePath: () => '',
        suggestSimilar: () => [],
        readdir: async () => [{ name: 'etc', isDirectory: true }]
      })

      const msg = await failureText(executeTool(suite.read, 'rn-07-empty-port', { path: '   ' }))
      expect(msg).toBe('File not found.')
      expect(readdir).not.toHaveBeenCalled()
    })
  })

  describe('RN-08 输入路径带尾部斜杠', () => {
    it('POSIX 尾斜杠：去掉尾斜杠后仍对齐同目录近似建议', async () => {
      const { suite } = makeHarness({
        resolvePath: () => '/ws/a/b/foo.go/',
        suggestSimilar: () => ['/ws/a/b/bar.go']
      })

      const msg = await failureText(executeTool(suite.read, 'rn-08-posix', { path: 'a/b/foo.go/' }))
      expect(msg).toBe('File not found. Did you mean:\na/b/bar.go')
    })

    it('Windows 尾反斜杠：去掉尾斜杠后仍对齐同目录近似建议', async () => {
      const { suite } = makeHarness({
        resolvePath: () => 'C:\\ws\\a\\b\\foo.go\\',
        suggestSimilar: () => ['C:\\ws\\a\\b\\bar.go']
      })

      const msg = await failureText(
        executeTool(suite.read, 'rn-08-win', { path: 'a\\b\\foo.go\\' })
      )
      expect(msg).toBe('File not found. Did you mean:\na\\b\\bar.go')
    })

    it('无近似建议时去掉尾斜杠正确定位父目录并列出同目录条目', async () => {
      const { suite, readdir } = makeHarness({
        resolvePath: () => '/ws/a/b/foo.go/',
        suggestSimilar: () => [],
        readdir: async () => [
          { name: 'bar.go', isDirectory: false },
          { name: 'sub', isDirectory: true }
        ]
      })

      const msg = await failureText(
        executeTool(suite.read, 'rn-08-fallback', { path: 'a/b/foo.go/' })
      )
      expect(readdir).toHaveBeenCalledWith('/ws/a/b')
      expect(msg).toBe('File not found. Entries in the same directory:\nbar.go, sub/')
    })
  })

  it('RN-09 安全边界：shuvix://file/<id>/... 指向缺失底层文件不泄露内部目录', async () => {
    const internalPath = '/fake-home/.shuvix/library/files/01/item-123/secret.txt'
    const { suite, suggestSimilar, readdir } = makeHarness({
      library: {
        match: (p) => (p.startsWith('shuvix://file/') ? 'item-123' : null),
        describe: () => ({ name: 'secret.txt', linked: true }),
        resolve: () => internalPath
      },
      suggestSimilar: () => ['/fake-home/.shuvix/library/files/01/item-123/other.txt'],
      readdir: async () => [{ name: 'other.txt', isDirectory: false }]
    })

    const msg = await failureText(
      executeTool(suite.read, 'rn-09', { path: 'shuvix://file/item-123/secret.txt' })
    )
    expect(msg).toBe('File not found.')
    expect(suggestSimilar).not.toHaveBeenCalled()
    expect(readdir).not.toHaveBeenCalled()
  })

  it('RN-10 安全边界：悬空符号链接仍走符号链接拒绝，不触发 File not found 与目录列举', async () => {
    const { suite, stat, suggestSimilar, readdir } = makeHarness({
      resolvePath: () => '/ws/dangling',
      readLink: async () => ({ target: 'nowhere.txt', resolved: '/ws/nowhere.txt' }),
      suggestSimilar: () => ['/ws/dangling-sibling.txt'],
      readdir: async () => [{ name: 'dangling-sibling.txt', isDirectory: false }]
    })

    const msg = await failureText(executeTool(suite.read, 'rn-10', { path: 'dangling' }))
    expect(msg).toContain('dangling is a symbolic link to /ws/nowhere.txt')
    expect(msg).not.toContain('File not found')
    expect(msg).not.toContain('Did you mean')
    expect(msg).not.toContain('Entries in the same directory')
    expect(stat).not.toHaveBeenCalled()
    expect(suggestSimilar).not.toHaveBeenCalled()
    expect(readdir).not.toHaveBeenCalled()
  })
})
