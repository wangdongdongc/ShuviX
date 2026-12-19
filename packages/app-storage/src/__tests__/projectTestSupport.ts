import { expect, it, vi, type Mock } from 'vitest'
import { ProjectService } from '../projectService'
import type {
  Project,
  ProjectHostPorts,
  ProjectRepository,
  ProjectSessionRef,
  ProjectSettings,
  ProjectUpdateParams
} from '../projectTypes'

export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

export function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void
  let rejectPromise!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

export function cloneProject(project: Project): Project {
  return {
    ...project,
    settings: JSON.parse(JSON.stringify(project.settings)) as ProjectSettings
  }
}

export function makeProject(overrides: Partial<Project> & Pick<Project, 'id'>): Project {
  const { settings, id, ...rest } = overrides
  return {
    id,
    name: id,
    path: `/work/${id}`,
    systemPrompt: '',
    archivedAt: 0,
    createdAt: 1,
    updatedAt: 1,
    ...rest,
    settings: cloneSettings(settings ?? {})
  }
}

function cloneSettings(settings: ProjectSettings): ProjectSettings {
  return JSON.parse(JSON.stringify(settings)) as ProjectSettings
}

export class MemoryProjectRepository implements ProjectRepository {
  readonly rows = new Map<string, Project>()

  constructor(initial: Project[] = []) {
    for (const project of initial) this.rows.set(project.id, cloneProject(project))
  }

  findAll = vi.fn(async (): Promise<Project[]> => [...this.rows.values()].map(cloneProject))

  findById = vi.fn(async (id: string): Promise<Project | undefined> => {
    const project = this.rows.get(id)
    return project ? cloneProject(project) : undefined
  })

  findByPath = vi.fn(async (path: string): Promise<Project | undefined> => {
    const project = [...this.rows.values()].find((candidate) => candidate.path === path)
    return project ? cloneProject(project) : undefined
  })

  insert = vi.fn(async (project: Project): Promise<void> => {
    if (this.rows.has(project.id)) throw new Error(`Duplicate project: ${project.id}`)
    this.rows.set(project.id, cloneProject(project))
  })

  update = vi.fn(
    async (
      id: string,
      fields: Partial<Pick<Project, 'name' | 'path' | 'systemPrompt' | 'settings' | 'archivedAt'>>,
      updatedAt: number
    ): Promise<void> => {
      const project = this.rows.get(id)
      if (!project) return
      this.rows.set(id, cloneProject({ ...project, ...fields, updatedAt }))
    }
  )

  deleteById = vi.fn(async (id: string): Promise<void> => {
    this.rows.delete(id)
  })
}

export interface MockProjectPorts extends ProjectHostPorts {
  id: Mock<() => string>
  now: Mock<() => number>
  normalizePath: Mock<(path: string) => string>
  defaultNameFromPath: Mock<(path: string) => string>
  validateDefaultAgent: Mock<(value: string | null) => void>
  validateFields: Mock<(params: ProjectUpdateParams) => void | Promise<void>>
  normalizeEnabledTools: Mock<(tools: string[]) => string[]>
  sessions: {
    listMembers: Mock<(projectId: string) => Promise<ProjectSessionRef[]>>
    deleteSession: Mock<(sessionId: string, scope: { projectId: string }) => Promise<void>>
  }
  updateBotWorkingDirectory: Mock<
    (projectId: string, path: string) => boolean | void | Promise<boolean | void>
  >
  publish: Mock<() => void>
}

export function makeProjectPorts(): MockProjectPorts {
  let nextId = 0
  let clock = 1_000
  return {
    id: vi.fn(() => `project-${++nextId}`),
    now: vi.fn(() => ++clock),
    normalizePath: vi.fn((path: string) => path.trim()),
    defaultNameFromPath: vi.fn((path: string) => path.split('/').filter(Boolean).at(-1) || path),
    validateDefaultAgent: vi.fn(),
    validateFields: vi.fn<(params: ProjectUpdateParams) => void | Promise<void>>(),
    normalizeEnabledTools: vi.fn((tools: string[]) => [...tools]),
    sessions: {
      listMembers: vi.fn(async (): Promise<ProjectSessionRef[]> => []),
      deleteSession: vi.fn(async (_sessionId: string, _scope: { projectId: string }) => undefined)
    },
    updateBotWorkingDirectory: vi.fn(() => false),
    publish: vi.fn()
  }
}

export interface MemoryProjectContext extends ProjectRepositoryContractContext {
  repository: MemoryProjectRepository
  ports: MockProjectPorts
}

export function makeMemoryContext(initial: Project[] = []): MemoryProjectContext {
  const repository = new MemoryProjectRepository(initial)
  const ports = makeProjectPorts()
  const service = new ProjectService(repository, ports)
  return {
    repository,
    ports,
    service,
    publish: ports.publish,
    now: ports.now,
    restart: async () => {
      const restarted = new ProjectService(repository, ports)
      await restarted.init()
      return restarted
    }
  }
}

export interface ProjectRepositoryContractContext {
  service: ProjectService
  restart(): Promise<ProjectService>
  publish: Mock<() => void>
  now: Mock<() => number>
}

/** 同一组业务期望同时跑内存、native SQL 与 preview JSON，禁止后端各自复制一套断言。 */
export function registerProjectRepositoryContract(
  getContext: () => ProjectRepositoryContractContext | Promise<ProjectRepositoryContractContext>
): void {
  it('PC-1 create→update→archive→restore→重启→delete 共享同一快照与事件契约', async () => {
    const context = await getContext()
    let service = context.service

    const created = await service.create({
      name: '  共享项目  ',
      path: '  /work/shared  ',
      systemPrompt: '第一行\n第二行 😀',
      defaultAgent: 'coding',
      enabledTools: ['mcp:alpha'],
      knowledgeBases: ['project', '个人库'],
      tool: { envVars: [{ key: 'LOCALE', value: '中文', sensitive: false }] }
    })
    expect(created).toMatchObject({
      name: '  共享项目  ',
      path: '/work/shared',
      systemPrompt: '第一行\n第二行 😀',
      settings: {
        defaultAgent: 'coding',
        enabledTools: ['mcp:alpha'],
        knowledgeBases: ['project', '个人库'],
        tool: { envVars: [{ key: 'LOCALE', value: '中文', sensitive: false }] }
      },
      archivedAt: 0
    })
    expect(service.getById(created.id)).toEqual(created)
    expect(context.publish).toHaveBeenCalledTimes(1)

    const updated = await service.update(created.id, {
      systemPrompt: '更新后\nprompt',
      knowledgeBases: []
    })
    expect(updated).toMatchObject({ success: true, changed: true })
    expect(updated.project).toMatchObject({
      systemPrompt: '更新后\nprompt',
      settings: {
        defaultAgent: 'coding',
        enabledTools: ['mcp:alpha'],
        knowledgeBases: []
      }
    })
    expect(context.publish).toHaveBeenCalledTimes(2)

    const archived = await service.update(created.id, { archived: true })
    expect(archived.project?.archivedAt).toBeGreaterThan(0)
    expect(service.list().map((project) => project.id)).not.toContain(created.id)
    expect(service.listArchived().map((project) => project.id)).toContain(created.id)
    expect(context.publish).toHaveBeenCalledTimes(3)

    const archivedAgain = await service.update(created.id, { archived: true })
    expect(archivedAgain).toMatchObject({ success: true, changed: false })
    expect(archivedAgain.project).toEqual(archived.project)
    expect(context.publish).toHaveBeenCalledTimes(3)

    const restored = await service.update(created.id, { archived: false })
    expect(restored.project).toMatchObject({ archivedAt: 0 })
    expect(service.list().map((project) => project.id)).toContain(created.id)
    expect(context.publish).toHaveBeenCalledTimes(4)

    service = await context.restart()
    expect(service.getById(created.id)).toEqual(restored.project)

    await service.delete(created.id)
    expect(service.getById(created.id)).toBeUndefined()
    expect(service.list().map((project) => project.id)).not.toContain(created.id)
    expect(context.publish).toHaveBeenCalledTimes(5)
  })
}
