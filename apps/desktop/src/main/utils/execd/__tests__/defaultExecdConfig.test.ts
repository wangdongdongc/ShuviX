/**
 * 外部默认 `shuvix-execd` 配置解析、端点解析、脱敏与容器模式强制校验单测（B-01..B-05 / B-07）。
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_EXECD_ALLOW_INSECURE_ENV,
  DEFAULT_EXECD_ISOLATED_ENV,
  DEFAULT_EXECD_PSK_ENV,
  DEFAULT_EXECD_PSK_FILE_ENV,
  DEFAULT_EXECD_SKILLS_DIR_ENV,
  DEFAULT_EXECD_TEMP_DIR_ENV,
  DEFAULT_EXECD_TOKEN_ENV,
  DEFAULT_EXECD_URL_ENV,
  WORKSPACE_DIR_ENV_KEY,
  hasExternalDefaultExecd,
  resolveDefaultExecdConfig,
  toPublicRemoteExecdConfig,
  validateContainerExecdConfig
} from '../defaultExecdConfig'
import { parseExecdEndpoint } from '../nodeTransports'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const VALID_PSK_UPPER = '0123456789ABCDEF'.repeat(4)
const VALID_PSK_LOWER = VALID_PSK_UPPER.toLowerCase()

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      chmodSync(join(dir, 'unreadable.psk'), 0o600)
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('外部默认 shuvix-execd 配置解析与脱敏（B-01..B-05 / B-07）', () => {
  it('B-01 未设置或空白 SHUVIX_DEFAULT_EXECD_URL 时返回 false / null', () => {
    for (const env of [{}, { [DEFAULT_EXECD_URL_ENV]: '' }, { [DEFAULT_EXECD_URL_ENV]: '   ' }]) {
      expect(hasExternalDefaultExecd(env)).toBe(false)
      expect(resolveDefaultExecdConfig(env)).toBeNull()
    }
    expect(hasExternalDefaultExecd({ [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767' })).toBe(true)
  })

  it('B-02 parseExecdEndpoint 解析 TCP（含 IPv6 去括号）与绝对 Unix 路径，拒绝非法格式', () => {
    expect(parseExecdEndpoint('tcp://shuvix-runner:7767')).toEqual({
      kind: 'tcp',
      host: 'shuvix-runner',
      port: 7767,
      label: 'tcp://shuvix-runner:7767'
    })
    expect(parseExecdEndpoint('  tcp://127.0.0.1:7767  ')).toEqual({
      kind: 'tcp',
      host: '127.0.0.1',
      port: 7767,
      label: 'tcp://127.0.0.1:7767'
    })
    // IPv6：host 去方括号供 net.createConnection，label 保留方括号
    expect(parseExecdEndpoint('tcp://[::1]:7767')).toEqual({
      kind: 'tcp',
      host: '::1',
      port: 7767,
      label: 'tcp://[::1]:7767'
    })
    expect(parseExecdEndpoint('tcp://[2001:db8::1]:8443')).toEqual({
      kind: 'tcp',
      host: '2001:db8::1',
      port: 8443,
      label: 'tcp://[2001:db8::1]:8443'
    })
    // 绝对 Unix Domain Socket
    expect(parseExecdEndpoint('unix:///run/shuvix/execd.sock')).toEqual({
      kind: 'unix',
      path: '/run/shuvix/execd.sock',
      label: 'unix:///run/shuvix/execd.sock'
    })

    // 非法输入全部拒绝
    const invalidInputs = [
      '',
      '   ',
      '127.0.0.1:7767',
      'shuvix-runner:7767',
      'http://shuvix-runner:7767',
      'ws://shuvix-runner:7767',
      'unix://',
      'unix://relative.sock',
      'unix://./execd.sock',
      'tcp://shuvix-runner',
      'tcp://shuvix-runner:0',
      'tcp://shuvix-runner:65536',
      'tcp://shuvix-runner:abc',
      'tcp://:7767'
    ]
    for (const raw of invalidInputs) {
      expect(() => parseExecdEndpoint(raw), `parseExecdEndpoint(${JSON.stringify(raw)})`).toThrow()
    }
  })

  it('B-03 PSK 与 PSK_FILE 校验及互斥（64 hex 归一小写、非法长度/字符抛错、冲突抛错、不可读文件抛错）', () => {
    const dir = makeTempDir('shuvix-psk-')
    const validFile = join(dir, 'psk')
    writeFileSync(validFile, `  ${VALID_PSK_UPPER}\n`, 'utf8')

    // 环境变量 PSK：大小写混合归一小写
    const fromEnv = resolveDefaultExecdConfig({
      [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
      [DEFAULT_EXECD_PSK_ENV]: `  ${VALID_PSK_UPPER}  `
    })
    expect(fromEnv?.pskHex).toBe(VALID_PSK_LOWER)
    expect(fromEnv?.authMode).toBe('psk')

    // 文件 PSK：自动 trim 与归一小写
    const fromFile = resolveDefaultExecdConfig({
      [DEFAULT_EXECD_URL_ENV]: 'unix:///run/shuvix/execd.sock',
      [DEFAULT_EXECD_PSK_FILE_ENV]: validFile
    })
    expect(fromFile?.pskHex).toBe(VALID_PSK_LOWER)
    expect(fromFile?.authMode).toBe('psk')

    // 互斥：同时设置 PSK 与 PSK_FILE 抛错
    expect(() =>
      resolveDefaultExecdConfig({
        [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
        [DEFAULT_EXECD_PSK_ENV]: VALID_PSK_LOWER,
        [DEFAULT_EXECD_PSK_FILE_ENV]: validFile
      })
    ).toThrow(/Cannot set both/i)

    // 非法 PSK 长度或字符
    for (const badPsk of ['short', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) {
      expect(
        () =>
          resolveDefaultExecdConfig({
            [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
            [DEFAULT_EXECD_PSK_ENV]: badPsk
          }),
        `badPsk=${badPsk}`
      ).toThrow(/Invalid PSK/i)
    }

    // 文件内容非法
    const badFile = join(dir, 'bad.psk')
    writeFileSync(badFile, 'not-valid-hex\n', 'utf8')
    expect(() =>
      resolveDefaultExecdConfig({
        [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
        [DEFAULT_EXECD_PSK_FILE_ENV]: badFile
      })
    ).toThrow(/Invalid PSK/i)

    // 不存在的文件
    expect(() =>
      resolveDefaultExecdConfig({
        [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
        [DEFAULT_EXECD_PSK_FILE_ENV]: join(dir, 'missing.psk')
      })
    ).toThrow(/Failed to read/i)

    // 不可读文件（非 root POSIX）
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const unreadable = join(dir, 'unreadable.psk')
      writeFileSync(unreadable, VALID_PSK_LOWER, 'utf8')
      chmodSync(unreadable, 0o000)
      expect(() =>
        resolveDefaultExecdConfig({
          [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
          [DEFAULT_EXECD_PSK_FILE_ENV]: unreadable
        })
      ).toThrow(/Failed to read/i)
    }
  })

  it('B-04 authMode、SHUVIX_DEFAULT_EXECD_ISOLATED 布尔解析与 POSIX 绝对路径规范化', () => {
    // authMode: psk > token > none
    expect(
      resolveDefaultExecdConfig({
        [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
        [DEFAULT_EXECD_PSK_ENV]: VALID_PSK_LOWER,
        [DEFAULT_EXECD_TOKEN_ENV]: 'tok'
      })?.authMode
    ).toBe('psk')
    expect(
      resolveDefaultExecdConfig({
        [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
        [DEFAULT_EXECD_TOKEN_ENV]: 'tok'
      })?.authMode
    ).toBe('token')
    expect(
      resolveDefaultExecdConfig({
        [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767'
      })?.authMode
    ).toBe('none')

    // isolated 布尔解析
    for (const truthy of ['1', 'true', 'TRUE', 'yes', 'YES', '  True  ']) {
      expect(
        resolveDefaultExecdConfig({
          [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
          [DEFAULT_EXECD_ISOLATED_ENV]: truthy
        })?.isolated,
        `isolated=${truthy}`
      ).toBe(true)
    }
    for (const falsy of [undefined, '', '0', 'false', 'no', 'on']) {
      expect(
        resolveDefaultExecdConfig({
          [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
          [DEFAULT_EXECD_ISOLATED_ENV]: falsy
        })?.isolated,
        `isolated=${String(falsy)}`
      ).toBe(false)
    }

    // SHUVIX_WORKSPACE_DIR / SHUVIX_DEFAULT_EXECD_TEMP_DIR 规范化
    const norm = resolveDefaultExecdConfig({
      [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
      [WORKSPACE_DIR_ENV_KEY]: '  /workspace///  ',
      [DEFAULT_EXECD_TEMP_DIR_ENV]: '/var/tmp/shuvix/'
    })
    expect(norm?.workspaceRoot).toBe('/workspace')
    expect(norm?.tempDir).toBe('/var/tmp/shuvix')

    // 根目录 `/` 保留 `/`；相对路径与空串忽略为 undefined
    const rootAndRel = resolveDefaultExecdConfig({
      [DEFAULT_EXECD_URL_ENV]: 'tcp://runner:7767',
      [WORKSPACE_DIR_ENV_KEY]: '///',
      [DEFAULT_EXECD_TEMP_DIR_ENV]: './relative/tmp'
    })
    expect(rootAndRel?.workspaceRoot).toBe('/')
    expect(rootAndRel?.tempDir).toBeUndefined()
  })

  it('B-05 validateContainerExecdConfig fail-closed：缺 URL / 缺 PSK 抛错，ALLOW_INSECURE=1 放行，合法 PSK/PSK_FILE 通过', () => {
    const dir = makeTempDir('shuvix-container-cfg-')
    const pskFile = join(dir, 'psk')
    writeFileSync(pskFile, VALID_PSK_LOWER, 'utf8')

    // 缺 URL
    expect(() => validateContainerExecdConfig({})).toThrow(/requires an external shuvix-execd/i)

    // 有 URL 但缺 PSK 且未开 ALLOW_INSECURE
    expect(() =>
      validateContainerExecdConfig({
        [DEFAULT_EXECD_URL_ENV]: 'tcp://shuvix-runner:7767'
      })
    ).toThrow(/requires PSK authentication/i)

    // ALLOW_INSECURE=1 放行
    const insecure = validateContainerExecdConfig({
      [DEFAULT_EXECD_URL_ENV]: 'tcp://shuvix-runner:7767',
      [DEFAULT_EXECD_ALLOW_INSECURE_ENV]: '1'
    })
    expect(insecure.endpoint).toBe('tcp://shuvix-runner:7767')
    expect(insecure.authMode).toBe('none')

    // 带合法 PSK 通过
    const withPsk = validateContainerExecdConfig({
      [DEFAULT_EXECD_URL_ENV]: 'tcp://shuvix-runner:7767',
      [DEFAULT_EXECD_PSK_ENV]: VALID_PSK_UPPER
    })
    expect(withPsk.pskHex).toBe(VALID_PSK_LOWER)
    expect(withPsk.authMode).toBe('psk')

    // 带合法 PSK_FILE 通过
    const withPskFile = validateContainerExecdConfig({
      [DEFAULT_EXECD_URL_ENV]: 'unix:///run/shuvix/execd.sock',
      [DEFAULT_EXECD_PSK_FILE_ENV]: pskFile
    })
    expect(withPskFile.pskHex).toBe(VALID_PSK_LOWER)
    expect(withPskFile.authMode).toBe('psk')
  })

  it('B-07 toPublicRemoteExecdConfig 严禁暴露 pskHex / authToken 键或明文值', () => {
    const cfg = resolveDefaultExecdConfig({
      [DEFAULT_EXECD_URL_ENV]: 'tcp://shuvix-runner:7767',
      [DEFAULT_EXECD_PSK_ENV]: VALID_PSK_LOWER,
      [DEFAULT_EXECD_TOKEN_ENV]: 'top-secret-auth-token',
      [DEFAULT_EXECD_ISOLATED_ENV]: 'true',
      [WORKSPACE_DIR_ENV_KEY]: '/workspace/',
      [DEFAULT_EXECD_TEMP_DIR_ENV]: '/tmp/remote-ws/'
    })!

    const pub = toPublicRemoteExecdConfig(cfg)
    expect(pub).toStrictEqual({
      endpoint: 'tcp://shuvix-runner:7767',
      authMode: 'psk',
      isolated: true,
      workspaceRoot: '/workspace',
      tempDir: '/tmp/remote-ws'
    })
    expect('pskHex' in pub).toBe(false)
    expect('authToken' in pub).toBe(false)
    const json = JSON.stringify(pub)
    expect(json).not.toContain('pskHex')
    expect(json).not.toContain('authToken')
    expect(json).not.toContain(VALID_PSK_LOWER)
    expect(json).not.toContain('top-secret-auth-token')
  })

  it('SK-CFG-01: SHUVIX_DEFAULT_EXECD_SKILLS_DIR 解析（绝对 POSIX 归一去尾斜杠、相对/空白忽略）与脱敏投影不泄露 PSK/Token', () => {
    const withSkillsDir = resolveDefaultExecdConfig({
      [DEFAULT_EXECD_URL_ENV]: 'tcp://shuvix-runner:7767',
      [DEFAULT_EXECD_PSK_ENV]: VALID_PSK_LOWER,
      [DEFAULT_EXECD_TOKEN_ENV]: 'secret-token-xyz',
      [DEFAULT_EXECD_SKILLS_DIR_ENV]: '  /opt/execd/skills///  '
    })!
    expect(withSkillsDir.skillsDir).toBe('/opt/execd/skills')

    // 根目录 `/` 保留 `/`
    expect(
      resolveDefaultExecdConfig({
        [DEFAULT_EXECD_URL_ENV]: 'tcp://shuvix-runner:7767',
        [DEFAULT_EXECD_SKILLS_DIR_ENV]: '///'
      })?.skillsDir
    ).toBe('/')

    // 相对路径与空白串忽略
    for (const ignored of ['', '   ', 'relative/skills', './skills', '../skills']) {
      expect(
        resolveDefaultExecdConfig({
          [DEFAULT_EXECD_URL_ENV]: 'tcp://shuvix-runner:7767',
          [DEFAULT_EXECD_SKILLS_DIR_ENV]: ignored
        })?.skillsDir,
        `skillsDir=${JSON.stringify(ignored)}`
      ).toBeUndefined()
    }

    // toPublicRemoteExecdConfig 不泄露 PSK / Token
    const pub = toPublicRemoteExecdConfig(withSkillsDir)
    expect('pskHex' in pub).toBe(false)
    expect('authToken' in pub).toBe(false)
    expect(JSON.stringify(pub)).not.toContain(VALID_PSK_LOWER)
    expect(JSON.stringify(pub)).not.toContain('secret-token-xyz')
  })
})
