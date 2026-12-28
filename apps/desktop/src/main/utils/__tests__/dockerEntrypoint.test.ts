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
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'

const DESKTOP_ROOT = resolve(__dirname, '../../../..')
const REPO_ROOT = resolve(DESKTOP_ROOT, '../..')
const ENTRYPOINT = join(REPO_ROOT, 'docker', 'entrypoint.sh')
const DOCKERFILE = join(REPO_ROOT, 'docker', 'Dockerfile')
const RELEASE_YML = join(REPO_ROOT, '.github', 'workflows', 'release.yml')
const LINUX_HEADLESS_YML = join(REPO_ROOT, '.github', 'workflows', 'linux-headless.yml')

const isWin32 = process.platform === 'win32'
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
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

      for (const tc of invalidCases) {
        const result = spawnSync('bash', [ENTRYPOINT], {
          env: {
            PATH: process.env.PATH,
            SHUVIX_BIN: stubBin,
            SHUVIX_CONFIG_DIR: join(work, 'config'),
            SHUVIX_DATA_DIR: join(work, 'data'),
            SHUVIX_WORKSPACE_DIR: join(work, 'workspace'),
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
            SHUVIX_WORKSPACE_DIR: workspaceDir
          },
          encoding: 'utf-8'
        })

        expect(result.status, `port=${scenario.port} stderr=${result.stderr}`).toBe(0)
        expect(existsSync(captureFile), `port=${scenario.port}`).toBe(true)

        // ① 自动创建缺失目录
        expect(existsSync(configDir)).toBe(true)
        expect(existsSync(dataDir)).toBe(true)
        expect(existsSync(workspaceDir)).toBe(true)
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
          SHUVIX_WORKSPACE_DIR: workspaceDir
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
    // ① docker/Dockerfile
    const dockerfile = readFileSync(DOCKERFILE, 'utf-8')
    expect(dockerfile).toMatch(/HEALTHCHECK[\s\S]*\/host-capabilities\.json/)
    expect(dockerfile).toMatch(/^EXPOSE\s+7766\b/m)
    for (const envDecl of [
      'PUID=1000',
      'PGID=1000',
      'SHELL=/bin/bash',
      'TERM=xterm-256color',
      'SHUVIX_PORT=7766',
      'SHUVIX_CONFIG_DIR=/config',
      'SHUVIX_DATA_DIR=/data',
      'SHUVIX_WORKSPACE_DIR=/workspace',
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
    expect(dockerFiles.length).toBeGreaterThan(0)
    expect(dockerFiles.every((f) => f === 'docker/Dockerfile')).toBe(true)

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

  it.skipIf(isWin32 || isRoot)(
    'CT-DK-05a SHELL/TERM 传空串回退缺省，外部显式传入时保持覆盖值不被改写',
    () => {
      const cases: Array<{
        label: string
        extraEnv: Record<string, string>
        expectedShell: string
        expectedTerm: string
      }> = [
        {
          label: '空串回退缺省',
          extraEnv: { SHELL: '', TERM: '' },
          expectedShell: '/bin/bash',
          expectedTerm: 'xterm-256color'
        },
        {
          label: '外部显式覆盖',
          extraEnv: { SHELL: '/bin/sh', TERM: 'vt100' },
          expectedShell: '/bin/sh',
          expectedTerm: 'vt100'
        }
      ]

      for (const tc of cases) {
        const work = makeTempDir('shuvix-dk-shell-term-')
        const captureFile = join(work, 'captured.json')
        const stubBin = createStubBin(work, captureFile, ['SHELL', 'TERM'])

        const result = spawnSync('bash', [ENTRYPOINT], {
          env: {
            PATH: process.env.PATH,
            SHUVIX_BIN: stubBin,
            SHUVIX_CONFIG_DIR: join(work, 'config'),
            SHUVIX_DATA_DIR: join(work, 'data'),
            SHUVIX_WORKSPACE_DIR: join(work, 'workspace'),
            ...tc.extraEnv
          },
          encoding: 'utf-8'
        })

        expect(result.status, `${tc.label}: ${result.stderr}`).toBe(0)
        const captured = JSON.parse(readFileSync(captureFile, 'utf-8')) as {
          env: Record<string, string | undefined>
        }
        expect(captured.env.SHELL, tc.label).toBe(tc.expectedShell)
        expect(captured.env.TERM, tc.label).toBe(tc.expectedTerm)
      }
    }
  )

  it.skipIf(isWin32 || isRoot)(
    'CT-DK-05b 未传 SHELL/TERM 时应导出默认 SHELL=/bin/bash 与 TERM=xterm-256color',
    () => {
      const work = makeTempDir('shuvix-dk-unset-shell-')
      const captureFile = join(work, 'captured.json')
      const stubBin = createStubBin(work, captureFile, ['SHELL', 'TERM'])

      const result = spawnSync('bash', [ENTRYPOINT], {
        env: {
          PATH: process.env.PATH,
          SHUVIX_BIN: stubBin,
          SHUVIX_CONFIG_DIR: join(work, 'config'),
          SHUVIX_DATA_DIR: join(work, 'data'),
          SHUVIX_WORKSPACE_DIR: join(work, 'workspace')
        },
        encoding: 'utf-8'
      })

      expect(result.status, result.stderr).toBe(0)
      const captured = JSON.parse(readFileSync(captureFile, 'utf-8')) as {
        env: Record<string, string | undefined>
      }
      expect(captured.env.SHELL).toBe('/bin/bash')
      expect(captured.env.TERM).toBe('xterm-256color')
    }
  )
})
