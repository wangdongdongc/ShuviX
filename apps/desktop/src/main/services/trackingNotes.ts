/**
 * 桌面跟踪项宿主适配 —— 业务逻辑单一真源见 `@shuvix/agent-runtime` `TrackingCore`，
 * 本文件只提供桌面载体项目、OS 目录打开与 git 提交端口。
 */
import * as nodeFs from 'node:fs'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { shell } from 'electron'
import {
  TrackingCore,
  addOp,
  commitOp,
  initOp,
  type GitCache,
  type GitEnv,
  type GitFsClient,
  type GitOpOutput
} from '@shuvix/agent-runtime'
import {
  TRACKING_PROJECT_ID,
  type TrackingItem,
  type TrackingStatus
} from '@shuvix/chat-protocol/trackingNotes'
import { projectService } from './projectService'
import { appEventBus } from '../utils/appEventBus'
import { nodeRegistryFs } from '../utils/nodeRegistryFs'
import { getDefaultTrackingDir } from '../utils/paths'
import { createLogger } from '../logger'
import { sessionRecords } from './sessionRecords'
import { sessionService } from './sessionService'
import type { Project, SessionInfo } from '../types'

const log = createLogger('Tracking')

const COMMIT_AUTHOR = { authorName: 'ShuviX Tracking', authorEmail: 'tracking@shuvix.local' }

function failureOf(out: GitOpOutput): string | undefined {
  const err = out.details?.error
  return typeof err === 'string' ? err : undefined
}

async function commitNow(message: string): Promise<boolean> {
  const dir = getDefaultTrackingDir()
  if (!existsSync(dir)) return true
  const env: GitEnv = { fs: nodeFs as unknown as GitFsClient, dir }
  const cache: GitCache = {}
  try {
    if (!existsSync(join(dir, '.git'))) {
      const initialized = await initOp(env, cache, {})
      const initError = failureOf(initialized)
      if (initError) {
        log.warn(`git init failed in ${dir}: ${initError}`)
        return false
      }
    }
    const added = await addOp(env, cache, { paths: ['.'] })
    const addError = failureOf(added)
    if (addError) {
      log.warn(`git add failed in ${dir}: ${addError}`)
      return false
    }
    const committed = await commitOp(env, cache, { message, ...COMMIT_AUTHOR })
    const commitError = failureOf(committed)
    if (commitError && !/nothing to commit/i.test(commitError)) {
      log.warn(`git commit failed in ${dir}: ${commitError}`)
      return false
    }
    return true
  } catch (err) {
    log.warn(`tracking commit failed: ${err instanceof Error ? err.message : err}`)
    return false
  } finally {
    appEventBus.publish({ type: 'tracking.changed' })
  }
}

const core = new TrackingCore({
  fs: nodeRegistryFs,
  getTrackingDir: () => getDefaultTrackingDir(),
  deleteNoteSession: async (fileName) => {
    const session = sessionRecords.findByProjectAndNotebookPath(TRACKING_PROJECT_ID, fileName)
    if (session) await sessionService.delete(session.id)
    return session?.id ?? null
  },
  commitChanges: commitNow,
  onChanged: () => appEventBus.publish({ type: 'tracking.changed' })
})

export async function ensureTrackingProject(): Promise<Project> {
  return await projectService.ensureProject({
    id: TRACKING_PROJECT_ID,
    name: 'Tracking',
    path: getDefaultTrackingDir()
  })
}

export function listTrackingItems(): TrackingItem[] {
  return core.listItems()
}

export async function openTrackingNote(fileName: string, title?: string): Promise<SessionInfo> {
  core.assertOpenableFile(fileName)
  const project = await ensureTrackingProject()
  const session =
    sessionRecords.findByProjectAndNotebookPath(project.id, fileName) ??
    sessionService.create({
      projectId: project.id,
      notebookPath: fileName,
      title: title?.trim() || fileName.replace(/\.md$/i, '')
    })
  return { ...session, workingDirectory: project.path }
}

export async function deleteTrackingItem(
  fileName: string
): Promise<{ deleted: boolean; sessionId: string | null }> {
  return core.deleteItem(fileName)
}

export async function setTrackingStatus(
  fileName: string,
  status: TrackingStatus
): Promise<{ changed: boolean }> {
  return core.setStatus(fileName, status)
}

export function ensureTrackingDir(): void {
  try {
    nodeFs.mkdirSync(getDefaultTrackingDir(), { recursive: true })
  } catch (err) {
    log.warn(`could not create the tracking folder: ${err instanceof Error ? err.message : err}`)
  }
}

export async function openTrackingFolder(): Promise<void> {
  const dir = getDefaultTrackingDir()
  nodeFs.mkdirSync(dir, { recursive: true })
  await shell.openPath(dir)
}

export function commitTrackingChanges(message: string): Promise<boolean> {
  return core.exclusive(() => commitNow(message))
}
