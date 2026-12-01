/** 项目环境变量 */
export interface ProjectEnvVar {
  /** 变量名 */
  key: string
  /** 值（明文存储） */
  value: string
  /** 是否敏感（仅影响前端显示：password 输入框 vs 明文） */
  sensitive: boolean
}

/** 工具扩展配置 */
export interface ToolSettings {
  /** 项目环境变量（bash 执行时自动注入） */
  envVars?: ProjectEnvVar[]
}

/** 项目扩展配置 */
export interface ProjectSettings {
  /** 项目普通会话默认使用的档案名；未设置时用 work。 */
  defaultAgent?: string
  enabledTools?: string[]
  /** 这个项目里新会话缺省启用哪几个知识库（用户库名 / 保留名 `project`）；没设过 = 全部用户库 + 项目库 */
  knowledgeBases?: string[]
  /** 工具扩展配置 */
  tool?: ToolSettings
}

/** 项目数据结构（对应 DB 表 projects） */
export interface Project {
  id: string
  /** 项目名称（默认取目录名） */
  name: string
  /** 项目根目录绝对路径 */
  path: string
  /** 项目提示词（纯文本；档案的提示词块里有 project_prompt 的 agent 会收到） */
  systemPrompt: string
  /** 项目扩展配置 */
  settings: ProjectSettings
  /** 归档时间戳（0 表示未归档） */
  archivedAt: number
  createdAt: number
  updatedAt: number
}
