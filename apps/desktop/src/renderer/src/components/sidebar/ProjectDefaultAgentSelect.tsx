import { useTranslation } from 'react-i18next'
import { InlineSelect } from '@shuvix/app-shell'
import type { ProjectAgentOption } from '@shuvix/chat-protocol/chatApi'

function formatProjectAgentOption(option: ProjectAgentOption): string {
  return option.label === option.name ? option.name : `${option.label} (${option.name})`
}

export function ProjectDefaultAgentSelect({
  value,
  options,
  onChange,
  disabled,
  width = 280
}: {
  value: string | null
  options: ProjectAgentOption[]
  onChange: (value: string | null) => void
  disabled?: boolean
  width?: number
}): React.JSX.Element {
  const { t } = useTranslation()
  const missing = value !== null && !options.some((option) => option.name === value)
  return (
    <div className="flex flex-col items-end" style={{ width }}>
      <InlineSelect
        ariaLabel={t('projectForm.defaultAgent')}
        value={value ?? ''}
        onChange={(next) => onChange(next || null)}
        disabled={disabled}
        width={width}
      >
        <option value="">{t('projectForm.defaultAgentWork')}</option>
        {missing && (
          <option value={value} disabled>
            {value}
          </option>
        )}
        {options.map((option) => (
          <option key={option.name} value={option.name}>
            {formatProjectAgentOption(option)}
          </option>
        ))}
      </InlineSelect>
      {missing && (
        <p role="status" className="mt-1 w-full text-right text-[11px] text-warning">
          {t('projectForm.defaultAgentMissing', { name: value })}
        </p>
      )}
    </div>
  )
}
