import { v7 as uuidv7 } from 'uuid'
import { basename, resolve } from 'path'
import {
  ProjectDao,
  ProjectService as SharedProjectService,
  type Project,
  type ProjectHostPorts,
  type ProjectRepository,
  type ProjectRepositoryUpdate,
  type ProjectSessionDeleteScope
} from '@shuvix/app-storage'
import { workProjectOf } from '@shuvix/chat-protocol/botSession'
import type { ProjectAgentOption } from '@shuvix/chat-protocol/chatApi'
import { sessionRecords } from './sessionRecords'
import { installProjectDaoFacade } from '../dao/projectDao'
import { agentService } from './agentService'
import { isFixedBuiltinMcpToolEntry } from './builtinMcp/names'
import { appEventBus } from '../utils/appEventBus'
import { expandPath } from '../utils/toolUtils/pathUtils'

export { KNOWN_PROJECT_FIELDS, getProjectFieldDescriptions } from '@shuvix/app-storage'

function validateDefaultAgent(value: string | null): void {
  if (value === null) return
  const profile = typeof value === 'string' ? agentService.getProfile(value) : undefined
  if (!profile || !agentService.isSessionProfile(profile)) {
    throw new Error('This agent profile cannot be used as a project default')
  }
}

/**
 * Resolve the shared SQLite repository lazily so importing the desktop service graph in tests
 * (or before bootstrap) never opens the central database or touches settings readiness.
 */
class LazyProjectDao implements ProjectRepository {
  private dao: Promise<ProjectDao> | undefined

  private getDao(): Promise<ProjectDao> {
    this.dao ??= import('../dao/database').then(
      ({ databaseManager }) => new ProjectDao(databaseManager.getSharedBusinessExecutor())
    )
    return this.dao
  }

  async findAll(): Promise<Project[]> {
    return await (await this.getDao()).findAll()
  }

  async findById(id: string): Promise<Project | undefined> {
    return await (await this.getDao()).findById(id)
  }

  async findByPath(path: string): Promise<Project | undefined> {
    return await (await this.getDao()).findByPath(path)
  }

  async insert(project: Parameters<ProjectRepository['insert']>[0]): Promise<void> {
    await (await this.getDao()).insert(project)
  }

  async update(
    id: string,
    fields: Parameters<ProjectRepository['update']>[1],
    updatedAt: number
  ): Promise<void> {
    await (await this.getDao()).update(id, fields, updatedAt)
  }

  async updateMany(updates: readonly ProjectRepositoryUpdate[]): Promise<void> {
    await (await this.getDao()).updateMany(updates)
  }

  async deleteById(id: string): Promise<void> {
    await (await this.getDao()).deleteById(id)
  }
}

const ports: ProjectHostPorts = {
  id: uuidv7,
  now: Date.now,
  normalizePath: (path) => resolve(expandPath(path)),
  defaultNameFromPath: (path) => basename(path) || path,
  validateDefaultAgent,
  normalizeEnabledTools: (tools) => tools.filter((name) => !isFixedBuiltinMcpToolEntry(name)),
  sessions: {
    listMembers: async (projectId) =>
      sessionRecords.findByProjectId(projectId).map((session) => ({
        id: session.id,
        parentId: session.parentId
      })),
    deleteSession: async () => {
      throw new Error('Project session deletion is not installed')
    }
  },
  updateBotWorkingDirectory: (projectId, path) => {
    const ids = sessionRecords
      .findAll()
      .filter(
        (session) =>
          workProjectOf(session.settings) === projectId &&
          session.settings.workingDirectory !== path
      )
      .map((session) => session.id)
    if (ids.length === 0) return false
    // All persistent bot snapshots live in the same legacy SQLite connection: commit them in one
    // short synchronous transaction before touching memory, so a failure leaves no partial rows.
    sessionRecords.updateSettingsMany(ids, { workingDirectory: path })
    return true
  },
  publish: () => appEventBus.publish({ type: 'project.changed' })
}

export class DesktopProjectService extends SharedProjectService {
  agentOptions(): ProjectAgentOption[] {
    return agentService
      .listAll()
      .filter((profile) => agentService.isSessionProfile(profile))
      .map((profile) => ({ name: profile.name, label: profile.displayName || profile.name }))
  }
}

export const projectService = new DesktopProjectService(new LazyProjectDao(), ports)

/** Registered by the desktop composition root so the DAO remains a leaf and sessionService stays acyclic. */
export function installProjectSessionDeletion(
  deleteSession: (sessionId: string, scope: ProjectSessionDeleteScope) => Promise<void>
): void {
  ports.sessions!.deleteSession = deleteSession
}

/** Project snapshots are available only after schema, seed, settings and project rows are ready. */
export async function desktopProjectsReady(): Promise<DesktopProjectService> {
  const { desktopSettingsReady } = await import('../dao/settingsDao')
  await desktopSettingsReady
  await projectService.init()
  installProjectDaoFacade({
    findAll: () => projectService.findAll(),
    findAllActive: () => projectService.findAllActive(),
    findAllArchived: () => projectService.findAllArchived(),
    findById: (id) => projectService.getById(id),
    findByPath: (path) => projectService.getByPath(path),
    pick: (id, fields) => projectService.pick(id, fields)
  })
  return projectService
}
