import { describe, expect, it } from 'vitest'
import {
  KNOWLEDGE_BUILTIN_PROJECT_ID,
  KNOWLEDGE_PROJECT_ID,
  KNOWLEDGE_USER_PROJECT_ID
} from '@shuvix/chat-protocol/knowledge'
import { titleFromPath } from '../../conceptFile'
import {
  createKnowledgePaths,
  posixJoin,
  resolveKnowledgeNoteAbsPath,
  resolveKnowledgeNoteTarget,
  type KnowledgePaths
} from '../paths'

function makePaths(opts: { language?: string; existingDirs?: readonly string[] } = {}): {
  paths: KnowledgePaths
  setLanguage: (next: string) => void
  dirs: Set<string>
} {
  const dirs = new Set(opts.existingDirs ?? ['/builtin/shuvix/en', '/builtin/shuvix/zh'])
  let lang = opts.language ?? 'en'
  const paths = createKnowledgePaths({
    getUserRoot: () => '/user-kb',
    getShuvixRoot: () => '/shuvix-kb',
    getBuiltinRoot: () => '/builtin',
    join: posixJoin,
    dirExists: (p) => dirs.has(p),
    language: () => lang,
    builtinDisplayName: () => 'ShuviX Manual'
  })
  return {
    paths,
    setLanguage(next: string) {
      lang = next
    },
    dirs
  }
}

describe('knowledge/core/paths · notePaths', () => {
  it('KN-C-01 resolveKnowledgeNoteTarget 映射四类合法根并处理 title 回落', () => {
    const { paths } = makePaths({ language: 'en' })

    // 1. 项目库
    const proj = resolveKnowledgeNoteTarget(paths, 'projects/proj-1/a/b.md', '  Custom Title  ')
    expect(proj).toEqual({
      bundle: 'projects/proj-1',
      rel: 'a/b.md',
      entryId: 'projects/proj-1/a/b.md',
      carrierProjectId: KNOWLEDGE_PROJECT_ID,
      notebookPath: 'projects/proj-1/a/b.md',
      title: 'Custom Title',
      readonly: false
    })

    // 2. Bot 库（纯空白 title 回落 titleFromPath）
    const bot = resolveKnowledgeNoteTarget(paths, 'bots/daily-helper/note.md', '   ')
    expect(bot).toEqual({
      bundle: 'bots/daily-helper',
      rel: 'note.md',
      entryId: 'bots/daily-helper/note.md',
      carrierProjectId: KNOWLEDGE_PROJECT_ID,
      notebookPath: 'bots/daily-helper/note.md',
      title: titleFromPath('bots/daily-helper/note.md'),
      readonly: false
    })

    // 3. 用户库（剥离 knowledge/ 前缀，缺省 title 回落 titleFromPath）
    const user = resolveKnowledgeNoteTarget(paths, 'knowledge/my-notes/sub/guide-intro.md')
    expect(user).toEqual({
      bundle: 'knowledge/my-notes',
      rel: 'sub/guide-intro.md',
      entryId: 'knowledge/my-notes/sub/guide-intro.md',
      carrierProjectId: KNOWLEDGE_USER_PROJECT_ID,
      notebookPath: 'my-notes/sub/guide-intro.md',
      title: titleFromPath('knowledge/my-notes/sub/guide-intro.md'),
      readonly: false
    })

    // 4. 内置库（readonly: true，notebookPath 仅保留库内相对路径）
    const builtin = resolveKnowledgeNoteTarget(paths, 'builtin/shuvix/guides/md.md')
    expect(builtin).toEqual({
      bundle: 'builtin/shuvix',
      rel: 'guides/md.md',
      entryId: 'builtin/shuvix/guides/md.md',
      carrierProjectId: KNOWLEDGE_BUILTIN_PROJECT_ID,
      notebookPath: 'guides/md.md',
      title: titleFromPath('builtin/shuvix/guides/md.md'),
      readonly: true
    })
  })

  it('KN-C-02 resolveKnowledgeNoteTarget 路径归一与内置手册语言切换/回落', () => {
    const { paths, setLanguage, dirs } = makePaths({
      language: 'zh-CN',
      existingDirs: ['/builtin/shuvix/en', '/builtin/shuvix/zh']
    })

    // 反斜杠、前导 / 与 ./、重复 //、尾随 / 全部归一
    const messy = resolveKnowledgeNoteTarget(paths, './//projects\\p1//sub\\doc.md/')
    expect(messy.entryId).toBe('projects/p1/sub/doc.md')
    expect(messy.notebookPath).toBe('projects/p1/sub/doc.md')
    expect(messy.carrierProjectId).toBe(KNOWLEDGE_PROJECT_ID)

    const messyUser = resolveKnowledgeNoteTarget(paths, '/./knowledge//notes\\dir//a.md//')
    expect(messyUser.entryId).toBe('knowledge/notes/dir/a.md')
    expect(messyUser.notebookPath).toBe('notes/dir/a.md')
    expect(messyUser.carrierProjectId).toBe(KNOWLEDGE_USER_PROJECT_ID)

    // zh-CN 且 zh 目录存在 → 定位到 zh
    expect(paths.builtinLanguageDir('shuvix')).toBe('zh')
    expect(paths.entryFilePath('builtin/shuvix/guides/md.md')).toBe(
      '/builtin/shuvix/zh/guides/md.md'
    )
    const zhTarget = resolveKnowledgeNoteTarget(paths, './builtin\\shuvix//guides/md.md/')
    expect(zhTarget.carrierProjectId).toBe(KNOWLEDGE_BUILTIN_PROJECT_ID)
    expect(zhTarget.notebookPath).toBe('guides/md.md')
    expect(zhTarget.readonly).toBe(true)

    // zh 目录不存在 → 回落 en
    dirs.delete('/builtin/shuvix/zh')
    expect(paths.builtinLanguageDir('shuvix')).toBe('en')
    expect(paths.entryFilePath('builtin/shuvix/guides/md.md')).toBe(
      '/builtin/shuvix/en/guides/md.md'
    )
    const fallbackTarget = resolveKnowledgeNoteTarget(paths, 'builtin/shuvix/guides/md.md')
    expect(fallbackTarget.notebookPath).toBe('guides/md.md')

    // 未知语言同样回落 en
    setLanguage('ja-JP')
    expect(paths.builtinLanguageDir('shuvix')).toBe('en')
  })

  it('KN-C-03 resolveKnowledgeNoteTarget 拒绝非法路径并抛出 Invalid knowledge path', () => {
    const { paths } = makePaths({
      language: 'zh-CN',
      existingDirs: ['/builtin/shuvix/en', '/builtin/shuvix/zh']
    })

    const invalidPaths = [
      '',
      '/',
      './',
      '../x.md',
      'projects/p1/../../x.md',
      'knowledge/base/../../escape.md',
      // 容器根
      'projects',
      'bots',
      'knowledge',
      'builtin',
      // 库目录本身
      'projects/p1',
      'bots/helper',
      'knowledge/my-base',
      'builtin/shuvix',
      // 隐藏段
      'projects/p1/.hidden.md',
      'projects/.p1/a.md',
      'bots/b1/.secret/a.md',
      'knowledge/.hidden/a.md',
      'knowledge/my-base/.git/HEAD',
      'builtin/shuvix/.meta.md',
      // 未知根
      'other/base/note.md',
      'random.md',
      // 内置非当前语言目录（当前 zh 存在，经 .. 跳到 en 目录应被 locateBundle 拒绝）
      'builtin/shuvix/../en/guides/md.md'
    ]

    for (const bad of invalidPaths) {
      expect(() => resolveKnowledgeNoteTarget(paths, bad), bad).toThrow(/Invalid knowledge path/)
    }

    // locateBundle 直接校验内置非当前语言目录也返回 null
    expect(paths.locateBundle('/builtin/shuvix/en/guides/md.md')).toBeNull()
    expect(paths.locateBundle('/builtin/shuvix/ja/guides/md.md')).toBeNull()
  })

  it('KN-C-04 resolveKnowledgeNoteAbsPath 三种承载项目合法命中（含自定义 builtinBundleName）', () => {
    const { paths } = makePaths({
      language: 'zh-CN',
      existingDirs: ['/builtin/shuvix/zh', '/builtin/custom-manual/zh']
    })

    // 项目库
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_PROJECT_ID,
        'projects/p1/docs/arch.md',
        'projects/p1/docs/arch.md'
      )
    ).toEqual({
      absPath: '/shuvix-kb/projects/p1/docs/arch.md',
      bundle: 'projects/p1',
      rel: 'docs/arch.md',
      readonly: false
    })

    // Bot 库（同样归属 KNOWLEDGE_PROJECT_ID）
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_PROJECT_ID,
        'bots/ops/playbook.md',
        'bots/ops/playbook.md'
      )
    ).toEqual({
      absPath: '/shuvix-kb/bots/ops/playbook.md',
      bundle: 'bots/ops',
      rel: 'playbook.md',
      readonly: false
    })

    // 用户库
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_USER_PROJECT_ID,
        'personal/sub/idea.md',
        'personal/sub/idea.md'
      )
    ).toEqual({
      absPath: '/user-kb/personal/sub/idea.md',
      bundle: 'knowledge/personal',
      rel: 'sub/idea.md',
      readonly: false
    })

    // 内置库（默认 shuvix）
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_BUILTIN_PROJECT_ID,
        'guides/md.md',
        'guides/md.md'
      )
    ).toEqual({
      absPath: '/builtin/shuvix/zh/guides/md.md',
      bundle: 'builtin/shuvix',
      rel: 'guides/md.md',
      readonly: true
    })

    // 内置库（自定义 builtinBundleName）
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_BUILTIN_PROJECT_ID,
        'intro/start.md',
        'intro/start.md',
        'custom-manual'
      )
    ).toEqual({
      absPath: '/builtin/custom-manual/zh/intro/start.md',
      bundle: 'builtin/custom-manual',
      rel: 'intro/start.md',
      readonly: true
    })
  })

  it('KN-C-05 resolveKnowledgeNoteAbsPath fail-closed 守卫拒绝空值、不匹配、非规范形、错配根与隐藏段', () => {
    const { paths } = makePaths({ language: 'en' })

    // 空 / null / undefined notebookPath
    expect(resolveKnowledgeNoteAbsPath(paths, KNOWLEDGE_PROJECT_ID, '', '')).toBeNull()
    expect(
      resolveKnowledgeNoteAbsPath(paths, KNOWLEDGE_PROJECT_ID, null, 'projects/p1/a.md')
    ).toBeNull()
    expect(
      resolveKnowledgeNoteAbsPath(paths, KNOWLEDGE_PROJECT_ID, undefined, 'projects/p1/a.md')
    ).toBeNull()

    // requestedPath !== notebookPath
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_PROJECT_ID,
        'projects/p1/a.md',
        'projects/p1/b.md'
      )
    ).toBeNull()

    // 非规范形（即使 notebookPath === requestedPath）
    for (const nonCanonical of [
      '/projects/p1/a.md',
      './projects/p1/a.md',
      'projects//p1/a.md',
      'projects\\p1\\a.md',
      'projects/p1/a.md/'
    ]) {
      expect(
        resolveKnowledgeNoteAbsPath(paths, KNOWLEDGE_PROJECT_ID, nonCanonical, nonCanonical),
        nonCanonical
      ).toBeNull()
    }

    // 未知 carrierProjectId
    for (const unknownCarrier of ['regular-project', '', null, undefined]) {
      expect(
        resolveKnowledgeNoteAbsPath(paths, unknownCarrier, 'projects/p1/a.md', 'projects/p1/a.md'),
        String(unknownCarrier)
      ).toBeNull()
    }

    // 跨根类型错配
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_PROJECT_ID,
        'knowledge/notes/a.md',
        'knowledge/notes/a.md'
      )
    ).toBeNull()
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_PROJECT_ID,
        'builtin/shuvix/a.md',
        'builtin/shuvix/a.md'
      )
    ).toBeNull()
    expect(
      resolveKnowledgeNoteAbsPath(paths, KNOWLEDGE_PROJECT_ID, 'other/p1/a.md', 'other/p1/a.md')
    ).toBeNull()
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_USER_PROJECT_ID,
        'only-base-name',
        'only-base-name'
      )
    ).toBeNull()

    // 容器根、库目录本身与隐藏段
    expect(
      resolveKnowledgeNoteAbsPath(paths, KNOWLEDGE_PROJECT_ID, 'projects/p1', 'projects/p1')
    ).toBeNull()
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_PROJECT_ID,
        'projects/p1/.secret.md',
        'projects/p1/.secret.md'
      )
    ).toBeNull()
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_USER_PROJECT_ID,
        '.hidden/note.md',
        '.hidden/note.md'
      )
    ).toBeNull()
    expect(
      resolveKnowledgeNoteAbsPath(
        paths,
        KNOWLEDGE_BUILTIN_PROJECT_ID,
        '.hidden/guide.md',
        '.hidden/guide.md'
      )
    ).toBeNull()
  })

  it('KN-C-06 resolveKnowledgeNoteAbsPath 拦截跨同根兄弟库及目录内 .. 穿越（即使 notebookPath === requestedPath）', () => {
    const { paths } = makePaths({ language: 'en' })

    const traversalCases: Array<[string, string]> = [
      [KNOWLEDGE_PROJECT_ID, 'projects/p1/../p2/secret.md'],
      [KNOWLEDGE_PROJECT_ID, 'bots/b1/../b2/secret.md'],
      [KNOWLEDGE_PROJECT_ID, 'projects/p1/sub/../a.md'],
      [KNOWLEDGE_USER_PROJECT_ID, 'base1/../base2/secret.md'],
      [KNOWLEDGE_USER_PROJECT_ID, 'base1/sub/../a.md'],
      [KNOWLEDGE_BUILTIN_PROJECT_ID, 'sub/../a.md'],
      [KNOWLEDGE_BUILTIN_PROJECT_ID, '../en/guides/md.md']
    ]

    for (const [carrier, p] of traversalCases) {
      expect(resolveKnowledgeNoteAbsPath(paths, carrier, p, p), `${carrier}:${p}`).toBeNull()
    }
  })
})
