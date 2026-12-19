export interface ProjectEnvVar {
  key: string
  value: string
  sensitive: boolean
}

export interface ToolSettings {
  envVars?: ProjectEnvVar[]
}

export interface ProjectSettings {
  defaultAgent?: string
  enabledTools?: string[]
  knowledgeBases?: string[]
  tool?: ToolSettings
}

export interface Project {
  id: string
  name: string
  path: string
  systemPrompt: string
  settings: ProjectSettings
  archivedAt: number
  createdAt: number
  updatedAt: number
}

export interface ProjectCreateParams {
  defaultAgent?: string | null
  name?: string
  path: string
  systemPrompt?: string
  enabledTools?: string[]
  knowledgeBases?: string[]
  tool?: ToolSettings
  archived?: boolean
}

export interface ProjectUpdateParams {
  defaultAgent?: string | null
  name?: string
  path?: string
  systemPrompt?: string
  enabledTools?: string[]
  knowledgeBases?: string[]
  tool?: ToolSettings
  archived?: boolean
}

export interface ProjectDeleteParams {
  id: string
}

/** Trusted internal seed for host carrier projects; never accepted from public create/update requests. */
export interface InternalProjectCreateParams extends ProjectCreateParams {
  settings?: ProjectSettings
}

export interface EnsureProjectParams extends InternalProjectCreateParams {
  id: string
  createdAt?: number
}

export class ProjectHasMembersError extends Error {
  constructor(readonly projectId: string) {
    super(`Project still has member sessions: ${projectId}`)
    this.name = 'ProjectHasMembersError'
  }
}

export class ProjectMembershipBlockedError extends Error {
  constructor(readonly projectId: string) {
    super(`Project is being deleted or no longer exists: ${projectId}`)
    this.name = 'ProjectMembershipBlockedError'
  }
}

export class ProjectUpdateCommitError extends Error {
  constructor(
    readonly projectId: string,
    readonly committedPath: string,
    cause: unknown
  ) {
    super(
      `Project path was committed to ${committedPath}, but host working-directory sync failed; the committed state is preserved for recovery`,
      { cause }
    )
    this.name = 'ProjectUpdateCommitError'
  }
}

export type ProjectUpdateFields = Partial<
  Pick<Project, 'name' | 'path' | 'systemPrompt' | 'settings' | 'archivedAt'>
>

export interface ProjectRepositoryUpdate {
  id: string
  fields: ProjectUpdateFields
  updatedAt: number
}

export interface ProjectFieldMeta {
  labelKey: string
  desc: string
}

export const KNOWN_PROJECT_FIELDS: Record<string, ProjectFieldMeta> = {
  name: { labelKey: 'projectForm.name', desc: 'Project display name' },
  systemPrompt: {
    labelKey: 'projectForm.systemPrompt',
    desc: 'Project-level system prompt as plain text (injected into sessions of this project)'
  },
  enabledTools: {
    labelKey: 'projectForm.wizardStepExtensions',
    desc: 'List of enabled third-party MCP servers or widgets, inherited by sessions created in this project afterwards — entries must be prefixed with mcp:; prefix one with - (e.g. -mcp:github) to untick a server the agent profile declares. Built-in capability servers (browser, ssh, database, chrome) and skills are not configured here (string[])'
  },
  knowledgeBases: {
    labelKey: 'projectForm.knowledgeBases',
    desc: 'Which knowledge bases sessions of this project use by default — names of the user\'s own bases, or "project" for this project\'s own base (string[])'
  }
}

export function getProjectFieldDescriptions(): string {
  return Object.entries(KNOWN_PROJECT_FIELDS)
    .map(([field, entry]) => `${field} (${entry.desc})`)
    .join(', ')
}

export interface ProjectRepository {
  findAll(): Promise<Project[]>
  findById(id: string): Promise<Project | undefined>
  findByPath(path: string): Promise<Project | undefined>
  insert(project: Project): Promise<void>
  update(id: string, fields: ProjectUpdateFields, updatedAt: number): Promise<void>
  /** Optional atomic batch update; when present, all updates commit or none do. */
  updateMany?(updates: readonly ProjectRepositoryUpdate[]): Promise<void>
  /** Delete the project row only; must refuse while member sessions still reference it. */
  deleteById(id: string): Promise<void>
}

export interface ProjectSessionRef {
  id: string
  parentId: string | null
}

export interface ProjectSessionDeleteScope {
  projectId: string
}

export interface ProjectLifecyclePort {
  listMembers(projectId: string): Promise<ProjectSessionRef[]>
  /** Host lifecycle cleanup; with a project scope only current members of that project may be deleted/cascaded. */
  deleteSession(sessionId: string, scope: ProjectSessionDeleteScope): Promise<void>
}

export interface ProjectHostPorts {
  id(): string
  now(): number
  normalizePath(path: string): string
  defaultNameFromPath(path: string): string
  validateDefaultAgent?(value: string | null): void | Promise<void>
  validateFields?(params: ProjectUpdateParams | InternalProjectCreateParams): void | Promise<void>
  normalizeEnabledTools?(tools: string[]): string[]
  knownFields?(): Record<string, ProjectFieldMeta>
  sessions: ProjectLifecyclePort
  /**
   * Sync host work-project session snapshots to a path and return whether anything changed.
   * On failure the host must restore each touched session to its exact pre-call value (including
   * absence of the key) before rejecting.
   */
  updateBotWorkingDirectory?(
    projectId: string,
    path: string
  ): void | boolean | Promise<void | boolean>
  publish(): void
}

export interface ProjectUpdateResult {
  success: boolean
  changed: boolean
  project?: Project
}
