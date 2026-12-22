/**
 * codemode 工具（桌面元数据注册）—— 真实执行体由 `@earendil-works/pi-durable/codemode`
 * 扩展在会话运行时按 `session.codemode` 开关动态注入（见 agent-runtime `durable/sessionHost.ts`）。
 *
 * 这里只登记只读元数据（无 `factory`，且 `hidden: true` 不进入会话级工具选择器）：
 * - 向渲染层下发 `presentation`（本地化名称「代码」、Code 图标、JS 代码表单项）
 * - 向「设置 → LLM 工具」页提供与发给 LLM 完全一致的 description 与 parameters schema
 */
import { CODEMODE_TOOL_NAME, describeCodemodeTool } from '@shuvix/agent-runtime'
import { BUILTIN_TOOL_PRESENTATIONS } from '@shuvix/chat-protocol/builtinToolPresentations'
import { registerBuiltinTool } from '../services/toolRegistry'
import { t } from '../i18n'

registerBuiltinTool({
  name: CODEMODE_TOOL_NAME,
  group: 'general',
  hidden: true,
  getLabel: () => t(BUILTIN_TOOL_PRESENTATIONS.codemode.labelKey),
  getHint: () => t('tool.codemodeHint'),
  presentation: BUILTIN_TOOL_PRESENTATIONS.codemode.presentation,
  describe: describeCodemodeTool
})
