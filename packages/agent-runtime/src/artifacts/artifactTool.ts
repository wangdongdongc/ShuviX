/**
 * 宿主无关 `SharedArtifactTool` —— 会话 Artifacts 的创建、认领与列举（桌面与 iOS 单一真源）。
 */
import { obj, opt, str } from '@earendil-works/pi-schema'
import { artifactResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { ChatMessage } from '@shuvix/chat-protocol/types/chatMessage'
import { BaseTool } from '../tools/baseTool'
import { callOwnerOf, type ToolCallScope } from '../tools/toolCall'
import type { ToolResult } from '../tools/toolResult'
import type { SecurityContext } from '../security'
import { adoptFigure, figureArtifactName, listAdoptableFigures } from './adopt'
import type { ArtifactStoreCore } from './store'

export const ARTIFACT_DESCRIPTION = [
  "Manage this conversation's artifacts: named files the session owns, which you can revise with `edit` instead of regenerating.",
  '',
  '- `list` — what this session already has, plus which figures in the transcript can still be adopted.',
  '- `adopt` — turn a ```svg figure or an ```interactive block you already wrote into a file (`.svg` / `.html`). Give `ref` (its title or its number from `list`); omitted means the most recent one. Nothing is re-sent: the source is taken from the transcript.',
  '- `create` — write a new artifact from `content` (needs `title` and `ext`: svg, md, txt, csv, json, html). Use this for things that are a file first — a draft, a table, a config — not for figures.',
  '',
  'Draw figures with a ```svg or ```interactive fence, not with this tool. Adopt one only when it is about to be changed: the reply then shows the new version with a ```artifact fence naming it.'
].join('\n')

export const ArtifactParamsSchema = obj({
  action: str({ description: "One of 'list' | 'adopt' | 'create'" }),
  ref: opt(
    str({
      description: "adopt: the figure's title or its number from `list`; omit for the most recent"
    })
  ),
  title: opt(str({ description: 'create: human title; the file name is derived from it' })),
  ext: opt(
    str({
      description: 'create: extension without the dot — svg, md, txt, csv, json, html'
    })
  ),
  content: opt(str({ description: 'create: the file body' }))
})

export interface ArtifactToolDetails {
  type: 'artifact'
  action: string
  name?: string
}

export interface ArtifactToolHost {
  readonly sessionId: string
  readonly label: string
  readonly store: ArtifactStoreCore
  readonly listMessages: (sessionId: string) => Promise<ChatMessage[]>
  readonly getSecurity: () => SecurityContext
  readonly abortError: string
  readonly recordRead?: (sessionId: string, uri: string) => void
  readonly afterWrite?: () => Promise<void>
}

const textResult = (s: string): ToolResult<ArtifactToolDetails> => ({
  content: [{ type: 'text' as const, text: s }],
  details: { type: 'artifact', action: 'list' }
})

export class SharedArtifactTool extends BaseTool<typeof ArtifactParamsSchema> {
  readonly name = 'artifact'
  readonly label: string
  readonly description = ARTIFACT_DESCRIPTION
  readonly parameters = ArtifactParamsSchema

  constructor(private readonly host: ArtifactToolHost) {
    super()
    this.label = host.label
  }

  async preExecute(): Promise<void> {
    /* no-op */
  }

  protected async securityCheck(
    toolCallId: string,
    params: { action: string },
    signal: AbortSignal | undefined,
    call: ToolCallScope
  ): Promise<void> {
    const action = (params.action || '').trim().toLowerCase()
    if (action !== 'create' && action !== 'adopt') return
    const uri = `shuvix://artifact/${this.host.sessionId}`
    await this.host.getSecurity().enforceResource(
      'write',
      {
        uri,
        kind: 'artifact',
        target: this.host.sessionId,
        readonly: false,
        owned: true,
        enabled: true,
        displayLabel: 'session artifacts'
      },
      {
        toolCallId,
        ...callOwnerOf(call),
        toolName: this.name,
        displayPath: uri,
        abortError: this.host.abortError,
        signal
      }
    )
  }

  protected async executeInternal(
    _toolCallId: string,
    params: { action: string; ref?: string; title?: string; ext?: string; content?: string }
  ): Promise<ToolResult<ArtifactToolDetails>> {
    const sessionId = this.host.sessionId
    const action = (params.action || '').trim().toLowerCase()

    if (action === 'list') {
      const owned = this.host.store.listArtifacts(sessionId)
      const all = listAdoptableFigures(await this.host.listMessages(sessionId))
      const ownedNames = new Set(owned.map((a) => a.name.toLowerCase()))
      const figures = all.filter(
        (f) => !ownedNames.has(figureArtifactName(f.title, f.kind).toLowerCase())
      )
      const lines = [
        owned.length
          ? `Artifacts (${owned.length}) — change these with \`edit\`, show them with an \`\`\`artifact fence:\n${owned.map((a) => `  ${a.name} — ${a.title}\n    ${artifactResourceUri(a.name)}`).join('\n')}`
          : 'Artifacts: none yet.',
        figures.length
          ? `Figures in the transcript not yet adopted (${figures.length}):\n${figures.map((f) => `  [${f.index}] ${f.title}`).join('\n')}`
          : 'Figures in the transcript not yet adopted: none.'
      ]
      return textResult(lines.join('\n\n'))
    }

    if (action === 'adopt') {
      const messages = await this.host.listMessages(sessionId)
      const result = adoptFigure(this.host.store, { sessionId, messages, ref: params.ref })
      if (!result) {
        const figures = listAdoptableFigures(messages)
        return textResult(
          figures.length
            ? `No figure matched "${params.ref ?? ''}". Available: ${figures.map((f) => `[${f.index}] ${f.title}`).join(', ')}`
            : 'There is no ```svg figure or ```interactive block in this conversation to adopt. Draw one first, or use action "create".'
        )
      }
      if (!result.existing) await this.host.afterWrite?.()
      const uri = artifactResourceUri(result.artifact.name)
      this.host.recordRead?.(sessionId, uri)
      return {
        content: [
          {
            type: 'text' as const,
            text: [
              result.existing
                ? `"${result.figure.title}" was already adopted as ${result.artifact.name} — reusing it, so any earlier edits are intact.`
                : `Adopted "${result.figure.title}" as ${result.artifact.name}.`,
              uri,
              '',
              'Change it with `edit` on that path (it counts as already read), then show the new version with:',
              '```artifact',
              result.artifact.name,
              '```'
            ].join('\n')
          }
        ],
        details: { type: 'artifact', action, name: result.artifact.name }
      }
    }

    if (action === 'create') {
      if (!params.title?.trim()) return textResult('create needs a `title`.')
      if (!params.ext?.trim())
        return textResult('create needs an `ext` (svg, md, txt, csv, json, html).')
      if (params.content === undefined) return textResult('create needs `content`.')
      let made: ReturnType<ArtifactStoreCore['writeArtifact']>
      try {
        made = this.host.store.writeArtifact({
          sessionId,
          title: params.title,
          ext: params.ext,
          content: params.content
        })
      } catch (e) {
        return textResult(e instanceof Error ? e.message : String(e))
      }
      await this.host.afterWrite?.()
      const uri = artifactResourceUri(made.name)
      this.host.recordRead?.(sessionId, uri)
      return {
        content: [
          {
            type: 'text' as const,
            text: [
              `Created ${made.name}.`,
              uri,
              '',
              'Change it with `edit` on that path; show it with:',
              '```artifact',
              made.name,
              '```'
            ].join('\n')
          }
        ],
        details: { type: 'artifact', action, name: made.name }
      }
    }

    return textResult(`Unknown action "${params.action}". Use one of: list, adopt, create.`)
  }
}
