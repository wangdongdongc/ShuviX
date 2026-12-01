import { useTranslation } from 'react-i18next'
import type { ProjectAgentOption } from '@shuvix/chat-protocol/chatApi'

export function ProjectDefaultAgentSelect({
  value,
  options,
  onChange,
  disabled
}: {
  value: string | null
  options: ProjectAgentOption[]
  onChange: (value: string | null) => void
  disabled?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const missing = value !== null && !options.some((option) => option.name === value)
  return (
    <div className="min-w-0 text-right">
      <select
        aria-label={t('projectForm.defaultAgent')}
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value || null)}
        disabled={disabled}
        className="max-w-full rounded-md border border-border-secondary bg-bg-primary px-2 py-1 text-text-primary focus:outline-none focus:border-accent"
      >
        <option value="">{t('projectForm.defaultAgentWork')}</option>
        {missing && (
          <option value={value} disabled>
            {value}
          </option>
        )}
        {options.map(({ name, label }) => (
          <option key={name} value={name}>
            {label === name ? name : `${label} (${name})`}
          </option>
        ))}
      </select>
      {missing && (
        <p role="status" className="mt-1 text-xs text-warning">
          {t('projectForm.defaultAgentMissing', { name: value })}
        </p>
      )}
    </div>
  )
}
