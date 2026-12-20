import type { Project, ProjectSettings } from '@shuvix/app-storage'
import type { AppEvent } from '@shuvix/chat-protocol/appEvents'

export const STATE_FILE = 'ios-state.json'
export const PROJECTS_FILE = 'ios-projects.json'
export const SESSIONS_FILE = 'ios-sessions.json'
export const IOS_SANDBOX_ENV_ID = 'ios-alpine'

export function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: 'P1',
    path: '/work/p1',
    systemPrompt: '',
    settings: {},
    archivedAt: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides
  }
}

export function makeSettings(overrides: ProjectSettings = {}): ProjectSettings {
  return { ...overrides }
}

export function makeSession(
  id: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const { settings, ...rest } = overrides
  const now = 1000
  return {
    id,
    title: id,
    projectId: null,
    parentId: null,
    storageKind: 'durable-sqlite-1',
    settings: {
      enabledTools: [],
      runtimeEnvId: IOS_SANDBOX_ENV_ID,
      ...((settings as Record<string, unknown> | undefined) ?? {})
    },
    createdAt: now,
    updatedAt: now,
    lastActiveAt: now,
    ...rest
  }
}

export function makeAclEntry(
  sessionId: string,
  index: number,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: `acl-${index}`,
    sessionId,
    kind: 'path',
    target: `/granted/${sessionId}`,
    access: 'read',
    source: 'user',
    sourceKey: '',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides
  }
}

export function makeState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providers: [],
    models: [],
    oauthRecords: {},
    sessions: [],
    unreadSessionIds: [],
    aclEntries: [],
    ...overrides
  }
}

export function writeStateFile(files: Map<string, string>, state: Record<string, unknown>): void {
  const { sessions, ...rest } = state
  files.set(STATE_FILE, JSON.stringify(rest))
  if (Array.isArray(sessions)) {
    files.set(SESSIONS_FILE, JSON.stringify(sessions, null, 2))
  }
}

export function readSessionsFile(files: Map<string, string>): Array<Record<string, unknown>> {
  const raw = files.get(SESSIONS_FILE)
  if (raw === undefined) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : []
  } catch {
    return []
  }
}

export function writeSessionsFile(
  files: Map<string, string>,
  sessions: Array<Record<string, unknown>>
): void {
  files.set(SESSIONS_FILE, JSON.stringify(sessions, null, 2))
}

export function sessionsStateSession(
  files: Map<string, string>,
  id: string
): Record<string, unknown> | undefined {
  return readSessionsFile(files).find((session) => session.id === id)
}

export function readStateFile(files: Map<string, string>): Record<string, unknown> {
  const raw = files.get(STATE_FILE)
  if (raw === undefined) throw new Error(`Missing ${STATE_FILE}`)
  const parsed = JSON.parse(raw) as Record<string, unknown>
  // Test-only projection: session rows now live in the independent preview repository file.
  if (files.has(SESSIONS_FILE)) parsed.sessions = readSessionsFile(files)
  return parsed
}

export function writeProjectsFile(files: Map<string, string>, projects: Project[]): void {
  files.set(PROJECTS_FILE, JSON.stringify(projects, null, 2))
}

export function readProjectsFile(files: Map<string, string>): Project[] {
  const raw = files.get(PROJECTS_FILE)
  if (raw === undefined) throw new Error(`Missing ${PROJECTS_FILE}`)
  return JSON.parse(raw) as Project[]
}

export async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

export async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false
  void promise.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )
  await flushMicrotasks()
  return settled
}

export function subscribeProjectChanges(
  api: ShuviXAPI,
  onEvent?: (event: AppEvent) => void
): { events: AppEvent[]; off: () => void } {
  const events: AppEvent[] = []
  const off = api.events.subscribe((event) => {
    if (event.type !== 'project.changed') return
    events.push(event)
    onEvent?.(event)
  })
  return { events, off }
}

export async function captureProjectSnapshot(
  api: ShuviXAPI,
  id: string
): Promise<{ byId: Project | null; list: Project[] }> {
  const byIdPromise = api.project.getById(id)
  const listPromise = api.project.list()
  const [byId, list] = await Promise.all([byIdPromise, listPromise])
  return { byId, list }
}

export interface StateSessionRow {
  id: string
  projectId?: string | null
  title?: string
  settings?: { workingDirectory?: string; notebookPath?: string; [key: string]: unknown }
  [key: string]: unknown
}

export function parseStateText(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return undefined
  }
}

export function sessionsStateSessionProjectId(
  files: Map<string, string>,
  id: string
): string | null | undefined {
  return sessionsStateSession(files, id)?.projectId as string | null | undefined
}

export function sessionsStateSessionWorkingDirectory(
  files: Map<string, string>,
  id: string
): string | undefined {
  const settings = sessionsStateSession(files, id)?.settings as
    | { workingDirectory?: string }
    | undefined
  return settings?.workingDirectory
}

export function sessionsStateSessionProjectIdCount(
  files: Map<string, string>,
  projectId: string
): number {
  return readSessionsFile(files).filter((session) => session.projectId === projectId).length
}

export function stateSessions(text: string | undefined): StateSessionRow[] {
  const state = parseStateText(text)
  return Array.isArray(state?.sessions) ? (state.sessions as StateSessionRow[]) : []
}

export function stateSession(text: string | undefined, id: string): StateSessionRow | undefined {
  return stateSessions(text).find((session) => session.id === id)
}

export function stateSessionProjectId(
  text: string | undefined,
  id: string
): string | null | undefined {
  return stateSession(text, id)?.projectId
}

export function stateSessionWorkingDirectory(
  text: string | undefined,
  id: string
): string | undefined {
  return stateSession(text, id)?.settings?.workingDirectory
}

export function stateSessionProjectIdCount(text: string | undefined, projectId: string): number {
  return stateSessions(text).filter((session) => session.projectId === projectId).length
}

export function projectPathInFile(
  files: Map<string, string>,
  projectId: string
): string | undefined {
  const raw = files.get(PROJECTS_FILE)
  if (!raw) return undefined
  try {
    const rows = JSON.parse(raw) as Array<{ id: string; path?: string }>
    return rows.find((row) => row.id === projectId)?.path
  } catch {
    return undefined
  }
}

export function unsupportedProjectParams(): Array<{
  label: string
  params: Record<string, unknown>
  error: string
}> {
  const extensionsError = 'Project extensions are not supported by the iOS runtime yet'
  return [
    {
      label: 'knowledgeBases',
      params: { knowledgeBases: ['kb'] },
      error: 'Project knowledge bases are not supported by the iOS runtime yet'
    },
    {
      label: 'tool.envVars',
      params: { tool: { envVars: [{ key: 'K', value: 'v', sensitive: false }] } },
      error: 'Advanced project tool settings are not supported by the iOS runtime yet'
    },
    {
      label: 'defaultAgent:coding',
      params: { defaultAgent: 'coding' },
      error: 'Unsupported iOS project agent: coding'
    },
    {
      label: 'enabledTools:bash',
      params: { enabledTools: ['bash'] },
      error: extensionsError
    },
    {
      label: 'enabledTools:read',
      params: { enabledTools: ['read'] },
      error: extensionsError
    },
    {
      label: 'enabledTools:browser',
      params: { enabledTools: ['browser'] },
      error: extensionsError
    },
    {
      label: 'enabledTools:mcp:github',
      params: { enabledTools: ['mcp:github'] },
      error: extensionsError
    },
    {
      label: 'enabledTools:-mcp:github',
      params: { enabledTools: ['-mcp:github'] },
      error: extensionsError
    }
  ]
}

/** Public create/update must reject `settings` outright (trusted seeding only via ensureProject). */
export function publicSettingsParams(): Array<{ label: string; params: Record<string, unknown> }> {
  return [
    { label: 'settings:{}', params: { settings: {} } },
    { label: 'settings:knowledgeBases', params: { settings: { knowledgeBases: ['kb'] } } },
    { label: 'settings:enabledTools', params: { settings: { enabledTools: ['bash'] } } },
    { label: 'settings:defaultAgent', params: { settings: { defaultAgent: 'work' } } },
    { label: 'settings:tool', params: { settings: { tool: { envVars: [] } } } }
  ]
}
