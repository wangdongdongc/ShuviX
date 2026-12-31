/**
 * `controlPlaneFsPort.ts` —— `isControlPlanePath` 边界判定与 `controlPlaneFileSystemPort` 读写/重命名/删除单测（D-01）。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const roots = vi.hoisted(() => ({
  base: '',
  externalExecd: false
}))

vi.mock('../../paths', () => ({
  getShuvixConfigRoot: () => join(roots.base, 'config'),
  getDefaultSkillsDir: () => join(roots.base, 'config', 'skills'),
  getDataDir: () => join(roots.base, 'data'),
  getBuiltinKnowledgeDir: () => join(roots.base, 'builtin', 'knowledge'),
  getBuiltinAgentsDir: () => join(roots.base, 'builtin', 'agents'),
  getBuiltinSkillsDir: () => join(roots.base, 'builtin', 'skills'),
  getBuiltinPoliciesDir: () => join(roots.base, 'builtin', 'policies'),
  getBuiltinHooksDir: () => join(roots.base, 'builtin', 'hooks')
}))

vi.mock('../../execd/defaultExecClient', () => ({
  isExternalDefaultExecd: () => roots.externalExecd
}))

import { controlPlaneFileSystemPort, isControlPlanePath, isInsideRoot } from '../controlPlaneFsPort'

beforeEach(() => {
  roots.base = mkdtempSync(join(tmpdir(), 'shuvix-cp-fs-'))
  roots.externalExecd = false
})

afterEach(() => {
  rmSync(roots.base, { recursive: true, force: true })
})

describe('controlPlaneFsPort（D-01）', () => {
  it('isControlPlanePath 精确匹配控制面根目录并拒绝前缀碰撞与路径穿越', () => {
    const configDir = join(roots.base, 'config')
    const dataDir = join(roots.base, 'data')
    const builtinAgents = join(roots.base, 'builtin', 'agents')

    // 命中根本身及子路径
    expect(isControlPlanePath(configDir)).toBe(true)
    expect(isControlPlanePath(join(configDir, 'knowledge', 'note.md'))).toBe(true)
    expect(isControlPlanePath(join(dataDir, 'shuvix.db'))).toBe(true)
    expect(isControlPlanePath(join(builtinAgents, 'work.md'))).toBe(true)
    expect(isControlPlanePath(join(roots.base, 'builtin', 'knowledge', 'guide.md'))).toBe(true)
    expect(isControlPlanePath(join(roots.base, 'builtin', 'skills', 's.md'))).toBe(true)
    expect(isControlPlanePath(join(roots.base, 'builtin', 'policies', 'p.md'))).toBe(true)
    expect(isControlPlanePath(join(roots.base, 'builtin', 'hooks', 'h.md'))).toBe(true)

    // 拒绝空串、同前缀兄弟目录、路径穿越与工作区路径
    expect(isControlPlanePath('')).toBe(false)
    expect(isControlPlanePath(`${configDir}-evil/secret.md`)).toBe(false)
    expect(isControlPlanePath(join(configDir, '..', 'workspace', 'a.txt'))).toBe(false)
    expect(isControlPlanePath('/workspace/project/src/index.ts')).toBe(false)
  })

  it('SK-NB-03: 外部 execd 模式下默认技能目录（~/.shuvix/skills）返回 false，控制面配置/data/builtin 返回 true，前缀碰撞返回 false', () => {
    const configDir = join(roots.base, 'config')
    const defaultSkillsDir = join(configDir, 'skills')
    const dataDir = join(roots.base, 'data')
    const builtinSkills = join(roots.base, 'builtin', 'skills')

    // 本机模式下默认技能目录在 config 根内 → true
    roots.externalExecd = false
    expect(isControlPlanePath(join(defaultSkillsDir, 'demo', 'SKILL.md'))).toBe(true)

    // 外部 execd 模式下默认技能目录归属执行面 → false（即使与控制面同 $HOME）
    roots.externalExecd = true
    expect(isControlPlanePath(defaultSkillsDir)).toBe(false)
    expect(isControlPlanePath(join(defaultSkillsDir, 'demo', 'SKILL.md'))).toBe(false)

    // 但同前缀兄弟目录（config/skills-other）仍在 config 根内 → true；而工作区与外部前缀碰撞 → false
    expect(isControlPlanePath(join(configDir, 'skills-other', 'note.md'))).toBe(true)
    expect(isControlPlanePath(join(configDir, 'agents', 'work.md'))).toBe(true)
    expect(isControlPlanePath(join(dataDir, 'shuvix.db'))).toBe(true)
    expect(isControlPlanePath(join(builtinSkills, 'drawing', 'SKILL.md'))).toBe(true)
    expect(isControlPlanePath(`${configDir}-evil/a.md`)).toBe(false)
    expect(isControlPlanePath('/workspace/proj/.claude/skills/x/SKILL.md')).toBe(false)
  })

  it('controlPlaneFileSystemPort 支持 stat / writeFile / readFile / readTextLines / readBytes / readdir / readLink / rename / remove', async () => {
    const fileA = join(roots.base, 'config', 'nested', 'a.txt')
    const fileB = join(roots.base, 'config', 'moved', 'b.txt')

    // 不存在的路径 stat 返回 null，remove 幂等无错
    expect(await controlPlaneFileSystemPort.stat(fileA)).toBeNull()
    await expect(controlPlaneFileSystemPort.remove!(fileA)).resolves.toBeUndefined()

    // writeFile 自动建父目录并写入 UTF-8
    await controlPlaneFileSystemPort.writeFile(fileA, 'line1\nline2\r\nline3')
    const st = await controlPlaneFileSystemPort.stat(fileA)
    expect(st).toMatchObject({ isFile: true, isDirectory: false })
    expect(st!.size).toBeGreaterThan(0)

    expect(await controlPlaneFileSystemPort.readFile(fileA)).toBe('line1\nline2\r\nline3')

    // readTextLines
    const lines: string[] = []
    for await (const line of controlPlaneFileSystemPort.readTextLines(fileA)) {
      lines.push(line)
    }
    expect(lines).toEqual(['line1', 'line2', 'line3'])

    // readBytes
    const slice = await controlPlaneFileSystemPort.readBytes(fileA, 6, 5)
    expect(Buffer.from(slice).toString('utf8')).toBe('line2')

    // readdir
    const subDir = join(roots.base, 'config', 'nested', 'sub')
    mkdirSync(subDir, { recursive: true })
    const entries = await controlPlaneFileSystemPort.readdir(join(roots.base, 'config', 'nested'))
    expect(entries.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'a.txt', isDirectory: false },
      { name: 'sub', isDirectory: true }
    ])

    // readLink（普通文件返回 null；软链返回 target & resolved）
    expect(await controlPlaneFileSystemPort.readLink!(fileA)).toBeNull()
    if (process.platform !== 'win32') {
      const linkPath = join(roots.base, 'config', 'nested', 'a.link')
      symlinkSync(fileA, linkPath)
      const linkInfo = await controlPlaneFileSystemPort.readLink!(linkPath)
      expect(linkInfo?.target).toBe(fileA)
      expect(linkInfo?.resolved).toBeTruthy()
      await controlPlaneFileSystemPort.remove!(linkPath)
      expect(existsSync(linkPath)).toBe(false)
    }

    // rename 自动建目标父目录
    await controlPlaneFileSystemPort.rename!(fileA, fileB)
    expect(existsSync(fileA)).toBe(false)
    expect(await controlPlaneFileSystemPort.readFile(fileB)).toBe('line1\nline2\r\nline3')

    // remove 文件与空目录
    await controlPlaneFileSystemPort.remove!(fileB)
    expect(existsSync(fileB)).toBe(false)
    await controlPlaneFileSystemPort.remove!(subDir)
    expect(existsSync(subDir)).toBe(false)
  })

  it('CP-01: isInsideRoot 与 isControlPlanePath 接受根内 ..hidden 合法名并拒绝空根、父级穿越与同前缀兄弟目录', () => {
    const configDir = join(roots.base, 'config')

    // 根内以 ".." 开头的合法目录/文件名（DEF-01 修复：rel !== '..' && !rel.startsWith('..' + sep)）
    expect(isInsideRoot(join(configDir, '..hidden'), configDir)).toBe(true)
    expect(isInsideRoot(join(configDir, '..hidden', 'note.md'), configDir)).toBe(true)
    expect(isControlPlanePath(join(configDir, '..hidden'))).toBe(true)
    expect(isControlPlanePath(join(configDir, '..hidden', 'note.md'))).toBe(true)

    // 根本身与普通子路径
    expect(isInsideRoot(configDir, configDir)).toBe(true)
    expect(isInsideRoot(join(configDir, 'a', 'b'), configDir)).toBe(true)

    // 空根、父目录穿越、逃逸后的 ..hidden、同前缀兄弟目录均拒绝
    expect(isInsideRoot(configDir, '')).toBe(false)
    expect(isInsideRoot(join(configDir, '..'), configDir)).toBe(false)
    expect(isInsideRoot(join(configDir, '..', 'outside.txt'), configDir)).toBe(false)
    expect(isInsideRoot(join(configDir, '..', '..hidden'), configDir)).toBe(false)
    expect(isInsideRoot(`${configDir}-sibling`, configDir)).toBe(false)
    expect(isInsideRoot(`${configDir}-sibling/file.md`, configDir)).toBe(false)
    expect(isControlPlanePath(join(configDir, '..', '..hidden'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')(
    'CP-02: 控制面内指向外部目录的符号链接（含尚未存在的后代路径）返回 false，指向控制面内部的符号链接返回 true',
    () => {
      const configDir = join(roots.base, 'config')
      const internalTarget = join(configDir, 'knowledge', 'real-kb')
      const externalDir = mkdtempSync(join(tmpdir(), 'shuvix-cp-external-'))
      try {
        mkdirSync(internalTarget, { recursive: true })

        const escapeLink = join(configDir, 'escape-link')
        symlinkSync(externalDir, escapeLink)

        // 指向外部目录的软链及其现存/未创建后代均被拦截（DEF-04）
        expect(isControlPlanePath(escapeLink)).toBe(false)
        expect(isControlPlanePath(join(escapeLink, 'nested', 'not-yet-created.md'))).toBe(false)

        // 指向控制面内部另一目录的软链仍放行
        const internalLink = join(configDir, 'internal-link')
        symlinkSync(internalTarget, internalLink)
        expect(isControlPlanePath(internalLink)).toBe(true)
        expect(isControlPlanePath(join(internalLink, 'future.md'))).toBe(true)
      } finally {
        rmSync(externalDir, { recursive: true, force: true })
      }
    }
  )

  it('CP-WD-01 外部 execd 模式下 <config>/widgets 及内部路径返回 false，兄弟前缀与其余控制面目录仍 true，且不建目录', () => {
    const configDir = join(roots.base, 'config')
    const widgetsDir = join(configDir, 'widgets')
    const prev = roots.externalExecd
    try {
      roots.externalExecd = true
      expect(existsSync(widgetsDir)).toBe(false)

      expect(isControlPlanePath(widgetsDir)).toBe(false)
      expect(isControlPlanePath(join(widgetsDir, 'my-w'))).toBe(false)
      expect(isControlPlanePath(join(widgetsDir, 'my-w', 'src', 'a.ts'))).toBe(false)

      expect(isControlPlanePath(join(configDir, 'widgets-data', 'alpha-tool', 'data.sqlite'))).toBe(
        true
      )
      expect(isControlPlanePath(join(configDir, 'widgets-old', 'a.ts'))).toBe(true)
      expect(isControlPlanePath(join(configDir, 'widgets2', 'a.ts'))).toBe(true)
      expect(isControlPlanePath(join(configDir, 'agents', 'work.md'))).toBe(true)
      expect(isControlPlanePath(configDir)).toBe(true)

      expect(existsSync(widgetsDir)).toBe(false)
    } finally {
      roots.externalExecd = prev
    }
  })

  it('CP-WD-02 本机模式下 <config>/widgets 及内部路径仍返回 true 且不建目录', () => {
    const configDir = join(roots.base, 'config')
    const widgetsDir = join(configDir, 'widgets')
    const prev = roots.externalExecd
    try {
      roots.externalExecd = false
      expect(existsSync(widgetsDir)).toBe(false)

      expect(isControlPlanePath(widgetsDir)).toBe(true)
      expect(isControlPlanePath(join(widgetsDir, 'my-w'))).toBe(true)
      expect(isControlPlanePath(join(widgetsDir, 'my-w', 'src', 'a.ts'))).toBe(true)

      expect(existsSync(widgetsDir)).toBe(false)
    } finally {
      roots.externalExecd = prev
    }
  })
})
