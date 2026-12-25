/**
 * `nodeBufferPolyfill` 契约与接线回归（NP-01~04、WIRE-01~02）：
 * iOS WKWebView 无全局 Buffer 时补齐 npm `buffer`，已有实现不覆盖，且副作用导入位于宿主桥首条 import。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureNodeBufferPolyfill } from '../nodeBufferPolyfill'

const globalScope = globalThis as unknown as { Buffer?: unknown }
type BufferCtor = typeof import('buffer').Buffer

describe('ensureNodeBufferPolyfill', () => {
  let originalBuffer: unknown

  beforeEach(() => {
    originalBuffer = globalScope.Buffer
  })

  afterEach(() => {
    if (originalBuffer === undefined) {
      delete globalScope.Buffer
    } else {
      globalScope.Buffer = originalBuffer
    }
    vi.resetModules()
  })

  it('NP-01：Buffer 为 undefined 时安装可用 Buffer（base64 解码 / isBuffer / concat / alloc 全零）', () => {
    globalScope.Buffer = undefined
    ensureNodeBufferPolyfill()

    const b = globalScope.Buffer as BufferCtor
    expect(b).toBeDefined()
    expect(typeof b.from).toBe('function')
    const decoded = b.from('aGk=', 'base64')
    expect(b.isBuffer(decoded)).toBe(true)
    expect(decoded.toString('utf8')).toBe('hi')
    expect(b.concat([b.from('h'), b.from('i')]).toString('utf8')).toBe('hi')
    const zeroed = b.alloc(4)
    expect(zeroed.length).toBe(4)
    expect(Array.from(zeroed)).toEqual([0, 0, 0, 0])
  })

  it('NP-02：幂等，连调 3 次 globalThis.Buffer 引用不变', () => {
    globalScope.Buffer = undefined
    ensureNodeBufferPolyfill()
    const first = globalScope.Buffer
    ensureNodeBufferPolyfill()
    expect(globalScope.Buffer).toBe(first)
    ensureNodeBufferPolyfill()
    expect(globalScope.Buffer).toBe(first)
  })

  it('NP-03：已有自定义哨兵或原生 Buffer 时均不覆盖', () => {
    const sentinel = { marker: 'custom-sentinel' }
    globalScope.Buffer = sentinel
    ensureNodeBufferPolyfill()
    expect(globalScope.Buffer).toBe(sentinel)

    globalScope.Buffer = originalBuffer
    ensureNodeBufferPolyfill()
    expect(globalScope.Buffer).toBe(originalBuffer)
  })

  it('NP-04：resetModules 后 Buffer 置空，仅 import 副作用即自动安装；命中模块缓存再 import 不改引用', async () => {
    vi.resetModules()
    globalScope.Buffer = undefined

    await import('../nodeBufferPolyfill')
    const installed = globalScope.Buffer as BufferCtor
    expect(installed).toBeDefined()
    expect(installed.isBuffer(installed.from('aGk=', 'base64'))).toBe(true)
    expect(installed.from('aGk=', 'base64').toString('utf8')).toBe('hi')

    await import('../nodeBufferPolyfill')
    expect(globalScope.Buffer).toBe(installed)
  })
})

describe('iOS Buffer polyfill 静态接线', () => {
  it('WIRE-01：iosApiBridge 与 iosKnowledgeRuntime 首条 import 即副作用导入 polyfill', () => {
    const targets = ['../iosApiBridge.ts', '../iosKnowledgeRuntime.ts']
    const polyfillImportRe = /^import\s+['"]\.\/nodeBufferPolyfill['"];?\s*$/

    for (const rel of targets) {
      const source = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
      const lines = source.split(/\r?\n/)
      expect(source).toMatch(/^import\s+['"]\.\/nodeBufferPolyfill['"];?\s*$/m)

      const polyfillIdx = lines.findIndex((line) => polyfillImportRe.test(line))
      const firstImportIdx = lines.findIndex((line) => /^import\s/.test(line))
      const capacitorIdx = lines.findIndex((line) => line.includes("'@capacitor/core'"))
      expect(polyfillIdx).toBeGreaterThanOrEqual(0)
      expect(polyfillIdx).toBeLessThan(20)
      expect(polyfillIdx).toBe(firstImportIdx)
      if (capacitorIdx !== -1) {
        expect(polyfillIdx).toBeLessThan(capacitorIdx)
      }
    }
  })

  it('WIRE-02：apps/ios/package.json 在 dependencies（非仅 devDependencies）声明 buffer ^6.0.3', () => {
    const raw = readFileSync(
      fileURLToPath(new URL('../../../package.json', import.meta.url)),
      'utf8'
    )
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    expect(pkg.dependencies?.buffer).toMatch(/^\^6\.0\.3$/)
    expect(pkg.devDependencies?.buffer).toBeUndefined()
  })
})
