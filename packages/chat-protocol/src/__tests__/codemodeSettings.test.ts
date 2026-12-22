/**
 * 代码模式共享设置键与布尔解析语义单测（CM-01）：
 *
 *   - `CODEMODE_ENABLED_KEY` / `CODEMODE_MCP_ONLY_KEY` 键名契约
 *   - `isCodemodeEnabledSetting` 默认开启语义（仅 `'false'` 返回 `false`）
 *   - `isCodemodeMcpOnlySetting` 默认关闭语义（仅 `'true'` 返回 `true`）
 */
import { describe, expect, it } from 'vitest'
import {
  CODEMODE_ENABLED_KEY,
  CODEMODE_MCP_ONLY_KEY,
  isCodemodeEnabledSetting,
  isCodemodeMcpOnlySetting
} from '../codemodeSettings'

describe('codemodeSettings（CM-01）', () => {
  it('CM-01 导出正确的设置键名', () => {
    expect(CODEMODE_ENABLED_KEY).toBe('session.codemode')
    expect(CODEMODE_MCP_ONLY_KEY).toBe('session.codemodeMcpOnly')
  })

  it('CM-01 isCodemodeEnabledSetting 仅对精确字符串 "false" 返回 false，其余均返回 true', () => {
    expect(isCodemodeEnabledSetting('false')).toBe(false)

    for (const raw of [undefined, null, '', 'true', '0', 'FALSE', ' false ', 'abc']) {
      expect(isCodemodeEnabledSetting(raw), `raw=${JSON.stringify(raw)}`).toBe(true)
    }
  })

  it('CM-01 isCodemodeMcpOnlySetting 仅对精确字符串 "true" 返回 true，其余均返回 false', () => {
    expect(isCodemodeMcpOnlySetting('true')).toBe(true)

    for (const raw of [undefined, null, '', 'false', '1', 'TRUE', ' true ', 'abc']) {
      expect(isCodemodeMcpOnlySetting(raw), `raw=${JSON.stringify(raw)}`).toBe(false)
    }
  })
})
