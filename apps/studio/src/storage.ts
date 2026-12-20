import { restoreSnapshot } from '@lensforge/core/device'
import type { Snapshot, UserData } from '@lensforge/core'

const LEGACY_SNAP_PREFIX = 'lensforge:snapshot:'
const LEGACY_RECORDS_PREFIX = 'lensforge:records:'
const LEGACY_ACTIVE_APP_KEY = 'lensforge:active_app_id'

function prefix(simulation: boolean): string {
  return simulation ? 'lf.sim.' : 'lf.'
}

function resetTombstoneKey(appId: string): string {
  return `lf.reset.${appId}`
}

function isLegacyResetTombstoned(appId: string): boolean {
  try {
    return localStorage.getItem(resetTombstoneKey(appId)) === '1'
  } catch {
    return false
  }
}

function markLegacyResetTombstone(appId: string): void {
  try {
    localStorage.setItem(resetTombstoneKey(appId), '1')
  } catch {
    // Ignore storage quota errors in private browsing.
  }
}

export type SnapshotLoadResult =
  | { ok: true; snapshot: Snapshot; source: 'current' | 'legacy' }
  | { ok: true; snapshot: undefined; source: 'none' }
  | { ok: false; source: 'current' | 'legacy'; error: string }

export type RecordsLoadResult =
  | { ok: true; records: UserData[]; source: 'current' | 'legacy' | 'none' }
  | { ok: false; records: []; source: 'current' | 'legacy'; error: string }

function validateRawSnapshot(
  appId: string,
  raw: string,
  source: 'current' | 'legacy',
): SnapshotLoadResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      ok: false,
      source,
      error: source === 'legacy' ? '旧版快照 JSON 格式损坏' : '本地快照 JSON 格式损坏',
    }
  }
  const restored = restoreSnapshot(appId, parsed)
  if (!restored.ok) {
    const detail = restored.issues.map((i) => i.message).filter(Boolean).join('；')
    return {
      ok: false,
      source,
      error: detail || (source === 'legacy' ? '旧版快照不兼容或已损坏' : '本地快照不兼容或已损坏'),
    }
  }
  return { ok: true, snapshot: restored.value, source }
}

function validateRawRecords(
  appId: string,
  raw: string,
  source: 'current' | 'legacy',
): RecordsLoadResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      ok: false,
      records: [],
      source,
      error: source === 'legacy' ? '旧版用户记录 JSON 格式损坏' : '本地用户记录 JSON 格式损坏',
    }
  }
  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      records: [],
      source,
      error: source === 'legacy' ? '旧版用户记录结构无效' : '本地用户记录结构无效',
    }
  }
  const valid: UserData[] = []
  for (const item of parsed) {
    if (
      !item ||
      typeof item !== 'object' ||
      (item as Partial<UserData>).app_id !== appId ||
      typeof (item as Partial<UserData>).revision !== 'number' ||
      typeof (item as Partial<UserData>).event !== 'string' ||
      typeof (item as Partial<UserData>).at_ms !== 'number' ||
      typeof (item as Partial<UserData>).payload !== 'object' ||
      (item as Partial<UserData>).payload === null
    ) {
      return {
        ok: false,
        records: [],
        source,
        error: source === 'legacy' ? '旧版用户记录包含损坏条目' : '本地用户记录包含损坏条目',
      }
    }
    valid.push(item as UserData)
  }
  return { ok: true, records: valid, source }
}

/**
 * Reads and validates the persisted snapshot using Core's official `restoreSnapshot`.
 * - Simulation mode strictly uses `lf.sim.*` and never touches normal or legacy storage.
 * - Normal mode prefers `lf.snap.<appId>` and only falls back to legacy `lensforge:snapshot:<appId>`
 *   when no new snapshot exists and the app has not been explicitly reset (tombstoned).
 * - Never deletes or modifies legacy keys.
 */
export function readLocalSnapshot(appId: string, simulation = false): SnapshotLoadResult {
  try {
    const currentRaw = localStorage.getItem(`${prefix(simulation)}snap.${appId}`)
    if (currentRaw !== null) {
      return validateRawSnapshot(appId, currentRaw, 'current')
    }
    if (simulation || isLegacyResetTombstoned(appId)) {
      return { ok: true, snapshot: undefined, source: 'none' }
    }
    const legacyRaw = localStorage.getItem(`${LEGACY_SNAP_PREFIX}${appId}`)
    if (legacyRaw === null) {
      return { ok: true, snapshot: undefined, source: 'none' }
    }
    return validateRawSnapshot(appId, legacyRaw, 'legacy')
  } catch {
    return { ok: true, snapshot: undefined, source: 'none' }
  }
}

export function loadLocalSnapshot(appId: string, simulation = false): Snapshot | undefined {
  const res = readLocalSnapshot(appId, simulation)
  return res.ok ? res.snapshot : undefined
}

export function saveLocalSnapshot(snapshot: Snapshot, simulation = false): void {
  try {
    localStorage.setItem(
      `${prefix(simulation)}snap.${snapshot.version.app_id}`,
      JSON.stringify(snapshot),
    )
  } catch {
    // Ignore storage quota errors in private browsing.
  }
}

export function clearLocalSnapshot(appId: string, simulation = false): void {
  try {
    localStorage.removeItem(`${prefix(simulation)}snap.${appId}`)
    if (!simulation) {
      // Prevent legacy `lensforge:snapshot:<appId>` from resurrecting without deleting legacy data.
      markLegacyResetTombstone(appId)
    }
  } catch {
    // Ignore
  }
}

export function readLocalRecords(appId: string, simulation = false): RecordsLoadResult {
  try {
    const currentRaw = localStorage.getItem(`${prefix(simulation)}records.${appId}`)
    if (currentRaw !== null) {
      return validateRawRecords(appId, currentRaw, 'current')
    }
    if (simulation || isLegacyResetTombstoned(appId)) {
      return { ok: true, records: [], source: 'none' }
    }
    const legacyRaw = localStorage.getItem(`${LEGACY_RECORDS_PREFIX}${appId}`)
    if (legacyRaw === null) {
      return { ok: true, records: [], source: 'none' }
    }
    return validateRawRecords(appId, legacyRaw, 'legacy')
  } catch {
    return { ok: true, records: [], source: 'none' }
  }
}

export function loadLocalRecords(appId: string, simulation = false): UserData[] {
  const res = readLocalRecords(appId, simulation)
  return res.ok ? res.records : []
}

export function saveLocalRecords(appId: string, records: UserData[], simulation = false): void {
  try {
    localStorage.setItem(`${prefix(simulation)}records.${appId}`, JSON.stringify(records.slice(0, 100)))
  } catch {
    // Ignore
  }
}

export function appendLocalRecords(appId: string, added: UserData[], simulation = false): UserData[] {
  const existing = loadLocalRecords(appId, simulation)
  if (added.length === 0) return existing
  const next = [...added, ...existing].slice(0, 100)
  saveLocalRecords(appId, next, simulation)
  return next
}

export function clearLocalRecords(appId: string, simulation = false): void {
  try {
    localStorage.removeItem(`${prefix(simulation)}records.${appId}`)
    if (!simulation) {
      // Prevent legacy `lensforge:records:<appId>` from resurrecting without deleting legacy data.
      markLegacyResetTombstone(appId)
    }
  } catch {
    // Ignore
  }
}

export function loadActiveAppId(simulation = false): string | null {
  try {
    const current = localStorage.getItem(`${prefix(simulation)}active_app`)
    if (current !== null) {
      return current.trim() || null
    }
    if (simulation) return null
    const legacy = localStorage.getItem(LEGACY_ACTIVE_APP_KEY)
    return legacy?.trim() || null
  } catch {
    return null
  }
}

export function saveActiveAppId(appId: string | null, simulation = false): void {
  try {
    const key = `${prefix(simulation)}active_app`
    if (appId) {
      localStorage.setItem(key, appId)
    } else if (!simulation) {
      // Write explicit empty marker in normal mode so legacy active_app_id does not resurrect on reload.
      localStorage.setItem(key, '')
    } else {
      localStorage.removeItem(key)
    }
  } catch {
    // Ignore
  }
}

/** Clear ONLY simulation HUD snapshots, records, and active app pointer; never touches normal or legacy data. */
export function clearAllSimulationStorage(): void {
  try {
    const toRemove: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith('lf.sim.')) toRemove.push(k)
    }
    for (const k of toRemove) localStorage.removeItem(k)
  } catch {
    // Ignore
  }
}
