import { describe, it, expect, afterEach } from 'vitest'
import {
  _resetAll,
  assertVersionNotModified,
  clearSession,
  getReadTime,
  recordRead,
  recordReadVersion
} from '../fileTime'

describe('fileTime resource version tracking (R-04)', () => {
  afterEach(() => {
    _resetAll()
  })

  const SID = 'session-r04'
  const URI = 'shuvix://knowledge/team/doc.md'

  it('未读取过资源时 assertVersionNotModified 抛错', () => {
    expect(() => assertVersionNotModified(SID, URI, 'etag-1')).toThrow(/must read/i)
  })

  it('recordReadVersion 同时记入 readTimes 并校验 ETag 版本戳', () => {
    recordReadVersion(SID, URI, 'etag-1')
    expect(getReadTime(SID, URI)).toBeInstanceOf(Date)

    // 同版本通过
    expect(() => assertVersionNotModified(SID, URI, 'etag-1')).not.toThrow()

    // 资源已被删除（null）允许写入
    expect(() => assertVersionNotModified(SID, URI, null)).not.toThrow()

    // ETag 变化 → 抛陈旧错
    expect(() => assertVersionNotModified(SID, URI, 'etag-2')).toThrow(/modified since/i)
  })

  it('数字毫秒时间戳允许 50ms 容差，超出 50ms 抛错', () => {
    recordReadVersion(SID, URI, '1000000')
    expect(() => assertVersionNotModified(SID, URI, '1000050')).not.toThrow()
    expect(() => assertVersionNotModified(SID, URI, '1000051')).toThrow(/modified since/i)
  })

  it('仅通过 recordRead 记录时间时，对数字时间戳走 50ms 容差', () => {
    recordRead(SID, URI)
    const now = Date.now()
    expect(() => assertVersionNotModified(SID, URI, String(now + 20))).not.toThrow()
    expect(() => assertVersionNotModified(SID, URI, String(now + 500))).toThrow(/modified since/i)
  })

  it('clearSession 清理该会话的 readTimes 与 readVersions，不影响其他会话', () => {
    const OTHER = 'session-other'
    recordReadVersion(SID, URI, 'etag-1')
    recordReadVersion(OTHER, URI, 'etag-1')

    clearSession(SID)

    expect(getReadTime(SID, URI)).toBeUndefined()
    expect(() => assertVersionNotModified(SID, URI, 'etag-1')).toThrow(/must read/i)
    expect(() => assertVersionNotModified(OTHER, URI, 'etag-1')).not.toThrow()
  })
})
