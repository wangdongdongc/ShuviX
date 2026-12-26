/**
 * 桌面 artifact 工具 —— 复用 `@shuvix/agent-runtime` `SharedArtifactTool`（桌面与 iOS 单一真源）。
 */
import {
  ARTIFACT_DESCRIPTION,
  ArtifactParamsSchema,
  SharedArtifactTool
} from '@shuvix/agent-runtime'
import { BUILTIN_TOOL_PRESENTATIONS } from '@shuvix/chat-protocol/builtinToolPresentations'
import { desktopArtifactStore } from '../services/artifacts/store'
import { messageService } from '../services/messageService'
import { recordRead } from '../utils/toolUtils/fileTime'
import { getDesktopSecurityContext, TOOL_ABORTED, type ToolContext } from '../services/toolContext'
import { registerBuiltinTool } from '../services/toolRegistry'
import { t } from '../i18n'

export { ARTIFACT_DESCRIPTION, ArtifactParamsSchema }

export class ArtifactTool extends SharedArtifactTool {
  constructor(ctx: ToolContext) {
    super({
      sessionId: ctx.sessionId,
      label: t(BUILTIN_TOOL_PRESENTATIONS.artifact.labelKey),
      store: desktopArtifactStore,
      listMessages: (sid) => messageService.listBySession(sid),
      getSecurity: () => getDesktopSecurityContext(ctx),
      abortError: TOOL_ABORTED,
      recordRead
    })
  }
}

registerBuiltinTool({
  name: 'artifact',
  group: 'general',
  getLabel: () => t(BUILTIN_TOOL_PRESENTATIONS.artifact.labelKey),
  getHint: () => t('tool.artifactHint'),
  factory: (ctx) => new ArtifactTool(ctx),
  presentation: BUILTIN_TOOL_PRESENTATIONS.artifact.presentation,
  describe: () => ({ description: ARTIFACT_DESCRIPTION, parameters: ArtifactParamsSchema })
})
