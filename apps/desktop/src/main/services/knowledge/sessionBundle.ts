/** 桌面会话 → 知识库解析出口 —— 薄转发到共享 `KnowledgeCore`（解析与启用链逻辑唯一一份）。 */
import './catalogBridge'
import { knowledgeCore } from './coreInstance'
import type { SessionBundleTarget, KnowledgeBaseOption } from '@shuvix/agent-runtime'

export type { SessionBundleTarget, KnowledgeBaseOption }

export const sessionBundle = knowledgeCore.sessionBundle
export const resolveBase = knowledgeCore.resolveBase
export const projectBaseNamed = knowledgeCore.projectBaseNamed
export const selectedBaseNames = knowledgeCore.selectedBaseNames
export const enabledTargets = knowledgeCore.enabledTargets
export const enabledBaseGuide = knowledgeCore.enabledBaseGuide
export const enabledBaseChoices = knowledgeCore.enabledBaseChoices
export const listBases = knowledgeCore.listBases
export const builtinManualDir = knowledgeCore.builtinManualDir
export const knowledgeBaseOptions = knowledgeCore.knowledgeBaseOptions
