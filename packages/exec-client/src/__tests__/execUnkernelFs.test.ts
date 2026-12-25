/**
 * `ExecClient` → Unkernel 9p `Fs` 桥接单测（EXECFS-01..EXECFS-09）。
 */
import { describe, expect, it, vi } from 'vitest'
import type { ExecClient, FsStatResult } from '../client'
import { createExecClientUnkernelFs } from '../execUnkernelFs'
import { SepError } from '../protocol'

const TWO_MIB = 2 * 1024 * 1024

interface FakeExecClient {
  stat: ReturnType<typeof vi.fn>
  readdir: ReturnType<typeof vi.fn>
  readBytes: ReturnType<typeof vi.fn>
  writeBytes: ReturnType<typeof vi.fn>
  mkdir: ReturnType<typeof vi.fn>
  symlink: ReturnType<typeof vi.fn>
  readLink: ReturnType<typeof vi.fn>
  remove: ReturnType<typeof vi.fn>
  rename: ReturnType<typeof vi.fn>
  setattr: ReturnType<typeof vi.fn>
}

function makeFakeClient(): FakeExecClient {
  return {
    stat: vi.fn(
      async (): Promise<FsStatResult> => ({
        exists: true,
        is_dir: false,
        is_symlink: false,
        size: 12,
        mode: 0o100644
      })
    ),
    readdir: vi.fn(async () => []),
    readBytes: vi.fn(async () => ({ data: new Uint8Array(0), eof: true })),
    writeBytes: vi.fn(async () => undefined),
    mkdir: vi.fn(async () => undefined),
    symlink: vi.fn(async () => undefined),
    readLink: vi.fn(async () => ({ is_symlink: true, target: 'dest.txt' })),
    remove: vi.fn(async () => undefined),
    rename: vi.fn(async () => undefined),
    setattr: vi.fn(async () => undefined)
  }
}

function assertNoRpcCalled(client: FakeExecClient): void {
  for (const [name, spy] of Object.entries(client)) {
    expect(spy, `expected zero RPC for ${name}`).not.toHaveBeenCalled()
  }
}

async function expectErrno(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise
    expect.unreachable(`expected rejection with errno ${code}`)
  } catch (err) {
    expect(err).toBeInstanceOf(Error)
    expect((err as { code?: string }).code).toBe(code)
  }
}

describe('createExecClientUnkernelFs（EXECFS-01..EXECFS-09）', () => {
  it('EXECFS-01 hostRoot 校验与规范化、空/根路径锚定与内部非逃逸 .. 规范化', async () => {
    const client = makeFakeClient()
    expect(() => createExecClientUnkernelFs(() => client as unknown as ExecClient, '')).toThrow(
      /hostRoot cannot be empty/i
    )
    expect(() => createExecClientUnkernelFs(() => client as unknown as ExecClient, '   ')).toThrow(
      /hostRoot cannot be empty/i
    )

    // 尾 `/` 剥离 + 空串/根路径锚定 hostRoot + 内部非逃逸 `..`
    const fs = createExecClientUnkernelFs(() => client as unknown as ExecClient, '/host/proj///')
    await fs.getattr('')
    await fs.getattr('/')
    await fs.getattr('/a/b/../c.txt')
    await fs.getattr('a/./b/../d.txt')
    expect(client.stat.mock.calls.map(([p]) => p)).toEqual([
      '/host/proj',
      '/host/proj',
      '/host/proj/a/c.txt',
      '/host/proj/a/d.txt'
    ])

    // `/` 根保留不产出 `//`
    client.stat.mockClear()
    const rootFs = createExecClientUnkernelFs(() => client as unknown as ExecClient, '///')
    await rootFs.getattr('')
    await rootFs.getattr('/etc/hosts')
    expect(client.stat.mock.calls.map(([p]) => p)).toEqual(['/', '/etc/hosts'])
  })

  it('EXECFS-02 越界 .. 逃逸（含 \\..\\）在全部方法均返回 EACCES 且零 RPC', async () => {
    const client = makeFakeClient()
    const getClient = vi.fn(() => client as unknown as ExecClient)
    const fs = createExecClientUnkernelFs(getClient, '/host/proj')

    const escapes = ['../secret', '/a/../../secret', 'a\\..\\..\\secret', '\\..\\outside']
    for (const bad of escapes) {
      await expectErrno(fs.getattr(bad), 'EACCES')
      await expectErrno(fs.readdir(bad), 'EACCES')
      await expectErrno(
        fs.open(bad, { read: true, write: false, truncate: false, append: false }),
        'EACCES'
      )
      await expectErrno(fs.create!(bad, 0o644), 'EACCES')
      await expectErrno(fs.mkdir!(bad, 0o755), 'EACCES')
      await expectErrno(fs.symlink!(bad, 'target'), 'EACCES')
      await expectErrno(fs.readlink!(bad), 'EACCES')
      await expectErrno(fs.remove!(bad, false), 'EACCES')
      await expectErrno(fs.rename!(bad, '/ok'), 'EACCES')
      await expectErrno(fs.rename!('/ok', bad), 'EACCES')
      await expectErrno(fs.setattr!(bad, { mode: 0o600 }), 'EACCES')
    }

    expect(getClient).not.toHaveBeenCalled()
    assertNoRpcCalled(client)
  })

  it('EXECFS-03 readOnly:true 读方法放行且打开句柄无 write/setattr；写/变更方法直接抛 EROFS 且零 RPC', async () => {
    const client = makeFakeClient()
    const getClient = vi.fn(() => client as unknown as ExecClient)
    const fs = createExecClientUnkernelFs(getClient, '/host/proj', { readOnly: true })

    // 变更与写打开全部 EROFS 且零 RPC
    await expectErrno(
      fs.open('/a.txt', { read: true, write: true, truncate: false, append: false }),
      'EROFS'
    )
    await expectErrno(
      fs.open('/a.txt', { read: true, write: false, truncate: true, append: false }),
      'EROFS'
    )
    await expectErrno(
      fs.open('/a.txt', { read: true, write: false, truncate: false, append: true }),
      'EROFS'
    )
    await expectErrno(fs.create!('/new.txt', 0o644), 'EROFS')
    await expectErrno(fs.mkdir!('/sub', 0o755), 'EROFS')
    await expectErrno(fs.symlink!('/lnk', 'target'), 'EROFS')
    await expectErrno(fs.remove!('/a.txt', false), 'EROFS')
    await expectErrno(fs.rename!('/a.txt', '/b.txt'), 'EROFS')
    await expectErrno(fs.setattr!('/a.txt', { mode: 0o644 }), 'EROFS')

    expect(getClient).not.toHaveBeenCalled()
    assertNoRpcCalled(client)

    // 读方法与只读打开放行，且句柄无 write / setattr
    await expect(fs.getattr('/a.txt')).resolves.toMatchObject({ type: 'file' })
    await expect(fs.readdir('/')).resolves.toEqual([])
    await expect(fs.readlink!('/lnk')).resolves.toBe('dest.txt')
    const handle = await fs.open('/a.txt', {
      read: true,
      write: false,
      truncate: false,
      append: false
    })
    expect(handle.write).toBeUndefined()
    expect(handle.setattr).toBeUndefined()
  })

  it('EXECFS-04 getattr 类型优先级、权限位掩码/缺省值、!exists 抛 ENOENT 与 readdir 三类型映射', async () => {
    const client = makeFakeClient()
    const fs = createExecClientUnkernelFs(() => client as unknown as ExecClient, '/host/proj')

    // 1. symlink 优先于 dir，权限位 `& 0o7777` 与可选元数据透传
    client.stat.mockResolvedValueOnce({
      exists: true,
      is_symlink: true,
      is_dir: true,
      size: 7,
      mode: 0o120751,
      mtime_ms: 100,
      atime_ms: 90,
      ctime_ms: 80,
      nlink: 1,
      ino: 42,
      dev: 3
    })
    await expect(fs.getattr('/link')).resolves.toEqual({
      type: 'symlink',
      size: 7,
      mode: 0o751,
      mtimeMs: 100,
      atimeMs: 90,
      ctimeMs: 80,
      nlink: 1,
      ino: 42,
      dev: 3
    })
    expect(client.stat).toHaveBeenLastCalledWith('/host/proj/link', false)

    // 2. 缺省权限位：dir=0o755、symlink=0o777、file=0o644
    client.stat
      .mockResolvedValueOnce({ exists: true, is_dir: true, is_symlink: false })
      .mockResolvedValueOnce({ exists: true, is_dir: false, is_symlink: true })
      .mockResolvedValueOnce({ exists: true, is_dir: false, is_symlink: false })
    expect((await fs.getattr('/d')).mode).toBe(0o755)
    expect((await fs.getattr('/l')).mode).toBe(0o777)
    expect((await fs.getattr('/f')).mode).toBe(0o644)

    // 3. !exists -> ENOENT
    client.stat.mockResolvedValueOnce({ exists: false, is_dir: false, is_symlink: false })
    await expectErrno(fs.getattr('/missing'), 'ENOENT')

    // 4. readdir 三类型映射（symlink 优先于 dir）
    client.readdir.mockResolvedValueOnce([
      { name: 'link', is_symlink: true, is_dir: true },
      { name: 'sub', is_symlink: false, is_dir: true },
      { name: 'app.ts', is_symlink: false, is_dir: false }
    ])
    await expect(fs.readdir('/src')).resolves.toEqual([
      { name: 'link', type: 'symlink' },
      { name: 'sub', type: 'dir' },
      { name: 'app.ts', type: 'file' }
    ])
    expect(client.readdir).toHaveBeenCalledWith('/host/proj/src')
  })

  it('EXECFS-05 open 走 follow_symlinks=true、处理 ENOENT/EISDIR/truncate 与句柄 getattr/fsync/close', async () => {
    const client = makeFakeClient()
    const fs = createExecClientUnkernelFs(() => client as unknown as ExecClient, '/host/proj')

    client.stat.mockResolvedValueOnce({ exists: false, is_dir: false, is_symlink: false })
    await expectErrno(
      fs.open('/missing', { read: true, write: false, truncate: false, append: false }),
      'ENOENT'
    )
    expect(client.stat).toHaveBeenLastCalledWith('/host/proj/missing', true)

    client.stat.mockResolvedValueOnce({ exists: true, is_dir: true, is_symlink: false })
    await expectErrno(
      fs.open('/dir', { read: true, write: false, truncate: false, append: false }),
      'EISDIR'
    )

    client.stat.mockResolvedValueOnce({
      exists: true,
      is_dir: false,
      is_symlink: false,
      size: 50,
      mode: 0o644
    })
    const file = await fs.open('/data.bin', {
      read: true,
      write: true,
      truncate: true,
      append: false
    })
    expect(client.setattr).toHaveBeenCalledWith('/host/proj/data.bin', { size: 0 })

    client.stat.mockResolvedValueOnce({
      exists: true,
      is_dir: false,
      is_symlink: false,
      size: 0,
      mode: 0o644
    })
    await expect(file.getattr!()).resolves.toMatchObject({ type: 'file', size: 0 })
    expect(client.stat).toHaveBeenLastCalledWith('/host/proj/data.bin', false)
    await expect(file.fsync!()).resolves.toBeUndefined()
    await expect(file.close!()).resolves.toBeUndefined()
  })

  it('EXECFS-06 file.read 零长度、单次读、>2MiB 分块拼接与中途 eof/0字节提前终止', async () => {
    const client = makeFakeClient()
    const fs = createExecClientUnkernelFs(() => client as unknown as ExecClient, '/host/proj')
    const file = await fs.open('/big.bin', {
      read: true,
      write: false,
      truncate: false,
      append: false
    })

    // length <= 0 -> 零 RPC
    expect(await file.read(0, 0)).toEqual(new Uint8Array(0))
    expect(await file.read(10, -5)).toEqual(new Uint8Array(0))
    expect(client.readBytes).not.toHaveBeenCalled()

    // <= 2 MiB -> 单次读
    client.readBytes.mockResolvedValueOnce({ data: new Uint8Array([1, 2, 3]), eof: false })
    expect(await file.read(16, 3)).toEqual(new Uint8Array([1, 2, 3]))
    expect(client.readBytes).toHaveBeenCalledTimes(1)
    expect(client.readBytes).toHaveBeenLastCalledWith('/host/proj/big.bin', 16, 3)

    // > 2 MiB -> 分块拼接
    client.readBytes.mockReset()
    const chunk1 = new Uint8Array(TWO_MIB).fill(0xaa)
    const chunk2 = new Uint8Array(1024).fill(0xbb)
    client.readBytes
      .mockResolvedValueOnce({ data: chunk1, eof: false })
      .mockResolvedValueOnce({ data: chunk2, eof: true })
    const joined = await file.read(100, TWO_MIB + 1024)
    expect(joined.byteLength).toBe(TWO_MIB + 1024)
    expect(joined[0]).toBe(0xaa)
    expect(joined[TWO_MIB - 1]).toBe(0xaa)
    expect(joined[TWO_MIB]).toBe(0xbb)
    expect(joined[joined.byteLength - 1]).toBe(0xbb)
    expect(client.readBytes).toHaveBeenNthCalledWith(1, '/host/proj/big.bin', 100, TWO_MIB)
    expect(client.readBytes).toHaveBeenNthCalledWith(2, '/host/proj/big.bin', 100 + TWO_MIB, 1024)

    // 中途 eof 提前终止
    client.readBytes.mockReset()
    client.readBytes.mockResolvedValueOnce({ data: new Uint8Array([9, 8]), eof: true })
    expect(await file.read(0, TWO_MIB + 500)).toEqual(new Uint8Array([9, 8]))
    expect(client.readBytes).toHaveBeenCalledTimes(1)

    // 中途返回 0 字节提前终止
    client.readBytes.mockReset()
    client.readBytes
      .mockResolvedValueOnce({ data: new Uint8Array([7]), eof: false })
      .mockResolvedValueOnce({ data: new Uint8Array(0), eof: false })
    expect(await file.read(0, TWO_MIB + 500)).toEqual(new Uint8Array([7]))
    expect(client.readBytes).toHaveBeenCalledTimes(2)
  })

  it('EXECFS-07 file.write 空数组零 RPC、覆盖写推进 offset、append 追加写与 >2MiB 分块写', async () => {
    const client = makeFakeClient()
    const fs = createExecClientUnkernelFs(() => client as unknown as ExecClient, '/host/proj')

    const rwFile = await fs.open('/out.bin', {
      read: true,
      write: true,
      truncate: false,
      append: false
    })
    expect(await rwFile.write!(0, new Uint8Array(0))).toBe(0)
    expect(client.writeBytes).not.toHaveBeenCalled()

    const payload = new Uint8Array(TWO_MIB + 512)
    payload.fill(0x11, 0, TWO_MIB)
    payload.fill(0x22, TWO_MIB)
    expect(await rwFile.write!(64, payload)).toBe(TWO_MIB + 512)
    expect(client.writeBytes).toHaveBeenCalledTimes(2)
    expect(client.writeBytes.mock.calls[0][0]).toBe('/host/proj/out.bin')
    expect((client.writeBytes.mock.calls[0][1] as Uint8Array).byteLength).toBe(TWO_MIB)
    expect(client.writeBytes.mock.calls[0][2]).toEqual({ createDirs: false, offset: 64 })
    expect((client.writeBytes.mock.calls[1][1] as Uint8Array).byteLength).toBe(512)
    expect(client.writeBytes.mock.calls[1][2]).toEqual({
      createDirs: false,
      offset: 64 + TWO_MIB
    })

    // append: true 追加写
    client.writeBytes.mockClear()
    const appendFile = await fs.open('/log.txt', {
      read: false,
      write: false,
      truncate: false,
      append: true
    })
    expect(await appendFile.write!(999, new Uint8Array([1, 2, 3]))).toBe(3)
    expect(client.writeBytes).toHaveBeenCalledWith(
      '/host/proj/log.txt',
      new Uint8Array([1, 2, 3]),
      {
        createDirs: false,
        append: true
      }
    )
  })

  it('EXECFS-08 create/mkdir/symlink/readlink/remove/rename/setattr 完整参数契约', async () => {
    const client = makeFakeClient()
    const fs = createExecClientUnkernelFs(() => client as unknown as ExecClient, '/host/proj')

    // create: createNew: true, mode 掩码, 返回可写句柄
    const created = await fs.create!('/a.txt', 0o100640)
    expect(client.writeBytes).toHaveBeenCalledWith('/host/proj/a.txt', new Uint8Array(0), {
      createDirs: false,
      createNew: true,
      mode: 0o640
    })
    expect(typeof created.write).toBe('function')
    expect(typeof created.setattr).toBe('function')

    // mkdir
    await fs.mkdir!('/sub', 0o40750)
    expect(client.mkdir).toHaveBeenCalledWith('/host/proj/sub', { recursive: false, mode: 0o750 })

    // symlink: 参数序 (target, hostPath)
    await fs.symlink!('/link', '../real.txt')
    expect(client.symlink).toHaveBeenCalledWith('../real.txt', '/host/proj/link')

    // readlink: 软链返回 target，非软链抛 EINVAL
    client.readLink.mockResolvedValueOnce({ is_symlink: true, target: 'target.txt' })
    await expect(fs.readlink!('/link')).resolves.toBe('target.txt')
    client.readLink.mockResolvedValueOnce({ is_symlink: false })
    await expectErrno(fs.readlink!('/not-link'), 'EINVAL')

    // remove(dirOnly)
    await fs.remove!('/a.txt', false)
    await fs.remove!('/sub', true)
    expect(client.remove).toHaveBeenNthCalledWith(1, '/host/proj/a.txt', {
      recursive: false,
      dirOnly: false
    })
    expect(client.remove).toHaveBeenNthCalledWith(2, '/host/proj/sub', {
      recursive: false,
      dirOnly: true
    })

    // rename(noClobber: false)
    await fs.rename!('/old.txt', '/new.txt')
    expect(client.rename).toHaveBeenCalledWith('/host/proj/old.txt', '/host/proj/new.txt', {
      noClobber: false,
      createDirs: false
    })

    // setattr 忽略 uid / gid
    await fs.setattr!('/new.txt', {
      mode: 0o600,
      uid: 1000,
      gid: 1000,
      size: 10,
      atimeMs: 111,
      mtimeMs: 222
    })
    expect(client.setattr).toHaveBeenCalledWith('/host/proj/new.txt', {
      mode: 0o600,
      size: 10,
      atimeMs: 111,
      mtimeMs: 222
    })
    await created.setattr!({ uid: 0, gid: 0, mtimeMs: 333 })
    expect(client.setattr).toHaveBeenLastCalledWith('/host/proj/a.txt', { mtimeMs: 333 })
  })

  it('EXECFS-09 mapSepError 保留标准码、提取带前缀 code 与 message 中标准码、未知错误映射为 EIO', async () => {
    const client = makeFakeClient()
    const fs = createExecClientUnkernelFs(() => client as unknown as ExecClient, '/host/proj')

    // 1. 直接标准 errno code
    const directErr = Object.assign(new Error('already exists'), { code: 'EEXIST' })
    client.mkdir.mockRejectedValueOnce(directErr)
    await expectErrno(fs.mkdir!('/x', 0o755), 'EEXIST')

    // 2. 带前缀的 err.code（如 FS:ENOENT）提取纯标准码 ENOENT
    const prefixedErr = Object.assign(new Error('missing file'), { code: 'FS:ENOENT' })
    client.stat.mockRejectedValueOnce(prefixedErr)
    await expectErrno(fs.getattr('/x'), 'ENOENT')

    // 3. SepError code 为非标准码但 message 含标准 errno
    client.stat.mockRejectedValueOnce(
      new SepError({ code: 'INTERNAL', message: 'os failed: ENOTDIR while stating' })
    )
    await expectErrno(fs.getattr('/x'), 'ENOTDIR')

    // 4. 普通 Error.message 含标准 errno
    client.readdir.mockRejectedValueOnce(new Error('permission denied: EPERM'))
    await expectErrno(fs.readdir('/x'), 'EPERM')

    // 5. 未知错误映射为 EIO
    client.stat.mockRejectedValueOnce(new SepError({ code: 'INTERNAL', message: 'boom' }))
    await expectErrno(fs.getattr('/x'), 'EIO')

    client.stat.mockRejectedValueOnce(new Error('unexpected transport failure'))
    await expectErrno(fs.getattr('/x'), 'EIO')
  })
})
