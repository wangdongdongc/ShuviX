/**
 * 桌面管理员远端同步薄宿主端口 —— 复用共享 `installLibrarianRemoteSync` / `pushLibrarianRemoteOnce`
 * 与共享凭证 HTTP 注入客户端。所有 DAO / sessionRecords / KnowledgeCore 均在使用点动态 import，
 * 模块顶层零 SQLite/Electron 副作用，保证被 `sessionHost.ts` 静态引用时单测无需 Electron app 初始化。
 */
import * as nodeFs from 'node:fs'
import {
  installLibrarianRemoteSync,
  pushLibrarianRemoteOnce,
  createCredentialHttpClient,
  type GitFsClient,
  type LibrarianRemoteSyncPorts,
  type SessionHost
} from '@shuvix/agent-runtime'
import { createHttpCredentialAuthResolver } from '@shuvix/app-storage'
import { createExecGitHttpClient } from '@shuvix/exec-client'
import { createLogger } from '../../logger'
import { getLocalExecClient } from '../../utils/execd/localExecDriver'

const log = createLogger('KnowledgeRemote')

export function desktopLibrarianRemotePorts(): LibrarianRemoteSyncPorts {
  return {
    gitEnvFor: (dir) => ({
      fs: nodeFs as unknown as GitFsClient,
      dir,
      resolveAuthorFallback: async () => ({ name: 'ShuviX', email: 'shuvix@localhost' })
    }),
    httpFor: async () =>
      createCredentialHttpClient(
        createExecGitHttpClient(() => getLocalExecClient()),
        {
          resolveAuthHeaders: createHttpCredentialAuthResolver({
            findAll: async () => {
              const { httpCredentialDao } = await import('../../dao/httpCredentialDao')
              return httpCredentialDao.findAll()
            }
          })
        }
      ),
    flushCommits: async () => {
      const { knowledgeCore } = await import('./coreInstance')
      await knowledgeCore.flushKnowledgeChanges()
    },
    log: (level, message) => {
      if (level === 'warn') log.warn(message)
      else log.info(message)
    }
  }
}

export function installDesktopLibrarianRemoteSync(host: SessionHost): SessionHost {
  return installLibrarianRemoteSync(host, {
    resolveLibrarianDir: async (sessionId) => {
      try {
        const { sessionRecords } = await import('../sessionRecords')
        const row = sessionRecords.findById(sessionId)
        const wd = row?.settings.workingDirectory
        return row?.settings.knowledgeLibrarian && wd ? wd : undefined
      } catch {
        return undefined
      }
    },
    ports: desktopLibrarianRemotePorts()
  })
}

export async function desktopAfterLibrarianTaskFinish(
  _sessionId: string,
  dir: string
): Promise<void> {
  await pushLibrarianRemoteOnce(desktopLibrarianRemotePorts(), dir)
}
