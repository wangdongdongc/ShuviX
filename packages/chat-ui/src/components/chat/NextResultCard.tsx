import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CheckCircle2,
  Code,
  Folder,
  Minus,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Sparkles
} from 'lucide-react'
import type {
  NextKnowledgeEntryChange,
  ParsedGenericNextResult,
  ParsedKnowledgeNextResult,
  ParsedNextResult,
  ParsedPermissionNextResult
} from '@shuvix/chat-protocol/nextResult'
import type {
  PermissionDecision,
  PermissionRisk
} from '@shuvix/chat-protocol/types/permissionReview'
import { MarkdownText } from './markdownComponents'
import { RedactedText } from './RedactedText'

/**
 * 结果契约收口工具（`next`）的专属结果卡片。
 *
 * `next` 带 `control: { terminate: true }`，落定即代表本轮收尾（没有后续终答正文）；
 * 因此不折进过程步骤组，独立以无边框浅底的 tonal 卡片呈现结构化结论，支持按需展开原始 JSON。
 */
export function NextResultCard({ parsed }: { parsed: ParsedNextResult }): React.JSX.Element {
  const { t } = useTranslation()
  const [showRaw, setShowRaw] = useState(false)

  return (
    <div
      data-tool-name="next"
      data-tool-status="done"
      data-next-result=""
      data-next-kind={parsed.kind}
      className="mt-2 mb-1 rounded-2xl bg-bg-tertiary/35 overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 px-3.5 py-2 bg-bg-tertiary/35">
        <NextResultHeader parsed={parsed} />
        <button
          type="button"
          data-next-raw-toggle=""
          aria-expanded={showRaw}
          onClick={() => setShowRaw((v) => !v)}
          className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] flex-shrink-0 transition-colors cursor-pointer ${
            showRaw
              ? 'bg-bg-primary/80 text-text-primary'
              : 'text-text-tertiary/75 hover:bg-bg-primary/55 hover:text-text-secondary'
          }`}
        >
          <Code size={11} className="flex-shrink-0" />
          <span>{t('nextResult.rawToggle')}</span>
        </button>
      </div>

      <div className="px-3.5 py-2.5 space-y-2.5">
        {parsed.kind === 'knowledge' && <KnowledgeResultBody parsed={parsed} />}
        {parsed.kind === 'permission' && <PermissionResultBody parsed={parsed} />}
        {parsed.kind === 'generic' && <GenericResultBody parsed={parsed} />}

        {showRaw && (
          <pre
            data-next-raw=""
            className="rounded-xl bg-bg-primary/55 px-3 py-2 font-mono text-[11px] leading-relaxed text-text-secondary overflow-x-auto max-h-64 overflow-y-auto thin-scrollbar"
          >
            <RedactedText text={JSON.stringify(parsed.raw, null, 2)} />
          </pre>
        )}
      </div>
    </div>
  )
}

function NextResultHeader({ parsed }: { parsed: ParsedNextResult }): React.JSX.Element {
  const { t } = useTranslation()

  if (parsed.kind === 'knowledge') {
    const created = parsed.entries.filter((e) => e.change === 'created').length
    const updated = parsed.entries.filter((e) => e.change === 'updated').length
    const deleted = parsed.entries.filter((e) => e.change === 'deleted').length
    const badge =
      parsed.accepted === true
        ? {
            icon: <CheckCircle2 size={12} />,
            iconCls: 'bg-success/12 text-success',
            label: t('nextResult.accepted'),
            labelCls: 'text-text-primary',
            statusAttr: 'accepted'
          }
        : parsed.accepted === false
          ? {
              icon: <Minus size={12} />,
              iconCls: 'bg-bg-primary/65 text-text-tertiary',
              label: t('nextResult.declined'),
              labelCls: 'text-text-secondary',
              statusAttr: 'declined'
            }
          : {
              icon: <Sparkles size={12} />,
              iconCls: 'bg-accent/12 text-accent',
              label: t('nextResult.organized'),
              labelCls: 'text-text-primary',
              statusAttr: 'organized'
            }

    return (
      <div className="flex items-center gap-2 min-w-0 flex-wrap">
        <span
          className={`h-5 w-5 rounded-lg flex items-center justify-center flex-shrink-0 ${badge.iconCls}`}
        >
          {badge.icon}
        </span>
        <span
          data-next-status={badge.statusAttr}
          className={`text-xs font-medium ${badge.labelCls}`}
        >
          {badge.label}
        </span>
        {parsed.entries.length > 0 ? (
          <span
            data-next-counts=""
            className="inline-flex items-center gap-1.5 rounded-full bg-bg-primary/60 px-2 py-px font-mono text-[10.5px] tabular-nums"
          >
            {created > 0 && <span className="text-success">+{created}</span>}
            {updated > 0 && <span className="text-text-secondary">~{updated}</span>}
            {deleted > 0 && <span className="text-error">-{deleted}</span>}
          </span>
        ) : (
          <span className="text-[11px] text-text-tertiary/80">
            {t('nextResult.noEntryChanges')}
          </span>
        )}
      </div>
    )
  }

  if (parsed.kind === 'permission') {
    const decision = decisionStyle(parsed.verdict.decision, t)
    const risk = riskStyle(parsed.verdict.risk, t)
    return (
      <div className="flex items-center gap-2 min-w-0 flex-wrap">
        <span
          className={`h-5 w-5 rounded-lg flex items-center justify-center flex-shrink-0 ${decision.iconCls}`}
        >
          {decision.icon}
        </span>
        <span
          data-next-decision={parsed.verdict.decision}
          className="text-xs font-medium text-text-primary"
        >
          {decision.label}
        </span>
        <span
          data-next-risk={parsed.verdict.risk}
          className={`rounded-full bg-bg-primary/65 px-2 py-px text-[10.5px] font-medium ${risk.cls}`}
        >
          {risk.label}
        </span>
      </div>
    )
  }

  return (
    <div className="flex items-center gap-2 min-w-0">
      <span className="h-5 w-5 rounded-lg bg-accent/12 text-accent flex items-center justify-center flex-shrink-0">
        <CheckCircle2 size={12} />
      </span>
      <span className="text-xs font-medium text-text-primary">{t('nextResult.title')}</span>
    </div>
  )
}

function decisionStyle(
  decision: PermissionDecision,
  t: (key: string) => string
): { icon: React.ReactNode; iconCls: string; label: string } {
  switch (decision) {
    case 'allow':
      return {
        icon: <ShieldCheck size={12} />,
        iconCls: 'bg-success/12 text-success',
        label: t('nextResult.decisionAllow')
      }
    case 'ask':
      return {
        icon: <ShieldAlert size={12} />,
        iconCls: 'bg-warning/12 text-warning',
        label: t('nextResult.decisionAsk')
      }
    case 'deny':
      return {
        icon: <ShieldX size={12} />,
        iconCls: 'bg-error/12 text-error',
        label: t('nextResult.decisionDeny')
      }
  }
}

function riskStyle(
  risk: PermissionRisk,
  t: (key: string) => string
): { cls: string; label: string } {
  switch (risk) {
    case 'low':
      return { cls: 'text-text-tertiary', label: t('nextResult.riskLow') }
    case 'medium':
      return { cls: 'text-text-secondary', label: t('nextResult.riskMedium') }
    case 'high':
      return { cls: 'text-warning', label: t('nextResult.riskHigh') }
    case 'critical':
      return { cls: 'text-error', label: t('nextResult.riskCritical') }
  }
}

function changeBadgeStyle(
  change: NextKnowledgeEntryChange,
  t: (key: string) => string
): { cls: string; label: string } {
  switch (change) {
    case 'created':
      return { cls: 'bg-success/10 text-success', label: t('nextResult.changeCreated') }
    case 'updated':
      return { cls: 'bg-accent/10 text-accent', label: t('nextResult.changeUpdated') }
    case 'deleted':
      return { cls: 'bg-error/10 text-error', label: t('nextResult.changeDeleted') }
  }
}

function KnowledgeResultBody({ parsed }: { parsed: ParsedKnowledgeNextResult }): React.JSX.Element {
  const { t } = useTranslation()

  return (
    <>
      {parsed.report.trim() !== '' && (
        <div
          data-next-report=""
          className="markdown-body text-[13px] leading-relaxed text-text-primary"
        >
          <MarkdownText text={parsed.report} />
        </div>
      )}

      {parsed.entries.length > 0 && (
        <div data-next-entries="" className="rounded-xl bg-bg-primary/50 px-3 py-2 space-y-1.5">
          <div className="text-[10.5px] font-medium text-text-tertiary">
            {t('nextResult.entriesHeading')}
          </div>
          <ul className="space-y-1">
            {parsed.entries.map((item, idx) => {
              const badge = changeBadgeStyle(item.change, t)
              return (
                <li
                  key={`${item.change}:${item.entry}:${idx}`}
                  data-next-entry-change={item.change}
                  className="flex items-center gap-2 min-w-0 text-xs"
                >
                  <span
                    className={`flex-shrink-0 rounded-md px-1.5 py-px text-[10px] font-medium ${badge.cls}`}
                  >
                    {badge.label}
                  </span>
                  <span
                    className={`font-mono text-[11.5px] truncate ${
                      item.change === 'deleted'
                        ? 'text-text-tertiary line-through'
                        : 'text-text-primary'
                    }`}
                  >
                    <RedactedText text={item.entry} />
                  </span>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {parsed.taken.length > 0 && (
        <div data-next-taken="" className="rounded-xl bg-bg-primary/50 px-3 py-2 space-y-1.5">
          <div className="text-[10.5px] font-medium text-text-tertiary">
            {t('nextResult.takenHeading')}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {parsed.taken.map((path, idx) => (
              <span
                key={`${path}:${idx}`}
                className="rounded-md bg-bg-tertiary/55 px-1.5 py-0.5 font-mono text-[11px] text-text-secondary"
              >
                <RedactedText text={path} />
              </span>
            ))}
          </div>
        </div>
      )}

      {parsed.folders.length > 0 && (
        <div data-next-folders="" className="rounded-xl bg-bg-primary/50 px-3 py-2 space-y-1.5">
          <div className="text-[10.5px] font-medium text-text-tertiary">
            {t('nextResult.foldersHeading')}
          </div>
          <ul className="space-y-1.5">
            {parsed.folders.map((item, idx) => (
              <li key={`${item.folder}:${idx}`} className="flex items-start gap-2 min-w-0">
                <Folder size={12} className="mt-0.5 flex-shrink-0 text-text-tertiary" />
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-[11px] font-medium text-text-secondary truncate">
                    <RedactedText text={item.folder} />
                  </div>
                  <div className="text-[11.5px] text-text-tertiary leading-snug break-words">
                    <RedactedText text={item.description} />
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  )
}

function PermissionResultBody({
  parsed
}: {
  parsed: ParsedPermissionNextResult
}): React.JSX.Element {
  return (
    <div className="space-y-1">
      {parsed.verdict.summary.trim() !== '' && (
        <p
          data-next-summary=""
          className="text-[13px] font-medium text-text-primary leading-snug break-words"
        >
          <RedactedText text={parsed.verdict.summary} />
        </p>
      )}
      {parsed.verdict.reason.trim() !== '' && (
        <p
          data-next-reason=""
          className="text-[12px] text-text-secondary leading-relaxed break-words"
        >
          <RedactedText text={parsed.verdict.reason} />
        </p>
      )}
    </div>
  )
}

function GenericResultBody({ parsed }: { parsed: ParsedGenericNextResult }): React.JSX.Element {
  const { t } = useTranslation()

  if (parsed.fields.length === 0) {
    return <div className="text-xs text-text-tertiary">{t('nextResult.empty')}</div>
  }

  return (
    <dl data-next-fields="" className="space-y-2">
      {parsed.fields.map(({ key, value }) => (
        <div key={key} className="space-y-0.5 min-w-0">
          <dt className="font-mono text-[10.5px] text-text-tertiary">{key}</dt>
          <dd className="min-w-0">
            {typeof value === 'boolean' ? (
              <span className="inline-flex items-center rounded-md bg-bg-primary/60 px-1.5 py-px font-mono text-[11px] text-text-secondary">
                {String(value)}
              </span>
            ) : typeof value === 'number' ? (
              <span className="font-mono text-xs text-text-primary tabular-nums">{value}</span>
            ) : value === null ? (
              <span className="font-mono text-xs text-text-tertiary">null</span>
            ) : typeof value === 'string' ? (
              <div className="text-[12.5px] leading-relaxed text-text-primary whitespace-pre-wrap break-words">
                <RedactedText text={value} />
              </div>
            ) : (
              <pre className="rounded-xl bg-bg-primary/50 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-text-secondary overflow-x-auto max-h-48 overflow-y-auto thin-scrollbar">
                <RedactedText text={JSON.stringify(value, null, 2)} />
              </pre>
            )}
          </dd>
        </div>
      ))}
    </dl>
  )
}
