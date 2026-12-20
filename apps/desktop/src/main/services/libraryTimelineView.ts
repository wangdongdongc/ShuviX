/**
 * 文件时间线给界面的那一份（`library:timeline`）：委托给共享 `@shuvix/app-storage` 的
 * `buildLibraryTimelineView`。
 */
import { buildLibraryTimelineView } from '@shuvix/app-storage'
import type { LibraryTimelineResult } from '@shuvix/chat-protocol/fileLibrary'
import { libraryTimeline } from './fileLibrary'
import { projectService } from './projectService'
import { sessionRecords } from './sessionRecords'

export function libraryTimelineView(): LibraryTimelineResult {
  return buildLibraryTimelineView(
    libraryTimeline(),
    (id) => {
      const row = sessionRecords.pick(id, ['title', 'projectId'])
      if (!row) return undefined
      const settings = sessionRecords.pickSettings(id, ['notebookPath', 'workProject'])
      return {
        title: row.title,
        projectId: row.projectId,
        workProject: settings?.workProject ?? null,
        notebookPath: settings?.notebookPath ?? null
      }
    },
    (projectId) => projectService.getById(projectId)?.name
  )
}
