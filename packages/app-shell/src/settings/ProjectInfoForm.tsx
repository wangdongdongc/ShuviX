/**
 * ProjectInfoForm —— 项目「基本信息」表单（共享）。名称 + 项目文件夹 + 项目提示词合并在同一张卡里。
 * 传 onSelectFolder 则文件夹行可更换/选择（桌面）；否则只读展示（扩展只有文件夹名）。
 * 传 onSystemPromptChange 才渲染项目提示词（桌面）；扩展没有提示词编辑，不传。
 * 平台无关；桌面可在 children 里追加扩展能力/环境变量等段落。
 */
import { useTranslation } from 'react-i18next'
import { FolderOpen, Plus } from 'lucide-react'
import { SettingsSection, SettingsRow, InlineInput } from './SettingsPrimitives'

export interface ProjectInfoFormProps {
  name: string
  onNameChange: (v: string) => void
  /** 项目路径/文件夹（桌面是绝对路径，扩展是文件夹名；行内只显示末段，完整值挂 title） */
  path?: string
  /** 传入则文件夹可更换；缺省为只读展示 */
  onSelectFolder?: () => void
  /** 项目提示词（纯文本；档案的提示词块里有 project_prompt 的 agent 会收到） */
  systemPrompt?: string
  /** 传入则卡片末尾渲染提示词输入；缺省不渲染 */
  onSystemPromptChange?: (v: string) => void
  /** 隐藏外层卡片标题（独立 Tab 页中 Tab 栏已标明标题，避免重复） */
  hideTitle?: boolean
  /** 由宿主提供的默认智能体选择行。 */
  defaultAgentRow?: React.ReactNode
  /** 宿主追加的额外段（桌面：扩展能力/环境变量；扩展：无） */
  children?: React.ReactNode
}

export function ProjectInfoForm({
  name,
  onNameChange,
  path,
  onSelectFolder,
  systemPrompt = '',
  onSystemPromptChange,
  hideTitle = false,
  defaultAgentRow,
  children
}: ProjectInfoFormProps): React.JSX.Element {
  const { t } = useTranslation()
  const folderName = path ? (path.split(/[\\/]/).filter(Boolean).pop() ?? path) : ''
  const showFolderRow = path !== undefined || onSelectFolder !== undefined

  return (
    <>
      <SettingsSection bare title={hideTitle ? undefined : t('projectForm.basicInfoTitle')}>
        <div className="space-y-2">
          <div className="rounded-xl bg-bg-tertiary/30 overflow-hidden divide-y divide-border-secondary/20">
            <SettingsRow
              title={t('projectForm.name')}
              control={
                <InlineInput
                  value={name}
                  onChange={onNameChange}
                  placeholder={t('projectForm.namePlaceholder')}
                  width={280}
                />
              }
            />
            {showFolderRow && (
              <SettingsRow
                title={t('projectForm.folder')}
                control={
                  onSelectFolder ? (
                    <button
                      type="button"
                      onClick={onSelectFolder}
                      title={path || undefined}
                      style={{ width: 280 }}
                      className="group flex h-8 items-center gap-2 rounded-lg bg-bg-primary/85 px-2.5 text-left transition-colors hover:bg-bg-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                    >
                      <FolderOpen
                        size={13}
                        className="shrink-0 text-text-tertiary transition-colors group-hover:text-text-secondary"
                      />
                      {path ? (
                        <>
                          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-text-primary">
                            {folderName}
                          </span>
                          <span className="shrink-0 text-[11px] text-text-tertiary transition-colors group-hover:text-accent">
                            {t('projectForm.changeFolder')}
                          </span>
                        </>
                      ) : (
                        <span className="inline-flex min-w-0 flex-1 items-center gap-1 truncate text-[12px] text-text-tertiary transition-colors group-hover:text-accent">
                          <Plus size={12} className="shrink-0" />
                          {t('projectForm.selectFolder')}
                        </span>
                      )}
                    </button>
                  ) : (
                    <div
                      title={path || undefined}
                      style={{ width: 280 }}
                      className="flex h-8 items-center gap-2 rounded-lg bg-bg-primary/55 px-2.5"
                    >
                      <FolderOpen size={13} className="shrink-0 text-text-tertiary" />
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-text-tertiary">
                        {folderName}
                      </span>
                    </div>
                  )
                }
              />
            )}
            {defaultAgentRow}
          </div>
          {onSystemPromptChange && (
            <div className="space-y-1.5 pt-2">
              <div className="px-0.5 text-[11px] font-medium text-text-tertiary">
                {t('projectForm.systemPrompt')}
              </div>
              <textarea
                value={systemPrompt}
                onChange={(e) => onSystemPromptChange(e.target.value)}
                placeholder={t('projectForm.systemPromptPlaceholder')}
                rows={5}
                spellCheck={false}
                className="block w-full px-3.5 py-2.5 rounded-xl text-xs leading-relaxed bg-bg-tertiary/35 text-text-primary placeholder:text-text-tertiary/75 transition-colors hover:bg-bg-tertiary/50 focus:outline-none focus:bg-bg-tertiary/60 resize-none [field-sizing:content] min-h-[120px]"
              />
            </div>
          )}
        </div>
      </SettingsSection>
      {children}
    </>
  )
}
