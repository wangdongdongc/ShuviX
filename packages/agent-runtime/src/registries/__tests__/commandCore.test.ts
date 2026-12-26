import { describe, expect, it, vi } from 'vitest'
import type { SlashCommand } from '@shuvix/chat-protocol/types/slashCommand'
import type { FileSystemPort } from '../../fileTools/port'
import {
  discoverCommandsFromFs,
  discoverCommandsFromPort,
  expandSlashCommand,
  gatherSlashCommandsCore,
  matchAndExpandSlashCommand,
  parseSlashCommandFile
} from '../commandCore'
import { createMemoryRegistryFs, type RegistryFsPort } from '../fsPort'

function createMemoryFileSystemPort(files: Record<string, string>): FileSystemPort {
  const mem = createMemoryRegistryFs(files)
  const port: Partial<FileSystemPort> = {
    readdir: async (dirPath: string) => {
      if (!mem.exists(dirPath)) {
        throw Object.assign(new Error(`ENOENT: ${dirPath}`), { code: 'ENOENT' })
      }
      const dirs = mem.listDirs(dirPath).map((name) => ({ name, isDirectory: true }))
      const fileEntries = mem.listFiles(dirPath).map((name) => ({ name, isDirectory: false }))
      return [...dirs, ...fileEntries]
    },
    readFile: async (filePath: string) => {
      const text = mem.readText(filePath)
      if (text === null) {
        throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' })
      }
      return text
    }
  }
  return port as FileSystemPort
}

describe('registries/commandCore', () => {
  it('SC-C-01 parseSlashCommandFile 支持 frontmatter（含多行 description、缺 name 回落、CRLF）与纯文本回落', () => {
    // 完整 frontmatter + YAML 多行 description
    const withFrontmatter = [
      '---',
      'name: Code Review',
      'description: |',
      '  Review recent changes',
      '  for bugs and edge cases',
      '---',
      '',
      'Please review: $ARGUMENTS',
      ''
    ].join('\n')
    expect(
      parseSlashCommandFile('review', '/proj/.claude/commands/review.md', withFrontmatter)
    ).toEqual({
      commandId: 'review',
      name: 'Code Review',
      description: 'Review recent changes\nfor bugs and edge cases',
      template: 'Please review: $ARGUMENTS',
      filePath: '/proj/.claude/commands/review.md'
    })

    // 带 name + CRLF 换行兼容
    const withCrlf = [
      '---',
      'name: Deploy Helper',
      'description: Quick deploy helper',
      '---',
      'Deploy $ARGUMENTS now',
      'line 2'
    ].join('\r\n')
    expect(
      parseSlashCommandFile('ops:deploy', '/proj/.claude/commands/ops/deploy.md', withCrlf)
    ).toEqual({
      commandId: 'ops:deploy',
      name: 'Deploy Helper',
      description: 'Quick deploy helper',
      template: 'Deploy $ARGUMENTS now\r\nline 2',
      filePath: '/proj/.claude/commands/ops/deploy.md'
    })

    // 缺少 name 的 frontmatter（parseSkillMarkdown 返回 null）→ 回落 commandId 且全文作模板
    const missingName = ['---', 'description: Only description', '---', 'Run $ARGUMENTS'].join('\n')
    expect(
      parseSlashCommandFile('ops:unnamed', '/proj/.claude/commands/ops/unnamed.md', missingName)
    ).toEqual({
      commandId: 'ops:unnamed',
      name: 'ops:unnamed',
      description: '',
      template: missingName.trim(),
      filePath: '/proj/.claude/commands/ops/unnamed.md'
    })

    // 无 frontmatter 纯文本回落（trim）
    const plain = '  \r\nSummarize the diff carefully.\r\n  '
    expect(parseSlashCommandFile('summary', '/proj/.claude/commands/summary.md', plain)).toEqual({
      commandId: 'summary',
      name: 'summary',
      description: '',
      template: 'Summarize the diff carefully.',
      filePath: '/proj/.claude/commands/summary.md'
    })
  })

  it('SC-C-02 discoverCommandsFromFs 与 discoverCommandsFromPort 扫描契约完全对等', async () => {
    const projectPath = '/workspace/demo'
    const fixtureFiles: Record<string, string> = {
      '/workspace/demo/.claude/commands/review.md':
        '---\nname: Review\ndescription: Review PR\n---\nCheck $ARGUMENTS',
      '/workspace/demo/.claude/commands/alpha.md': 'Alpha prompt',
      '/workspace/demo/.claude/commands/opsx/explore.md':
        '---\nname: Explore\ndescription: Explore codebase\n---\nExplore $ARGUMENTS',
      '/workspace/demo/.claude/commands/opsx/build.md': 'Build target',
      // 应被忽略的文件/目录
      '/workspace/demo/.claude/commands/.hidden.md': 'ignored hidden file',
      '/workspace/demo/.claude/commands/.md': 'ignored empty stem',
      '/workspace/demo/.claude/commands/notes.txt': 'ignored non-md',
      '/workspace/demo/.claude/commands/.secret-dir/cmd.md': 'ignored hidden dir',
      '/workspace/demo/.claude/commands/opsx/.dot.md': 'ignored nested dot file',
      '/workspace/demo/.claude/commands/opsx/.md': 'ignored nested empty stem',
      '/workspace/demo/.claude/commands/opsx/readme.txt': 'ignored nested non-md',
      '/workspace/demo/.claude/commands/opsx/deep/nested.md': 'ignored level-2 subdir'
    }

    const memFs = createMemoryRegistryFs(fixtureFiles)
    const port = createMemoryFileSystemPort(fixtureFiles)

    const fromFs = discoverCommandsFromFs(memFs, projectPath)
    const fromPort = await discoverCommandsFromPort(port, projectPath)

    expect(fromFs).toEqual(fromPort)
    expect(fromFs.map((c) => c.commandId)).toEqual([
      'alpha',
      'opsx:build',
      'opsx:explore',
      'review'
    ])
    expect(fromFs.find((c) => c.commandId === 'opsx:explore')).toEqual({
      commandId: 'opsx:explore',
      name: 'Explore',
      description: 'Explore codebase',
      template: 'Explore $ARGUMENTS',
      filePath: '/workspace/demo/.claude/commands/opsx/explore.md'
    })

    // 目录不存在返回 []
    const emptyFs = createMemoryRegistryFs({})
    const emptyPort = createMemoryFileSystemPort({})
    expect(discoverCommandsFromFs(emptyFs, '/no/such/project')).toEqual([])
    expect(await discoverCommandsFromPort(emptyPort, '/no/such/project')).toEqual([])
  })

  it('SC-C-03 discoverCommandsFromFs 与 discoverCommandsFromPort 单文件/单子目录读取失败触发 onWarn 并跳过', async () => {
    const projectPath = '/workspace/proj'
    const baseFiles: Record<string, string> = {
      '/workspace/proj/.claude/commands/ok.md': 'OK top',
      '/workspace/proj/.claude/commands/bad.md': 'will throw',
      '/workspace/proj/.claude/commands/gooddir/run.md': 'Good sub',
      '/workspace/proj/.claude/commands/gooddir/broken.md': 'will throw sub',
      '/workspace/proj/.claude/commands/baddir/a.md': 'subdir list will throw'
    }

    // 1. RegistryFsPort 失败隔离
    const baseFs = createMemoryRegistryFs(baseFiles)
    const flakyFs: RegistryFsPort = {
      ...baseFs,
      listFiles(dir) {
        if (dir.endsWith('/baddir')) throw new Error('EACCES baddir')
        return baseFs.listFiles(dir)
      },
      readText(p) {
        if (p.endsWith('/bad.md') || p.endsWith('/broken.md')) {
          throw new Error(`EIO ${p}`)
        }
        return baseFs.readText(p)
      }
    }
    const fsWarn = vi.fn()
    const fsResult = discoverCommandsFromFs(flakyFs, projectPath, fsWarn)
    expect(fsResult.map((c) => c.commandId)).toEqual(['gooddir:run', 'ok'])
    expect(fsWarn).toHaveBeenCalledTimes(3)

    // 2. FileSystemPort 失败隔离
    const basePort = createMemoryFileSystemPort(baseFiles)
    const flakyPort: FileSystemPort = {
      ...basePort,
      readdir: async (dir) => {
        if (dir.endsWith('/baddir')) throw new Error('EACCES baddir')
        return basePort.readdir(dir)
      },
      readFile: async (p) => {
        if (p.endsWith('/bad.md') || p.endsWith('/broken.md')) {
          throw new Error(`EIO ${p}`)
        }
        return basePort.readFile(p)
      }
    }
    const portWarn = vi.fn()
    const portResult = await discoverCommandsFromPort(flakyPort, projectPath, portWarn)
    expect(portResult.map((c) => c.commandId)).toEqual(['gooddir:run', 'ok'])
    expect(portWarn).toHaveBeenCalledTimes(3)
  })

  it('SC-C-04 expandSlashCommand 替换单/多处 $ARGUMENTS、无占位符拼接及空参处理', () => {
    const withSingle: SlashCommand = {
      commandId: 'c1',
      name: 'c1',
      description: '',
      template: 'Analyze $ARGUMENTS carefully',
      filePath: '/c1.md'
    }
    expect(expandSlashCommand(withSingle, 'src/index.ts')).toBe('Analyze src/index.ts carefully')
    expect(expandSlashCommand(withSingle, '')).toBe('Analyze  carefully')

    const withMulti: SlashCommand = {
      commandId: 'c2',
      name: 'c2',
      description: '',
      template: 'First: $ARGUMENTS\nSecond: $ARGUMENTS',
      filePath: '/c2.md'
    }
    expect(expandSlashCommand(withMulti, 'foo')).toBe('First: foo\nSecond: foo')

    const withoutPlaceholder: SlashCommand = {
      commandId: 'c3',
      name: 'c3',
      description: '',
      template: 'Run diagnostics.',
      filePath: '/c3.md'
    }
    expect(expandSlashCommand(withoutPlaceholder, 'module A')).toBe('Run diagnostics.\n\nmodule A')
    expect(expandSlashCommand(withoutPlaceholder, '')).toBe('Run diagnostics.')
  })

  it('SC-C-05 matchAndExpandSlashCommand 支持无参、多空格、换行分隔及非法输入返回 null', () => {
    const commands: SlashCommand[] = [
      {
        commandId: 'review',
        name: 'Code Review',
        description: '',
        template: 'Review: $ARGUMENTS',
        filePath: '/review.md'
      },
      {
        commandId: 'opsx:explore',
        name: 'Explore',
        description: '',
        template: 'Explore target',
        filePath: '/opsx/explore.md'
      }
    ]

    // 无参命中
    expect(matchAndExpandSlashCommand(commands, '/review')).toEqual({
      commandId: 'review',
      commandName: 'Code Review',
      args: '',
      expandedText: 'Review: ',
      originalText: '/review'
    })

    // 带参 + 多空格
    expect(matchAndExpandSlashCommand(commands, '/review    PR #42  ')).toEqual({
      commandId: 'review',
      commandName: 'Code Review',
      args: 'PR #42',
      expandedText: 'Review: PR #42',
      originalText: '/review    PR #42  '
    })

    // 换行 \n 分隔命令名与参数（缺陷 #7 回归验证）
    const multilineText = '/opsx:explore\nline 1\nline 2'
    expect(matchAndExpandSlashCommand(commands, multilineText)).toEqual({
      commandId: 'opsx:explore',
      commandName: 'Explore',
      args: 'line 1\nline 2',
      expandedText: 'Explore target\n\nline 1\nline 2',
      originalText: multilineText
    })

    // 非法输入 / 未知命令 / 部分前缀均返回 null
    for (const bad of [
      'review',
      ' /review',
      '/',
      '/   ',
      '/\narg',
      '/unknown',
      '/rev',
      '/review2'
    ]) {
      expect(matchAndExpandSlashCommand(commands, bad), JSON.stringify(bad)).toBeNull()
    }
  })

  it('SC-C-06 gatherSlashCommandsCore 项目命令优先同名 skill、补齐 kind、不修改原数组', () => {
    expect(gatherSlashCommandsCore([], [])).toEqual([])

    const projectCommands: SlashCommand[] = [
      {
        commandId: 'deploy',
        name: 'Project Deploy',
        description: 'from project',
        template: 'proj deploy',
        filePath: '/proj/.claude/commands/deploy.md'
      }
    ]
    const skillCommands: SlashCommand[] = [
      {
        commandId: 'deploy',
        name: 'Skill Deploy',
        description: 'from skill',
        template: 'skill deploy',
        filePath: '/skills/deploy/SKILL.md'
      },
      {
        commandId: 'drawing',
        name: 'Drawing',
        description: 'draw svg',
        template: 'draw',
        filePath: '/skills/drawing/SKILL.md'
      }
    ]

    const projSnapshot = structuredClone(projectCommands)
    const skillSnapshot = structuredClone(skillCommands)

    const merged = gatherSlashCommandsCore(projectCommands, skillCommands)
    expect(merged).toEqual([
      {
        commandId: 'deploy',
        name: 'Project Deploy',
        description: 'from project',
        template: 'proj deploy',
        filePath: '/proj/.claude/commands/deploy.md',
        kind: 'project'
      },
      {
        commandId: 'drawing',
        name: 'Drawing',
        description: 'draw svg',
        template: 'draw',
        filePath: '/skills/drawing/SKILL.md',
        kind: 'skill'
      }
    ])

    // 不修改原数组及其元素
    expect(projectCommands).toEqual(projSnapshot)
    expect(skillCommands).toEqual(skillSnapshot)
  })
})
