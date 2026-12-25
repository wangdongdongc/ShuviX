/**
 * 桌面知识库路径导出 —— 全部委托共享 `KnowledgeCore` 的 `paths`（roots 参数化唯一实现）与共享纯函数。
 */
import {
  botBundleId,
  builtinBundleId,
  isBotBundle,
  isBuiltinBundle,
  isUserBundle,
  isValidLibraryName,
  projectBundleId,
  userBundleId,
  PROJECTS_CONTAINER,
  USER_CONTAINER,
  BOTS_CONTAINER,
  BUILTIN_CONTAINER
} from '@shuvix/agent-runtime'
import { knowledgeCore } from './coreInstance'

export {
  botBundleId,
  builtinBundleId,
  isBotBundle,
  isBuiltinBundle,
  isUserBundle,
  isValidLibraryName,
  projectBundleId,
  userBundleId,
  PROJECTS_CONTAINER,
  USER_CONTAINER,
  BOTS_CONTAINER,
  BUILTIN_CONTAINER
}

const { paths } = knowledgeCore

export const getShuvixKnowledgeRoot = paths.getShuvixKnowledgeRoot
export const getUserKnowledgeRoot = paths.getUserKnowledgeRoot
export const getBuiltinKnowledgeRoot = paths.getBuiltinKnowledgeRoot
export const builtinBaseDisplayName = paths.builtinBaseDisplayName
export const builtinLanguageDir = paths.builtinLanguageDir
export const bundleDir = paths.bundleDir
export const bundleFilePath = paths.bundleFilePath
export const entryFilePath = paths.entryFilePath
export const toShuvixRelative = paths.toShuvixRelative
export const toUserRelative = paths.toUserRelative
export const toBuiltinRelative = paths.toBuiltinRelative
export const locateBundle = paths.locateBundle
