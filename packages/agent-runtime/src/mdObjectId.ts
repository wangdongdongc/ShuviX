/**
 * 读 frontmatter 里的 `shuvix-id` —— agent / bot / hook / policy 四个解析器共用（契约见 chat-protocol mdMeta.ts）。
 *
 * 写错的 id 不判整份文件非法：四个解析器对未知键本来一律宽容，id 只是 ShuviX 挂元数据用的身份，
 * 不该连累文件里的定义。它只让这份文件「没有 id」（于是不挂任何元数据），并经 warn 发一条软提示 ——
 * 属性卡把合法文件的 warn 显示成琥珀色提示，用户看得见为什么设置没生效。
 */
import { v7 as uuidv7 } from 'uuid'
import { SHUVIX_ID_KEY, normalizeObjectId, setShuvixIdLine } from '@shuvix/chat-protocol/mdMeta'

/**
 * 归一后的对象 id；没写这个键、或写得不合法 → undefined（后者经 warn 提示）。
 * `who` 是诊断里的主语，沿用各解析器自己的写法（`agent 'explore'`、`security policy 'x'`…）。
 */
export function readObjectIdField(
  fields: Record<string, unknown>,
  who: string,
  warn?: (msg: string) => void
): string | undefined {
  if (!(SHUVIX_ID_KEY in fields)) return undefined
  const id = normalizeObjectId(fields[SHUVIX_ID_KEY])
  if (id === null) {
    warn?.(
      `${who}: '${SHUVIX_ID_KEY}' is not a valid object id (expected a UUID or '<kind>:builtin:<name>') — the file is read as having no object id, so no ShuviX settings apply to it`
    )
    return undefined
  }
  return id
}

/**
 * ShuviX 新建的 agent / bot / hook / policy 文件「一出生就带 `shuvix-id`」（设计 docs/md-metadata-design.md）。
 *
 * 原文已经带着合法 id（「创建覆盖副本」沿用内置的 `<kind>:builtin:<name>`，或者用户自己写了）→ 原样返回。
 * 否则写进一个新的 UUIDv7（只改这一行文本，见 setShuvixIdLine），并用这类文件自己的解析器复核：
 * 复核不过（插不进去的罕见写法，比如整块 flow 风格的 frontmatter）就按原文返回 —— 不因为 id 拒绝新建，
 * 之后在属性卡上分配即可。写错的 id 会被替换成新的。
 */
export function ensureObjectId(
  text: string,
  parse: (text: string) => { objectId?: string } | null
): string {
  if (parse(text)?.objectId) return text
  const stamped = setShuvixIdLine(text, uuidv7())
  if (stamped === null || !parse(stamped)?.objectId) return text
  return stamped
}
