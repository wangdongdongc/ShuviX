/**
 * `docker/entrypoint.sh`、`docker/Dockerfile` 与容器发布/冒烟 CI 工作流契约测试：
 *
 *   CT-DK-01  entrypoint.sh 参数 fail-closed 校验（非法 PUID / PGID / SHUVIX_PORT → 退出码 1、stderr 错误前缀、不执行桩二进制）
 *   CT-DK-02  entrypoint.sh 非 root 直接执行路径（自动创建目录、参数列表与额外参数透传、环境变量校验）
 *   CT-DK-03  entrypoint.sh 空值 PUID/PGID/SHUVIX_PORT 回退缺省值（端口 7766）
 *   CT-DK-04  Dockerfile 与 release.yml / linux-headless.yml 跨文件契约守卫（含默认 SHELL / TERM 声明）
 *   CT-DK-05  entrypoint.sh SHELL / TERM 运行时默认导出与外部覆盖（POSIX only）
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'

const DESKTOP_ROOT = resolve(__dirname, '../../../..')
const REPO_ROOT = resolve(DESKTOP_ROOT, '../..')
const ENTRYPOINT = join(REPO_ROOT, 'docker', 'entrypoint.sh')
const RUNNER_ENTRYPOINT = join(REPO_ROOT, 'docker', 'runner-entrypoint.sh')
const DOCKERFILE = join(REPO_ROOT, 'docker', 'Dockerfile')
const DOCKERFILE_RUNNER = join(REPO_ROOT, 'docker', 'Dockerfile.runner')
const COMPOSE_YML = join(REPO_ROOT, 'docker', 'docker-compose.yml')
const COMPOSE_HOST_EXECD_YML = join(REPO_ROOT, 'docker', 'docker-compose.host-execd.yml')
const RELEASE_YML = join(REPO_ROOT, '.github', 'workflows', 'release.yml')
const LINUX_HEADLESS_YML = join(REPO_ROOT, '.github', 'workflows', 'linux-headless.yml')

const isWin32 = process.platform === 'win32'
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0

const tempDirs: string[] = []
const lockedFiles: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createRunnerStubBin(dir: string, name: string, captureFile: string, tag: string): string {
  const binPath = join(dir, name)
  const script = `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} -e '
const fs = require("node:fs");
const out = {
  tag: ${JSON.stringify(tag)},
  argv: process.argv.slice(1),
  env: {
    SHELL: process.env.SHELL,
    TERM: process.env.TERM,
    SHUVIX_WORKSPACE_DIR: process.env.SHUVIX_WORKSPACE_DIR
  }
};
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(out));
' -- "$@"
`
  writeFileSync(binPath, script, 'utf-8')
  chmodSync(binPath, 0o755)
  return binPath
}

/**
 * 创建一个可执行的 SHUVIX_BIN 桩脚本：把收到的参数与关心的环境变量以 JSON 写到指定文件。
 * 用当前 Node 进程执行，跨 macOS / Linux 且忠实保留带空格的参数。
 */
function createStubBin(dir: string, captureFile: string, extraEnvKeys: string[] = []): string {
  const binPath = join(dir, 'fake-shuvix')
  const extraLines = extraEnvKeys
    .map((key) => `    ${JSON.stringify(key)}: process.env[${JSON.stringify(key)}]`)
    .join(',\n')
  const extraBlock = extraLines ? `,\n${extraLines}` : ''
  const script = `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} -e '
const fs = require("node:fs");
const out = {
  argv: process.argv.slice(1),
  env: {
    SHUVIX_HEADLESS: process.env.SHUVIX_HEADLESS,
    SHUVIX_CONTAINER: process.env.SHUVIX_CONTAINER,
    SHUVIX_CONFIG_DIR: process.env.SHUVIX_CONFIG_DIR,
    SHUVIX_DATA_DIR: process.env.SHUVIX_DATA_DIR,
    SHUVIX_WORKSPACE_DIR: process.env.SHUVIX_WORKSPACE_DIR,
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME${extraBlock}
  }
};
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(out));
' -- "$@"
`
  writeFileSync(binPath, script, 'utf-8')
  chmodSync(binPath, 0o755)
  return binPath
}

afterEach(() => {
  while (lockedFiles.length > 0) {
    try {
      chmodSync(lockedFiles.pop()!, 0o600)
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('CT-DK docker/entrypoint.sh 与 CI 契约', () => {
  it.skipIf(isWin32)(
    'CT-DK-01 参数 fail-closed 校验：非法 PUID / PGID / SHUVIX_PORT 均以 1 退出且绝不执行 SHUVIX_BIN',
    () => {
      const work = makeTempDir('shuvix-dk-invalid-')
      const captureFile = join(work, 'executed.json')
      const stubBin = createStubBin(work, captureFile)

      const invalidCases: Array<{ label: string; env: Record<string, string> }> = [
        // 非法 PUID
        ...['abc', '-1', '1000.5', '1000a', ' 1000'].map((v) => ({
          label: `PUID=${JSON.stringify(v)}`,
          env: { PUID: v }
        })),
        // 非法 PGID
        ...['abc', '-1', '1000:1000'].map((v) => ({
          label: `PGID=${JSON.stringify(v)}`,
          env: { PGID: v }
        })),
        // 非法 SHUVIX_PORT
        ...['abc', '0', '-1', '1023', '65536', '100000', '007766', '7766.5'].map((v) => ({
          label: `SHUVIX_PORT=${JSON.stringify(v)}`,
          env: { SHUVIX_PORT: v }
        }))
      ]

      const validExecdEnv = {
        SHUVIX_DEFAULT_EXECD_URL: 'tcp://shuvix-runner:7767',
        SHUVIX_DEFAULT_EXECD_PSK: 'a'.repeat(64)
      }

      for (const tc of invalidCases) {
        const result = spawnSync('bash', [ENTRYPOINT], {
          env: {
            PATH: process.env.PATH,
            SHUVIX_BIN: stubBin,
            SHUVIX_CONFIG_DIR: join(work, 'config'),
            SHUVIX_DATA_DIR: join(work, 'data'),
            ...validExecdEnv,
            ...tc.env
          },
          encoding: 'utf-8'
        })
        expect(result.status, tc.label).toBe(1)
        expect(result.stderr, tc.label).toContain('[shuvix-entrypoint] error:')
        expect(existsSync(captureFile), tc.label).toBe(false)
      }
    }
  )

  it.skipIf(isWin32 || isRoot)(
    'CT-DK-02 非 root 直接执行路径：自动创建目录、传递完整参数与额外参数、导出正确环境变量',
    () => {
      const scenarios: Array<{ port: string; extraArgs: string[] }> = [
        { port: '1024', extraArgs: [] },
        { port: '7766', extraArgs: ['--enable-logging', '--custom-arg=hello world'] },
        { port: '65535', extraArgs: ['arg with spaces', '--flag'] }
      ]

      for (const scenario of scenarios) {
        const work = makeTempDir('shuvix-dk-run-')
        const captureFile = join(work, 'captured.json')
        const stubBin = createStubBin(work, captureFile)
        const configDir = join(work, 'config')
        const dataDir = join(work, 'data')
        const workspaceDir = join(work, 'workspace')

        const result = spawnSync('bash', [ENTRYPOINT, ...scenario.extraArgs], {
          env: {
            PATH: process.env.PATH,
            SHUVIX_BIN: stubBin,
            SHUVIX_PORT: scenario.port,
            SHUVIX_CONFIG_DIR: configDir,
            SHUVIX_DATA_DIR: dataDir,
            SHUVIX_WORKSPACE_DIR: workspaceDir,
            SHUVIX_DEFAULT_EXECD_URL: 'tcp://shuvix-runner:7767',
            SHUVIX_DEFAULT_EXECD_PSK: 'b'.repeat(64)
          },
          encoding: 'utf-8'
        })

        expect(result.status, `port=${scenario.port} stderr=${result.stderr}`).toBe(0)
        expect(existsSync(captureFile), `port=${scenario.port}`).toBe(true)

        // ① 自动创建缺失目录（控制面不再创建 /workspace）
        expect(existsSync(configDir)).toBe(true)
        expect(existsSync(dataDir)).toBe(true)
        expect(existsSync(join(dataDir, 'home'))).toBe(true)
        expect(existsSync(join(dataDir, '.config'))).toBe(true)

        const captured = JSON.parse(readFileSync(captureFile, 'utf-8')) as {
          argv: string[]
          env: Record<string, string | undefined>
        }

        // ② 传递给 SHUVIX_BIN 的完整参数序列及透传的额外参数
        expect(captured.argv).toStrictEqual([
          '--headless',
          '--container',
          '--port',
          scenario.port,
          `--user-data-dir=${dataDir}`,
          '--ozone-platform=headless',
          '--disable-gpu',
          '--no-sandbox',
          '--disable-dev-shm-usage',
          ...scenario.extraArgs
        ])

        // ③ 导出的环境变量
        expect(captured.env).toStrictEqual({
          SHUVIX_HEADLESS: '1',
          SHUVIX_CONTAINER: '1',
          SHUVIX_CONFIG_DIR: configDir,
          SHUVIX_DATA_DIR: dataDir,
          SHUVIX_WORKSPACE_DIR: workspaceDir,
          HOME: join(dataDir, 'home'),
          XDG_CONFIG_HOME: join(dataDir, '.config')
        })
      }
    }
  )

  it.skipIf(isWin32 || isRoot)(
    'CT-DK-03 空值 PUID / PGID / SHUVIX_PORT 回退缺省并按默认端口 7766 启动',
    () => {
      const work = makeTempDir('shuvix-dk-empty-')
      const captureFile = join(work, 'captured.json')
      const stubBin = createStubBin(work, captureFile)
      const configDir = join(work, 'config')
      const dataDir = join(work, 'data')
      const workspaceDir = join(work, 'workspace')

      const result = spawnSync('bash', [ENTRYPOINT], {
        env: {
          PATH: process.env.PATH,
          SHUVIX_BIN: stubBin,
          PUID: '',
          PGID: '',
          SHUVIX_PORT: '',
          SHUVIX_CONFIG_DIR: configDir,
          SHUVIX_DATA_DIR: dataDir,
          SHUVIX_WORKSPACE_DIR: workspaceDir,
          SHUVIX_DEFAULT_EXECD_URL: 'tcp://shuvix-runner:7767',
          SHUVIX_DEFAULT_EXECD_PSK: 'c'.repeat(64)
        },
        encoding: 'utf-8'
      })

      expect(result.status, result.stderr).toBe(0)
      const captured = JSON.parse(readFileSync(captureFile, 'utf-8')) as { argv: string[] }
      const portIdx = captured.argv.indexOf('--port')
      expect(portIdx).toBeGreaterThanOrEqual(0)
      expect(captured.argv[portIdx + 1]).toBe('7766')
    }
  )

  it('CT-DK-04 Dockerfile 与 release.yml / linux-headless.yml 跨文件契约守卫', () => {
    // ① docker/Dockerfile（控制面镜像：不声明 /workspace、不含 SHELL/TERM 等执行容器职责）
    const dockerfile = readFileSync(DOCKERFILE, 'utf-8')
    expect(dockerfile).toMatch(/HEALTHCHECK[\s\S]*\/host-capabilities\.json/)
    expect(dockerfile).toMatch(/^EXPOSE\s+7766\b/m)
    for (const envDecl of [
      'PUID=1000',
      'PGID=1000',
      'SHUVIX_PORT=7766',
      'SHUVIX_CONFIG_DIR=/config',
      'SHUVIX_DATA_DIR=/data',
      'SHUVIX_HEADLESS=1',
      'SHUVIX_CONTAINER=1'
    ]) {
      expect(dockerfile, envDecl).toContain(envDecl)
    }
    expect(dockerfile).toContain(
      'ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/shuvix-entrypoint.sh"]'
    )

    // ② .github/workflows/release.yml
    const releaseWorkflow = parseYaml(readFileSync(RELEASE_YML, 'utf-8')) as {
      jobs: {
        'build-docker': {
          strategy: { matrix: { include: Array<{ platform: string }> } }
          steps: Array<{ with?: { file?: string } }>
        }
        'publish-docker': {
          steps: Array<{ run?: string }>
        }
      }
    }
    const buildDocker = releaseWorkflow.jobs['build-docker']
    const dockerPlatforms = buildDocker.strategy.matrix.include.map((m) => m.platform).sort()
    expect(dockerPlatforms).toStrictEqual(['linux/amd64', 'linux/arm64'])
    const dockerFiles = buildDocker.steps
      .map((s) => s.with?.file)
      .filter((f): f is string => typeof f === 'string')
    expect(dockerFiles).toContain('docker/Dockerfile')
    expect(dockerFiles).toContain('docker/Dockerfile.runner')

    const publishRun = releaseWorkflow.jobs['publish-docker'].steps
      .map((s) => s.run ?? '')
      .join('\n')
    expect(publishRun).toContain(':latest')
    expect(publishRun).toMatch(/case\s+"\$TAG"\s+in[\s\S]*\*-\*\)\s*;;[\s\S]*:latest/)

    // ③ .github/workflows/linux-headless.yml
    const headlessText = readFileSync(LINUX_HEADLESS_YML, 'utf-8')
    const headlessWorkflow = parseYaml(headlessText) as {
      jobs: {
        headless: {
          strategy: { matrix: { include: Array<{ deb_arch: string }> } }
          steps: Array<{ run?: string }>
        }
      }
    }
    const headlessArches = headlessWorkflow.jobs.headless.strategy.matrix.include
      .map((m) => m.deb_arch)
      .sort()
    expect(headlessArches).toStrictEqual(['amd64', 'arm64'])
    const headlessRuns = headlessWorkflow.jobs.headless.steps.map((s) => s.run ?? '').join('\n')
    expect(headlessRuns).toMatch(/scripts\/headless-smoke\.mjs[^\n]*--expect-container/)
    expect(headlessRuns).toContain("stat -c '%u:%g'")
    expect(headlessRuns).toContain('${TEST_PUID}:${TEST_PGID}')
  })

  it.skipIf(isWin32)(
    'F-01 entrypoint.sh 外部 execd 校验 fail-closed：缺 URL / 缺 PSK / PSK 与 PSK_FILE 冲突 / 不可读 PSK_FILE 均退出 1 且不执行桩',
    () => {
      const work = makeTempDir('shuvix-dk-f01-')
      const captureFile = join(work, 'executed.json')
      const stubBin = createStubBin(work, captureFile)
      const validPskFile = join(work, 'valid.psk')
      writeFileSync(validPskFile, 'd'.repeat(64) + '\n', 'utf-8')

      const cases: Array<{ label: string; env: Record<string, string>; match: RegExp }> = [
        {
          label: 'missing URL',
          env: { SHUVIX_DEFAULT_EXECD_PSK: 'a'.repeat(64) },
          match: /SHUVIX_DEFAULT_EXECD_URL is required/i
        },
        {
          label: 'missing PSK without ALLOW_INSECURE',
          env: { SHUVIX_DEFAULT_EXECD_URL: 'tcp://shuvix-runner:7767' },
          match: /SHUVIX_DEFAULT_EXECD_PSK.*required/i
        },
        {
          label: 'both PSK and PSK_FILE set',
          env: {
            SHUVIX_DEFAULT_EXECD_URL: 'tcp://shuvix-runner:7767',
            SHUVIX_DEFAULT_EXECD_PSK: 'a'.repeat(64),
            SHUVIX_DEFAULT_EXECD_PSK_FILE: validPskFile
          },
          match: /not both/i
        },
        {
          label: 'missing PSK_FILE',
          env: {
            SHUVIX_DEFAULT_EXECD_URL: 'unix:///run/shuvix/execd.sock',
            SHUVIX_DEFAULT_EXECD_PSK_FILE: join(work, 'missing.psk')
          },
          match: /not readable/i
        }
      ]

      if (!isRoot) {
        const unreadable = join(work, 'unreadable.psk')
        writeFileSync(unreadable, 'e'.repeat(64), 'utf-8')
        chmodSync(unreadable, 0o000)
        lockedFiles.push(unreadable)
        cases.push({
          label: 'unreadable PSK_FILE',
          env: {
            SHUVIX_DEFAULT_EXECD_URL: 'unix:///run/shuvix/execd.sock',
            SHUVIX_DEFAULT_EXECD_PSK_FILE: unreadable
          },
          match: /not readable/i
        })
      }

      for (const tc of cases) {
        const res = spawnSync('bash', [ENTRYPOINT], {
          env: {
            PATH: process.env.PATH,
            SHUVIX_BIN: stubBin,
            SHUVIX_CONFIG_DIR: join(work, 'config'),
            SHUVIX_DATA_DIR: join(work, 'data'),
            ...tc.env
          },
          encoding: 'utf-8'
        })
        expect(res.status, tc.label).toBe(1)
        expect(res.stderr, tc.label).toContain('[shuvix-entrypoint] error:')
        expect(res.stderr, tc.label).toMatch(tc.match)
        expect(existsSync(captureFile), tc.label).toBe(false)
      }
    }
  )

  it.skipIf(isWin32 || isRoot)(
    'F-02 entrypoint.sh 允许 ALLOW_INSECURE=1 与可读 PSK_FILE，并原子导出 SHUVIX_EXECD_BIN_EXPORT_DIR',
    () => {
      const work = makeTempDir('shuvix-dk-f02-')
      const appDir = join(work, 'opt-shuvix')
      mkdirSync(appDir, { recursive: true })
      const captureFile = join(work, 'captured.json')
      const stubBin = createStubBin(appDir, captureFile)

      // 根据宿主机 uname -m 构造对应的内置 execd 桩文件
      const archRaw = spawnSync('uname', ['-m'], { encoding: 'utf-8' }).stdout.trim()
      const archDir =
        archRaw === 'x86_64' || archRaw === 'amd64'
          ? 'linux-x64'
          : archRaw === 'aarch64' || archRaw === 'arm64'
            ? 'linux-arm64'
            : ''
      expect(archDir).not.toBe('')

      const bundledExecdDir = join(appDir, 'resources', 'execd', archDir)
      mkdirSync(bundledExecdDir, { recursive: true })
      const bundledExecd = join(bundledExecdDir, 'shuvix-execd')
      const binaryPayload = '#!/bin/sh\necho exported-execd-v2\n'
      writeFileSync(bundledExecd, binaryPayload, 'utf-8')
      chmodSync(bundledExecd, 0o755)

      const exportDir = join(work, 'shared-bin')

      // 1. ALLOW_INSECURE=1 放行 + 原子导出 shuvix-execd
      const resInsecure = spawnSync('bash', [ENTRYPOINT], {
        env: {
          PATH: process.env.PATH,
          SHUVIX_BIN: stubBin,
          SHUVIX_CONFIG_DIR: join(work, 'config'),
          SHUVIX_DATA_DIR: join(work, 'data'),
          SHUVIX_DEFAULT_EXECD_URL: 'tcp://shuvix-runner:7767',
          SHUVIX_DEFAULT_EXECD_ALLOW_INSECURE: '1',
          SHUVIX_EXECD_BIN_EXPORT_DIR: exportDir
        },
        encoding: 'utf-8'
      })
      expect(resInsecure.status, resInsecure.stderr).toBe(0)
      expect(resInsecure.stderr).toContain('[shuvix-entrypoint] warning:')
      expect(existsSync(captureFile)).toBe(true)

      const exportedBin = join(exportDir, 'shuvix-execd')
      expect(existsSync(exportedBin)).toBe(true)
      expect(readFileSync(exportedBin, 'utf-8')).toBe(binaryPayload)
      expect(statSync(exportedBin).mode & 0o111).toBeGreaterThan(0)
      // 原子 mv 后不应残留临时文件
      expect(readdirSync(exportDir)).toStrictEqual(['shuvix-execd'])

      // 2. 可读 PSK_FILE 放行
      const capture2 = join(work, 'captured2.json')
      const stubBin2 = createStubBin(work, capture2)
      const pskFile = join(work, 'host.psk')
      writeFileSync(pskFile, 'f'.repeat(64) + '\n', 'utf-8')
      const resPskFile = spawnSync('bash', [ENTRYPOINT], {
        env: {
          PATH: process.env.PATH,
          SHUVIX_BIN: stubBin2,
          SHUVIX_CONFIG_DIR: join(work, 'config2'),
          SHUVIX_DATA_DIR: join(work, 'data2'),
          SHUVIX_DEFAULT_EXECD_URL: 'unix:///run/shuvix/execd.sock',
          SHUVIX_DEFAULT_EXECD_PSK_FILE: pskFile
        },
        encoding: 'utf-8'
      })
      expect(resPskFile.status, resPskFile.stderr).toBe(0)
      expect(existsSync(capture2)).toBe(true)
    }
  )

  it.skipIf(isWin32 || isRoot)(
    'F-03 docker/runner-entrypoint.sh 校验：PUID/PGID、PSK 校验、共享卷优先于 fallback、参数与环境变量透传',
    () => {
      const work = makeTempDir('shuvix-runner-ep-')
      const captureFile = join(work, 'runner-capture.json')
      const fallbackBin = createRunnerStubBin(work, 'fallback-execd', captureFile, 'fallback')
      const sharedBin = createRunnerStubBin(work, 'shared-execd', captureFile, 'shared')
      const pskFile = join(work, 'runner.psk')
      writeFileSync(pskFile, '1'.repeat(64) + '\n', 'utf-8')
      const unreadablePsk = join(work, 'unreadable.psk')
      writeFileSync(unreadablePsk, '2'.repeat(64), 'utf-8')
      chmodSync(unreadablePsk, 0o000)
      lockedFiles.push(unreadablePsk)

      // 1. Fail-closed 校验集合
      const invalidCases: Array<{ label: string; env: Record<string, string>; match: RegExp }> = [
        {
          label: 'bad PUID',
          env: { PUID: 'not-int', SHUVIX_EXECD_PSK: 'a'.repeat(64) },
          match: /PUID must be/i
        },
        {
          label: 'bad PGID',
          env: { PGID: '-1', SHUVIX_EXECD_PSK: 'a'.repeat(64) },
          match: /PGID must be/i
        },
        {
          label: 'missing PSK without ALLOW_INSECURE',
          env: {},
          match: /SHUVIX_EXECD_PSK.*required/i
        },
        {
          label: 'both PSK and PSK_FILE',
          env: { SHUVIX_EXECD_PSK: 'a'.repeat(64), SHUVIX_EXECD_PSK_FILE: pskFile },
          match: /not both/i
        },
        {
          label: 'unreadable PSK_FILE',
          env: { SHUVIX_EXECD_PSK_FILE: unreadablePsk },
          match: /not readable/i
        },
        {
          label: 'missing both binaries',
          env: {
            SHUVIX_EXECD_PSK: 'a'.repeat(64),
            SHUVIX_EXECD_SHARED_BIN: join(work, 'no-shared'),
            SHUVIX_EXECD_FALLBACK_BIN: join(work, 'no-fallback')
          },
          match: /not found or not executable/i
        }
      ]

      for (const tc of invalidCases) {
        const res = spawnSync('bash', [RUNNER_ENTRYPOINT], {
          env: {
            PATH: process.env.PATH,
            SHUVIX_WORKSPACE_DIR: join(work, 'ws'),
            SHUVIX_EXECD_SHARED_BIN: join(work, 'absent-shared'),
            SHUVIX_EXECD_FALLBACK_BIN: fallbackBin,
            ...tc.env
          },
          encoding: 'utf-8'
        })
        expect(res.status, tc.label).toBe(1)
        expect(res.stderr, tc.label).toContain('[shuvix-runner] error:')
        expect(res.stderr, tc.label).toMatch(tc.match)
        expect(existsSync(captureFile), tc.label).toBe(false)
      }

      // 2. 共享卷二进制优先于 fallback，且正确拼装 --listen / --psk-env / --auth-token-env / --unix-mode / 额外参数
      const ws1 = join(work, 'ws-shared')
      const resShared = spawnSync('bash', [RUNNER_ENTRYPOINT, '--extra-flag', 'val with space'], {
        env: {
          PATH: process.env.PATH,
          SHELL: '',
          TERM: '',
          SHUVIX_WORKSPACE_DIR: ws1,
          SHUVIX_EXECD_LISTEN: 'unix:///tmp/test.sock',
          SHUVIX_EXECD_PSK: 'a'.repeat(64),
          SHUVIX_EXECD_TOKEN: 'tok-abc',
          SHUVIX_EXECD_UNIX_MODE: '0600',
          SHUVIX_EXECD_SHARED_BIN: sharedBin,
          SHUVIX_EXECD_FALLBACK_BIN: fallbackBin
        },
        encoding: 'utf-8'
      })
      expect(resShared.status, resShared.stderr).toBe(0)
      expect(existsSync(ws1)).toBe(true)
      const cap1 = JSON.parse(readFileSync(captureFile, 'utf-8')) as {
        tag: string
        argv: string[]
        env: Record<string, string | undefined>
      }
      expect(cap1.tag).toBe('shared')
      expect(cap1.argv).toStrictEqual([
        '--listen',
        'unix:///tmp/test.sock',
        '--psk-env',
        'SHUVIX_EXECD_PSK',
        '--auth-token-env',
        'SHUVIX_EXECD_TOKEN',
        '--unix-mode',
        '0600',
        '--extra-flag',
        'val with space'
      ])
      expect(cap1.env).toStrictEqual({
        SHELL: '/bin/bash',
        TERM: 'xterm-256color',
        SHUVIX_WORKSPACE_DIR: ws1
      })

      // 3. 共享卷不存在时回退 fallback，使用 --psk-file；ALLOW_INSECURE=1 亦可启动
      const capture2 = join(work, 'runner-capture-2.json')
      const fallback2 = createRunnerStubBin(work, 'fallback-2', capture2, 'fallback')
      const resFallback = spawnSync('bash', [RUNNER_ENTRYPOINT], {
        env: {
          PATH: process.env.PATH,
          SHUVIX_WORKSPACE_DIR: join(work, 'ws-fallback'),
          SHUVIX_EXECD_PSK_FILE: pskFile,
          SHUVIX_EXECD_SHARED_BIN: join(work, 'missing-shared'),
          SHUVIX_EXECD_FALLBACK_BIN: fallback2
        },
        encoding: 'utf-8'
      })
      expect(resFallback.status, resFallback.stderr).toBe(0)
      const cap2 = JSON.parse(readFileSync(capture2, 'utf-8')) as { tag: string; argv: string[] }
      expect(cap2.tag).toBe('fallback')
      expect(cap2.argv).toStrictEqual(['--listen', 'tcp://0.0.0.0:7767', '--psk-file', pskFile])

      const capture3 = join(work, 'runner-capture-3.json')
      const fallback3 = createRunnerStubBin(work, 'fallback-3', capture3, 'fallback')
      const resInsecure = spawnSync('bash', [RUNNER_ENTRYPOINT], {
        env: {
          PATH: process.env.PATH,
          SHUVIX_WORKSPACE_DIR: join(work, 'ws-insecure'),
          SHUVIX_EXECD_ALLOW_INSECURE: '1',
          SHUVIX_EXECD_SHARED_BIN: join(work, 'missing-shared'),
          SHUVIX_EXECD_FALLBACK_BIN: fallback3
        },
        encoding: 'utf-8'
      })
      expect(resInsecure.status, resInsecure.stderr).toBe(0)
      expect(resInsecure.stderr).toContain('[shuvix-runner] warning:')
      expect(JSON.parse(readFileSync(capture3, 'utf-8')).argv).toStrictEqual([
        '--listen',
        'tcp://0.0.0.0:7767'
      ])
    }
  )

  it('F-04 Dockerfile.runner 与 docker-compose.yml / docker-compose.host-execd.yml 跨文件契约校验', () => {
    // ① docker/Dockerfile.runner
    const runnerDockerfile = readFileSync(DOCKERFILE_RUNNER, 'utf-8')
    expect(runnerDockerfile).toMatch(/^EXPOSE\s+7767\b/m)
    expect(runnerDockerfile).toContain('VOLUME ["/workspace"]')
    for (const decl of [
      'SHELL=/bin/bash',
      'TERM=xterm-256color',
      'SHUVIX_EXECD_LISTEN=tcp://0.0.0.0:7767',
      'SHUVIX_WORKSPACE_DIR=/workspace',
      'SHUVIX_RUNNER_SUDO=0'
    ]) {
      expect(runnerDockerfile, decl).toContain(decl)
    }
    expect(runnerDockerfile).toContain(
      'ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/shuvix-runner-entrypoint.sh"]'
    )

    // ② docker/docker-compose.yml（双容器编排）
    const compose = parseYaml(readFileSync(COMPOSE_YML, 'utf-8')) as {
      services: {
        shuvix: {
          read_only?: boolean
          tmpfs?: string[]
          ports?: string[]
          environment?: string[]
          volumes?: string[]
          depends_on?: string[]
        }
        'shuvix-runner': {
          environment?: string[]
          volumes?: string[]
        }
      }
      volumes?: Record<string, unknown>
    }
    const cp = compose.services.shuvix
    const runner = compose.services['shuvix-runner']
    expect(cp).toBeDefined()
    expect(runner).toBeDefined()
    expect(cp.read_only).toBe(true)
    expect(cp.tmpfs).toContain('/tmp')
    expect(cp.ports).toContain('127.0.0.1:7766:7766')
    expect(cp.depends_on).toContain('shuvix-runner')
    expect(cp.environment).toContain('SHUVIX_DEFAULT_EXECD_URL=tcp://shuvix-runner:7767')
    expect(cp.environment).toContain('SHUVIX_EXECD_BIN_EXPORT_DIR=/run/shuvix-bin')
    expect(cp.environment).toContain('SHUVIX_DEFAULT_EXECD_ISOLATED=0')

    // 卷边界：控制面只挂 /config、/data 和 execd-bin，绝不挂 /workspace；执行面挂 /workspace 与只读 execd-bin
    expect(cp.volumes).toContain('./config:/config')
    expect(cp.volumes).toContain('./data:/data')
    expect(cp.volumes).toContain('execd-bin:/run/shuvix-bin')
    expect(cp.volumes?.some((v) => v.includes('/workspace'))).toBe(false)

    expect(runner.environment).toContain('SHUVIX_EXECD_LISTEN=tcp://0.0.0.0:7767')
    expect(runner.volumes).toContain('./workspace:/workspace')
    expect(runner.volumes).toContain('execd-bin:/run/shuvix-bin:ro')
    expect(compose.volumes).toHaveProperty('execd-bin')

    // ③ docker/docker-compose.host-execd.yml（控制面容器 + 宿主机 execd UDS + PSK 文件）
    const hostCompose = parseYaml(readFileSync(COMPOSE_HOST_EXECD_YML, 'utf-8')) as {
      services: Record<
        string,
        {
          read_only?: boolean
          tmpfs?: string[]
          ports?: string[]
          environment?: string[]
          volumes?: string[]
        }
      >
    }
    expect(Object.keys(hostCompose.services)).toStrictEqual(['shuvix'])
    const hostCp = hostCompose.services.shuvix
    expect(hostCp.read_only).toBe(true)
    expect(hostCp.tmpfs).toContain('/tmp')
    expect(hostCp.ports).toContain('127.0.0.1:7766:7766')
    expect(hostCp.environment).toContain('SHUVIX_DEFAULT_EXECD_URL=unix:///run/shuvix/execd.sock')
    expect(hostCp.environment).toContain('SHUVIX_DEFAULT_EXECD_PSK_FILE=/run/shuvix/psk')
    expect(hostCp.environment).toContain('SHUVIX_DEFAULT_EXECD_ISOLATED=0')
    expect(hostCp.volumes).toContain('./config:/config')
    expect(hostCp.volumes).toContain('./data:/data')
    expect(hostCp.volumes?.some((v) => v.endsWith(':/run/shuvix'))).toBe(true)
  })

  it('F-04 docker-compose.yml 中所有 environment 条目必须解析为合法字符串（含 PSK 变量声明）', () => {
    const compose = parseYaml(readFileSync(COMPOSE_YML, 'utf-8')) as {
      services: {
        shuvix: { environment?: unknown[] }
        'shuvix-runner': { environment?: unknown[] }
      }
    }
    const cpEnv = compose.services.shuvix.environment ?? []
    const runnerEnv = compose.services['shuvix-runner'].environment ?? []
    expect(cpEnv.every((item) => typeof item === 'string')).toBe(true)
    expect(runnerEnv.every((item) => typeof item === 'string')).toBe(true)
    expect(
      cpEnv.some((item) => typeof item === 'string' && item.startsWith('SHUVIX_DEFAULT_EXECD_PSK='))
    ).toBe(true)
    expect(
      runnerEnv.some((item) => typeof item === 'string' && item.startsWith('SHUVIX_EXECD_PSK='))
    ).toBe(true)
  })
})
