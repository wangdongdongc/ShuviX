import type { SqliteDatabase } from '@earendil-works/chord/sqlite'
import {
  ProjectHasMembersError,
  type Project,
  type ProjectRepository,
  type ProjectRepositoryUpdate,
  type ProjectSettings,
  type ProjectUpdateFields
} from './projectTypes'

interface ProjectRow extends Omit<Project, 'settings'> {
  settings: string
}

function safeParseSettings(json: string | undefined | null): ProjectSettings {
  try {
    return JSON.parse(json || '{}') as ProjectSettings
  } catch {
    return {}
  }
}

/** Legacy JSON-envelope prompts are retired and read as empty, matching the desktop DAO. */
function decodeProjectPrompt(raw: string | undefined | null): string {
  const text = (raw ?? '').trim()
  if (!text.startsWith('{')) return raw ?? ''
  try {
    const parsed = JSON.parse(text) as { sections?: unknown } | null
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.sections)) return ''
  } catch {
    // Not an envelope: preserve the original plain-text prompt.
  }
  return raw ?? ''
}

function parseRow(row: ProjectRow): Project {
  const { settings, systemPrompt, ...rest } = row
  return {
    ...rest,
    settings: safeParseSettings(settings),
    systemPrompt: decodeProjectPrompt(systemPrompt)
  }
}

const COLUMNS = 'id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt'

function buildUpdate(
  fields: ProjectUpdateFields,
  updatedAt: number,
  id: string
): { sql: string; values: Array<string | number> } | undefined {
  const sets: string[] = []
  const values: Array<string | number> = []
  if (fields.name !== undefined) {
    sets.push('name = ?')
    values.push(fields.name)
  }
  if (fields.path !== undefined) {
    sets.push('path = ?')
    values.push(fields.path)
  }
  if (fields.systemPrompt !== undefined) {
    sets.push('systemPrompt = ?')
    values.push(fields.systemPrompt)
  }
  if (fields.settings !== undefined) {
    sets.push('settings = ?')
    values.push(JSON.stringify(fields.settings))
  }
  if (fields.archivedAt !== undefined) {
    sets.push('archivedAt = ?')
    values.push(fields.archivedAt)
  }
  if (sets.length === 0) return undefined
  sets.push('updatedAt = ?')
  values.push(updatedAt, id)
  return { sql: `UPDATE projects SET ${sets.join(', ')} WHERE id = ?`, values }
}

/** The only SQL and row mapping for the projects table, shared by desktop and native iOS. */
export class ProjectDao implements ProjectRepository {
  constructor(private readonly db: SqliteDatabase) {}

  async findAll(): Promise<Project[]> {
    const rows = await this.db.all<ProjectRow>(
      `SELECT ${COLUMNS} FROM projects ORDER BY updatedAt DESC`
    )
    return rows.map(parseRow)
  }

  async findById(id: string): Promise<Project | undefined> {
    const row = await this.db.get<ProjectRow>(`SELECT ${COLUMNS} FROM projects WHERE id = ?`, id)
    return row ? parseRow(row) : undefined
  }

  async findByPath(path: string): Promise<Project | undefined> {
    const row = await this.db.get<ProjectRow>(
      `SELECT ${COLUMNS} FROM projects WHERE path = ?`,
      path
    )
    return row ? parseRow(row) : undefined
  }

  async insert(project: Project): Promise<void> {
    await this.db.run(
      'INSERT INTO projects (id, name, path, systemPrompt, settings, archivedAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      project.id,
      project.name,
      project.path,
      project.systemPrompt,
      JSON.stringify(project.settings),
      project.archivedAt,
      project.createdAt,
      project.updatedAt
    )
  }

  async update(id: string, fields: ProjectUpdateFields, updatedAt: number): Promise<void> {
    const update = buildUpdate(fields, updatedAt, id)
    if (!update) return
    await this.db.run(update.sql, ...update.values)
  }

  async updateMany(updates: readonly ProjectRepositoryUpdate[]): Promise<void> {
    if (updates.length === 0) return
    await this.db.transaction(async (transaction) => {
      for (const { id, fields, updatedAt } of updates) {
        const update = buildUpdate(fields, updatedAt, id)
        if (update) await transaction.run(update.sql, ...update.values)
      }
    })
  }

  /**
   * Delete only the project row. Sessions are owned by the host lifecycle; if any session still
   * references this project the deletion is refused atomically so the caller can retry cleanup.
   */
  async deleteById(id: string): Promise<void> {
    await this.db.transaction(async (transaction) => {
      const member = await transaction.get<{ present: number }>(
        'SELECT 1 AS present FROM sessions WHERE projectId = ? LIMIT 1',
        id
      )
      if (member) throw new ProjectHasMembersError(id)
      await transaction.run('DELETE FROM projects WHERE id = ?', id)
    })
  }
}
