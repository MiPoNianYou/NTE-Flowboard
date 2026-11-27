import type { ChecklistData } from '../../../shared/data/checklistData'
import { parseChecklistData } from '../../../shared/data/dataParsing'
import { createDefaultChecklistData } from '../model/defaultData'
import { isRetiredChecklistValue } from '../../../shared/platform/storage/retiredStorageData'
import { CHECKLIST_STORAGE_KEY } from '../../../shared/platform/storage/storageKeys'

const CORRUPTED_BACKUP_KEY = 'flowboard-corrupted-backup'

declare const checklistRevisionBrand: unique symbol
export type ChecklistRevision = string & { readonly [checklistRevisionBrand]: true }

export const EMPTY_CHECKLIST_REVISION = '0:' as ChecklistRevision

export interface StoredChecklistSnapshot {
  data: ChecklistData
  revision: ChecklistRevision
}

type ChecklistLoadStatus = 'loaded' | 'defaulted' | 'recovered'
type ChecklistLoadError = 'invalid-checklist' | 'storage-read-failed' | 'corrupted-backup-failed'

interface ChecklistStorageLoadResult {
  status: ChecklistLoadStatus
  snapshot: StoredChecklistSnapshot
  error: ChecklistLoadError | null
}

export interface ChecklistStorageAdapter {
  load: () => ChecklistStorageLoadResult
  save: (data: ChecklistData, knownRevision: ChecklistRevision) => StoredChecklistSnapshot
  isNewer: (candidate: ChecklistRevision, current: ChecklistRevision) => boolean
  subscribe: (listener: (snapshot: StoredChecklistSnapshot) => void) => () => void
}

export interface ChecklistStorageAdapterOptions {
  storage?: Storage | null
  createDefaultData?: () => ChecklistData
  createWriterId?: () => string
}

interface RevisionParts {
  counter: number
  writerId: string
}

function parseRevision(value: unknown): ChecklistRevision | null {
  if (typeof value !== 'string') return null
  const separator = value.indexOf(':')
  const counter = Number(value.slice(0, separator))
  if (separator > 0 && Number.isSafeInteger(counter) && counter >= 0) {
    return value as ChecklistRevision
  }
  return null
}

function revisionParts(revision: ChecklistRevision): RevisionParts {
  const separator = revision.indexOf(':')
  return {
    counter: Number(revision.slice(0, separator)) || 0,
    writerId: revision.slice(separator + 1),
  }
}

function compareRevisions(left: ChecklistRevision, right: ChecklistRevision): number {
  const leftParts = revisionParts(left)
  const rightParts = revisionParts(right)
  if (leftParts.counter !== rightParts.counter) return leftParts.counter - rightParts.counter
  return leftParts.writerId.localeCompare(rightParts.writerId)
}

function parseStoredChecklist(raw: string | null): StoredChecklistSnapshot | null {
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      Object.keys(parsed).length !== 2 ||
      !('data' in parsed) ||
      !('revision' in parsed)
    ) {
      return null
    }
    const envelope = parsed as { data: unknown; revision: unknown }
    const data = parseChecklistData(envelope.data)
    const revision = parseRevision(envelope.revision)
    return data && revision ? { data, revision } : null
  } catch {
    return null
  }
}

export function createChecklistStorageAdapter({
  storage = getStorage(),
  createDefaultData = () => createDefaultChecklistData('zh-CN'),
  createWriterId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
}: ChecklistStorageAdapterOptions = {}): ChecklistStorageAdapter {
  const writerId = createWriterId()

  const readStored = (): StoredChecklistSnapshot | null => {
    if (!storage) return null
    return parseStoredChecklist(storage.getItem(CHECKLIST_STORAGE_KEY))
  }

  const write = (
    data: ChecklistData,
    knownRevision: ChecklistRevision,
  ): StoredChecklistSnapshot => {
    if (!storage) throw new Error('Checklist storage is unavailable')
    const storedRevision = readStored()?.revision ?? EMPTY_CHECKLIST_REVISION
    const counter =
      Math.max(revisionParts(knownRevision).counter, revisionParts(storedRevision).counter) + 1
    const revision = `${counter}:${writerId}` as ChecklistRevision
    const snapshot = { data: structuredClone(data), revision }
    storage.setItem(CHECKLIST_STORAGE_KEY, JSON.stringify(snapshot))
    const confirmed = readStored()
    if (
      !confirmed ||
      compareRevisions(confirmed.revision, revision) < 0 ||
      JSON.stringify(confirmed.data) !== JSON.stringify(snapshot.data)
    ) {
      throw new Error('Checklist revision was superseded during save')
    }
    return confirmed
  }

  const load = (): ChecklistStorageLoadResult => {
    if (!storage) {
      return {
        status: 'recovered',
        snapshot: { data: createDefaultData(), revision: EMPTY_CHECKLIST_REVISION },
        error: 'storage-read-failed',
      }
    }
    try {
      const raw = storage.getItem(CHECKLIST_STORAGE_KEY)
      if (raw === null) {
        return {
          status: 'defaulted',
          snapshot: { data: createDefaultData(), revision: EMPTY_CHECKLIST_REVISION },
          error: null,
        }
      }

      let value: unknown
      try {
        value = JSON.parse(raw)
      } catch {
        value = null
      }
      if (isRetiredChecklistValue(value)) {
        return {
          status: 'defaulted',
          snapshot: { data: createDefaultData(), revision: EMPTY_CHECKLIST_REVISION },
          error: null,
        }
      }

      const snapshot = parseStoredChecklist(raw)
      if (snapshot) return { status: 'loaded', snapshot, error: null }

      let error: ChecklistLoadError = 'invalid-checklist'
      try {
        storage.setItem(CORRUPTED_BACKUP_KEY, raw)
      } catch {
        error = 'corrupted-backup-failed'
      }
      return {
        status: 'recovered',
        snapshot: { data: createDefaultData(), revision: EMPTY_CHECKLIST_REVISION },
        error,
      }
    } catch {
      return {
        status: 'recovered',
        snapshot: { data: createDefaultData(), revision: EMPTY_CHECKLIST_REVISION },
        error: 'storage-read-failed',
      }
    }
  }

  return {
    load,
    save: write,
    isNewer: (candidate, current) => compareRevisions(candidate, current) > 0,
    subscribe: (listener) => {
      if (typeof window === 'undefined' || !storage) return () => undefined
      const handleStorage = (event: StorageEvent) => {
        if (event.key !== CHECKLIST_STORAGE_KEY || !event.newValue) return
        const parsed = parseStoredChecklist(event.newValue)
        if (parsed) listener(parsed)
      }
      window.addEventListener('storage', handleStorage)
      return () => window.removeEventListener('storage', handleStorage)
    },
  }
}

function getStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage
  } catch {
    return null
  }
}
