/**
 * 把桌面 `sessionRecords` / `projectDao` 接进 `KnowledgeCore` 的目录桥（按需由 `sessionBundle.ts` / 条目出口引入）。
 */
import { projectDao } from '../../dao/projectDao'
import { sessionRecords } from '../sessionRecords'
import { setKnowledgeCoreCatalogBridge } from './coreInstance'

setKnowledgeCoreCatalogBridge({
  session: (id) => sessionRecords.pick(id, ['projectId', 'parentId', 'settings']),
  sessionProject: (id) => sessionRecords.pick(id, ['projectId', 'settings']),
  projectKnowledgeBases: (id) => projectDao.pick(id, ['settings'])?.settings?.knowledgeBases,
  projectById: (id) => {
    const p = projectDao.findById(id)
    return p
      ? { id: p.id, name: p.name, path: p.path, knowledgeBases: p.settings?.knowledgeBases }
      : undefined
  },
  activeProjects: () =>
    projectDao.findAllActive().map((p) => ({ id: p.id, name: p.name, path: p.path })),
  projectExists: (id) => !!projectDao.findById(id)
})
