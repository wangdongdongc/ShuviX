/** 桌面知识库 git 提交出口 —— 薄转发到共享 `KnowledgeCore`。 */
import { knowledgeCore } from './coreInstance'
import type { KnowledgeChangeOp, KnowledgeCommitEvent } from '@shuvix/agent-runtime'

export type { KnowledgeChangeOp, KnowledgeCommitEvent }

export const ensureBundleRepo = knowledgeCore.ensureBundleRepo
export const queueKnowledgeCommit = knowledgeCore.queueKnowledgeCommit
export const flushKnowledgeCommits = knowledgeCore.flushKnowledgeCommits
