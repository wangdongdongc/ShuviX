/**
 * `GoalCore` —— `/goal` 目标模式业务核心（桌面与 iOS 单一真源）。
 *
 * 负责资格校验（`eligible`）、忙碌管理员检查、fork 管理员会话、`goalManagerOf` 标记与
 * `write` 会话授权、脱敏与目标首条消息下发、失败回滚，以及 `quietRunEnd` 静默判定。
 */
import { v7 as uuidv7 } from 'uuid'
import type { JsonObject } from '@earendil-works/pi-durable'
import { chromeTabOf } from '@shuvix/chat-protocol/chromeTabSession'
import { goalSetMessage } from '@shuvix/chat-protocol/goalSet'
import type { SessionForkResult } from '@shuvix/chat-protocol/sessionFork'
import { GOAL_OBJECTIVE_MAX_CHARS, type GoalStartResult } from '@shuvix/chat-protocol/types/goal'
import type { InputOrigin } from '@shuvix/chat-protocol/types/inputOrigin'
import {
  cleanUserSecrets,
  type UserSecret
} from '@shuvix/chat-protocol/utils/redactionPlaceholders'

export interface GoalSessionRow {
  readonly id: string
  readonly title: string
  readonly parentId?: string | null
  readonly settings?: {
    readonly bot?: string
    readonly notebookPath?: string
    readonly chromeTab?: unknown
    readonly goalManagerOf?: string
  }
}

export interface GoalAgentHandle {
  maskTexts(texts: string[]): Promise<string[]>
  maskComposerTexts(texts: string[], secrets: UserSecret[]): Promise<string[]>
  admitSteer(
    text: string,
    options: { display: JsonObject; source?: InputOrigin }
  ): Promise<{ error?: string }>
}

export interface GoalCorePorts<TSession extends GoalSessionRow = GoalSessionRow> {
  findSession: (sessionId: string) => TSession | undefined
  listSessions: () => TSession[]
  isEphemeral: (sessionId: string) => boolean
  getGoalManagerOf: (sessionId: string) => string | undefined
  getSessionRunStatus: (sessionId: string) => 'running' | 'waiting-input' | string
  runningSubSessionCount: (sessionId: string) => number
  getDrivenRunParentId: (sessionId: string) => string | undefined
  forkSession: (sessionId: string) => Promise<SessionForkResult>
  markGoalManager: (managerId: string, workerId: string) => Promise<void> | void
  grantSessionWrite: (managerId: string, workerId: string) => Promise<void> | void
  ensureAgentHandle: (managerId: string) => Promise<GoalAgentHandle | undefined>
  updateManagerTitle: (managerId: string, title: string) => Promise<void> | void
  signalsReady: (managerId: string) => Promise<void>
  deleteSession: (managerId: string) => Promise<void>
  broadcastSessionListChanged: () => void
  t: (key: string, vars?: Record<string, unknown>) => string
  createGoalId?: () => string
  logger?: {
    info?: (msg: string) => void
    warn?: (msg: string) => void
  }
}

const OBJECTIVE_TITLE_MAX = 40

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class GoalCore<TSession extends GoalSessionRow = GoalSessionRow> {
  constructor(private readonly ports: GoalCorePorts<TSession>) {}

  private managerTitle(worker: TSession, objective: string): string {
    let name = worker.title.trim()
    if (name === '' || name === this.ports.t('agent.defaultTitle')) {
      const line = (objective.split(/\r?\n/).find((l) => l.trim() !== '') ?? objective).trim()
      name = line.length > OBJECTIVE_TITLE_MAX ? `${line.slice(0, OBJECTIVE_TITLE_MAX)}…` : line
    }
    return this.ports.t('goal.managerTitle', { title: name })
  }

  isGoalManager(sessionId: string): boolean {
    return !!this.ports.getGoalManagerOf(sessionId)
  }

  eligible(row: TSession | undefined): row is TSession {
    if (row === undefined || row.parentId) return false
    const settings = row.settings ?? {}
    if (settings.bot || settings.notebookPath || chromeTabOf(settings)) return false
    if (settings.goalManagerOf) return false
    return !this.ports.isEphemeral(row.id)
  }

  private busyManagerOf(workerId: string): TSession | undefined {
    return this.ports.listSessions().find((row) => {
      if (row.settings?.goalManagerOf !== workerId) return false
      const status = this.ports.getSessionRunStatus(row.id)
      return (
        status === 'running' ||
        status === 'waiting-input' ||
        this.ports.runningSubSessionCount(row.id) > 0
      )
    })
  }

  async start(
    sessionId: string,
    rawObjective: unknown,
    origin?: InputOrigin,
    rawSecrets?: unknown
  ): Promise<GoalStartResult> {
    const objective = typeof rawObjective === 'string' ? rawObjective.trim() : ''
    if (objective.length === 0 || objective.length > GOAL_OBJECTIVE_MAX_CHARS) {
      return {
        ok: false,
        error: this.ports.t('goal.errorObjectiveLength', { max: GOAL_OBJECTIVE_MAX_CHARS })
      }
    }
    const secrets = cleanUserSecrets(rawSecrets)
    const worker = typeof sessionId === 'string' ? this.ports.findSession(sessionId) : undefined
    if (worker?.settings?.goalManagerOf) {
      return { ok: false, error: this.ports.t('goal.errorManagerSession') }
    }
    if (!this.eligible(worker)) {
      return { ok: false, error: this.ports.t('goal.errorNotEligible') }
    }
    const busy = this.busyManagerOf(sessionId)
    if (busy) {
      return { ok: false, error: this.ports.t('goal.errorManagerBusy', { title: busy.title }) }
    }

    const forked = await this.ports.forkSession(sessionId)
    if (!forked.success) {
      const key =
        forked.reason === 'busy'
          ? 'goal.errorBusy'
          : forked.reason === 'not_forkable' || forked.reason === 'no_session'
            ? 'goal.errorNotEligible'
            : 'goal.errorForkFailed'
      return { ok: false, error: this.ports.t(key) }
    }
    const managerId = forked.sessionId
    try {
      await this.ports.markGoalManager(managerId, sessionId)
      await this.ports.grantSessionWrite(managerId, sessionId)
      const agent = await this.ports.ensureAgentHandle(managerId)
      if (agent === undefined) throw new Error(this.ports.t('goal.errorForkFailed'))
      const masked =
        (secrets !== undefined
          ? (await agent.maskComposerTexts([objective], secrets))[0]
          : (await agent.maskTexts([objective]))[0]) ?? objective
      await this.ports.updateManagerTitle(managerId, this.managerTitle(worker, masked))
      const goalId = this.ports.createGoalId
        ? this.ports.createGoalId()
        : `g_${uuidv7().slice(0, 8)}`
      const message = goalSetMessage({
        objective: masked,
        goalId,
        worker: { id: sessionId, title: worker.title }
      })
      await this.ports.signalsReady(managerId)
      const result = await agent.admitSteer(message.text, {
        display: message.display as unknown as JsonObject,
        ...(origin !== undefined ? { source: origin } : {})
      })
      if (result.error) throw new Error(result.error)
    } catch (error) {
      this.ports.logger?.warn?.(
        `设定目标失败 session=${sessionId} manager=${managerId}: ${errorText(error)}`
      )
      await this.ports.deleteSession(managerId).catch((e: unknown) => {
        this.ports.logger?.warn?.(`删除没用上的管理员会话失败 ${managerId}: ${errorText(e)}`)
      })
      this.ports.broadcastSessionListChanged()
      return { ok: false, error: errorText(error) }
    }
    this.ports.broadcastSessionListChanged()
    this.ports.logger?.info?.(`目标已设定 session=${sessionId} manager=${managerId}`)
    return { ok: true, sessionId: managerId }
  }

  quietRunEnd(sessionId: string): boolean {
    if (this.isGoalManager(sessionId)) return this.ports.runningSubSessionCount(sessionId) > 0
    const driver = this.ports.getDrivenRunParentId(sessionId)
    if (driver === undefined) return false
    return this.ports.getGoalManagerOf(driver) === sessionId
  }
}
