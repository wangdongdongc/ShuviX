/**
 * 技能笔记 —— 点侧栏「内置技能」或「运行环境」里的一行，打开的是那个技能目录里的 `SKILL.md`，
 * 与 bot / agent 档案、知识库条目同一条路：一份文件至多一条笔记本会话，重复打开复用，编辑与自动保存全归笔记本。
 *
 * 承载项目按来源 + 运行环境（`envId`）隔离：
 *   - 内置目录：固定 id（`__skills_builtin__`），只读，path 随界面语言变；
 *   - 默认环境（`host`）的默认/共用/外部目录：沿用既有 `__skills__` / `__skills:<dir>__`；
 *   - 非默认运行环境（如 `unkernel`）的目录：按 `envId` 隔离为 `__skills:<envId>:default__` /
 *     `__skills:<envId>:<dir>__`，且承载会话绑定 `runtimeEnvId: envId`，由对应环境的 `shuvix-execd` 读写。
 */
import { existsSync, statSync } from 'node:fs'
import { basename, join, posix as posixPath } from 'node:path'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import {
  SKILL_BUILTIN_PROJECT_ID,
  isEnvSkillProjectId,
  isSkillProjectId,
  skillDefaultProjectId,
  skillExternalProjectId,
  skillNotebookPath
} from '@shuvix/chat-protocol/skillNotes'
import { getDefaultExecClient, isExternalDefaultExecd } from '../utils/execd/defaultExecClient'
import { runtimeEnvStore } from './runtimeEnv'
import { runtimeDriverRegistry } from './runtimeEnv/driver'
import { projectDao } from '../dao/projectDao'
import { projectService } from './projectService'
import { sessionRecords } from './sessionRecords'
import { sessionService } from './sessionService'
import { skillService } from './skillService'
import { getBuiltinSkillsDir, getDefaultSkillsDir } from '../utils/paths'
import type { Project, SessionInfo, Skill } from '../types'

function normalizeEnvId(envId?: string): string {
  const trimmed = envId?.trim()
  return trimmed || HOST_ENVIRONMENT_ID
}

/** 承载项目的名字不对用户露出（项目列表过滤掉了），只在日志与调试里认得出是谁 */
function carrierName(skill: Skill, envId: string): string {
  if (skill.source === 'builtin') return 'Builtin Skills'
  const envSuffix = envId !== HOST_ENVIRONMENT_ID ? ` (${envId})` : ''
  if (skill.source === 'external' || skill.source === 'shared') {
    return `Skills: ${skill.dirName}${envSuffix}`
  }
  return `Skills${envSuffix}`
}

/** 这个技能的承载项目 id + 根目录（根决定 notebookPath 相对谁解析） */
async function carrierOf(
  skill: Skill,
  envId: string
): Promise<{ id: string; root: string } | null> {
  if (skill.source === 'builtin') {
    return { id: SKILL_BUILTIN_PROJECT_ID, root: getBuiltinSkillsDir() }
  }
  if (skill.source === 'default') {
    const useExecd = envId !== HOST_ENVIRONMENT_ID || isExternalDefaultExecd()
    const root = useExecd
      ? await skillService.getDefaultSkillsDirAsync(envId)
      : getDefaultSkillsDir()
    return { id: skillDefaultProjectId(envId), root }
  }
  if (skill.source === 'external' && skill.dirName) {
    const dir = skillService.listExternalDirs(envId).find((d) => d.name === skill.dirName)
    return dir ? { id: skillExternalProjectId(dir.name, envId), root: dir.path } : null
  }
  if (skill.source === 'shared' && skill.dirName) {
    const dir = skillService.listSharedDirs(envId).find((d) => d.name === skill.dirName)
    return dir ? { id: skillExternalProjectId(dir.name, envId), root: dir.path } : null
  }
  // 项目级技能不进静态列表（随当前会话的项目变）
  return null
}

/**
 * 技能在磁盘上的目录名 —— 取 `basePath` 的最后一段，**不要从 `skill.name` 切**。
 */
function skillDirName(skill: Skill): string {
  return basename(skill.basePath)
}

/** 确保某个承载项目存在并与当前根目录一致；不发 project.changed —— 列表不可见 */
async function ensureCarrier(id: string, name: string, root: string): Promise<Project> {
  return await projectService.ensureProject({
    id,
    name,
    path: root
  })
}

async function statSkillFileOnEnv(envId: string, filePath: string): Promise<boolean> {
  if (envId === HOST_ENVIRONMENT_ID) {
    const client = await getDefaultExecClient()
    const st = await client.stat(filePath)
    return Boolean(st.exists && st.is_file)
  }
  const env = runtimeEnvStore.get(envId)
  const client = env ? runtimeDriverRegistry.get(env.kind)?.getClient(envId) : undefined
  if (!client || client.isClosed) {
    throw new Error(`Runtime environment "${envId}" is not running`)
  }
  const st = await client.stat(filePath)
  return Boolean(st.exists && st.is_file)
}

/**
 * 打开 / 复用一个技能的 `SKILL.md` 笔记本（支持内置技能与指定 `envId` 的执行面技能）。
 */
export async function openSkillNote(
  name: string,
  title?: string,
  envId?: string
): Promise<SessionInfo> {
  const targetEnvId = normalizeEnvId(envId)
  const skill =
    typeof skillService.findByNameAsync === 'function'
      ? await skillService.findByNameAsync(name, undefined, undefined, targetEnvId)
      : skillService.findByName(name)
  if (!skill) throw new Error(`Skill "${name}" not found`)
  const carrier = await carrierOf(skill, targetEnvId)
  if (!carrier) throw new Error(`Skill "${name}" has no notebook carrier`)

  const notebookPath = skillNotebookPath(skillDirName(skill))
  const useExecd =
    skill.source !== 'builtin' && (targetEnvId !== HOST_ENVIRONMENT_ID || isExternalDefaultExecd())
  if (useExecd) {
    const filePath = posixPath.join(carrier.root, notebookPath)
    if (!(await statSkillFileOnEnv(targetEnvId, filePath))) {
      throw new Error(`Skill file not found: ${notebookPath}`)
    }
  } else {
    const filePath = join(carrier.root, notebookPath)
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      throw new Error(`Skill file not found: ${notebookPath}`)
    }
  }

  const project = await ensureCarrier(carrier.id, carrierName(skill, targetEnvId), carrier.root)
  const session =
    sessionRecords.findByProjectAndNotebookPath(project.id, notebookPath) ??
    sessionService.create({
      projectId: project.id,
      notebookPath,
      title: title?.trim() || skillDirName(skill),
      ...(skill.source !== 'builtin' && targetEnvId !== HOST_ENVIRONMENT_ID
        ? { runtimeEnvId: targetEnvId }
        : {})
    })
  return { ...session, workingDirectory: project.path }
}

/**
 * 内置技能目录随界面语言换一版（`Resources/skills/<lang>/`）——把承载项目的 path 指到新语言
 * 那一版上。
 */
export async function syncSkillBuiltinProject(): Promise<void> {
  if (!projectService.getById(SKILL_BUILTIN_PROJECT_ID)) return
  await ensureCarrier(SKILL_BUILTIN_PROJECT_ID, 'Builtin Skills', getBuiltinSkillsDir())
}

/**
 * 删掉一个外部技能目录的承载项目与它下面的笔记会话。
 */
export async function dropExternalSkillCarrier(dirName: string, envId?: string): Promise<void> {
  const id = skillExternalProjectId(dirName, envId)
  if (!projectService.getById(id)) return
  await projectService.delete(id)
}

/**
 * 删除非默认运行环境时，清理该环境名下全部技能笔记本承载项目（默认/共用/外部目录）。
 */
export async function dropEnvSkillCarriers(envId: string): Promise<void> {
  const id = normalizeEnvId(envId)
  if (id === HOST_ENVIRONMENT_ID) return
  const all = projectDao.findAll()
  for (const project of all) {
    if (isEnvSkillProjectId(project.id, id)) {
      await projectService.delete(project.id).catch(() => undefined)
    }
  }
}

export { isSkillProjectId }
