/**
 * knowledgeAgentManager（桌面单例与端口适配）—— 统筹逻辑在共享 `@shuvix/agent-runtime` 的
 * `KnowledgeAgentManager`（两端同一份实现），桌面只提供临时会话创建/删除、SessionHost 打开与信号就绪适配。
 */
import { KnowledgeAgentManager, type KnowledgeAgentManagerDeps } from '@shuvix/agent-runtime'
import { appEventBus } from '../utils/appEventBus'
import { t } from '../i18n'
import { desktopAfterLibrarianTaskFinish } from './knowledge/librarianRemoteSync'

const IDLE_TIMEOUT_MS = 30 * 60 * 1000

function desktopDeps(): KnowledgeAgentManagerDeps {
  return {
    createSession: async (_bundleDir, binding, title) => {
      const { sessionService } = await import('./sessionService')
      // 管理员经 shuvix://knowledge/<base> 读写条目；工作目录用会话自己的临时目录，不把控制面 bundle 物理目录当 cwd
      return sessionService.create(
        { projectId: null, title, runtimeEnvId: 'host' },
        { ephemeral: true, knowledgeLibrarian: binding }
      ).id
    },
    afterTaskFinish: desktopAfterLibrarianTaskFinish,
    openSession: async (sessionId) => {
      const { getSessionHost } = await import('./sessionHost')
      return getSessionHost().open(sessionId)
    },
    sessionExists: async (sessionId) => {
      const { sessionRecords } = await import('./sessionRecords')
      return (
        sessionRecords.isEphemeral(sessionId) && sessionRecords.findById(sessionId) !== undefined
      )
    },
    signalsReady: async (sessionId) => {
      const { sessionSignalsReady } = await import('./sessionSignalSeams')
      return sessionSignalsReady(sessionId)
    },
    isInFront: async (sessionId) => {
      const { isSessionInFront } = await import('./sessionPresence')
      return isSessionInFront(sessionId)
    },
    deleteSession: async (sessionId) => {
      const { sessionService } = await import('./sessionService')
      await sessionService.delete(sessionId)
    },
    onExternalDelete: (listener) => {
      void import('./sessionService')
        .then((m) => m.sessionService.onDeleting(listener))
        .catch(() => undefined)
    },
    publishChanged: () => appEventBus.publish({ type: 'knowledge.librariansChanged' }),
    idleMs: IDLE_TIMEOUT_MS,
    now: () => Date.now(),
    librarianTitle: () => t('knowledge.librarianTitle')
  }
}

export { KnowledgeAgentManager }
export type { KnowledgeAgentManagerDeps }

export const knowledgeAgentManager = new KnowledgeAgentManager(desktopDeps())
