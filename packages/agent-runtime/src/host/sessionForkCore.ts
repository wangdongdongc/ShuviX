/**
 * `forkSessionCore` —— 会话 fork 业务核心（桌面与 iOS 单一真源）。
 *
 * 编排：只读形态校验 → 解析目标回复 id → 在源会话 `whileIdle` 内整拷存储（`SessionClosedError`
 * 最多重试一次）→ `resetForkedSessionState({ keepLock: true })` → 插行 + `adoptForkedAgent`
 * → 拷贝 artifacts / shownImages / libraryLinks → 可选 `branchAt(entryId)` → 失败自动回滚清理。
 */
import { v7 as uuidv7 } from 'uuid'
import type { Storage } from '@earendil-works/pi-durable'
import {
  isForkableSessionShape,
  type SessionForkParams,
  type SessionForkRefusal,
  type SessionForkResult
} from '@shuvix/chat-protocol/sessionFork'
import { SessionClosedError, type DurableSession } from '../durable/durableSession'
import { resetForkedSessionState } from '../durable/sessionFork'

export interface ForkableSessionRow {
  readonly id: string
  readonly projectId: string | null
  readonly parentId?: string | null
  readonly title: string
  readonly storageKind?: string | null
  readonly settings: {
    readonly notebookPath?: string
    readonly chromeTab?: unknown
  }
}

export interface SessionForkPorts<TSession extends ForkableSessionRow = ForkableSessionRow> {
  findSession: (sessionId: string) => TSession | undefined
  isEphemeral: (sessionId: string) => boolean
  isDurableSession: (sessionId: string) => boolean
  peekSession: (sessionId: string) => Promise<DurableSession | undefined>
  openSession: (sessionId: string) => Promise<DurableSession>
  adoptForkedAgent: (forkId: string) => void
  copyStorage: (fromSessionId: string, toSessionId: string) => Promise<void>
  openCopiedStorage: (forkId: string) => Promise<Storage>
  resetForkedState?: typeof resetForkedSessionState
  deleteStorage: (forkId: string) => Promise<void>
  insertForkRow: (source: TSession, forkId: string) => Promise<void> | void
  deleteForkSession: (forkId: string) => Promise<void>
  copyArtifacts?: (fromSessionId: string, toSessionId: string) => Promise<void> | void
  copyShownImages?: (fromSessionId: string, toSessionId: string) => Promise<void> | void
  copyLibraryLinks?: (fromSessionId: string, toSessionId: string) => Promise<void> | void
  broadcastSessionListChanged?: () => void
  createForkId?: () => string
  logger?: {
    info?: (msg: string) => void
    warn?: (msg: string) => void
  }
}

/** 合法的条目 id（正整数字符串），与桌面 messageService.parseEntryId 同口径 */
export function parseForkEntryId(messageId: string): number | undefined {
  if (!/^[1-9]\d*$/.test(messageId)) return undefined
  const n = Number(messageId)
  return Number.isSafeInteger(n) ? n : undefined
}

function refused(reason: SessionForkRefusal): SessionForkResult {
  return { success: false, reason }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

type CopyOutcome = 'copied' | 'empty' | 'busy' | 'invalid_target' | 'failed'

async function copyFromSource<TSession extends ForkableSessionRow>(
  ports: SessionForkPorts<TSession>,
  sourceId: string,
  forkId: string,
  entryId: number | undefined
): Promise<CopyOutcome> {
  for (let attempt = 0; ; attempt++) {
    try {
      const session = await ports.peekSession(sourceId)
      if (session === undefined) return entryId === undefined ? 'empty' : 'invalid_target'
      if (entryId !== undefined) {
        const { messages } = await session.viewSnapshot()
        const id = String(entryId)
        if (!messages.some((m) => m.id === id && m.role === 'assistant')) return 'invalid_target'
      }
      const result = await session.whileIdle(() => ports.copyStorage(sourceId, forkId))
      if (result.ok) return 'copied'
      if (result.reason === 'busy') return 'busy'
    } catch (err) {
      if (!(err instanceof SessionClosedError)) {
        ports.logger?.warn?.(`拷贝会话存储失败 ${sourceId} → ${forkId}: ${errorText(err)}`)
        await ports.deleteStorage(forkId)
        return 'failed'
      }
    }
    if (attempt > 0) return 'failed'
  }
}

/** 把一条会话复制成一条新会话。从不抛出：出错返回 `{ success: false, reason }` */
export async function forkSessionCore<TSession extends ForkableSessionRow>(
  params: SessionForkParams,
  ports: SessionForkPorts<TSession>
): Promise<SessionForkResult> {
  const source = ports.findSession(params.sessionId)
  if (!source) return refused('no_session')
  if (
    !isForkableSessionShape(source) ||
    ports.isEphemeral(source.id) ||
    !ports.isDurableSession(source.id)
  ) {
    return refused('not_forkable')
  }
  let entryId: number | undefined
  if (params.messageId !== undefined) {
    entryId = parseForkEntryId(params.messageId)
    if (entryId === undefined) return refused('invalid_target')
  }

  const forkId = ports.createForkId ? ports.createForkId() : uuidv7()
  const copied = await copyFromSource(ports, source.id, forkId, entryId)
  if (copied !== 'copied' && copied !== 'empty') return refused(copied)

  try {
    let adopt = false
    if (copied === 'copied') {
      const reset = ports.resetForkedState ?? resetForkedSessionState
      const { lockKept } = await reset(await ports.openCopiedStorage(forkId), {
        keepLock: true,
        sessionId: forkId
      })
      adopt = lockKept
    }
    await ports.insertForkRow(source, forkId)
    if (adopt) ports.adoptForkedAgent(forkId)
  } catch (err) {
    ports.logger?.warn?.(`会话 fork 收尾失败 ${source.id} → ${forkId}: ${errorText(err)}`)
    await ports.deleteStorage(forkId)
    return refused('failed')
  }

  try {
    await ports.copyArtifacts?.(source.id, forkId)
    await ports.copyShownImages?.(source.id, forkId)
    await ports.copyLibraryLinks?.(source.id, forkId)
    if (copied === 'copied' && entryId !== undefined) {
      const fork = await ports.openSession(forkId)
      const branched = await fork.branchAt(entryId)
      if (!branched.ok) {
        await ports.deleteForkSession(forkId)
        return refused(branched.reason === 'closed' ? 'failed' : 'invalid_target')
      }
    }
  } catch (err) {
    ports.logger?.warn?.(`会话 fork 失败 ${source.id} → ${forkId}: ${errorText(err)}`)
    await ports.deleteForkSession(forkId).catch((e: unknown) => {
      ports.logger?.warn?.(`删除半成品 fork 失败 ${forkId}: ${errorText(e)}`)
    })
    return refused('failed')
  }

  ports.broadcastSessionListChanged?.()
  ports.logger?.info?.(
    `会话 fork ${source.id} → ${forkId}${entryId === undefined ? '' : ` @${entryId}`}`
  )
  return { success: true, sessionId: forkId }
}
