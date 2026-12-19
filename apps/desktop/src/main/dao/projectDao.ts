import type { Project } from './types'

export interface ReadOnlyProjectDao {
  findAll(): Project[]
  findAllActive(): Project[]
  findAllArchived(): Project[]
  findById(id: string): Project | undefined
  findByPath(path: string): Project | undefined
  pick<K extends keyof Project>(id: string, fields: K[]): Pick<Project, K> | undefined
}

let implementation: ReadOnlyProjectDao | undefined

/** Install the shared service's read side without creating a dao → service dependency cycle. */
export function installProjectDaoFacade(next: ReadOnlyProjectDao): void {
  implementation = next
}

function current(): ReadOnlyProjectDao {
  if (!implementation) throw new Error('Project service is not ready')
  return implementation
}

/** Read-only compatibility facade for legacy synchronous consumers. */
export const projectDao: ReadOnlyProjectDao = {
  findAll: () => current().findAll(),
  findAllActive: () => current().findAllActive(),
  findAllArchived: () => current().findAllArchived(),
  findById: (id) => current().findById(id),
  findByPath: (path) => current().findByPath(path),
  pick: (id, fields) => current().pick(id, fields)
}
