/**
 * 桌面日报宿主适配 —— 业务逻辑单一真源见 `@shuvix/agent-runtime` `DailyNotesCore`。
 */
import { mkdirSync } from 'fs'
import { DailyNotesCore } from '@shuvix/agent-runtime'
import { DAILY_PROJECT_ID } from '@shuvix/chat-protocol/dailyNotes'
import { appEventBus } from '../utils/appEventBus'
import { nodeRegistryFs } from '../utils/nodeRegistryFs'
import { getDefaultDailyDir } from '../utils/paths'
import { t } from '../i18n'
import { createLogger } from '../logger'
import { projectService } from './projectService'
import { sessionRecords } from './sessionRecords'
import { sessionService } from './sessionService'
import type { Project, SessionInfo } from '../types'

const log = createLogger('DailyNotes')

const core = new DailyNotesCore({
  fs: nodeRegistryFs,
  getDailyDir: () => getDefaultDailyDir(),
  doneHeading: () => t('daily.template.done'),
  deleteNoteSession: async (fileName) => {
    const session = sessionRecords.findByProjectAndNotebookPath(DAILY_PROJECT_ID, fileName)
    if (session) await sessionService.delete(session.id)
    return session?.id ?? null
  },
  onChanged: () => appEventBus.publish({ type: 'daily.changed' })
})

export function ensureDailyDir(): void {
  try {
    mkdirSync(getDefaultDailyDir(), { recursive: true })
  } catch (err) {
    log.warn(`could not create the daily folder: ${err instanceof Error ? err.message : err}`)
  }
}

export async function ensureDailyProject(): Promise<Project> {
  const root = getDefaultDailyDir()
  return await projectService.ensureProject({
    id: DAILY_PROJECT_ID,
    name: 'Daily',
    path: root
  })
}

export function reportDaysInMonth(year: number, month: number): string[] {
  return core.reportDaysInMonth(year, month)
}

export function reportOnDay(day: string): { excerpt: string; path: string } | null {
  return core.reportOnDay(day)
}

export async function openReport(day: string): Promise<SessionInfo> {
  const { fileName, created } = await core.ensureReportFile(day)
  const project = await ensureDailyProject()
  const session =
    sessionRecords.findByProjectAndNotebookPath(project.id, fileName) ??
    sessionService.create({
      projectId: project.id,
      notebookPath: fileName,
      title: t('daily.title', { day })
    })
  if (created) appEventBus.publish({ type: 'daily.changed' })
  return { ...session, workingDirectory: project.path }
}

export async function deleteReport(
  day: string
): Promise<{ deleted: boolean; sessionId: string | null }> {
  return core.deleteReport(day)
}
