/** 桌面扫描出口 —— 薄转发到共享 `KnowledgeCore`（扫描、缓存与失效逻辑唯一一份）。 */
import { knowledgeCore } from './coreInstance'

export type { BundleScanResult as BundleScan } from '@shuvix/agent-runtime'

export const listProjectBundles = knowledgeCore.listProjectBundles
export const listBotBundles = knowledgeCore.listBotBundles
export const listUserLibraries = knowledgeCore.listUserLibraries
export const listBundleDirs = knowledgeCore.listBundleDirs
export const listBuiltinBundles = knowledgeCore.listBuiltinBundles
export const listAllBuiltinBundleIds = knowledgeCore.listAllBuiltinBundleIds
export const listBundles = knowledgeCore.listBundles
export const scanBundle = knowledgeCore.scanBundle
export const scanAllBundles = knowledgeCore.scanAllBundles
export const knownKnowledgePaths = knowledgeCore.knownKnowledgePaths
export const invalidateKnowledgeScan = knowledgeCore.invalidateKnowledgeScan
