import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus, Trash2, Eye, EyeOff } from 'lucide-react'
import { SettingsSection } from '../settings/SettingsPrimitives'

// 扩展能力卡已移至 @shuvix/app-shell 的 ExtensionsSection（项目编辑页与会话设置共用）

// ─── 高级：环境变量 ────────────────────────────────────

export interface EnvVar {
  key: string
  value: string
  sensitive: boolean
}

interface ProjectEnvVarsSectionProps {
  envVars: EnvVar[]
  onChange: (envVars: EnvVar[]) => void
  /** 独立 Tab 页中隐藏标题行，改为在卡片底部放添加行（与 SessionAclSection 同款） */
  hideTitle?: boolean
}

export function ProjectEnvVarsSection({
  envVars,
  onChange,
  hideTitle = false
}: ProjectEnvVarsSectionProps): React.JSX.Element {
  const { t } = useTranslation()
  const [visibility, setVisibility] = useState<Record<number, boolean>>({})
  const toggleVisibility = (i: number): void =>
    setVisibility((prev) => ({ ...prev, [i]: !prev[i] }))

  const update = (idx: number, patch: Partial<EnvVar>): void => {
    const next = [...envVars]
    next[idx] = { ...next[idx], ...patch }
    onChange(next)
  }

  const addVar = (): void => onChange([...envVars, { key: '', value: '', sensitive: false }])

  const inputCls =
    'min-w-0 px-2.5 py-1.5 rounded-lg text-[11.5px] bg-bg-primary/85 text-text-primary placeholder:text-text-tertiary/75 outline-none transition-colors focus:bg-bg-primary'

  return (
    <SettingsSection
      bare
      title={hideTitle ? undefined : t('projectForm.envVarsTitle')}
      footer={t('projectForm.envVarsDesc')}
      headerAction={
        hideTitle ? undefined : (
          <button
            type="button"
            onClick={addVar}
            className="inline-flex items-center gap-1 text-[11px] text-accent hover:bg-accent/10 px-2 py-1 rounded-lg transition-colors"
          >
            <Plus size={11} />
            {t('projectForm.envVarAdd')}
          </button>
        )
      }
    >
      <div className="space-y-1.5">
        {envVars.length === 0 && !hideTitle ? (
          <div className="rounded-xl bg-bg-tertiary/25 px-4 py-4 text-center text-[11px] text-text-tertiary">
            —
          </div>
        ) : (
          envVars.map((v, i) => (
            <div
              key={i}
              className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto_auto] items-center gap-2 rounded-xl bg-bg-tertiary/30 px-3 py-2"
            >
              <input
                value={v.key}
                onChange={(e) => update(i, { key: e.target.value })}
                placeholder={t('projectForm.envVarKey')}
                className={`${inputCls} w-full font-mono`}
              />
              {v.sensitive ? (
                <div className="min-w-0 flex items-center rounded-lg bg-bg-primary/85 focus-within:bg-bg-primary transition-colors">
                  <input
                    value={v.value}
                    type={visibility[i] ? 'text' : 'password'}
                    onChange={(e) => update(i, { value: e.target.value })}
                    placeholder={t('projectForm.envVarValue')}
                    className="min-w-0 flex-1 bg-transparent px-2.5 py-1.5 font-mono text-[11.5px] text-text-primary placeholder:text-text-tertiary/75 outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => toggleVisibility(i)}
                    className="px-2 self-stretch flex items-center text-text-tertiary hover:text-text-primary transition-colors"
                    title={visibility[i] ? 'Hide' : 'Show'}
                  >
                    {visibility[i] ? <Eye size={12} /> : <EyeOff size={12} />}
                  </button>
                </div>
              ) : (
                <input
                  value={v.value}
                  onChange={(e) => update(i, { value: e.target.value })}
                  placeholder={t('projectForm.envVarValue')}
                  className={`${inputCls} w-full font-mono`}
                />
              )}
              <label className="flex items-center gap-1 cursor-pointer select-none shrink-0">
                <input
                  type="checkbox"
                  checked={v.sensitive}
                  onChange={(e) => update(i, { sensitive: e.target.checked })}
                  className="rounded border-border-primary accent-accent w-3 h-3"
                />
                <span className="text-[10.5px] text-text-tertiary">
                  {t('projectForm.envVarSensitive')}
                </span>
              </label>
              <button
                type="button"
                onClick={() => onChange(envVars.filter((_, j) => j !== i))}
                className="p-1.5 rounded-lg text-text-tertiary hover:text-error hover:bg-error/10 shrink-0 transition-colors"
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))
        )}
        {hideTitle && (
          <button
            type="button"
            onClick={addVar}
            className="flex w-full items-center gap-2 rounded-xl bg-bg-tertiary/20 px-3.5 py-2 text-left text-[12px] text-text-secondary transition-colors hover:bg-bg-tertiary/55 hover:text-text-primary"
          >
            <Plus size={13} />
            {t('projectForm.envVarAdd')}
          </button>
        )}
      </div>
    </SettingsSection>
  )
}
