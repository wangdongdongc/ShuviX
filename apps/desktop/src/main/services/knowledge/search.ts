/** 桌面检索出口 —— 薄转发到共享 `KnowledgeCore`。 */
import { knowledgeCore } from './coreInstance'

export const invalidateKnowledgeSearch = knowledgeCore.invalidateKnowledgeSearch
export const searchBundle = knowledgeCore.searchBundle
