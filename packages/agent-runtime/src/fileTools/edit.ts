/**
 * 共享 edit 内核 —— 精确/模糊文本替换（BOM 保留、行尾规范化、多级回退链匹配）。
 * 从桌面 edit.ts 的 executeInternal 内层逐字搬出，fs → 注入的 FileSystemPort，
 * fileTime → 注入的 FileGuards。富文本/询问/abort 仍由各宿主在外层编排。
 */
import type { ToolResult } from '../tools/toolResult'
import type { EditToolDetails } from '@shuvix/chat-protocol/types/chatMessage'
import type { FileSystemPort, FileGuards, WriteAskHook } from './port'
import {
  capDiffString,
  detectLineEnding,
  generateDiffString,
  normalizeToLF,
  restoreLineEndings,
  stripBom
} from './editDiff'
import { replaceWithFallback } from './replacers'

export interface EditParams {
  /** 展示用路径 */
  path: string
  oldText: string
  newText: string
}

/**
 * 编辑文件：校验存在 + （读过才做的）读后被改守卫 → 整读（登记为读取基线）→
 * BOM/行尾处理 → 多级回退匹配替换 → 生成带行号上下文的 diff → 写入前询问 → 写入 → 记录读取时间。
 * readPath 交给 port 解释；displayPath（params.path）用于输出文案与报错。
 *
 * diff 在写入**之前**就算好，因为「预览询问」要拿它给用户看；同一个字符串随后原样进
 * details，所以预览与执行后展示的必然一致。询问发生在锁内也不是巧合：这样被预览的内容
 * 就是被写入的内容，中间没有任何窗口能让文件变化（见 ask 调用处注释）。
 *
 * 关键：整个 read-modify-write 都在 withFileLock 内完成（不只写入加锁）。否则对同一文件的并发 edit
 * 会各自在锁外读到同一初始快照、各自只把自己的改动套在该快照上，写入串行后「最后写入者」覆盖其余
 * → 静默丢改且都返回成功。放进锁内后，后到的 edit 读到的是前一次写入的结果，依次累积；若前一次改动
 * 使本次 oldText 失配，则匹配阶段直接报错（不再静默丢失）。
 */
export async function applyEdit(
  port: FileSystemPort,
  guards: FileGuards,
  readPath: string,
  params: EditParams,
  ask?: WriteAskHook,
  opts?: { onWritten?: (finalContent: string) => void }
): Promise<ToolResult<EditToolDetails>> {
  return guards.withFileLock(readPath, async () => {
    // 检查文件是否存在
    const st = await port.stat(readPath)
    if (!st || !st.isFile) {
      throw new Error(`File not found: ${params.path}`)
    }

    // 校验文件是否在上次读取后被外部修改。仅当本会话读过才校验（与 applyWrite 对齐）：
    // 没读过不拦 —— 下面紧接着就会整读文件，这次读取即为内容基线；「必须先 read 一遍」
    // 只是仪式性约束（bash/grep 早已把内容带进上下文，却完全绕过这个守卫）。
    const wasRead = guards.hasReadTime(readPath)
    if (wasRead) {
      await guards.assertNotModifiedSinceRead(readPath)
    }

    const rawContent = await port.readFile(readPath)
    if (!wasRead) {
      // 首次编辑：把这次内部整读登记为基线，询问后的二次校验（见下）与后续 edit 的
      // 前置校验靠它检测「我读完之后、写入之前被外部改动」。读过的文件维持原样 ——
      // 基线只在写入成功后更新（见函数尾部），询问被拒时不留下新的读取记录。
      guards.recordRead(readPath)
    }

    // BOM 和行尾处理
    const { bom, text: content } = stripBom(rawContent)
    const originalEnding = detectLineEnding(content)
    const normalizedContent = normalizeToLF(content)
    const normalizedOldText = normalizeToLF(params.oldText)
    const normalizedNewText = normalizeToLF(params.newText)

    // 多级回退链匹配 + 替换
    let replaceResult: { content: string; replacerName: string }
    try {
      replaceResult = replaceWithFallback(normalizedContent, normalizedOldText, normalizedNewText)
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`${params.path}: ${msg}`)
    }

    const newContent = replaceResult.content

    // 验证替换是否有效
    if (normalizedContent === newContent) {
      throw new Error(
        `No change produced: ${params.path} — newText is identical to oldText; provide a newText that differs.`
      )
    }

    const diffResult = generateDiffString(normalizedContent, newContent)
    // 封顶只做这一次：截断后的串同时喂给询问预览与 details
    const diff = capDiffString(diffResult.diff)

    // 写入前询问 —— 仍在锁内：本进程的并发 edit/write 在用户审阅期间进不来，
    // 所以「允许的那份 diff」与「落盘的那次写入」严格对应；拒绝则 throw，写入不会发生。
    if (ask) {
      await ask({ path: params.path, diff })

      // 文件锁只挡得住本进程。询问可能停留很久，期间外部编辑器照样能改这个文件 ——
      // 变了就中止：既不能拿按旧内容算出的结果去覆盖新内容，用户允许的那份预览也已不成立。
      await guards.assertNotModifiedSinceRead(readPath)
    }

    const finalContent = bom + restoreLineEndings(newContent, originalEnding)
    await port.writeFile(readPath, finalContent)
    opts?.onWritten?.(finalContent)
    // 写入后更新读取时间，避免后续编辑被自己的写入触发警告
    guards.recordRead(readPath)

    return {
      content: [{ type: 'text', text: `Successfully edited ${params.path}` }],
      details: {
        type: 'edit',
        diff,
        firstChangedLine: diffResult.firstChangedLine
      }
    }
  })
}
