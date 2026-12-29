/**
 * CT-07: 运行环境进入资料库与技能分层相关的三语 i18n 契约。
 */
import { describe, expect, it } from 'vitest'
import en from '../i18n/locales/en.json'
import ja from '../i18n/locales/ja.json'
import zh from '../i18n/locales/zh.json'

function getByPath(bundle: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], bundle)
}

const REQUIRED_KEYS = [
  'sidebar.builtinSkillsGroup',
  'sidebar.manageEnvSkills',
  'library.environmentsTab',
  'runtimeEnv.configureEnv',
  'runtimeEnv.envInfo',
  'runtimeEnv.skillsSection',
  'runtimeEnv.skillsOfflineHint',
  'runtimeEnv.skillsErrorHint',
  'runtimeEnv.skillsEmpty',
  'runtimeEnv.addSkillDir',
  'runtimeEnv.skillDirPathLabel',
  'runtimeEnv.copyPath',
  'runtimeEnv.editDialogTitle'
] as const

const REMOVED_KEYS = ['experimental.hintRuntimeEnvironments', 'runtimeEnv.previewNotice'] as const

const BUNDLES = { zh, en, ja } as const

describe('CT-07 runtimeEnv library & skill layering i18n keys', () => {
  it('all new keys exist as non-empty strings across zh/en/ja', () => {
    for (const key of REQUIRED_KEYS) {
      for (const [lang, bundle] of Object.entries(BUNDLES)) {
        const value = getByPath(bundle, key)
        expect(value, `${lang}:${key}`).toBeTypeOf('string')
        expect((value as string).trim(), `${lang}:${key}`).not.toBe('')
      }
    }
  })

  it('removed preview / experimental runtimeEnvironments keys are absent in zh/en/ja', () => {
    for (const key of REMOVED_KEYS) {
      for (const [lang, bundle] of Object.entries(BUNDLES)) {
        expect(getByPath(bundle, key), `${lang}:${key}`).toBeUndefined()
      }
    }
  })
})
