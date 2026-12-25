/** 桌面 @ 引用知识库候选出口 —— 薄转发到共享 `KnowledgeCore`。 */
import './catalogBridge'
import { knowledgeCore } from './coreInstance'

export const listKnowledgeMentionEntries = knowledgeCore.listKnowledgeMentionEntries
