/**
 * 宿主能力矩阵契约（HC-01）：默认能力、iOS 能力与 `getHostCapabilities` 合并语义。
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_HOST_CAPABILITIES,
  IOS_HOST_CAPABILITIES,
  getHostCapabilities
} from '../hostCapabilities'

describe('hostCapabilities（HC-01）', () => {
  it('HC-01 默认与 iOS 宿主的 projectDirectoryMode 及 getHostCapabilities 覆写语义', () => {
    expect(DEFAULT_HOST_CAPABILITIES.projectDirectoryMode).toBe('arbitrary')
    expect(IOS_HOST_CAPABILITIES.projectDirectoryMode).toBe('fixed-root')

    // 无参返回默认能力（projectDirectoryMode === 'arbitrary'）且为独立副本
    const defaults = getHostCapabilities()
    expect(defaults).toStrictEqual(DEFAULT_HOST_CAPABILITIES)
    expect(defaults.projectDirectoryMode).toBe('arbitrary')
    expect(defaults).not.toBe(DEFAULT_HOST_CAPABILITIES)

    // 显式覆写 projectDirectoryMode 为 'fixed-root'，其余默认字段保持不变
    const fixedRoot = getHostCapabilities({ projectDirectoryMode: 'fixed-root' })
    expect(fixedRoot).toStrictEqual({
      ...DEFAULT_HOST_CAPABILITIES,
      projectDirectoryMode: 'fixed-root'
    })

    // 仅覆写其他字段（如 widgets: false）不影响默认 projectDirectoryMode: 'arbitrary'
    const noWidgets = getHostCapabilities({ widgets: false })
    expect(noWidgets).toStrictEqual({
      ...DEFAULT_HOST_CAPABILITIES,
      widgets: false
    })
    expect(noWidgets.projectDirectoryMode).toBe('arbitrary')
  })

  it('WS-CP-06 IOS_HOST_CAPABILITIES 与 DEFAULT_HOST_CAPABILITIES 的 webSearchConfig / browserView 标志', () => {
    expect(IOS_HOST_CAPABILITIES.webSearchConfig).toBe(true)
    expect(IOS_HOST_CAPABILITIES.browserView).toBe(false)

    expect(DEFAULT_HOST_CAPABILITIES.webSearchConfig).toBe(true)
    expect(DEFAULT_HOST_CAPABILITIES.browserView).toBe(true)
  })
})
