/**
 * paths —— 知识库 v2 的**两个根**：用户的库 `~/.shuvix/knowledge/` 与 ShuviX 维护的
 * `~/.shuvix/knowledge-shuvix/`。两者是并列的兄弟目录、名字不可互换（一个是容器，另一个的
 * 内容归宿主簿记），且都不自动创建 —— 目录的出现应当是写入的结果，不是启动的副作用。
 * HOME 指到临时目录（POSIX 上 os.homedir 读 $HOME）。
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent-user-data', isPackaged: false } }))

import {
  getDefaultAgentsDir,
  getDefaultBotsDir,
  getDefaultHooksDir,
  getDefaultPoliciesDir,
  getDefaultSkillsDir,
  getLibraryFilesDir,
  getSessionArtifactsDir,
  getSharedSkillsDirs,
  getShuvixConfigRoot,
  getShuvixKnowledgeRootDir,
  getUserConfigDir,
  getUserKnowledgeRootDir,
  getWidgetsDataDir,
  getWidgetsDir,
  widgetDirPath
} from '../paths'

const HOME = mkdtempSync(join(tmpdir(), 'shuvix-paths-home-'))
const ORIGINAL_HOME = process.env.HOME
const ORIGINAL_CONFIG_DIR = process.env.SHUVIX_CONFIG_DIR

beforeAll(() => {
  process.env.HOME = HOME
  delete process.env.SHUVIX_CONFIG_DIR
})

afterEach(() => {
  delete process.env.SHUVIX_CONFIG_DIR
})

afterAll(() => {
  process.env.HOME = ORIGINAL_HOME
  if (ORIGINAL_CONFIG_DIR === undefined) {
    delete process.env.SHUVIX_CONFIG_DIR
  } else {
    process.env.SHUVIX_CONFIG_DIR = ORIGINAL_CONFIG_DIR
  }
  rmSync(HOME, { recursive: true, force: true })
})

describe('knowledge paths', () => {
  it('PA-1 两个根：knowledge-shuvix / knowledge 是 ~/.shuvix 下并列的两个目录，互不相同，调用不创建任何东西', () => {
    const shuvixRoot = join(HOME, '.shuvix', 'knowledge-shuvix')
    const userRoot = join(HOME, '.shuvix', 'knowledge')

    expect(getShuvixKnowledgeRootDir()).toBe(shuvixRoot)
    expect(getUserKnowledgeRootDir()).toBe(userRoot)
    expect(getShuvixKnowledgeRootDir()).not.toBe(getUserKnowledgeRootDir())

    // 懒建：读一遍路径不该把根（乃至 ~/.shuvix）建出来
    expect(existsSync(shuvixRoot)).toBe(false)
    expect(existsSync(userRoot)).toBe(false)
    expect(existsSync(join(HOME, '.shuvix'))).toBe(false)
  })
})

describe('CT-PA SHUVIX_CONFIG_DIR 覆盖与回退', () => {
  it('CT-PA-01 合法绝对路径覆盖配置根及所有下游目录，读路径不自动建目录，getUserConfigDir 创建目录，getSharedSkillsDirs 不被覆盖', () => {
    const tmpBase = mkdtempSync(join(tmpdir(), 'shuvix-config-override-'))
    try {
      const rawOverride = `  ${join(tmpBase, 'nested', '..', 'cfg')}  `
      const expectedRoot = resolve(tmpBase, 'cfg')
      process.env.SHUVIX_CONFIG_DIR = rawOverride

      expect(getShuvixConfigRoot()).toBe(expectedRoot)
      expect(getDefaultAgentsDir()).toBe(join(expectedRoot, 'agents'))
      expect(getDefaultPoliciesDir()).toBe(join(expectedRoot, 'policies'))
      expect(getDefaultHooksDir()).toBe(join(expectedRoot, 'hooks'))
      expect(getDefaultBotsDir()).toBe(join(expectedRoot, 'bots'))
      expect(getDefaultSkillsDir()).toBe(join(expectedRoot, 'skills'))
      expect(getUserKnowledgeRootDir()).toBe(join(expectedRoot, 'knowledge'))
      expect(getShuvixKnowledgeRootDir()).toBe(join(expectedRoot, 'knowledge-shuvix'))
      expect(getLibraryFilesDir()).toBe(join(expectedRoot, 'library', 'files'))
      expect(getSessionArtifactsDir('sess-1')).toBe(join(expectedRoot, 'artifacts', 'sess-1'))
      expect(widgetDirPath('my-widget')).toBe(join(expectedRoot, 'widgets', 'my-widget'))
      expect(getWidgetsDataDir()).toBe(join(expectedRoot, 'widgets-data'))

      // 读路径不自动建目录
      expect(existsSync(expectedRoot)).toBe(false)

      // getUserConfigDir 自动创建配置根目录
      expect(getUserConfigDir()).toBe(expectedRoot)
      expect(existsSync(expectedRoot)).toBe(true)

      // getWidgetsDir 同样在覆盖目录下懒创建 widgets
      expect(getWidgetsDir()).toBe(join(expectedRoot, 'widgets'))
      expect(existsSync(join(expectedRoot, 'widgets'))).toBe(true)

      // getSharedSkillsDirs 仍指向 homedir() 下 .claude / .agents（不被 SHUVIX_CONFIG_DIR 覆盖）
      expect(getSharedSkillsDirs()).toStrictEqual({
        claude: join(HOME, '.claude', 'skills'),
        agents: join(HOME, '.agents', 'skills')
      })
    } finally {
      rmSync(tmpBase, { recursive: true, force: true })
    }
  })

  it('CT-PA-02 非法或未设置 SHUVIX_CONFIG_DIR 回退至 ~/.shuvix', () => {
    const fallback = join(HOME, '.shuvix')
    for (const bad of ['./config', 'config', '../config', '~/.shuvix', '', '   ']) {
      process.env.SHUVIX_CONFIG_DIR = bad
      expect(getShuvixConfigRoot(), JSON.stringify(bad)).toBe(fallback)
    }
    delete process.env.SHUVIX_CONFIG_DIR
    expect(getShuvixConfigRoot()).toBe(fallback)
  })
})
