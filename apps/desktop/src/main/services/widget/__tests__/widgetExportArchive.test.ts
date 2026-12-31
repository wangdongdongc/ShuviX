/**
 * `widgetExporter.ts` 纯路径归一与内存打包（不写目标路径）：
 *
 * - WEX-P1..P4 `resolveExecExportZipPath`（真实实现）：POSIX 分隔符与归一、大小写 `.zip` 后缀不重复补、
 *   绝对/相对 baseCwd 解析、空串与 NUL 抛 `WidgetExportError`（`code === 'INVALID_PATH'`）。
 * - WEX-A1 `buildWidgetExportArchive`（真实打包，不跑 `tsc -b`）：返回 `Uint8Array` 与非零 `entryCount`，
 *   `fflate.unzipSync` 解开后条目全在 `<id>/` 顶层目录下，不产出目标 zip 文件；未知 id 抛 `WIDGET_NOT_FOUND`。
 *
 * mock 方式同 `widgetExporter.test.ts`：`widgetService` 替身指到临时组件目录、`bundlerResourcePath` 指到仓库
 * `resources/bundler`，避免拉起 Electron / 真实 widget 服务。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const DESKTOP_DIR = resolve(__dirname, '../../../../..')
const RESOURCES = join(DESKTOP_DIR, 'resources/bundler')

const h = vi.hoisted(() => ({
  widgetDir: '',
  widget: null as null | { id: string; name: string; description: string }
}))

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/shuvix-widget-export-archive-test', isPackaged: false }
}))
vi.mock('../widgetService', () => ({
  widgetService: {
    getById: (id: string) => (h.widget?.id === id ? h.widget : undefined),
    getWidgetDir: () => h.widgetDir
  }
}))
vi.mock('../../bundler', () => ({
  bundlerResourcePath: (p: string) => join(RESOURCES, p)
}))
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))

import {
  buildWidgetExportArchive,
  resolveExecExportZipPath,
  WidgetExportError
} from '../widgetExporter'

const ID = 'reading-list'
let tmp = ''

function put(name: string, content: string): void {
  const full = join(h.widgetDir, name)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

/** 递归收集目录下所有文件路径（相对 base） */
function listFiles(base: string, dir = base): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(base, full))
    else out.push(full.slice(base.length + 1))
  }
  return out.sort()
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'shuvix-widget-archive-test-'))
  h.widgetDir = join(tmp, 'widgets', ID)
  mkdirSync(h.widgetDir, { recursive: true })
  h.widget = { id: ID, name: 'Reading list', description: 'Books to read.' }
  put('widget.json', JSON.stringify({ id: ID, name: 'Reading list' }))
  put('src/index.tsx', 'export const App = () => <div>books</div>\n')
  put('.git/HEAD', 'ref: refs/heads/main\n')
  put('node_modules/junk.js', 'module.exports = {}\n')
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe('WEX-P resolveExecExportZipPath 纯函数（真实实现）', () => {
  it('WEX-P1 "." 与目录相对 base 解析为 <base>/<id>.zip，POSIX 无反斜杠', () => {
    const a = resolveExecExportZipPath(ID, '.', '/r/work/')
    const b = resolveExecExportZipPath(ID, 'dist', '/r/work/')
    expect(a).toBe('/r/work/reading-list.zip')
    expect(b).toBe('/r/work/dist/reading-list.zip')
    expect(a).not.toContain('\\')
    expect(b).not.toContain('\\')
  })

  it('WEX-P2 .zip/.ZIP/.Zip 不重复补后缀；绝对路径里的 .. 被归一', () => {
    const base = '/remote/work'
    expect(resolveExecExportZipPath(ID, 'out/a.zip', base)).toBe(`${base}/out/a.zip`)
    expect(resolveExecExportZipPath(ID, 'out/a.ZIP', base)).toBe(`${base}/out/a.ZIP`)
    expect(resolveExecExportZipPath(ID, '/t/../x.Zip', base)).toBe('/x.Zip')
  })

  it('WEX-P3 相对 .. 与带 ./ 的绝对目录路径归一', () => {
    expect(resolveExecExportZipPath(ID, '../o', '/b/w/s')).toBe('/b/w/o/reading-list.zip')
    expect(resolveExecExportZipPath(ID, '/t/./d/', '/b')).toBe('/t/d/reading-list.zip')
  })

  it('WEX-P4 空串与含 NUL 的目标路径抛 WidgetExportError(INVALID_PATH)', () => {
    for (const bad of ['', 'a\0b.zip']) {
      let caught: unknown
      try {
        resolveExecExportZipPath(ID, bad, '/b')
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(WidgetExportError)
      expect((caught as WidgetExportError).code).toBe('INVALID_PATH')
    }
  })
})

describe('WEX-A1 buildWidgetExportArchive 真实内存打包', () => {
  it('WEX-A1 产出 Uint8Array 与非零 entryCount、全在 <id>/ 下且不写目标文件；未知 id 抛 WIDGET_NOT_FOUND', async () => {
    const before = listFiles(tmp)
    const { archive, entryCount } = await buildWidgetExportArchive(ID)
    expect(archive).toBeInstanceOf(Uint8Array)
    expect(typeof entryCount).toBe('number')
    expect(entryCount).toBeGreaterThan(0)

    const entries = unzipSync(archive)
    expect(Object.keys(entries).length).toBe(entryCount)
    for (const key of Object.keys(entries)) {
      expect(key.startsWith(`${ID}/`), key).toBe(true)
    }
    // 源目录与模板进了归档，但临时根目录里没有多出任何目标 zip / 导出目录
    expect(listFiles(tmp)).toEqual(before)
    expect(readdirSync(tmp)).toEqual(['widgets'])

    let missing: unknown
    try {
      await buildWidgetExportArchive('missing-widget')
    } catch (err) {
      missing = err
    }
    expect(missing).toBeInstanceOf(WidgetExportError)
    expect((missing as WidgetExportError).code).toBe('WIDGET_NOT_FOUND')
  })
})
