/**
 * Shared md extended-metadata (`md_attrs`) validation and note-view rules for desktop and iOS.
 */
import { parse as parseYaml } from 'yaml'
import { frontmatterOf } from '@shuvix/chat-protocol/shuvixMdContract'
import {
  MD_FM_FILL_KEYS,
  SHUVIX_ID_KEY,
  isDeclared,
  isDisableableObjectId,
  isJsonValue,
  normalizeObjectId,
  parseObjectId,
  type MdMetaNoteView,
  type MdMetaWriteResult,
  type MdObjectKind
} from '@shuvix/chat-protocol/mdMeta'
import { validateAgentFill } from './agentProfile/definitionFile'
import { BUILTIN_HOOK_SPECS } from './hook/builtinHooks'
import { BUILTIN_POLICY_SPECS } from './security/builtinPolicies'

export function isKnownDisableableBuiltin(objectId: string, kind?: MdObjectKind): boolean {
  if (!isDisableableObjectId(objectId)) return false
  const parsed = parseObjectId(objectId)
  if (parsed?.form !== 'builtin') return false
  if (kind && parsed.kind !== kind) return false
  const specs = parsed.kind === 'hook' ? BUILTIN_HOOK_SPECS : BUILTIN_POLICY_SPECS
  return specs.some((spec) => spec.name === parsed.name)
}

export function builtinObjectKindOf(objectId: string): MdObjectKind {
  const parsed = parseObjectId(objectId)
  return parsed?.form === 'builtin' ? parsed.kind : 'agent'
}

export function parseMdFrontmatterFields(
  rawText: string | null | undefined
): Record<string, unknown> {
  if (!rawText) return {}
  try {
    const yaml = frontmatterOf(rawText)
    if (yaml === null) return {}
    const parsed: unknown = parseYaml(yaml)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export function extractMdObjectId(
  fields: Record<string, unknown>
): Pick<MdMetaNoteView, 'objectId' | 'idStatus'> {
  if (!(SHUVIX_ID_KEY in fields)) return { objectId: null, idStatus: 'none' }
  const objectId = normalizeObjectId(fields[SHUVIX_ID_KEY])
  return objectId ? { objectId, idStatus: 'ok' } : { objectId: null, idStatus: 'malformed' }
}

export function validateMdFill(kind: MdObjectKind, fill: Record<string, unknown>): string | null {
  if (Object.keys(fill).length === 0) return null
  return kind === 'agent' ? validateAgentFill(fill) : null
}

export function normalizeMdFillValue(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return key === 'shuvix-thinking' ? trimmed.toLowerCase() : trimmed
}

export function buildMdMetaNoteView(input: {
  kind: MdObjectKind
  builtin: boolean
  rawText: string | null | undefined
  fillFor: (objectId: string, kind: MdObjectKind) => Record<string, unknown> | undefined
  isDisabled: (objectId: string) => boolean
}): MdMetaNoteView {
  const fields = parseMdFrontmatterFields(input.rawText)
  const { objectId, idStatus } = extractMdObjectId(fields)
  const fillKeys = [...MD_FM_FILL_KEYS[input.kind]]
  const fill = objectId ? (input.fillFor(objectId, input.kind) ?? {}) : {}
  const declared = fillKeys.filter((key) => isDeclared(fields, key))
  const effective = Object.fromEntries(Object.entries(fill).filter(([k]) => !declared.includes(k)))
  const rejected = validateMdFill(input.kind, effective)
  return {
    kind: input.kind,
    objectId,
    idStatus,
    fillKeys,
    fill,
    declared,
    warnings: rejected ? [rejected] : [],
    readOnly: input.builtin,
    ...(objectId && isKnownDisableableBuiltin(objectId, input.kind)
      ? { enabled: !input.isDisabled(objectId) }
      : {})
  }
}

export function validateMdMetaSetEnabled(params: {
  objectId?: unknown
  enabled?: unknown
}):
  | { ok: true; objectId: string; enabled: boolean; kind: MdObjectKind }
  | { ok: false; result: MdMetaWriteResult } {
  const objectId = normalizeObjectId(params?.objectId)
  if (!objectId || !isKnownDisableableBuiltin(objectId)) {
    return {
      ok: false,
      result: { success: false, reason: 'key-not-allowed', message: 'not a builtin policy or hook' }
    }
  }
  if (typeof params.enabled !== 'boolean') {
    return {
      ok: false,
      result: { success: false, reason: 'invalid-value', message: 'enabled must be a boolean' }
    }
  }
  return { ok: true, objectId, enabled: params.enabled, kind: builtinObjectKindOf(objectId) }
}

export function validateMdMetaFillTarget(input: {
  kind: MdObjectKind
  rawText: string | null | undefined
  objectId: unknown
  key: unknown
}): { ok: true; objectId: string; key: string } | { ok: false; result: MdMetaWriteResult } {
  if (typeof input.key !== 'string' || !MD_FM_FILL_KEYS[input.kind].includes(input.key)) {
    return { ok: false, result: { success: false, reason: 'key-not-allowed' } }
  }
  const expected = normalizeObjectId(input.objectId)
  const onDisk = extractMdObjectId(parseMdFrontmatterFields(input.rawText)).objectId
  if (!expected || onDisk !== expected) {
    return { ok: false, result: { success: false, reason: 'no-object-id' } }
  }
  return { ok: true, objectId: expected, key: input.key }
}

export function validateMdMetaSetFill(input: {
  kind: MdObjectKind
  rawText: string | null | undefined
  objectId: unknown
  key: unknown
  value: unknown
}):
  | { ok: true; objectId: string; key: string; value: unknown }
  | { ok: false; result: MdMetaWriteResult } {
  const target = validateMdMetaFillTarget(input)
  if (!target.ok) return target
  const value = normalizeMdFillValue(target.key, input.value)
  if (value === null || !isJsonValue(value) || value === '') {
    return {
      ok: false,
      result: { success: false, reason: 'invalid-value', message: 'empty or non-JSON value' }
    }
  }
  const rejected = validateMdFill(input.kind, { [target.key]: value })
  if (rejected) {
    return {
      ok: false,
      result: { success: false, reason: 'invalid-value', message: rejected }
    }
  }
  return { ok: true, objectId: target.objectId, key: target.key, value }
}
