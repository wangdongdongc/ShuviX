/**
 * 桌面 `KnowledgeCore` 单例（共享业务逻辑 + 桌面薄端口适配）——
 * 不在模块顶层静态 import `sessionRecords` / `projectDao`（避免纯路径/扫描导入把 SQLite 拉进单测）：
 * 会话/项目目录元数据经可后装的 `bridge` 读取，由 `catalogBridge.ts` 注入（`sessionBundle.ts` 等加载时自动注入）。
 */
import * as nodeFs from 'node:fs'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import i18next from 'i18next'
import {
  createKnowledgeCore,
  type GitFsClient,
  type KnowledgePathsOptions
} from '@shuvix/agent-runtime'
import type { KnowledgeLibrarianBinding } from '@shuvix/chat-protocol/knowledge'
import {
  getBuiltinKnowledgeDir,
  getShuvixKnowledgeRootDir,
  getUserKnowledgeRootDir
} from '../../utils/paths'
import { t } from '../../i18n'
import { createLogger } from '../../logger'
import { appEventBus } from '../../utils/appEventBus'
import { botDisplayNameOf, botKeyOfSession } from './botBases'
import { rgFilesList } from '../../utils/toolUtils/ripgrep'
import { nodeCoreFsPort } from './nodeCoreFs'

const log = createLogger('Knowledge')

export interface CoreBridgeRow {
  projectId?: string | null
  parentId?: string | null
  settings?: {
    knowledgeBases?: string[]
    bot?: string
    workProject?: string
    knowledgeLibrarian?: KnowledgeLibrarianBinding
  }
}

export interface CoreCatalogBridge {
  session: (id: string) => CoreBridgeRow | undefined
  sessionProject: (id: string) => CoreBridgeRow | undefined
  projectKnowledgeBases: (projectId: string) => string[] | undefined
  projectById: (
    id: string
  ) => { id: string; name: string; path?: string; knowledgeBases?: string[] } | undefined
  activeProjects: () => Array<{ id: string; name: string; path?: string }>
  projectExists: (id: string) => boolean
}

const emptyBridge: CoreCatalogBridge = {
  session: () => undefined,
  sessionProject: () => undefined,
  projectKnowledgeBases: () => undefined,
  projectById: () => undefined,
  activeProjects: () => [],
  projectExists: () => false
}

let bridge: CoreCatalogBridge = emptyBridge

export function setKnowledgeCoreCatalogBridge(next: CoreCatalogBridge): void {
  bridge = next
}

const pathsOptions: KnowledgePathsOptions = {
  getUserRoot: () => getUserKnowledgeRootDir(),
  getShuvixRoot: () => getShuvixKnowledgeRootDir(),
  getBuiltinRoot: () => getBuiltinKnowledgeDir(),
  join: (...parts) => join(...parts),
  dirExists: (p) => existsSync(p),
  language: () => i18next.language,
  builtinDisplayName: () => i18next.t('knowledge.builtinBaseName')
}

export const knowledgeCore = createKnowledgeCore({
  paths: pathsOptions,
  fs: nodeCoreFsPort,
  listMarkdownFiles: async (dir) => {
    const r = await rgFilesList({ cwd: dir, glob: ['*.md'], hidden: false, limit: 20000 })
    return { files: r.files, truncated: r.truncated }
  },
  listSubdirectoriesSync: (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
    } catch {
      return []
    }
  },
  dirExistsSync: (p) => existsSync(p),
  gitEnvFor: (dir) => ({ fs: nodeFs as unknown as GitFsClient, dir }),
  publish: (event) => appEventBus.publish(event),
  catalog: {
    session: (id) => bridge.session(id),
    sessionProject: (id) => bridge.sessionProject(id),
    projectKnowledgeBases: (id) => bridge.projectKnowledgeBases(id),
    projectById: (id) => bridge.projectById(id),
    activeProjects: () => bridge.activeProjects(),
    botKeyOfSession: (id) => botKeyOfSession(id),
    botDisplayNameOf: (key) => botDisplayNameOf(key)
  },
  projectExists: (id) => bridge.projectExists(id),
  botExists: (key) => botDisplayNameOf(key) !== undefined,
  t: (key, vars) => t(key, vars),
  warn: (m) => log.warn(m),
  info: (m) => log.info(m)
})
