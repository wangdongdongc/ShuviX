/** 桌面条目清单出口 —— 薄转发到共享 `KnowledgeCore`。 */
import './catalogBridge'
import { knowledgeCore } from './coreInstance'

export const listKnowledgeEntries = knowledgeCore.listKnowledgeEntries
