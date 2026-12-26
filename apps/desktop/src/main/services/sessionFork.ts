/**
 * 桌面会话 fork 宿主适配 —— 业务逻辑单一真源见 `@shuvix/agent-runtime` `forkSessionCore`。
 */
import { forkSessionCore, resetForkedSessionState } from '@shuvix/agent-runtime'
import type { SessionForkParams, SessionForkResult } from '@shuvix/chat-protocol/sessionFork'
import { createLogger } from '../logger'
import { broadcastSessionListChanged } from '../utils/sessionConfigBroadcast'
import { copySessionArtifacts } from './artifacts/store'
import { copyShownImages } from './shownImages'
import { copySessionLibraryLinks } from './fileLibrary'
import { getSessionHost } from './sessionHost'
import { sessionRecords } from './sessionRecords'
import { sessionService } from './sessionService'
import {
  copyDurableStorage,
  deleteSessionStorage,
  isDurableSession,
  openDurableStorageFile
} from './sessionStorage'

const log = createLogger('SessionFork')

export async function forkSession(params: SessionForkParams): Promise<SessionForkResult> {
  return forkSessionCore(params, {
    findSession: (id) => sessionRecords.findById(id),
    isEphemeral: (id) => sessionRecords.isEphemeral(id),
    isDurableSession: (id) => isDurableSession(id),
    peekSession: (id) => getSessionHost().peek(id),
    openSession: (id) => getSessionHost().open(id),
    adoptForkedAgent: (forkId) => getSessionHost().adoptForkedAgent(forkId),
    copyStorage: (fromId, toId) => copyDurableStorage(fromId, toId),
    openCopiedStorage: (forkId) => openDurableStorageFile(forkId),
    resetForkedState: resetForkedSessionState,
    deleteStorage: (forkId) => deleteSessionStorage(forkId),
    insertForkRow: (source, forkId) => {
      sessionService.insertForkRow(source, forkId)
    },
    deleteForkSession: (forkId) => sessionService.delete(forkId),
    copyArtifacts: (fromId, toId) => {
      copySessionArtifacts(fromId, toId)
    },
    copyShownImages: (fromId, toId) => {
      copyShownImages(fromId, toId)
    },
    copyLibraryLinks: (fromId, toId) => {
      copySessionLibraryLinks(fromId, toId)
    },
    broadcastSessionListChanged: () => broadcastSessionListChanged(),
    logger: {
      info: (msg) => log.info(msg),
      warn: (msg) => log.warn(msg)
    }
  })
}
