/**
 * `controlPlaneFsPort.ts` —— `isControlPlanePath` 边界判定与 `controlPlaneFileSystemPort` 读写/重命名/删除单测（D-01）。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const roots = vi.hoisted(() => ({
  base: ''
}))

vi.mock('../../paths', () => ({
  getShuvixConfigRoot: () => join(roots.base, 'config'),
  getDataDir: () => join(roots.base, 'data'),
  getBuiltinKnowledgeDir: () => join(roots.base, 'builtin', 'knowledge'),
  getBuiltinAgentsDir: () => join(roots.base, 'builtin', 'agents'),
  getBuiltinSkillsDir: () => join(roots.base, 'builtin', 'skills'),
  getBuiltinPoliciesDir: () => join(roots.base, 'builtin', 'policies'),
  getBuiltinHooksDir: () => join(roots.base, 'builtin', 'hooks')
}))

import { controlPlaneFileSystemPort, isControlPlanePath } from '../controlPlaneFsPort'

beforeEach(() => {
  roots.base = mkdtempSync(join(tmpdir(), 'shuvix-cp-fs-'))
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
})
