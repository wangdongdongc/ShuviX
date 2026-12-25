/**
 * 按仓库目录的进程内异步互斥锁 —— 串起 `git` 工具调用与 KnowledgeCore 自动提交，
 * 防止管理员手动 merge/fetch 与后台 300ms 去抖 commit 同时改 `.git/index`。
 * 不支持跨锁嵌套重入（同一层已封装 inner/unlocked 版本）。
 */
const tails = new Map<string, Promise<unknown>>()

export function withGitDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const key = dir.replace(/\\/g, '/').replace(/\/+$/, '')
  const prev = tails.get(key) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(fn)
  tails.set(key, run)
  return run.finally(() => {
    if (tails.get(key) === run) tails.delete(key)
  })
}
