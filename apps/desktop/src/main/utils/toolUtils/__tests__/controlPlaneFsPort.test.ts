/**
 * `controlPlaneFsPort.ts` —— `isInsideRoot` / `isInsideRootResolved` 边界判定与
 * `controlPlaneFileSystemPort` 读写/重命名/删除单测（D-01）。
 *
 * 注：控制面内部资源的定位已全面走 `shuvix://` ResourceProvider / ResourceGateway，
 * 不再提供按物理前缀猜控制面归属的 `isControlPlanePath`；这里只测通用根包含判定与本机 fs port。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  controlPlaneFileSystemPort,
  isInsideRoot,
  isInsideRootResolved
} from '../controlPlaneFsPort'

let base = ''

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'shuvix-cp-fs-'))
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

describe('controlPlaneFsPort（D-01）', () => {
  it('isInsideRoot 精确匹配给定根目录并拒绝空前缀碰撞、路径穿越与空根', () => {
    const configDir = join(base, 'config')
    expect(isInsideRoot(configDir, configDir)).toBe(true)
    expect(isInsideRoot(join(configDir, 'knowledge', 'note.md'), configDir)).toBe(true)
    expect(isInsideRoot(join(configDir, '..hidden'), configDir)).toBe(true)
    expect(isInsideRoot(join(configDir, '..hidden', 'note.md'), configDir)).toBe(true)

    expect(isInsideRoot('', configDir)).toBe(false)
    expect(isInsideRoot(configDir, '')).toBe(false)
    expect(isInsideRoot(`${configDir}-evil/secret.md`, configDir)).toBe(false)
    expect(isInsideRoot(join(configDir, '..'), configDir)).toBe(false)
    expect(isInsideRoot(join(configDir, '..', '..hidden'), configDir)).toBe(false)
    expect(isInsideRoot('/workspace/project/src/index.ts', configDir)).toBe(false)
  })

  it('controlPlaneFileSystemPort 支持 stat / writeFile / readFile / readTextLines / readBytes / readdir / readLink / rename / remove', async () => {
    const fileA = join(base, 'config', 'nested', 'a.txt')
    const fileB = join(base, 'config', 'moved', 'b.txt')

    expect(await controlPlaneFileSystemPort.stat(fileA)).toBeNull()
    await expect(controlPlaneFileSystemPort.remove!(fileA)).resolves.toBeUndefined()

    await controlPlaneFileSystemPort.writeFile(fileA, 'line1\nline2\r\nline3')
    const st = await controlPlaneFileSystemPort.stat(fileA)
    expect(st).toMatchObject({ isFile: true, isDirectory: false })
    expect(st!.size).toBeGreaterThan(0)
    expect(await controlPlaneFileSystemPort.readFile(fileA)).toBe('line1\nline2\r\nline3')

    const lines: string[] = []
    for await (const line of controlPlaneFileSystemPort.readTextLines(fileA)) {
      lines.push(line)
    }
    expect(lines).toEqual(['line1', 'line2', 'line3'])

    const slice = await controlPlaneFileSystemPort.readBytes(fileA, 6, 5)
    expect(Buffer.from(slice).toString('utf8')).toBe('line2')

    const subDir = join(base, 'config', 'nested', 'sub')
    mkdirSync(subDir, { recursive: true })
    const entries = await controlPlaneFileSystemPort.readdir(join(base, 'config', 'nested'))
    expect(entries.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'a.txt', isDirectory: false },
      { name: 'sub', isDirectory: true }
    ])

    expect(await controlPlaneFileSystemPort.readLink!(fileA)).toBeNull()
    if (process.platform !== 'win32') {
      const linkPath = join(base, 'config', 'nested', 'a.link')
      symlinkSync(fileA, linkPath)
      const linkInfo = await controlPlaneFileSystemPort.readLink!(linkPath)
      expect(linkInfo?.target).toBe(fileA)
      expect(linkInfo?.resolved).toBeTruthy()
      await controlPlaneFileSystemPort.remove!(linkPath)
      expect(existsSync(linkPath)).toBe(false)
    }

    await controlPlaneFileSystemPort.rename!(fileA, fileB)
    expect(existsSync(fileA)).toBe(false)
    expect(await controlPlaneFileSystemPort.readFile(fileB)).toBe('line1\nline2\r\nline3')

    await controlPlaneFileSystemPort.remove!(fileB)
    expect(existsSync(fileB)).toBe(false)
    await controlPlaneFileSystemPort.remove!(subDir)
    expect(existsSync(subDir)).toBe(false)
  })

  it.skipIf(process.platform === 'win32')(
    'CP-02: isInsideRootResolved 拦截指向根外的符号链接（含未创建后代），放行根内符号链接',
    () => {
      const configDir = join(base, 'config')
      const internalTarget = join(configDir, 'knowledge', 'real-kb')
      const externalDir = mkdtempSync(join(tmpdir(), 'shuvix-cp-external-'))
      try {
        mkdirSync(internalTarget, { recursive: true })
        const escapeLink = join(configDir, 'escape-link')
        symlinkSync(externalDir, escapeLink)
        expect(isInsideRootResolved(escapeLink, configDir)).toBe(false)
        expect(
          isInsideRootResolved(join(escapeLink, 'nested', 'not-yet-created.md'), configDir)
        ).toBe(false)

        const internalLink = join(configDir, 'internal-link')
        symlinkSync(internalTarget, internalLink)
        expect(isInsideRootResolved(internalLink, configDir)).toBe(true)
        expect(isInsideRootResolved(join(internalLink, 'future.md'), configDir)).toBe(true)
      } finally {
        rmSync(externalDir, { recursive: true, force: true })
      }
    }
  )

  it('CP-NO-01 不再导出 isControlPlanePath，保留 controlPlaneFileSystemPort 与根包含判定函数', async () => {
    const mod = await import('../controlPlaneFsPort')
    expect('isControlPlanePath' in mod).toBe(false)
    expect(typeof mod.controlPlaneFileSystemPort).toBe('object')
    expect(typeof mod.isInsideRoot).toBe('function')
    expect(typeof mod.isInsideRootResolved).toBe('function')
  })
})
