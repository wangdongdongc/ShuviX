import { Capacitor } from '@capacitor/core'
import {
  ProjectDao,
  ProjectService,
  KNOWN_PROJECT_FIELDS,
  type Project,
  type ProjectFieldMeta,
  type ProjectHostPorts,
  type ProjectRepository,
  type ProjectRepositoryUpdate,
  type ProjectUpdateFields
} from '@shuvix/app-storage'
import { openIosAppDatabase } from './iosAppDatabase'
import { readHostText, writeHostText } from './iosNativeFs'

const PREVIEW_PROJECTS_FILE = 'ios-projects.json'

/** Preview-only row store. The native path always uses the shared SQL ProjectDao. */
class JsonProjectRepository implements ProjectRepository {
  private async readRows(): Promise<Project[]> {
    const raw = await readHostText(PREVIEW_PROJECTS_FILE)
    if (!raw) return []
    try {
      const rows = JSON.parse(raw) as Project[]
      return Array.isArray(rows) ? rows : []
    } catch (error) {
      throw new Error('Invalid preview project storage', { cause: error })
    }
  }

  private async writeRows(rows: Project[]): Promise<void> {
    await writeHostText(PREVIEW_PROJECTS_FILE, JSON.stringify(rows, null, 2))
  }

  async findAll(): Promise<Project[]> {
    return (await this.readRows()).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async findById(id: string): Promise<Project | undefined> {
    return (await this.readRows()).find((project) => project.id === id)
  }

  async findByPath(path: string): Promise<Project | undefined> {
    return (await this.readRows()).find((project) => project.path === path)
  }

  async insert(project: Project): Promise<void> {
    const rows = await this.readRows()
    rows.unshift(project)
    await this.writeRows(rows)
  }

  async update(id: string, fields: ProjectUpdateFields, updatedAt: number): Promise<void> {
    const rows = await this.readRows()
    const target = rows.find((project) => project.id === id)
    if (!target) return
    Object.assign(target, fields, { updatedAt })
    await this.writeRows(rows)
  }

  async updateMany(updates: readonly ProjectRepositoryUpdate[]): Promise<void> {
    if (updates.length === 0) return
    const rows = await this.readRows()
    for (const update of updates) {
      const target = rows.find((project) => project.id === update.id)
      if (!target) throw new Error(`Project not found: ${update.id}`)
      Object.assign(target, update.fields, { updatedAt: update.updatedAt })
    }
    await this.writeRows(rows)
  }

  async deleteById(id: string): Promise<void> {
    await this.writeRows((await this.readRows()).filter((project) => project.id !== id))
  }
}

export async function createIosProjectService(ports: ProjectHostPorts): Promise<ProjectService> {
  const repository = Capacitor.isNativePlatform()
    ? new ProjectDao(await openIosAppDatabase())
    : new JsonProjectRepository()
  const service = new ProjectService(repository, ports)
  await service.init()
  return service
}

export function iosProjectKnownFields(): Record<string, ProjectFieldMeta> {
  return Object.fromEntries(
    Object.entries(KNOWN_PROJECT_FIELDS).filter(([key]) => key === 'systemPrompt')
  )
}
