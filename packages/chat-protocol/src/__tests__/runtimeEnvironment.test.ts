/**
 * 统一执行环境共享契约（runtimeEnvironment.ts）与三语 locale `runtimeEnv` 键校验（A-01 / A-02 / A-06）。
 */
import { describe, expect, it } from 'vitest'
import en from '../i18n/locales/en.json'
import ja from '../i18n/locales/ja.json'
import zh from '../i18n/locales/zh.json'
import {
  isIsolatedRuntimeEnv,
  workspaceModeOfEnv,
  type RuntimeEnvironmentKind
} from '../runtimeEnvironment'

describe('runtimeEnvironment 共享契约（A-01 / A-02）', () => {
  it.each<[RuntimeEnvironmentKind, 'native' | 'mounted']>([
    ['host', 'native'],
    ['remote', 'native'],
    ['unkernel', 'mounted']
  ])('A-01 workspaceModeOfEnv(%s) -> %s', (kind, expected) => {
    expect(workspaceModeOfEnv({ kind })).toBe(expected)
  })

  it('A-02 isIsolatedRuntimeEnv 默认值与显式 isolated 覆盖规则', () => {
    // 缺省规则：host -> false；unkernel -> true；remote -> 取 remoteConfig.isolated（缺省 false）
    expect(isIsolatedRuntimeEnv({ kind: 'host' })).toBe(false)
    expect(isIsolatedRuntimeEnv({ kind: 'unkernel' })).toBe(true)
    expect(isIsolatedRuntimeEnv({ kind: 'remote' })).toBe(false)
    expect(
      isIsolatedRuntimeEnv({
        kind: 'remote',
        remoteConfig: { endpoint: 'tcp://runner:7767', authMode: 'psk', isolated: false }
      })
    ).toBe(false)
    expect(
      isIsolatedRuntimeEnv({
        kind: 'remote',
        remoteConfig: { endpoint: 'tcp://runner:7767', authMode: 'psk', isolated: true }
      })
    ).toBe(true)

    // 显式 isolated 布尔值优先级最高
    expect(isIsolatedRuntimeEnv({ kind: 'host', isolated: true })).toBe(true)
    expect(isIsolatedRuntimeEnv({ kind: 'unkernel', isolated: false })).toBe(false)
    expect(
      isIsolatedRuntimeEnv({
        kind: 'remote',
        isolated: true,
        remoteConfig: { endpoint: 'tcp://runner:7767', authMode: 'psk', isolated: false }
      })
    ).toBe(true)
    expect(
      isIsolatedRuntimeEnv({
        kind: 'remote',
        isolated: false,
        remoteConfig: { endpoint: 'tcp://runner:7767', authMode: 'psk', isolated: true }
      })
    ).toBe(false)
  })
})

describe('runtimeEnv 三语 locale 契约与 unkernel 正名（A-06）', () => {
  const REQUIRED_KEYS = [
    'kindHost',
    'kindRemote',
    'kindRemoteShort',
    'kindRemoteHint',
    'remoteDesc',
    'kindUnkernel',
    'kindUnkernelShort',
    'kindUnkernelHint'
  ] as const

  it.each([
    ['en', en],
    ['zh', zh],
    ['ja', ja]
  ] as const)(
    'A-06 %s 语言包包含全部 runtimeEnv 键、remoteDesc 含 {{endpoint}} 且无旧拼写 unikernel',
    (_lang, bundle) => {
      const rt = bundle.runtimeEnv as Record<string, string>
      for (const key of REQUIRED_KEYS) {
        expect(typeof rt[key], key).toBe('string')
        expect(rt[key].trim().length, key).toBeGreaterThan(0)
      }
      expect(rt.remoteDesc).toContain('{{endpoint}}')

      // 整份 locale JSON 不应残留旧拼写 unikernel（不区分大小写）
      expect(JSON.stringify(bundle)).not.toMatch(/unikernel/i)
    }
  )
})
