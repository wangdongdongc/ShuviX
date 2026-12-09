/**
 * SessionContextStatus 协议契约与三语 i18n（CP-01..03）：
 *
 *   - CP-01：`emptySessionContextStatus()` 默认参数返回全零快照
 *   - CP-02：`emptySessionContextStatus(200_000, 167_232)` 透传自定义 `contextWindow` 与 `autoCompactThreshold`
 *   - CP-03：`en` / `zh` / `ja` 三套 locale 中 `context.*`（含 `breakdown.*`）与 `systemPrompt.*` 键集合完全对齐且无空值
 */
import { describe, expect, it } from 'vitest'
import { emptySessionContextStatus } from '../contextStatus'
import en from '../i18n/locales/en.json'
import zh from '../i18n/locales/zh.json'
import ja from '../i18n/locales/ja.json'

function collectLeafEntries(obj: Record<string, unknown>, prefix = ''): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = []
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      entries.push(...collectLeafEntries(value as Record<string, unknown>, path))
    } else {
      entries.push([path, value])
    }
  }
  return entries.sort(([a], [b]) => a.localeCompare(b))
}

describe('SessionContextStatus 协议契约', () => {
  it('CP-01 emptySessionContextStatus() 默认参数返回全零快照', () => {
    expect(emptySessionContextStatus()).toEqual({
      usedTokens: 0,
      measured: false,
      contextWindow: 0,
      autoCompactThreshold: null,
      breakdown: {
        systemPrompt: 0,
        tools: 0,
        messages: 0,
        toolResults: 0
      },
      cache: null,
      compactionCount: 0,
      toolCount: 0,
      promptFrozen: false,
      promptSections: [],
      systemPrompt: { frozen: false, stale: [] }
    })
  })

  it('CP-02 emptySessionContextStatus(200_000, 167_232) 透传自定义 contextWindow 与 autoCompactThreshold', () => {
    expect(emptySessionContextStatus(200_000, 167_232)).toEqual({
      usedTokens: 0,
      measured: false,
      contextWindow: 200_000,
      autoCompactThreshold: 167_232,
      breakdown: {
        systemPrompt: 0,
        tools: 0,
        messages: 0,
        toolResults: 0
      },
      cache: null,
      compactionCount: 0,
      toolCount: 0,
      promptFrozen: false,
      promptSections: [],
      systemPrompt: { frozen: false, stale: [] }
    })
  })

  it('CP-03 en / zh / ja 三套 locale 中 context.*（含 breakdown.*）与 systemPrompt.* 键集合完全对齐且无空值', () => {
    const bundles = [
      ['en', en],
      ['zh', zh],
      ['ja', ja]
    ] as const

    for (const namespace of ['context', 'systemPrompt'] as const) {
      const enEntries = collectLeafEntries(en[namespace] as unknown as Record<string, unknown>)
      const enKeys = enEntries.map(([key]) => key)
      expect(enKeys.length, `${namespace} should have keys`).toBeGreaterThan(0)

      if (namespace === 'context') {
        expect(enKeys.some((k) => k.startsWith('breakdown.'))).toBe(true)
      }
      if (namespace === 'systemPrompt') {
        expect(enKeys.some((k) => k.startsWith('source.'))).toBe(true)
      }

      for (const [locale, bundle] of bundles) {
        const entries = collectLeafEntries(bundle[namespace] as unknown as Record<string, unknown>)
        const keys = entries.map(([key]) => key)
        expect(keys, `${locale}.${namespace} key set`).toEqual(enKeys)
        for (const [key, value] of entries) {
          expect(typeof value, `${locale}.${namespace}.${key} type`).toBe('string')
          expect(
            (value as string).trim().length,
            `${locale}.${namespace}.${key} non-empty`
          ).toBeGreaterThan(0)
        }
      }
    }
  })
})
