/**
 * Desktop host adapter over shared `mdMetaRules` (`@shuvix/agent-runtime`) + `mdMetaStore`.
 */
import { readFileSync } from 'fs'
import {
  buildMdMetaNoteView,
  validateMdMetaFillTarget,
  validateMdMetaSetEnabled,
  validateMdMetaSetFill
} from '@shuvix/agent-runtime'
import type { MdMetaNoteView, MdMetaWriteResult, MdObjectKind } from '@shuvix/chat-protocol/mdMeta'
import { appEventBus } from '../utils/appEventBus'
import { mdMetaStore } from './mdMeta'
import { registryNoteFileOf } from './registryNotes'

function readText(absPath: string): string | null {
  try {
    return readFileSync(absPath, 'utf-8')
  } catch {
    return null
  }
}

function publishChanged(kind: MdObjectKind): void {
  appEventBus.publish({ type: `${kind}.changed` })
}

export function noteView(sessionId: string): MdMetaNoteView | null {
  if (typeof sessionId !== 'string') return null
  const note = registryNoteFileOf(sessionId)
  if (!note) return null
  return buildMdMetaNoteView({
    kind: note.kind,
    builtin: note.builtin,
    rawText: readText(note.absPath),
    fillFor: (id, kind) => mdMetaStore.fillFor(id, kind),
    isDisabled: (id) => mdMetaStore.isDisabled(id)
  })
}

export function setEnabled(params: { objectId: string; enabled: boolean }): MdMetaWriteResult {
  const checked = validateMdMetaSetEnabled(params)
  if (!checked.ok) return checked.result
  if (mdMetaStore.setEnabled(checked.objectId, checked.enabled)) publishChanged(checked.kind)
  return { success: true }
}

export function setNoteFill(params: {
  sessionId: string
  objectId: string
  key: string
  value: unknown
}): MdMetaWriteResult {
  const note = typeof params?.sessionId === 'string' ? registryNoteFileOf(params.sessionId) : null
  if (!note) return { success: false, reason: 'not-registry-note' }
  const checked = validateMdMetaSetFill({
    kind: note.kind,
    rawText: readText(note.absPath),
    objectId: params.objectId,
    key: params.key,
    value: params.value
  })
  if (!checked.ok) return checked.result
  mdMetaStore.setFill(checked.objectId, checked.key, checked.value)
  publishChanged(note.kind)
  return { success: true }
}

export function unsetNoteFill(params: {
  sessionId: string
  objectId: string
  key: string
}): MdMetaWriteResult {
  const note = typeof params?.sessionId === 'string' ? registryNoteFileOf(params.sessionId) : null
  if (!note) return { success: false, reason: 'not-registry-note' }
  const checked = validateMdMetaFillTarget({
    kind: note.kind,
    rawText: readText(note.absPath),
    objectId: params.objectId,
    key: params.key
  })
  if (!checked.ok) return checked.result
  if (mdMetaStore.unsetFill(checked.objectId, checked.key)) publishChanged(note.kind)
  return { success: true }
}
