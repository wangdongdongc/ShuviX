/**
 * 桌面目标（`/goal`）宿主适配 —— 业务逻辑单一真源见 `@shuvix/agent-runtime` `GoalCore`。
 */
import { GoalCore } from '@shuvix/agent-runtime'
import type { GoalStartResult } from '@shuvix/chat-protocol/types/goal'
import type { InputOrigin } from '@shuvix/chat-protocol/types/inputOrigin'
import { randomUUID } from 'crypto'
import type { Session } from '../dao/types/session'
import { t } from '../i18n'
import { createLogger } from '../logger'
import { broadcastSessionListChanged } from '../utils/sessionConfigBroadcast'
import { sessionAcl } from './acl'
import { forkSession } from './sessionFork'
import { getSessionHost } from './sessionHost'
import { sessionRecords } from './sessionRecords'
import { sessionService } from './sessionService'
import { sessionSignalsReady } from './sessionSignalSeams'
import { sessionRunStatus } from './subSessionRunner'
import { taskRegistry } from './taskRegistry'

const log = createLogger('Goal')

export function isGoalManager(sessionId: string): boolean {
  return !!sessionRecords.pickSettings(sessionId, ['goalManagerOf'])?.goalManagerOf
}

export class GoalService {
  private readonly core = new GoalCore<Session>({
    findSession: (id) => sessionRecords.findById(id),
    listSessions: () => sessionRecords.findAll(),
    isEphemeral: (id) => sessionRecords.isEphemeral(id),
    getGoalManagerOf: (id) => sessionRecords.pickSettings(id, ['goalManagerOf'])?.goalManagerOf,
    getSessionRunStatus: (id) => sessionRunStatus(id),
    runningSubSessionCount: (id) => taskRegistry.runningCount(id, 'sub-session'),
    getDrivenRunParentId: (id) => getSessionHost().get(id)?.drivenRun?.parentId,
    forkSession: (id) => forkSession({ sessionId: id }),
    markGoalManager: (managerId, workerId) => {
      sessionRecords.updateSettings(managerId, { goalManagerOf: workerId })
    },
    grantSessionWrite: (managerId, workerId) => {
      sessionAcl.grantSession(managerId, workerId, 'write')
    },
    ensureAgentHandle: (managerId) => sessionService.ensureAgentSession(managerId),
    updateManagerTitle: (managerId, title) => {
      sessionService.updateTitle(managerId, title, 'user')
    },
    signalsReady: (managerId) => sessionSignalsReady(managerId),
    deleteSession: (managerId) => sessionService.delete(managerId),
    broadcastSessionListChanged: () => broadcastSessionListChanged(),
    t: (key, vars) => t(key, vars),
    createGoalId: () => `g_${randomUUID().slice(0, 8)}`,
    logger: {
      info: (msg) => log.info(msg),
      warn: (msg) => log.warn(msg)
    }
  })

  eligible(row: Session | undefined): row is Session {
    return this.core.eligible(row)
  }

  start(
    sessionId: string,
    rawObjective: unknown,
    origin?: InputOrigin,
    rawSecrets?: unknown
  ): Promise<GoalStartResult> {
    return this.core.start(sessionId, rawObjective, origin, rawSecrets)
  }

  quietRunEnd(sessionId: string): boolean {
    return this.core.quietRunEnd(sessionId)
  }
}

export const goalService = new GoalService()
