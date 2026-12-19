import { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Puzzle, SlidersHorizontal, Terminal } from 'lucide-react'
import { type ToolItem } from '../common/ToolSelectList'
import {
  ExtensionsSection,
  ProjectConfigDialog,
  ProjectInfoForm,
  SettingsRow,
  type ProjectConfigTab
} from '@shuvix/app-shell'
import type { ProjectAgentOption } from '@shuvix/chat-protocol/chatApi'
import { ProjectDefaultAgentSelect } from './ProjectDefaultAgentSelect'
import { ProjectEnvVarsSection, type EnvVar } from './ProjectFormSections'

interface ProjectEditDialogProps {
  projectId: string
  onClose: () => void
}

/**
 * 项目编辑弹窗 —— 复用共享 ProjectConfigDialog 横向顶部 Tab 外壳：
 * 基本信息（名称 + 文件夹 + 项目提示词）/ 扩展能力（MCP + 知识库）/ 环境变量。
 */
export function ProjectEditDialog({
  projectId,
  onClose
}: ProjectEditDialogProps): React.JSX.Element | null {
  const { t } = useTranslation()

  // 项目字段
  const [activeTab, setActiveTab] = useState<'basic' | 'extensions' | 'env'>('basic')
  const [name, setName] = useState('')
  const [path, setPath] = useState('')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [defaultAgent, setDefaultAgent] = useState<string | null>(null)
  const [savedDefaultAgent, setSavedDefaultAgent] = useState<string | null>(null)
  const [agentOptions, setAgentOptions] = useState<ProjectAgentOption[] | null>(null)
  const [saveError, setSaveError] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(true)
  const [allTools, setAllTools] = useState<ToolItem[]>([])
  const [enabledTools, setEnabledTools] = useState<string[]>([])
  // 知识库：候选项来自宿主，勾选来自项目设置；没设过就显示宿主给的缺省（一个都不勾 ——
  // 内置说明书恒启用、不是候选项，见 sessionBundle.selectedBaseNames），而且不写回 —— 用户动过才存，否则一次
  // 「打开看看就关掉」会把此刻这份冻成快照，这个项目从此不再跟着缺省走
  const [kbOptions, setKbOptions] = useState<{ name: string; label: string }[]>([])
  const [knowledgeBases, setKnowledgeBases] = useState<string[]>([])
  const [kbTouched, setKbTouched] = useState(false)
  const [envVars, setEnvVars] = useState<EnvVar[]>([])

  // 加载项目数据 + 工具列表
  useEffect(() => {
    Promise.all([
      window.api.project.getById(projectId),
      window.api.knowledge.baseOptions(),
      window.api.project.agentOptions?.().catch(() => null)
    ]).then(([project, kb, agents]) => {
      setAgentOptions(agents ?? null)
      setKbOptions(kb.options)
      if (project) {
        setName(project.name)
        setPath(project.path)
        setSystemPrompt(project.systemPrompt ?? '')
        const settings = project.settings || {}
        setDefaultAgent(settings.defaultAgent ?? null)
        setSavedDefaultAgent(settings.defaultAgent ?? null)
        // 没保存过扩展能力 = 一个都不勾：新会话照此继承，与无项目的聊天会话一致
        setEnabledTools(Array.isArray(settings.enabledTools) ? settings.enabledTools : [])
        setKnowledgeBases(
          Array.isArray(settings.knowledgeBases) ? settings.knowledgeBases : kb.selected
        )
        if (Array.isArray(settings.tool?.envVars)) {
          setEnvVars(settings.tool.envVars)
        }
      }
      setLoading(false)
    })
  }, [projectId])

  const toolProfile = agentOptions?.find((option) => option.name === defaultAgent)?.name ?? 'work'
  useEffect(() => {
    if (loading) return
    let alive = true
    void window.api.tools
      .list(undefined, { profile: toolProfile })
      .then((tools) => {
        if (alive) setAllTools(tools)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [loading, toolProfile])

  // MCP 服务器（技能不按项目勾选：启用着的全部上货架）
  const mcpTools = allTools.filter((t) => t.group?.startsWith('mcp:'))

  const handleSelectFolder = async (): Promise<void> => {
    const result = await window.api.app.openDirectoryDialog()
    if (result) setPath(result)
  }

  const toggleKnowledgeBase = (name: string): void => {
    setKbTouched(true)
    setKnowledgeBases((prev) =>
      prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]
    )
  }

  const handleArchive = async (): Promise<void> => {
    setSaving(true)
    setSaveError(false)
    try {
      const result = await window.api.project.update({ id: projectId, archived: true })
      if (result?.success === false) {
        setActiveTab('basic')
        setSaveError(true)
        return
      }
      onClose()
    } catch {
      setActiveTab('basic')
      setSaveError(true)
    } finally {
      setSaving(false)
    }
  }

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    setSaveError(false)
    try {
      const result = await window.api.project.update({
        id: projectId,
        name: name.trim() || undefined,
        path: path || undefined,
        systemPrompt,
        ...(defaultAgent !== savedDefaultAgent ? { defaultAgent } : {}),
        enabledTools,
        // 没动过就不写：让这个项目继续跟着缺省走
        ...(kbTouched ? { knowledgeBases } : {}),
        tool: {
          envVars: envVars.filter((v) => v.key.trim()).length
            ? envVars.filter((v) => v.key.trim())
            : undefined
        }
      })
      if (result?.success === false) {
        setActiveTab('basic')
        setSaveError(true)
        return
      }
      onClose()
    } catch {
      setActiveTab('basic')
      setSaveError(true)
    } finally {
      setSaving(false)
    }
  }

  if (loading) return null

  const activeExtCount =
    mcpTools.filter((tool) => enabledTools.includes(tool.name)).length + knowledgeBases.length
  const activeEnvCount = envVars.filter((v) => v.key.trim()).length

  const tabs: ProjectConfigTab[] = [
    {
      key: 'basic',
      label: t('projectForm.basicInfoTitle'),
      icon: <SlidersHorizontal size={12} />,
      content: (
        <ProjectInfoForm
          name={name}
          onNameChange={setName}
          path={path}
          onSelectFolder={handleSelectFolder}
          systemPrompt={systemPrompt}
          onSystemPromptChange={setSystemPrompt}
          defaultAgentRow={
            agentOptions !== null && (
              <SettingsRow
                title={t('projectForm.defaultAgent')}
                description={t('projectForm.defaultAgentHint')}
                control={
                  <ProjectDefaultAgentSelect
                    value={defaultAgent}
                    options={agentOptions}
                    onChange={setDefaultAgent}
                    disabled={saving}
                  />
                }
              />
            )
          }
          hideTitle
        >
          {saveError && (
            <p role="alert" className="text-xs text-error">
              {t('projectForm.defaultAgentSaveError')}
            </p>
          )}
        </ProjectInfoForm>
      )
    },
    {
      key: 'extensions',
      label: t('projectForm.wizardStepExtensions'),
      icon: <Puzzle size={12} />,
      badge: activeExtCount,
      content: (
        <ExtensionsSection
          footer={t('projectForm.extensionsDesc')}
          mcpTools={mcpTools}
          enabledTools={enabledTools}
          onChange={setEnabledTools}
          knowledge={{
            options: kbOptions,
            selected: knowledgeBases,
            onToggle: toggleKnowledgeBase,
            hint: t('projectForm.knowledgeBasesDesc')
          }}
        />
      )
    },
    {
      key: 'env',
      label: t('projectForm.envVarsTitle'),
      icon: <Terminal size={12} />,
      badge: activeEnvCount,
      content: <ProjectEnvVarsSection envVars={envVars} onChange={setEnvVars} hideTitle />
    }
  ]

  return (
    <ProjectConfigDialog
      title={t('projectForm.editTitle')}
      tabs={tabs}
      activeTab={activeTab}
      onTabChange={(key) => setActiveTab(key as 'basic' | 'extensions' | 'env')}
      onClose={onClose}
      onSave={handleSave}
      onArchive={handleArchive}
      saving={saving}
    />
  )
}
