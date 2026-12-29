/**
 * 侧栏「技能」分组的 UI 呈现（薄 DOM 层，经 harness/pages）—— 原「设置 → 技能」tab 搬到前台
 * 之后的同一批用例。
 *
 * 这一组比智能体那组**多一层**，因为技能是**目录**而不是单文件（`SKILL.md` 旁边还有
 * `references/`）：内置技能平铺在最前面（不占文件夹行，行首一把锁、只读）→ 用户添加的外部目录（文件夹行，按添加
 * 顺序）→ **默认目录的技能平铺，不占文件夹行**（它是「你自己的技能」那一摞，多包一层只是多一次
 * 点击）。项目级技能刻意不列 —— 它随当前会话的项目变，而这一组是全局的。点任一行打开的是那个
 * 技能 `SKILL.md` 的**笔记本会话**（承载项目见 chat-protocol/skillNotes：默认 / 内置 / 每个外部
 * 目录各一个），与 Bots、智能体档案、知识库条目同一条路。技能比它们多一样东西：**两级启用开关**
 * （单个技能 + 整个目录），收在右键 / ⋮ 菜单里，禁用的行变淡。移除一个外部目录会连同它的承载
 * 项目与那些笔记会话一并清掉。
 *
 * ⚠️ **内置技能目录是本仓的真目录**：隔离实例只换了 HOME，`getBuiltinSkillsDir()` 的未打包分支
 * 指的仍是 `apps/desktop/resources/skills/<lang>`。所以这份 spec **只读它，绝不写**，也绝不写
 * 「试着往内置技能里写、断言被拒」这类用例 —— 闸门若回归，那种用例会改掉产品源码本身。
 * SK-4 里那条「字节与 mtime 都没变」既是断言也是护栏：任何一次意外的自动保存都在那里现形。
 *
 * ⚠️ 界面语言**显式钉死**（beforeAll 钉 en，SK-13 再切 zh），不跟系统语言走：内置技能按语言
 * 分**目录**（`skills/<lang>/`），正文与描述三语各一份，不钉死就只能断「是三语里的某一句」。
 *
 * 外部目录的「选目录」那一步是 OS 级模态（`dialog.showOpenDialog`），CDP 驱动不了 ——
 * bootstrap.cjs 把 `skill:pickExternalDir` 换成了读 `window.__E2E_SKILL_DIR_PICK` 的桩，
 * 于是「选目录 → 取名框 → 落地」整条流程仍走产品代码（刻意不在 e2e 里直接调 addExternalDir）。
 *
 * 分组是懒扫的：经宿主落盘的写入（开关 / 增删目录 / 删除技能 / 笔记本自动保存）广播
 * `skill.changed` 自动重扫；绕过宿主直接写盘的（SK-15 的 writeFileSync 种子）要走组头菜单的
 * 「刷新」。两级开关的语义本身在 skillServiceGroups.test.ts 走 IPC/文件系统断言，这里不重复。
 *
 * 与别的智能体共用的 `~/.claude/skills` / `~/.agents/skills`（SK-17..19）由宿主固定列出：排在内置
 * 之后、外部目录之前，行上是路径写法，**整组缺省关着**，移不掉，里面的技能照常可编辑。SK-1 钉着
 * 确切的目录清单，所以它们的种子在最后才写进隔离实例的假 HOME（同 SK-15，走「刷新」）；那份语义
 * （opt-in 开关、早先外部目录的让位、准入）在 skillServiceShared.test.ts，这里只看 UI 走通。
 *
 * 用例间有顺序依赖：同一个主窗口一路点下去。
 */
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import {
  SKILL_BUILTIN_PROJECT_ID,
  SKILL_DEFAULT_PROJECT_ID,
  skillExternalProjectId
} from '@shuvix/chat-protocol/skillNotes'
import { sleep, until } from '../../harness/cdp'
import { launchApp, type E2EApp } from '../../harness/launch'
import {
  confirmPane,
  envSkillsSidebarPane,
  registryNotePane,
  sidebarPane,
  skillsSidebarPane,
  type EnvSkillsSidebarPane,
  type RegistryNotePane,
  type SkillsSidebarPane
} from '../../harness/pages'
import {
  createProject,
  registryNoteSessions,
  seedExternalSkillDir,
  seedSkillIn,
  waitRendererReady
} from '../../harness/seed'

/** 内置那份技能（本仓真目录里唯一的一个）—— 只读它 */
const BUILTIN_SKILL = 'builtin:drawing'

interface SkillNote {
  id: string
  projectId: string | null
  notebookPath: string
  workingDirectory: string
}

interface SkillShot {
  name: string
  source: string
  basePath: string
  isEnabled: boolean
}

interface GroupShot {
  dirName: string
  dirPath: string
  isDefault: boolean
  isEnabled: boolean
  skills: SkillShot[]
}

let app: E2EApp
/** 控制面「资料库 → 配置 → 内置技能」分组 */
let builtinPane: SkillsSidebarPane
/** 执行面「资料库 → 环境 → 本机」自定义技能分组 */
let envPane: EnvSkillsSidebarPane
let note: RegistryNotePane
/** `~/.shuvix/skills` —— 默认目录（可写） */
let skillsDir = ''
/** 外部目录的绝对路径 */
const extDirs: Record<string, string> = {}

/** IPC 直问宿主：这个技能的笔记本是哪一条会话（幂等，已开则复用） */
const openNote = (name: string): Promise<SkillNote> =>
  app.main.eval<SkillNote>(
    `window.api.skill.openNote(${JSON.stringify({ name })}).then((s) => ({
      id: s.id,
      projectId: s.projectId,
      notebookPath: (s.settings && s.settings.notebookPath) || '',
      workingDirectory: s.workingDirectory || ''
    }))`
  )

const listSkills = (): Promise<SkillShot[]> =>
  app.main.eval<SkillShot[]>(
    `window.api.skill.list().then((ss) => ss.map((s) => ({
      name: s.name, source: s.source, basePath: s.basePath, isEnabled: s.isEnabled
    })))`
  )

const listGroups = (): Promise<GroupShot[]> =>
  app.main.eval<GroupShot[]>(
    `window.api.skill.listGrouped().then((gs) => gs.map((g) => ({
      dirName: g.dirName, dirPath: g.dirPath, isDefault: g.isDefault, isEnabled: g.isEnabled,
      skills: g.skills.map((s) => ({
        name: s.name, source: s.source, basePath: s.basePath, isEnabled: s.isEnabled
      }))
    })))`
  )

const sessionIds = (): Promise<string[]> =>
  app.main.eval<string[]>(`window.api.session.list().then((ss) => ss.map((s) => s.id))`)

/**
 * 一份 md 正文里第一行**纯散文** —— 拿它当「读到的是盘上这一份」的特征串。
 * 标题 / 列表 / 引用的行首标记与行内的 `code`、**bold** 在 live-preview 里都会被吃掉，
 * 所以带任何 markdown 记号的行都不能拿来比对 `.cm-content` 的文字。
 */
const bodyMarkerOf = (filePath: string): string => {
  const body = readFileSync(filePath, 'utf8').split(/^---$/m).slice(2).join('---')
  const line = body
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '' && !/^[#>\-*\d|]/.test(l) && !/[`*_[\]<>|]/.test(l))
  if (!line) throw new Error(`no plain-prose body line in ${filePath}`)
  return line.slice(0, 60)
}

/** 组头标签 —— 渲染进程 `t()` 出来的字，拿它当「界面语言换过去了」的判据 */
const GROUP_LABEL: Record<'en' | 'zh', string> = {
  en: en.sidebar.builtinSkillsGroup,
  zh: zh.sidebar.builtinSkillsGroup
}

/**
 * 钉住界面语言。主进程的 i18n 在这次 IPC 里就换好了（getBuiltinSkillsDir 每次现读），渲染进程
 * 要等 `settings.changed` 回来才换 —— 组标签是它的判据。切语言同时广播 `skill.changed`，
 * 这一组会自己重扫，不必手动刷新。
 */
const setLanguage = async (lang: 'en' | 'zh'): Promise<void> => {
  await app.main.eval(
    `window.api.settings.set({ key: 'general.language', value: ${JSON.stringify(lang)} })`
  )
  await until(
    async () => (await builtinPane.label()) === GROUP_LABEL[lang],
    `builtin skills group label in ${lang}`
  )
}

/** 钉好「OS 选择器会选中哪个目录」（桩取走即清；没钉 = 用户按了取消） */
const armDirPicker = (path: string): Promise<unknown> =>
  app.main.eval(`window.__E2E_SKILL_DIR_PICK = ${JSON.stringify(path)}`)

beforeAll(async () => {
  app = await launchApp()
  skillsDir = join(app.home, '.shuvix', 'skills')
  mkdirSync(skillsDir, { recursive: true })

  // 默认目录的两个技能（平铺在最后那一摞）
  seedSkillIn(skillsDir, 'alpha', { description: 'alpha trigger', body: 'Alpha skill prose.' })
  seedSkillIn(skillsDir, 'beta', { description: 'beta trigger', body: 'Beta skill prose.' })

  // 两个**已在配置里**的外部目录：SK-1 要断「外部按添加顺序」，而 UI 添加那条路归 SK-8。
  // 直接写 .config.json 是种子（这个文件就是配置的唯一落点），不绕过任何被测逻辑
  extDirs['ext-a'] = seedExternalSkillDir(app, 'ext-a')
  extDirs['ext-b'] = seedExternalSkillDir(app, 'ext-b')
  writeFileSync(
    join(skillsDir, '.config.json'),
    JSON.stringify({
      disabled: [],
      disabledDirs: [],
      dirs: [
        { name: 'ext-a', path: extDirs['ext-a'] },
        { name: 'ext-b', path: extDirs['ext-b'] }
      ]
    })
  )

  // 项目级技能（SK-2 的否定断言对象）：它在盘上真的存在，只是不该进这一组
  const projectPath = join(app.home, 'proj')
  seedSkillIn(join(projectPath, '.claude', 'skills'), 'proj-only', {
    description: 'project-level skill'
  })
  await waitRendererReady(app.main)
  await createProject(app.main, { name: 'sk-project', path: projectPath })

  builtinPane = skillsSidebarPane(app.main)
  envPane = envSkillsSidebarPane(app.main, 'host')
  note = registryNotePane(app.main)
  await builtinPane.expand()
  // 隔离实例默认跟系统语言走 —— 本地化文案与「读哪一版内置技能」都得先钉死
  await setLanguage('en')
  await envPane.open()
})

afterAll(async () => {
  await app.stop()
})

describe('侧栏技能分层（控制面内置技能 + 运行环境自定义技能）', () => {
  it('SK-1 控制面仅展示内置技能（带锁、无目录行）；运行环境面板展示外部目录按添加顺序 + 默认目录平铺（无内置技能）', async () => {
    // ① 控制面「内置技能」分组：只有内置技能（行首带锁），没有外部目录行，也没有默认技能
    expect(await builtinPane.folders()).toEqual([])
    expect(await builtinPane.flatRows()).toEqual([])
    const builtin = await builtinPane.builtinRows()
    expect(builtin.map((r) => r.name)).toContain(BUILTIN_SKILL)
    expect(builtin.every((r) => !r.indented)).toBe(true)

    // ② 运行环境「本机」分组：外部目录按添加顺序 + 默认目录平铺在最后，不含内置技能
    const folders = await envPane.folders()
    expect(folders.map((f) => f.dirName)).toEqual(['ext-a', 'ext-b'])
    expect(folders.every((f) => !f.off)).toBe(true)
    expect(folders.map((f) => f.label)).toEqual(['ext-a', 'ext-b'])
    expect(folders.map((f) => f.dirName)).not.toContain('default')

    const under = await envPane.rowsUnder('ext-a')
    expect(under.map((r) => r.name)).toEqual(['ext-a:ext-a-one', 'ext-a:ext-a-two'])
    expect(under.every((r) => r.indented)).toBe(true)

    const flat = await envPane.flatRows()
    expect(flat.map((r) => r.name)).toEqual(['alpha', 'beta'])
    expect(flat.every((r) => !r.indented)).toBe(true)
    const all = (await envPane.rows()).map((r) => r.name)
    expect(all.slice(-2)).toEqual(['alpha', 'beta'])
    expect(all).not.toContain(BUILTIN_SKILL)
  })

  it('SK-2 项目级技能不列：盘上有、这一组里没有，宿主的分组清单里也没有 project 组', async () => {
    // 项目级技能随当前会话的项目变，混进这一组就看不出「当前生不生效」
    expect(existsSync(join(app.home, 'proj', '.claude', 'skills', 'proj-only', 'SKILL.md'))).toBe(
      true
    )
    expect((await envPane.rows()).some((r) => r.name.includes('proj-only'))).toBe(false)
    const groups = await listGroups()
    expect(groups.map((g) => g.dirName)).not.toContain('project')
    expect((await listSkills()).some((s) => s.source === 'project')).toBe(false)
  })

  it('SK-3 默认目录的技能：点行开这份 SKILL.md 的笔记本（可编辑），再点复用同一条会话', async () => {
    await envPane.openSkill('alpha')
    expect(await envPane.activeRow()).toBe('alpha')

    // ① IPC 先行：会话挂在默认目录的载体下，notebookPath 带一层目录名
    const opened = await openNote('alpha')
    expect(opened.projectId).toBe(SKILL_DEFAULT_PROJECT_ID)
    expect(opened.notebookPath).toBe('alpha/SKILL.md')
    expect(opened.workingDirectory).toBe(skillsDir)

    // ② 属性卡：SKILL.md 没有 `shuvix:` 自述行，靠笔记本传 fallbackType 兜底才有这张卡
    await note.waitCard()
    expect(await note.cardBadge()).toBe('Skill')

    // ③ 正文来自盘上同一路径
    await note.waitBody(bodyMarkerOf(join(skillsDir, 'alpha', 'SKILL.md')))

    // ④ 可写：有悬浮输入卡、编辑器可编辑（SK-4 只读那条的对照组）
    expect(await note.hasInputCard()).toBe(true)
    expect(await note.editorEditable()).toBe(true)

    // ⑤ 一份文件至多一条会话：再点一次复用，不另开
    const before = await registryNoteSessions(app.main, SKILL_DEFAULT_PROJECT_ID)
    expect(before.filter((n) => n.notebookPath === 'alpha/SKILL.md').map((n) => n.id)).toEqual([
      opened.id
    ])
    await envPane.openSkill('alpha')
    expect(await registryNoteSessions(app.main, SKILL_DEFAULT_PROJECT_ID)).toEqual(before)
  })

  /**
   * 内置技能目录是**本仓的真目录**（隔离实例只换 HOME）。这条只读它、绝不写它，也绝不写
   * 「试着往里写、断言被拒」那类用例 —— 闸门若回归，那种用例会改掉产品源码本身。
   * 挡住按键的是 `contenteditable="false"`；这一条守的是另一半：**挂载 / 失焦都不触发自动保存**。
   */
  it('SK-4 内置技能：另一个载体项目、只读（无输入卡、不可编辑），且一个字节都不写盘', async () => {
    const builtin = (await listSkills()).find((s) => s.name === BUILTIN_SKILL)!
    const filePath = join(builtin.basePath, 'SKILL.md')
    const bytesBefore = readFileSync(filePath)
    const mtimeBefore = statSync(filePath).mtimeMs

    await builtinPane.openSkill(BUILTIN_SKILL)
    expect(await builtinPane.activeRow()).toBe(BUILTIN_SKILL)

    const opened = await openNote(BUILTIN_SKILL)
    expect(opened.projectId).toBe(SKILL_BUILTIN_PROJECT_ID)
    // 内置与默认是两个载体：承载项目的 path 决定 notebookPath 相对哪个根解析
    expect(opened.projectId).not.toBe(SKILL_DEFAULT_PROJECT_ID)
    expect(opened.notebookPath).toBe('drawing/SKILL.md')
    expect(opened.workingDirectory).not.toBe(skillsDir)
    expect(builtin.basePath.startsWith(opened.workingDirectory)).toBe(true)

    await note.waitCard()
    expect(await note.cardBadge()).toBe('Skill')
    await note.waitBody(bodyMarkerOf(filePath))

    expect(await note.hasInputCard()).toBe(false)
    expect(await note.editorEditable()).toBe(false)

    // 笔记本按 200ms 防抖落盘，失焦是它的另一条提交时机 —— 两条都走一遍再等过窗口
    await app.main.eval(`(() => {
      document.querySelector('.cm-content')?.dispatchEvent(new Event('blur', { bubbles: true }))
      window.dispatchEvent(new Event('blur'))
      return true
    })()`)
    await sleep(700)
    expect(readFileSync(filePath).equals(bytesBefore)).toBe(true)
    expect(statSync(filePath).mtimeMs).toBe(mtimeBefore)
  })

  it('SK-5 技能行菜单：默认目录给删除，外部 / 内置只给开关；关掉后行变淡且 IPC 对账', async () => {
    // 删除只对默认目录开放：外部目录是用户自己的文件夹（移除来源即可），内置随包发布
    expect(await envPane.skillMenuIds('beta')).toEqual(['toggle', 'delete'])
    expect(await envPane.skillMenuIds('ext-a:ext-a-one')).toEqual(['toggle'])
    expect(await builtinPane.skillMenuIds(BUILTIN_SKILL)).toEqual(['toggle'])

    await envPane.pickSkillMenu('ext-a:ext-a-one', 'toggle')
    await until(
      async () =>
        (await envPane.rowsUnder('ext-a')).find((r) => r.name === 'ext-a:ext-a-one')?.off === true,
      'ext-a:ext-a-one dimmed'
    )
    // 行变淡不只是样式：宿主那边真的关了
    expect((await listSkills()).find((s) => s.name === 'ext-a:ext-a-one')?.isEnabled).toBe(false)
    // 同组的另一行不受牵连
    expect((await envPane.rowsUnder('ext-a')).find((r) => r.name === 'ext-a:ext-a-two')?.off).toBe(
      false
    )

    await envPane.pickSkillMenu('ext-a:ext-a-one', 'toggle')
    await until(
      async () =>
        (await envPane.rowsUnder('ext-a')).find((r) => r.name === 'ext-a:ext-a-one')?.off === false,
      'ext-a:ext-a-one back on'
    )
    expect((await listSkills()).find((s) => s.name === 'ext-a:ext-a-one')?.isEnabled).toBe(true)
  })

  it('SK-6 目录开关关掉 → 组内每一行都变淡，即使它们自己的 isEnabled 仍为 true', async () => {
    expect(await envPane.folderMenuIds('ext-a')).toEqual(['toggle', 'open-or-copy', 'remove'])

    await envPane.pickFolderMenu('ext-a', 'toggle')
    await until(
      async () => (await envPane.folders()).find((f) => f.dirName === 'ext-a')?.off === true,
      'ext-a folder dimmed'
    )
    const rows = await envPane.rowsUnder('ext-a')
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.off)).toBe(true)

    const group = (await listGroups()).find((g) => g.dirName === 'ext-a')!
    expect(group.isEnabled).toBe(false)
    expect(group.skills.map((s) => s.isEnabled)).toEqual([true, true])
    expect((await envPane.flatRows()).every((r) => !r.off)).toBe(true)

    await envPane.pickFolderMenu('ext-a', 'toggle')
    await until(
      async () => (await envPane.rowsUnder('ext-a')).every((r) => !r.off),
      'ext-a folder back on'
    )
  })

  it('SK-7 默认目录的组开关在运行环境头菜单里：切换后平铺行全部变淡', async () => {
    expect(await envPane.envMenuIds()).toEqual([
      'add-skill-dir',
      'open-default-dir',
      'toggle-default-skills',
      'refresh-skills',
      'details'
    ])

    await envPane.pickEnvMenu('toggle-default-skills')
    await until(async () => (await envPane.flatRows()).every((r) => r.off), 'default skills dimmed')
    const flat = await envPane.flatRows()
    expect(flat).toHaveLength(2)
    expect((await envPane.rowsUnder('ext-a')).every((r) => !r.off)).toBe(true)
    expect((await listGroups()).find((g) => g.isDefault)?.isEnabled).toBe(false)

    await envPane.pickEnvMenu('toggle-default-skills')
    await until(
      async () => (await envPane.flatRows()).every((r) => !r.off),
      'default skills back on'
    )
  })

  it('SK-7b 内置技能组头菜单精简（含跳转运行环境入口）且整组开关不影响默认目录', async () => {
    const builtinEnabled = async (): Promise<boolean | undefined> =>
      (await listGroups()).find((g) => g.dirName === 'builtin')?.isEnabled

    expect(await builtinPane.groupMenuIds()).toEqual([
      'toggle-builtin',
      'manage-env-skills',
      'refresh'
    ])
    expect((await builtinPane.builtinRows()).length).toBeGreaterThan(0)
    expect(await builtinEnabled()).toBe(true)

    await builtinPane.pickGroupMenu('toggle-builtin')
    await until(
      async () => (await builtinPane.builtinRows()).every((r) => r.off),
      'builtin skills dimmed'
    )
    expect(await builtinEnabled()).toBe(false)
    const flat = await envPane.flatRows()
    expect(flat).toHaveLength(2)
    expect(flat.every((r) => !r.off)).toBe(true)

    await builtinPane.pickGroupMenu('toggle-builtin')
    await until(
      async () => (await builtinPane.builtinRows()).every((r) => !r.off),
      'builtin skills back on'
    )
    expect(await builtinEnabled()).toBe(true)
  })

  it('SK-8 添加外部目录两步走：桩选择器 → 取名框预填目录名 → 落地成一行文件夹（排在已有的之后）', async () => {
    extDirs['ext-c'] = seedExternalSkillDir(app, 'ext-c')
    await armDirPicker(extDirs['ext-c'])
    await envPane.pickEnvMenu('add-skill-dir')

    const dialog = envPane.skillDirDialog()
    await dialog.waitOpen()
    expect(await dialog.path()).toBe(extDirs['ext-c'])
    expect(await dialog.name()).toBe('ext-c')
    await dialog.submit()
    await dialog.waitClosed()

    await until(
      async () => (await envPane.folders()).some((f) => f.dirName === 'ext-c'),
      'ext-c folder listed'
    )
    expect((await envPane.folders()).map((f) => f.dirName)).toEqual(['ext-a', 'ext-b', 'ext-c'])
    const rows = await envPane.rowsUnder('ext-c')
    expect(rows.map((r) => r.name)).toEqual(['ext-c:ext-c-one', 'ext-c:ext-c-two'])
    expect(rows.map((r) => r.label)).toEqual(['ext-c-one', 'ext-c-two'])
  })

  it('SK-9 重名被拒：原因原样显示在框里，对话框停留不关', async () => {
    const dupDir = seedExternalSkillDir(app, 'ext-dup')
    await armDirPicker(dupDir)
    await envPane.pickEnvMenu('add-skill-dir')

    const dialog = envPane.skillDirDialog()
    await dialog.waitOpen()
    await dialog.setName('ext-a')
    await dialog.submit()

    await until(async () => (await dialog.error()) !== '', 'rejection reason shown')
    expect(await dialog.error()).toBe('Directory name "ext-a" already exists')
    expect(await dialog.isOpen()).toBe(true)
    expect((await envPane.folders()).map((f) => f.dirName)).toEqual(['ext-a', 'ext-b', 'ext-c'])

    await dialog.cancel()
    await dialog.waitClosed()
  })

  it('SK-10 移除外部目录：它的笔记会话一并消失，别处的笔记还在；同名换个路径加回来是新的会话', async () => {
    const extNote = await openNote('ext-c:ext-c-one')
    expect(extNote.projectId).toBe(skillExternalProjectId('ext-c'))
    expect(extNote.workingDirectory).toBe(extDirs['ext-c'])
    const alphaNote = await openNote('alpha')
    expect(await sessionIds()).toEqual(expect.arrayContaining([extNote.id, alphaNote.id]))

    await envPane.pickFolderMenu('ext-c', 'remove')
    const confirm = confirmPane(app.main)
    await confirm.waitOpen()
    await confirm.confirm()

    await until(
      async () => !(await envPane.folders()).some((f) => f.dirName === 'ext-c'),
      'ext-c folder gone'
    )
    await until(async () => !(await sessionIds()).includes(extNote.id), 'ext-c note session gone')
    expect(await sessionIds()).toContain(alphaNote.id)

    const moved = seedExternalSkillDir(app, 'ext-c-moved')
    extDirs['ext-c'] = moved
    await armDirPicker(moved)
    await envPane.pickEnvMenu('add-skill-dir')
    const dialog = envPane.skillDirDialog()
    await dialog.waitOpen()
    await dialog.setName('ext-c')
    await dialog.submit()
    await dialog.waitClosed()
    await until(
      async () => (await envPane.rowsUnder('ext-c')).length > 0,
      'ext-c re-added with its skills'
    )

    const reopened = await openNote('ext-c:ext-c-moved-one')
    expect(reopened.id).not.toBe(extNote.id)
    expect(reopened.projectId).toBe(skillExternalProjectId('ext-c'))
    expect(reopened.workingDirectory).toBe(moved)
  })

  it('SK-11 删除技能只对默认目录开放：删完离开那条笔记，跨过防抖窗口后文件没被写回', async () => {
    await envPane.openSkill('beta')
    expect(await envPane.activeRow()).toBe('beta')
    const betaDir = join(skillsDir, 'beta')
    expect(existsSync(betaDir)).toBe(true)

    await envPane.pickSkillMenu('beta', 'delete')
    const confirm = confirmPane(app.main)
    await confirm.waitOpen()
    await confirm.confirm()

    await until(() => !existsSync(betaDir), 'beta skill directory removed')
    await until(async () => !(await envPane.rows()).some((r) => r.name === 'beta'), 'beta row gone')
    expect(await envPane.activeRow()).toBe(null)
    await sleep(700)
    expect(existsSync(betaDir)).toBe(false)
  })

  it('SK-12 笔记里改 name：行标签跟着变（不必手动刷新），再点这一行仍是同一条笔记', async () => {
    await envPane.openSkill('alpha')
    const before = await openNote('alpha')
    await note.waitCard()
    await note.commitField('name', 'alpha-renamed')

    await until(
      async () => (await envPane.flatRows()).some((r) => r.name === 'alpha-renamed'),
      'row label follows the rename'
    )
    const row = (await envPane.flatRows()).find((r) => r.name === 'alpha-renamed')!
    expect(row.label).toBe('alpha-renamed')

    const after = await openNote('alpha-renamed')
    expect(after.id).toBe(before.id)
    expect(after.notebookPath).toBe('alpha/SKILL.md')
    expect(existsSync(join(skillsDir, 'alpha', 'SKILL.md'))).toBe(true)
    await envPane.openSkill('alpha-renamed')
    expect(await envPane.activeRow()).toBe('alpha-renamed')
  })

  it('SK-13 切界面语言：内置那条笔记的 notebookPath 与会话 id 都不变，工作目录与正文换到 zh 那一版', async () => {
    await builtinPane.openSkill(BUILTIN_SKILL)
    const enNote = await openNote(BUILTIN_SKILL)
    const enFile = join(enNote.workingDirectory, 'drawing', 'SKILL.md')
    await note.waitBody(bodyMarkerOf(enFile))

    await setLanguage('zh')

    const zhNote = await openNote(BUILTIN_SKILL)
    expect(zhNote.id).toBe(enNote.id)
    expect(zhNote.notebookPath).toBe('drawing/SKILL.md')
    expect(zhNote.workingDirectory).not.toBe(enNote.workingDirectory)
    expect(zhNote.workingDirectory.endsWith('/zh')).toBe(true)
    const zhFile = join(zhNote.workingDirectory, 'drawing', 'SKILL.md')
    expect(existsSync(zhFile)).toBe(true)

    await envPane.openSkill('alpha-renamed')
    await builtinPane.openSkill(BUILTIN_SKILL)
    await note.waitBody(bodyMarkerOf(zhFile))
    expect(await note.bodyText()).not.toContain(bodyMarkerOf(enFile))
    expect(await note.hasInputCard()).toBe(false)
  })

  it('SK-14 三类承载项目都不进项目列表，技能笔记也不进侧栏会话列表', async () => {
    const extNote = await openNote('ext-a:ext-a-one')
    expect(extNote.projectId).toBe(skillExternalProjectId('ext-a'))

    const carriers = [
      SKILL_DEFAULT_PROJECT_ID,
      SKILL_BUILTIN_PROJECT_ID,
      skillExternalProjectId('ext-a'),
      skillExternalProjectId('ext-c')
    ]
    const projectIds = await app.main.eval<string[]>(
      `window.api.project.list().then((ps) => ps.map((p) => p.id))`
    )
    for (const id of carriers) expect(projectIds, id).not.toContain(id)

    const notes = (
      await Promise.all(carriers.map((id) => registryNoteSessions(app.main, id)))
    ).flat()
    expect(notes.length).toBeGreaterThan(0)

    await app.main.eval(`window.api.session.create({ title: 'sk14-visible-session' })`)
    const sidebar = sidebarPane(app.main)
    await until(
      async () => (await sidebar.titles()).includes('sk14-visible-session'),
      'control session listed in the sidebar'
    )
    const titles = await sidebar.titles()
    for (const n of notes) expect(titles, n.notebookPath).not.toContain(n.title)
  })

  it('SK-16 空的外部目录照样有一行：否则加错一个目录就再也移不掉（移除只长在文件夹行的菜单上）', async () => {
    const empty = join(app.home, 'external-skills', 'ext-empty')
    mkdirSync(empty, { recursive: true })
    await armDirPicker(empty)
    await envPane.pickEnvMenu('add-skill-dir')
    const dialog = envPane.skillDirDialog()
    await dialog.waitOpen()
    await dialog.submit()
    await dialog.waitClosed()

    await until(
      async () => (await envPane.folders()).some((f) => f.dirName === 'ext-empty'),
      'empty external folder listed'
    )
    await envPane.toggleFolder('ext-empty')
    expect(await envPane.rowsUnder('ext-empty')).toEqual([])

    expect(await envPane.folderMenuIds('ext-empty')).toContain('remove')
    await envPane.pickFolderMenu('ext-empty', 'remove')
    const confirm = confirmPane(app.main)
    await confirm.waitOpen()
    await confirm.confirm()
    await until(
      async () => !(await envPane.folders()).some((f) => f.dirName === 'ext-empty'),
      'empty external folder removed'
    )
  })

  it('SK-15 运行环境菜单「刷新」兜住绕过宿主的直接写盘', async () => {
    seedSkillIn(skillsDir, 'sk15-direct', { description: 'written straight to disk' })
    expect((await envPane.flatRows()).some((r) => r.name === 'sk15-direct')).toBe(false)

    await envPane.refresh()
    await until(
      async () => (await envPane.flatRows()).some((r) => r.name === 'sk15-direct'),
      'directly written skill listed after refresh'
    )
    expect((await envPane.flatRows()).find((r) => r.name === 'sk15-direct')?.indented).toBe(false)
  })

  it('SK-17 共用目录（~/.claude/skills、~/.agents/skills）：排在外部之前，路径写法、缺省关着、菜单里没有移除；链接条目不列', async () => {
    const claudeDir = join(app.home, '.claude', 'skills')
    const agentsDir = join(app.home, '.agents', 'skills')
    seedSkillIn(claudeDir, 'cc-one', { description: 'claude shared skill' })
    seedSkillIn(agentsDir, 'ag-one', { description: 'agents shared skill' })
    if (process.platform !== 'win32') {
      symlinkSync(join(agentsDir, 'ag-one'), join(claudeDir, 'ag-one'))
    }

    await envPane.refresh()
    await until(async () => {
      const names = (await envPane.folders()).map((f) => f.dirName)
      return names.includes('claude') && names.includes('agents')
    }, 'shared skill folders listed after refresh')

    const folders = await envPane.folders()
    const order = folders.map((f) => f.dirName)
    expect(order.slice(0, 2)).toEqual(['claude', 'agents'])
    const externals = ['ext-a', 'ext-b', 'ext-c']
    for (const ext of externals) {
      expect(order.indexOf(ext), ext).toBeGreaterThan(order.indexOf('agents'))
    }
    const flat = (await envPane.flatRows()).map((r) => r.name)
    expect(flat.length).toBeGreaterThan(0)
    expect((await envPane.rows()).map((r) => r.name).slice(-flat.length)).toEqual(flat)

    const claude = folders.find((f) => f.dirName === 'claude')!
    const agents = folders.find((f) => f.dirName === 'agents')!
    expect(claude.label).toBe('~/.claude/skills')
    expect(agents.label).toBe('~/.agents/skills')
    expect(claude.off).toBe(true)
    expect(agents.off).toBe(true)

    expect((await envPane.rowsUnder('claude')).map((r) => r.name)).toEqual(['claude:cc-one'])
    const agentRows = await envPane.rowsUnder('agents')
    expect(agentRows.map((r) => r.name)).toEqual(['agents:ag-one'])
    expect(agentRows.map((r) => r.label)).toEqual(['ag-one'])
    expect(agentRows.every((r) => r.off)).toBe(true)

    const menu = await envPane.folderMenuIds('agents')
    expect(menu).toEqual(['toggle', 'open-or-copy'])
    expect(menu).not.toContain('remove')

    const shared = await app.main.eval<
      Array<{ dirName: string; dirPath: string; isShared: boolean; label?: string }>
    >(
      `window.api.skill.listGrouped().then((gs) => gs.filter((g) => g.isShared).map((g) => ({
        dirName: g.dirName, dirPath: g.dirPath, isShared: g.isShared, label: g.label
      })))`
    )
    expect(shared).toEqual([
      { dirName: 'claude', dirPath: claudeDir, isShared: true, label: '~/.claude/skills' },
      { dirName: 'agents', dirPath: agentsDir, isShared: true, label: '~/.agents/skills' }
    ])
  })

  it('SK-18 从菜单打开 agents：只有它亮起来、配置记 enabledDirs；点里面的技能开可编辑的笔记（载体 __skills:agents__）', async () => {
    const agentsDir = join(app.home, '.agents', 'skills')

    await envPane.pickFolderMenu('agents', 'toggle')
    await until(
      async () => (await envPane.folders()).find((f) => f.dirName === 'agents')?.off === false,
      'agents folder enabled'
    )
    expect((await envPane.rowsUnder('agents')).every((r) => !r.off)).toBe(true)
    expect((await envPane.folders()).find((f) => f.dirName === 'claude')?.off).toBe(true)
    const config = JSON.parse(readFileSync(join(skillsDir, '.config.json'), 'utf8'))
    expect(config.enabledDirs).toEqual(['agents'])
    expect(config.disabledDirs).not.toContain('agents')

    await envPane.openSkill('agents:ag-one')
    expect(await envPane.activeRow()).toBe('agents:ag-one')

    const opened = await openNote('agents:ag-one')
    expect(opened.projectId).toBe('__skills:agents__')
    expect(opened.projectId).toBe(skillExternalProjectId('agents'))
    expect(opened.workingDirectory).toBe(agentsDir)
    expect(opened.notebookPath).toBe('ag-one/SKILL.md')

    await note.waitCard()
    await note.waitBody(bodyMarkerOf(join(agentsDir, 'ag-one', 'SKILL.md')))
    expect(await note.hasInputCard()).toBe(true)
    expect(await note.editorEditable()).toBe(true)
  })

  it('SK-19 把 ~/.agents/skills 当外部目录再加一次：取名框里显示拒绝原因、不关，目录清单不变', async () => {
    const agentsDir = join(app.home, '.agents', 'skills')
    const before = (await envPane.folders()).map((f) => f.dirName)

    await armDirPicker(agentsDir)
    await envPane.pickEnvMenu('add-skill-dir')
    const dialog = envPane.skillDirDialog()
    await dialog.waitOpen()
    expect(await dialog.path()).toBe(agentsDir)
    expect(await dialog.name()).toBe('skills')
    await dialog.submit()

    await until(async () => (await dialog.error()) !== '', 'shared-dir refusal shown')
    expect(await dialog.error()).toBe(
      '~/.agents/skills is a shared skills directory that ShuviX lists by itself'
    )
    expect(await dialog.isOpen()).toBe(true)
    expect((await envPane.folders()).map((f) => f.dirName)).toEqual(before)
    const external = await app.main.eval<Array<{ name: string; path: string }>>(
      `window.api.skill.listExternalDirs()`
    )
    expect(external.some((d) => d.path === agentsDir || d.name === 'skills')).toBe(false)

    await dialog.cancel()
    await dialog.waitClosed()
  })
})
