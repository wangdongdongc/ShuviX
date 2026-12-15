/**
 * 运行环境变更通知（与 `dateNotice.ts` 同构）：
 *  - A. 纯函数与系统通知契约隔离（EC-01…EC-04）
 *  - B. 状态机与 DurableSession 集成（ECS-01…ECS-13）
 *  - C. 投影与转写摘要隔离（ECP-01…ECP-03）
 */
import {
  InboxDoc,
  ROOT_CONVERSATION_ID,
  type Conversation,
  type ConversationId,
  type EntryRecord
} from '@earendil-works/pi-durable'
import {
  ENV_CHANGE_NOTICE_KIND,
  goalNoticeKindOf,
  isEmptyReplyNoticeText,
  isSystemNoticeText
} from '@shuvix/chat-protocol/systemNoticeContract'
import { describe, expect, it } from 'vitest'
import { backgroundContext as BG } from '../context'
import { AgentStateDoc, NoticeEntry, SessionStateDoc } from '../docs'
import type { DurableSession, NoticeInput, NoticeResult } from '../durableSession'
import {
  envChangeNoticeRequestId,
  maybeAnnounceEnvChange,
  renderEnvChangeNotice,
  type RuntimeEnvSnapshot
} from '../prompt/envChangeNotice'
import { projectSessionView } from '../projection/project'
import { digestEntries } from '../transcriptDigest'
import { answer, held, stalled } from './support/faux'
import { makeHost, primeRoot, registerHostCleanup, type TestHost } from './support/host'
import { allEntries, requestTexts, transcript } from './support/transcript'

registerHostCleanup()

const ENV_A: RuntimeEnvSnapshot = {
  id: 'host',
  name: 'Local Host',
  details: '- Working directory: /Users/dev/app\n- OS: macOS'
}

const ENV_B: RuntimeEnvSnapshot = {
  id: 'env-alpine',
  name: 'Alpine Dev',
  details: '- Working directory: /workspace\n- OS: Linux (Alpine)'
}

const ENV_C: RuntimeEnvSnapshot = {
  id: 'env-ubuntu',
  name: 'Ubuntu Build',
  details: '- Working directory: /build\n- OS: Linux (Ubuntu)'
}

async function envNotices(conversation: Conversation): Promise<EntryRecord[]> {
  return (await allEntries(conversation)).filter(
    (entry) => NoticeEntry.is(entry) && entry.data.kind === ENV_CHANGE_NOTICE_KIND
  )
}

const envIdOf = (entry: EntryRecord): unknown => (entry.data as { envId?: unknown }).envId

async function lastAnnouncedEnv(
  session: DurableSession,
  conversation: ConversationId = ROOT_CONVERSATION_ID
): Promise<string | undefined> {
  return (await session.harness.snapshot(AgentStateDoc, conversation, BG))?.lastAnnouncedEnvId
}

async function setLastAnnouncedEnv(
  session: DurableSession,
  envId: string | undefined,
  conversation: ConversationId = ROOT_CONVERSATION_ID
): Promise<void> {
  await session.harness.commit(async (tx) => {
    const state = await tx.doc(AgentStateDoc, conversation)
    if (envId === undefined) delete state.lastAnnouncedEnvId
    else state.lastAnnouncedEnvId = envId
  }, BG)
}

/** 可切换的运行环境源 */
function envSwitcher(initial: RuntimeEnvSnapshot | undefined): {
  runtimeEnv: () => RuntimeEnvSnapshot | undefined
  set(next: RuntimeEnvSnapshot | undefined): void
} {
  let current = initial
  return {
    runtimeEnv: () => current,
    set: (next) => {
      current = next
    }
  }
}

/** 进程 1 在请求途中退出；进程 2 重新打开（被中断的会话） */
async function interruptedSession(
  options: {
    runtimeEnv?: () => RuntimeEnvSnapshot | undefined
    interruptedSendPolicy?: 'continue-then-queue'
  } = {}
): Promise<{ t: TestHost; session: DurableSession }> {
  const first = await makeHost()
  const session = await first.open()
  await primeRoot(session, first.kit)
  const stall = stalled()
  first.kit.queue(stall.step)
  void session.submitUser('hello')
  await stall.reached
  const t = await first.restart(options)
  const reopened = await t.open()
  expect(reopened.isInterrupted()).toBe(true)
  return { t, session: reopened }
}

function makeEnvNoticeRecord(
  id: number,
  content: string,
  data: Record<string, unknown>,
  timestamp = 1000
): EntryRecord {
  return {
    id,
    conversationId: 1,
    kind: 'shuvix.notice',
    model: [{ role: 'user', content, timestamp }],
    data
  } as unknown as EntryRecord
}

function makeUserRecord(id: number, content: string, timestamp = 2000): EntryRecord {
  return {
    id,
    conversationId: 1,
    kind: 'pi.user',
    model: [{ role: 'user', content, timestamp }]
  } as unknown as EntryRecord
}

// ─────────────────────────── A. 纯函数与通知契约 ───────────────────────────

describe('renderEnvChangeNotice & systemNoticeContract', () => {
  it('EC-01 normal format: fence, switch sentence, state invalidation reminder, trimmed multiline details', () => {
    const text = renderEnvChangeNotice(
      'Alpine Dev',
      '\n  - Working directory: /workspace\n- OS: Linux\n  \n'
    )
    expect(text).toBe(
      [
        '<environment-change>',
        'The runtime environment for this conversation has switched to: Alpine Dev.',
        'Previous shell commands, file paths, and local state from the prior environment may no longer apply.',
        'Current environment:',
        '- Working directory: /workspace\n- OS: Linux',
        '</environment-change>'
      ].join('\n')
    )
  })

  it('EC-02 empty or whitespace-only details omits Current environment section without extra blank lines', () => {
    const expected = [
      '<environment-change>',
      'The runtime environment for this conversation has switched to: Minimal.',
      'Previous shell commands, file paths, and local state from the prior environment may no longer apply.',
      '</environment-change>'
    ].join('\n')
    expect(renderEnvChangeNotice('Minimal', '')).toBe(expected)
    expect(renderEnvChangeNotice('Minimal', '   \n\t  \n ')).toBe(expected)
    expect(expected).not.toContain('Current environment:')
  })

  it('EC-03 envChangeNoticeRequestId format & uniqueness; ENV_CHANGE_NOTICE_KIND is "env-change"', () => {
    expect(ENV_CHANGE_NOTICE_KIND).toBe('env-change')
    expect(envChangeNoticeRequestId(1, 42, 'env-alpine')).toBe('shuvix:env:1:42:env-alpine')
    expect(envChangeNoticeRequestId(1, 42, 'env-alpine')).not.toBe(
      envChangeNoticeRequestId(2, 42, 'env-alpine')
    )
    expect(envChangeNoticeRequestId(1, 42, 'env-alpine')).not.toBe(
      envChangeNoticeRequestId(1, 43, 'env-alpine')
    )
    expect(envChangeNoticeRequestId(1, 42, 'env-alpine')).not.toBe(
      envChangeNoticeRequestId(1, 42, 'host')
    )
  })

  it('EC-04 contract isolation: <environment-change> is not treated as background/empty-reply/goal notice by text shape', () => {
    const noticeText = renderEnvChangeNotice(ENV_B.name, ENV_B.details)
    expect(isSystemNoticeText(noticeText)).toBe(false)
    expect(isEmptyReplyNoticeText(noticeText)).toBe(false)
    expect(goalNoticeKindOf(noticeText)).toBeUndefined()
  })
})

// ─────────────────────────── B. 状态机与 DurableSession 集成 ───────────────────────────

describe('envChangeNotice state machine & DurableSession integration', () => {
  it('ECS-01 fresh session (no entries): first user message writes no notice and silently records lastAnnouncedEnvId', async () => {
    const sw = envSwitcher(ENV_A)
    const t = await makeHost({ runtimeEnv: sw.runtimeEnv })
    const session = await t.open()
    await primeRoot(session, t.kit)
    t.kit.queue(answer('a1'))
    expect(await session.submitUser('u1')).toEqual({})

    const conv = await session.currentConversation()
    expect(await envNotices(conv)).toEqual([])
    expect(await lastAnnouncedEnv(session)).toBe(ENV_A.id)
    expect(requestTexts(t.kit, 0)).toEqual(['user:u1'])
  })

  it('ECS-02 existing session without env switch: consecutive user messages append no env-change notice', async () => {
    const sw = envSwitcher(ENV_A)
    const t = await makeHost({ runtimeEnv: sw.runtimeEnv })
    const session = await t.open()
    await primeRoot(session, t.kit)
    t.kit.queue(answer('a1'), answer('a2'), answer('a3'))
    expect(await session.submitUser('u1')).toEqual({})
    expect(await session.submitUser('u2')).toEqual({})
    expect(await session.submitUser('u3')).toEqual({})

    const conv = await session.currentConversation()
    expect(await envNotices(conv)).toEqual([])
    expect(await lastAnnouncedEnv(session)).toBe(ENV_A.id)
  })

  it('ECS-03 legacy session (lastAnnouncedEnvId undefined with entries): silent record when switched is falsy; announces when switched is true', async () => {
    // ① switched undefined / false → silently record, no notice
    for (const switched of [undefined, false] as const) {
      const t = await makeHost()
      const session = await t.open()
      await primeRoot(session, t.kit)
      t.kit.queue(answer('a1'))
      await session.submitUser('u1')
      expect(await lastAnnouncedEnv(session)).toBeUndefined()

      const conv = await session.currentConversation()
      const snap: RuntimeEnvSnapshot =
        switched === undefined ? { ...ENV_A } : { ...ENV_A, switched }
      const res = await maybeAnnounceEnvChange(session, conv, snap)
      expect(res).toEqual({ status: 'recorded' })
      expect(await envNotices(conv)).toEqual([])
      expect(await lastAnnouncedEnv(session)).toBe(ENV_A.id)
    }

    // ② switched: true → announces and records new envId
    const t2 = await makeHost()
    const session2 = await t2.open()
    await primeRoot(session2, t2.kit)
    t2.kit.queue(answer('a1'))
    await session2.submitUser('u1')
    expect(await lastAnnouncedEnv(session2)).toBeUndefined()

    const conv2 = await session2.currentConversation()
    const res2 = await maybeAnnounceEnvChange(session2, conv2, { ...ENV_B, switched: true })
    expect(res2.status).toBe('announced')
    const notices = await envNotices(conv2)
    expect(notices).toHaveLength(1)
    expect(notices[0]!.data).toEqual({
      kind: ENV_CHANGE_NOTICE_KIND,
      envId: ENV_B.id,
      envName: ENV_B.name
    })
    expect(await lastAnnouncedEnv(session2)).toBe(ENV_B.id)
  })

  it('ECS-04 mid-session switch A -> B: notice lands strictly before 1st B user message; 2nd B message does not repeat', async () => {
    const sw = envSwitcher(ENV_A)
    const t = await makeHost({ runtimeEnv: sw.runtimeEnv })
    const session = await t.open()
    await primeRoot(session, t.kit)
    t.kit.queue(answer('a1'))
    await session.submitUser('u1')

    sw.set(ENV_B)
    t.kit.queue(answer('a2'), answer('a3'))
    expect(await session.submitUser('u2')).toEqual({})
    expect(await session.submitUser('u3')).toEqual({})

    const conv = await session.currentConversation()
    const notices = await envNotices(conv)
    expect(notices).toHaveLength(1)
    expect(notices[0]!.data).toEqual({
      kind: ENV_CHANGE_NOTICE_KIND,
      envId: ENV_B.id,
      envName: ENV_B.name
    })
    const expectedText = renderEnvChangeNotice(ENV_B.name, ENV_B.details)
    expect(notices[0]!.model?.[0]).toMatchObject({ role: 'user', content: expectedText })

    const lines = await transcript(conv)
    expect(lines).toEqual([
      'pi.user:u1',
      'pi.assistant:a1',
      `shuvix.notice:${expectedText}`,
      'pi.user:u2',
      'pi.assistant:a2',
      'pi.user:u3',
      'pi.assistant:a3'
    ])
    expect(requestTexts(t.kit, 1).slice(-2)).toEqual([`user:${expectedText}`, 'user:u2'])
    expect(await lastAnnouncedEnv(session)).toBe(ENV_B.id)
  })

  it('ECS-05 switch away and back before sending (A -> B -> A): no redundant notice', async () => {
    const sw = envSwitcher(ENV_A)
    const t = await makeHost({ runtimeEnv: sw.runtimeEnv })
    const session = await t.open()
    await primeRoot(session, t.kit)
    t.kit.queue(answer('a1'))
    await session.submitUser('u1')

    sw.set(ENV_B)
    sw.set(ENV_A)
    t.kit.queue(answer('a2'))
    await session.submitUser('u2')

    expect(await envNotices(await session.currentConversation())).toEqual([])
    expect(await lastAnnouncedEnv(session)).toBe(ENV_A.id)
  })

  it('ECS-06 round-trip switches with messages (A -> B [send] -> A [send] -> B [send]): each cross-env send produces a notice', async () => {
    const sw = envSwitcher(ENV_A)
    const t = await makeHost({ runtimeEnv: sw.runtimeEnv })
    const session = await t.open()
    await primeRoot(session, t.kit)
    t.kit.queue(answer('a1'), answer('a2'), answer('a3'), answer('a4'))

    await session.submitUser('u1')
    sw.set(ENV_B)
    await session.submitUser('u2')
    sw.set(ENV_A)
    await session.submitUser('u3')
    sw.set(ENV_B)
    await session.submitUser('u4')

    const notices = await envNotices(await session.currentConversation())
    expect(notices.map(envIdOf)).toEqual([ENV_B.id, ENV_A.id, ENV_B.id])
    expect(await lastAnnouncedEnv(session)).toBe(ENV_B.id)
  })

  it('ECS-07 consecutive switches skipping intermediate env (A -> B -> C): only one notice for C, none for B', async () => {
    const sw = envSwitcher(ENV_A)
    const t = await makeHost({ runtimeEnv: sw.runtimeEnv })
    const session = await t.open()
    await primeRoot(session, t.kit)
    t.kit.queue(answer('a1'), answer('a2'))

    await session.submitUser('u1')
    sw.set(ENV_B)
    sw.set(ENV_C)
    await session.submitUser('u2')

    const notices = await envNotices(await session.currentConversation())
    expect(notices).toHaveLength(1)
    expect(notices[0]!.data).toEqual({
      kind: ENV_CHANGE_NOTICE_KIND,
      envId: ENV_C.id,
      envName: ENV_C.name
    })
    expect(await lastAnnouncedEnv(session)).toBe(ENV_C.id)
  })

  it('ECS-08 rollbackTo re-evaluates based on branch history: staying on B re-announces B; switching back to A does not announce', async () => {
    // ① Rollback to A prefix while staying on B → re-announces B
    {
      const sw = envSwitcher(ENV_A)
      const t = await makeHost({ runtimeEnv: sw.runtimeEnv })
      const session = await t.open()
      await primeRoot(session, t.kit)
      t.kit.queue(answer('a1'), answer('a2'), answer('a3'))

      await session.submitUser('u1')
      const u1Entry = (await allEntries(await session.currentConversation())).find(
        (e) => e.kind === 'pi.user'
      )!

      sw.set(ENV_B)
      await session.submitUser('u2')
      expect(await envNotices(await session.currentConversation())).toHaveLength(1)

      const rb = await session.rollbackTo(u1Entry.id, { keep: true })
      expect(rb.ok).toBe(true)
      const forked = await session.currentConversation()
      expect(await lastAnnouncedEnv(session, forked.id)).toBe(ENV_A.id)

      await session.submitUser('u2-retry')
      const notices = await envNotices(forked)
      expect(notices).toHaveLength(1)
      expect(envIdOf(notices[0]!)).toBe(ENV_B.id)
      expect(await lastAnnouncedEnv(session, forked.id)).toBe(ENV_B.id)
    }

    // ② Rollback to A prefix and switch back to A → no notice
    {
      const sw = envSwitcher(ENV_A)
      const t = await makeHost({ runtimeEnv: sw.runtimeEnv })
      const session = await t.open()
      await primeRoot(session, t.kit)
      t.kit.queue(answer('a1'), answer('a2'), answer('a3'))

      await session.submitUser('u1')
      const u1Entry = (await allEntries(await session.currentConversation())).find(
        (e) => e.kind === 'pi.user'
      )!

      sw.set(ENV_B)
      await session.submitUser('u2')

      const rb = await session.rollbackTo(u1Entry.id, { keep: true })
      expect(rb.ok).toBe(true)
      const forked = await session.currentConversation()
      expect(await lastAnnouncedEnv(session, forked.id)).toBe(ENV_A.id)

      sw.set(ENV_A)
      await session.submitUser('u2-on-a')
      expect(await envNotices(forked)).toEqual([])
      expect(await lastAnnouncedEnv(session, forked.id)).toBe(ENV_A.id)
    }
  })

  it('ECS-09 tail scan: (1) matching latest tail notice only records ID; (2) tail [env-change(B), env-change(A)] then switch back to B re-announces B', async () => {
    // ① Crash recovery: notice for B already at tail, lastAnnouncedEnvId still A → recorded without duplicate
    {
      const t = await makeHost()
      const session = await t.open()
      await primeRoot(session, t.kit)
      t.kit.queue(answer('a1'))
      await session.submitUser('u1')
      await setLastAnnouncedEnv(session, ENV_A.id)

      const conv = await session.currentConversation()
      const lastId = (await allEntries(conv)).at(-1)!.id
      await session.writeNotice({
        text: renderEnvChangeNotice(ENV_B.name, ENV_B.details),
        kind: ENV_CHANGE_NOTICE_KIND,
        requestId: envChangeNoticeRequestId(conv.id, lastId, ENV_B.id),
        data: { envId: ENV_B.id, envName: ENV_B.name }
      })

      expect(await maybeAnnounceEnvChange(session, conv, ENV_B)).toEqual({ status: 'recorded' })
      expect(await envNotices(conv)).toHaveLength(1)
      expect(await lastAnnouncedEnv(session)).toBe(ENV_B.id)
    }

    // ② Tail has [env-change(B), env-change(A)] (latest seen by model is A) → switching back to B announces B again
    {
      const t = await makeHost()
      const session = await t.open()
      await primeRoot(session, t.kit)
      t.kit.queue(answer('a1'))
      await session.submitUser('u1')
      await setLastAnnouncedEnv(session, ENV_A.id)

      const conv = await session.currentConversation()
      const resB1 = await maybeAnnounceEnvChange(session, conv, ENV_B)
      expect(resB1.status).toBe('announced')
      const resA = await maybeAnnounceEnvChange(session, conv, ENV_A)
      expect(resA.status).toBe('announced')
      expect(await lastAnnouncedEnv(session)).toBe(ENV_A.id)

      const resB2 = await maybeAnnounceEnvChange(session, conv, ENV_B)
      expect(resB2.status).toBe('announced')
      const notices = await envNotices(conv)
      expect(notices.map(envIdOf)).toEqual([ENV_B.id, ENV_A.id, ENV_B.id])
      expect(await lastAnnouncedEnv(session)).toBe(ENV_B.id)
    }
  })

  it('ECS-10 branchAt independence: new branch and original branch lastAnnouncedEnvId do not interfere', async () => {
    const sw = envSwitcher(ENV_A)
    const t = await makeHost({ runtimeEnv: sw.runtimeEnv })
    const session = await t.open()
    await primeRoot(session, t.kit)
    t.kit.queue(answer('a1'), answer('a2'), answer('a3'))

    await session.submitUser('u1')
    const rootConv = await session.currentConversation()
    const a1Entry = (await allEntries(rootConv)).find((e) => e.kind === 'pi.assistant')!
    await session.submitUser('u2')
    expect(await lastAnnouncedEnv(session, rootConv.id)).toBe(ENV_A.id)

    const br = await session.branchAt(a1Entry.id)
    expect(br.ok).toBe(true)
    if (!br.ok) return
    expect(br.conversationId).not.toBe(rootConv.id)

    sw.set(ENV_B)
    await session.submitUser('u2-branch')

    const branchConv = await session.currentConversation()
    expect(branchConv.id).toBe(br.conversationId)
    expect((await envNotices(branchConv)).map(envIdOf)).toEqual([ENV_B.id])
    expect(await lastAnnouncedEnv(session, branchConv.id)).toBe(ENV_B.id)
    expect(await envNotices(rootConv)).toEqual([])
    expect(await lastAnnouncedEnv(session, rootConv.id)).toBe(ENV_A.id)
  })

  it('ECS-11 coexistence with date notice: crossing day + switching env emits date, env-change, user in order', async () => {
    let currentDay = '2026-10-04'
    const sw = envSwitcher(ENV_A)
    const t = await makeHost({
      today: () => currentDay,
      runtimeEnv: sw.runtimeEnv
    })
    const session = await t.open()
    await primeRoot(session, t.kit)
    t.kit.queue(answer('a1'), answer('a2'))

    await session.submitUser('u1')
    currentDay = '2026-10-05'
    sw.set(ENV_B)
    await session.submitUser('u2')

    const lines = await transcript(await session.currentConversation())
    expect(lines.slice(-4)).toEqual([
      expect.stringMatching(/^shuvix\.notice:<date-change>Today is 2026-10-05/),
      expect.stringMatching(/^shuvix\.notice:<environment-change>/),
      'pi.user:u2',
      'pi.assistant:a2'
    ])
  })

  it('ECS-12 trigger vs non-trigger paths: steer/followUp trigger; notify/reattach/busy-reject do not', async () => {
    // ① followUp (idle) & steer (busy) trigger env-change notice
    {
      const sw = envSwitcher(ENV_A)
      const t = await makeHost({ runtimeEnv: sw.runtimeEnv })
      const session = await t.open()
      await primeRoot(session, t.kit)
      t.kit.queue(answer('a1'))
      await session.submitUser('u1')

      // idle followUp on B
      sw.set(ENV_B)
      t.kit.queue(answer('a2'))
      const fu = await session.followUp('f1')
      expect(fu.submissionId).toBeDefined()
      await session.harness.waitForIdle(BG)
      expect((await transcript(await session.currentConversation())).slice(-3)).toEqual([
        expect.stringMatching(/^shuvix\.notice:<environment-change>/),
        'pi.user:f1',
        'pi.assistant:a2'
      ])

      // busy steer on C
      const run = held(answer('a3'))
      t.kit.queue(run.step, answer('a4'))
      const sending = session.submitUser('u2')
      await run.reached
      sw.set(ENV_C)
      const st = await session.steer('s1')
      expect(st.submissionId).toBeDefined()
      run.release()
      expect(await sending).toEqual({})
      await session.harness.waitForIdle(BG)

      const notices = await envNotices(await session.currentConversation())
      expect(notices.map(envIdOf)).toEqual([ENV_B.id, ENV_C.id])
      expect(await lastAnnouncedEnv(session)).toBe(ENV_C.id)
    }

    // ② notify, reattach (duplicate requestId), and busy-rejected submitUser do NOT trigger or alter lastAnnouncedEnvId
    {
      const sw = envSwitcher(ENV_A)
      const t = await makeHost({ runtimeEnv: sw.runtimeEnv, autoResume: () => false })
      const session = await t.open()
      await primeRoot(session, t.kit)
      t.kit.queue(answer('a1'))
      await session.submitUser('u1', { requestId: 'req-u1' })
      expect(await lastAnnouncedEnv(session)).toBe(ENV_A.id)

      sw.set(ENV_B)

      // notify does not trigger env-change notice
      await session.notify('<background-task pid="1" status="done">ok</background-task>')
      await session.harness.waitForIdle(BG)
      expect(await envNotices(await session.currentConversation())).toEqual([])
      expect(await lastAnnouncedEnv(session)).toBe(ENV_A.id)

      // reattach (duplicate requestId) does not trigger env-change notice
      expect(await session.submitUser('u1', { requestId: 'req-u1' })).toEqual({})
      expect(await envNotices(await session.currentConversation())).toEqual([])
      expect(await lastAnnouncedEnv(session)).toBe(ENV_A.id)
    }

    {
      // busy-rejected submitUser does not trigger env-change notice
      const sw = envSwitcher(ENV_A)
      const t = await makeHost({ runtimeEnv: sw.runtimeEnv })
      const session = await t.open()
      await primeRoot(session, t.kit)
      t.kit.queue(answer('a1'))
      await session.submitUser('u1')

      const run = held(answer('a2'))
      t.kit.queue(run.step)
      const sending = session.submitUser('u2')
      await run.reached
      sw.set(ENV_B)
      expect(await session.submitUser('rejected')).toEqual({
        error: 'The conversation is busy',
        code: 'busy'
      })
      expect((await session.harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BG))?.items).toEqual(
        []
      )
      expect(await envNotices(await session.currentConversation())).toEqual([])
      expect(await lastAnnouncedEnv(session)).toBe(ENV_A.id)
      run.release()
      expect(await sending).toEqual({})
    }
  })

  it('ECS-13 errors, degradation, and deferred delivery', async () => {
    // ① maybeAnnounceEnvChange throws when passed non-current conversation
    {
      const t = await makeHost()
      const session = await t.open()
      const other = await session.harness.createConversation(
        { ownership: { kind: 'ownerless' } },
        BG
      )
      await expect(maybeAnnounceEnvChange(session, other, ENV_B)).rejects.toThrow(
        /not the current conversation/
      )
    }

    // ② writeNotice returning failed / closed does NOT record lastAnnouncedEnvId
    {
      for (const failStatus of ['failed', 'closed'] as const) {
        const t = await makeHost()
        const session = await t.open()
        await primeRoot(session, t.kit)
        t.kit.queue(answer('a1'))
        await session.submitUser('u1')
        await setLastAnnouncedEnv(session, ENV_A.id)

        const conv = await session.currentConversation()
        const fakeSession: Pick<DurableSession, 'writeNotice' | 'harness' | 'currentConversation'> =
          {
            harness: session.harness,
            currentConversation: () => session.currentConversation(),
            writeNotice: async (notice: NoticeInput): Promise<NoticeResult> => ({
              status: failStatus,
              requestId: notice.requestId ?? 'r',
              error: `simulated ${failStatus}`
            })
          }
        const res = await maybeAnnounceEnvChange(fakeSession, conv, ENV_B)
        expect(res).toMatchObject({ status: failStatus, error: `simulated ${failStatus}` })
        expect(await lastAnnouncedEnv(session)).toBe(ENV_A.id)
      }
    }

    // ③ deferred delivery on interrupted session: records ID and delivers before send
    {
      const sw = envSwitcher({ ...ENV_B, switched: true })
      const { t, session } = await interruptedSession({ runtimeEnv: sw.runtimeEnv })
      const conv = await session.currentConversation()
      const deferred = await maybeAnnounceEnvChange(session, conv, { ...ENV_B, switched: true })
      expect(deferred.status).toBe('deferred')
      expect(await lastAnnouncedEnv(session)).toBe(ENV_B.id)
      expect((await session.harness.snapshot(SessionStateDoc, BG))?.deferredNotices).toHaveLength(1)

      t.kit.queue(answer('fresh'))
      expect(await session.submitUser('after-interrupt')).toEqual({})
      const lines = await transcript(await session.currentConversation())
      expect(lines.slice(-3)).toEqual([
        expect.stringMatching(/^shuvix\.notice:<environment-change>/),
        'pi.user:after-interrupt',
        'pi.assistant:fresh'
      ])
      expect((await session.harness.snapshot(SessionStateDoc, BG))?.deferredNotices).toEqual([])
    }

    // ④ runtimeEnv omitted, returning undefined, or throwing: warns on throw, never blocks send
    {
      // omitted
      const t1 = await makeHost()
      const s1 = await t1.open()
      await primeRoot(s1, t1.kit)
      t1.kit.queue(answer('a1'), answer('a2'))
      expect(await s1.submitUser('u1')).toEqual({})
      expect(await s1.submitUser('u2')).toEqual({})
      expect(await envNotices(await s1.currentConversation())).toEqual([])

      // returns undefined
      const t2 = await makeHost({ runtimeEnv: () => undefined })
      const s2 = await t2.open()
      await primeRoot(s2, t2.kit)
      t2.kit.queue(answer('a1'), answer('a2'))
      expect(await s2.submitUser('u1')).toEqual({})
      expect(await s2.submitUser('u2')).toEqual({})
      expect(await envNotices(await s2.currentConversation())).toEqual([])
      expect(t2.warnings).toEqual([])

      // throws
      const t3 = await makeHost({
        runtimeEnv: () => {
          throw new Error('env lookup exploded')
        }
      })
      const s3 = await t3.open()
      await primeRoot(s3, t3.kit)
      t3.kit.queue(answer('a1'), answer('a2'))
      expect(await s3.submitUser('u1')).toEqual({})
      expect(await s3.submitUser('u2')).toEqual({})
      expect(await envNotices(await s3.currentConversation())).toEqual([])
      expect(t3.warnings.some((w) => w.includes('env lookup exploded'))).toBe(true)
    }
  })
})

// ─────────────────────────── C. 投影与转写隔离 ───────────────────────────

describe('envChangeNotice projection & transcript digest isolation', () => {
  it('ECP-01 projectSessionView projects env-change NoticeEntry with noticeKind, noticeEnvId, noticeEnvName', () => {
    const content = renderEnvChangeNotice(ENV_B.name, ENV_B.details)
    const entry = makeEnvNoticeRecord(
      10,
      content,
      { kind: ENV_CHANGE_NOTICE_KIND, envId: ENV_B.id, envName: ENV_B.name },
      5000
    )
    const view = projectSessionView(
      { sessionId: 's1', conversationId: 1 },
      [entry],
      undefined,
      undefined,
      new Map(),
      [],
      'idle'
    )
    expect(view.messages).toStrictEqual([
      {
        id: '10',
        sessionId: 's1',
        role: 'user',
        type: 'text',
        content,
        model: '',
        createdAt: 5000,
        metadata: {
          isSystemNotice: true,
          noticeKind: ENV_CHANGE_NOTICE_KIND,
          noticeEnvId: ENV_B.id,
          noticeEnvName: ENV_B.name
        }
      }
    ])
  })

  it('ECP-02 projectSessionView omits missing or non-string envId/envName without crashing', () => {
    const content = renderEnvChangeNotice('Unknown', '')
    const entries: EntryRecord[] = [
      makeEnvNoticeRecord(11, content, { kind: ENV_CHANGE_NOTICE_KIND }, 1000),
      makeEnvNoticeRecord(
        12,
        content,
        { kind: ENV_CHANGE_NOTICE_KIND, envId: 123, envName: null },
        2000
      ),
      makeEnvNoticeRecord(
        13,
        content,
        { kind: ENV_CHANGE_NOTICE_KIND, envId: 'valid-id', envName: { bad: true } },
        3000
      ),
      makeEnvNoticeRecord(
        14,
        content,
        { kind: ENV_CHANGE_NOTICE_KIND, envId: ['bad'], envName: 'Valid Name' },
        4000
      )
    ]
    const view = projectSessionView(
      { sessionId: 's1', conversationId: 1 },
      entries,
      undefined,
      undefined,
      new Map(),
      [],
      'idle'
    )
    expect(view.messages.map((m) => m.metadata)).toStrictEqual([
      { isSystemNotice: true, noticeKind: ENV_CHANGE_NOTICE_KIND },
      { isSystemNotice: true, noticeKind: ENV_CHANGE_NOTICE_KIND },
      { isSystemNotice: true, noticeKind: ENV_CHANGE_NOTICE_KIND, noticeEnvId: 'valid-id' },
      { isSystemNotice: true, noticeKind: ENV_CHANGE_NOTICE_KIND, noticeEnvName: 'Valid Name' }
    ])
  })

  it('ECP-03 digestEntries skips env-change NoticeEntry and never counts it as user speech', () => {
    const content = renderEnvChangeNotice(ENV_B.name, ENV_B.details)
    const entries: EntryRecord[] = [
      makeUserRecord(1, 'hello from host', 1000),
      makeEnvNoticeRecord(
        2,
        content,
        { kind: ENV_CHANGE_NOTICE_KIND, envId: ENV_B.id, envName: ENV_B.name },
        2000
      ),
      makeUserRecord(3, 'hello from alpine', 3000)
    ]
    expect(digestEntries(entries, new Map())).toEqual([
      { kind: 'user', ts: 1000, text: 'hello from host' },
      { kind: 'user', ts: 3000, text: 'hello from alpine' }
    ])
  })
})
