/**
 * 收件箱的已读 / 未读契约 —— `sessionUnread.ts`。
 *
 *   SU-1  isSessionRead：readAt 为正时间戳或 0 → true；缺省 / null / undefined → false
 *   SU-2  turnInboxOutcome：aborted / 非根 / excluded / driven → null（不进收件箱）；
 *         其余轮次在 inFront 下 → 'read'（以已读进收件箱），不在 inFront → 'unread'
 */
import { describe, expect, it } from 'vitest'
import {
  isSessionRead,
  turnInboxOutcome,
  type SessionUnread,
  type TurnEndFacts,
  type TurnInboxOutcome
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

const outcomeRows: Array<[string, Partial<TurnEndFacts>, TurnInboxOutcome]> = []
for (const reason of ['ok', 'error', 'aborted'] as const) {
  for (const isSessionRoot of [true, false]) {
    for (const excluded of [false, true]) {
      for (const driven of [false, true]) {
        for (const inFront of [false, true]) {
          const over: Partial<TurnEndFacts> = {
            reason,
            isSessionRoot,
            excluded,
            driven,
            inFront
          }
          const excludedFromInbox = reason === 'aborted' || !isSessionRoot || excluded || driven
          const expected: TurnInboxOutcome = excludedFromInbox ? null : inFront ? 'read' : 'unread'
          outcomeRows.push([
            `${reason}, root=${isSessionRoot}, excluded=${excluded}, driven=${driven}, inFront=${inFront}`,
            over,
            expected
          ])
        }
      }
    }
  }
}

describe('SU-2 turnInboxOutcome', () => {
  it.each<[string, Partial<TurnEndFacts>, TurnInboxOutcome]>(outcomeRows)(
    'SU-2 %s → %s',
    (_label, over, expected) => {
      expect(turnInboxOutcome(baseFacts(over))).toBe(expected)
    }
  )
})
