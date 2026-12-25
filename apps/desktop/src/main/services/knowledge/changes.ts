/** 桌面变更管线出口 —— 薄转发到共享 `KnowledgeCore`。 */
import { knowledgeCore } from './coreInstance'
import type { KnowledgeChange } from '@shuvix/agent-runtime'

export type { KnowledgeChange }

export const recordKnowledgeChange = knowledgeCore.recordKnowledgeChange
export const recordFolderDescriptions = knowledgeCore.recordFolderDescriptions
export const notifyKnowledgeFileChanged = (
  absPath: string,
  meta: { kind: 'write' | 'edit' | 'delete'; actor?: string; isDirectory?: boolean }
): void => knowledgeCore.notifyKnowledgeFileChanged(absPath, meta)
export const flushKnowledgeChanges = knowledgeCore.flushKnowledgeChanges
export const refreshBuiltinKnowledge = knowledgeCore.refreshBuiltinKnowledge
