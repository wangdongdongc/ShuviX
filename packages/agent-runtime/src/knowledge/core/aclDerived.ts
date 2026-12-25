/** 知识库启用目标 → 派生资源 ACL 行（宿主无关，唯一一份；桌面与 iOS 的 ACL 派生都调用它）。 */
import { knowledgeResourceUri } from '@shuvix/chat-protocol/resourceUri'

export function knowledgeAclDerivedEntries(
  enabled: readonly { name: string; target: { readonly?: boolean } }[]
): Array<{
  kind: 'resource'
  source: 'knowledge'
  sourceKey: string
  target: string
  access: 'read' | 'write'
}> {
  return enabled.map(({ name, target }) => ({
    kind: 'resource' as const,
    source: 'knowledge' as const,
    sourceKey: name,
    target: knowledgeResourceUri(name),
    access: target.readonly ? ('read' as const) : ('write' as const)
  }))
}
