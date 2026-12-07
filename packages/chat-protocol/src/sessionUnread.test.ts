/**
 * 收件箱的已读 / 未读契约 —— `sessionUnread.ts`。
 *
 *   SU-1  isSessionRead：readAt 为正时间戳或 0 → true；缺省 / null / undefined → false
 *   SU-2  turnMakesUnread：ok/error 且根会话、非排除、非他会话驱动、不在眼前 → true；
 *         aborted / 非根 / excluded / driven / inFront 任一成立 → false
 */
import { describe, expect, it } from 'vitest'
import {
  isSessionRead,
  turnMakesUnread,
  type SessionUnread,
  type TurnEndFacts
} from './sessionUnread'

const baseUnread = (over: Partial<SessionUnread> = {}): SessionUnread => ({
  since: 1000,
  failed: false,
  manual: false,
  ...over
})

const baseFacts = (over: Partial<TurnEndFacts> = {}): TurnEndFacts => ({
  reason: 'ok',
  isSessionRoot: true,
  excluded: false,
  driven: false,
  inFront: false,
  ...over
})

describe('SU-1 isSessionRead', () => {
  it.each<[string, SessionUnread | null | undefined, boolean]>([
    ['positive readAt', baseUnread({ readAt: 1_700_000_000_000 }), true],
    ['readAt is 0', baseUnread({ readAt: 0 }), true],
    ['readAt omitted', baseUnread(), false],
    ['readAt explicitly undefined', baseUnread({ readAt: undefined }), false],
    ['null entry', null, false],
    ['undefined entry', undefined, false]
  ])('SU-1 %s → %s', (_label, entry, expected) => {
    expect(isSessionRead(entry)).toBe(expected)
  })
})

describe('SU-2 turnMakesUnread', () => {
  it.each<[string, Partial<TurnEndFacts>, boolean]>([
    ['ok, root, normal, background', { reason: 'ok' }, true],
    ['error, root, normal, background', { reason: 'error' }, true],
    ['aborted', { reason: 'aborted' }, false],
    ['not session root', { isSessionRoot: false }, false],
    ['excluded session', { excluded: true }, false],
    ['driven by another session', { driven: true }, false],
    ['session is in front', { inFront: true }, false],
    ['error + in front', { reason: 'error', inFront: true }, false],
    ['error + excluded', { reason: 'error', excluded: true }, false],
    ['error + driven', { reason: 'error', driven: true }, false]
  ])('SU-2 %s → %s', (_label, over, expected) => {
    expect(turnMakesUnread(baseFacts(over))).toBe(expected)
  })
})
