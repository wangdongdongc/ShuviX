/**
 * @deprecated 判定实现已下沉到 @shuvix/agent-runtime；保留桌面导入路径的薄转出口。
 * 新代码直接从 @shuvix/agent-runtime 导入，桌面与 iOS 共用同一份两层判定。
 */
export {
  judgeModelRequest,
  judgeDisclosure,
  egressDecisionOf,
  type RedactionVerdict
} from '@shuvix/agent-runtime'
