import type { TempToolView } from '@lensforge/core'

export interface ToolMergeResult {
  tools: TempToolView[]
  advanced: boolean
}

export interface ToolBusyState {
  busy: Record<string, boolean>
  seq: Record<string, number>
}

export interface ToolActionToken {
  epoch: number
  toolId: string
  seq: number
}

/**
 * Compare two snapshots of the same temporary tool (same `id`) within one environment.
 * Returns `true` if `incoming` is strictly fresher than `current` (or should replace it).
 *
 * Rules:
 * 1. Higher `revision` always wins; lower `revision` never rolls back newer state.
 * 2. At the same `revision`, a timer's natural expiry (`Running` -> `Finished`) does not
 *    increment revision on the server: `Finished` wins over `Running`, and a late `Running`
 *    response can never resurrect a `Finished` timer.
 * 3. Otherwise at the same `revision`, newer `updated_ms` wins; equal snapshots are idempotent.
 */
export function isIncomingToolFresher(current: TempToolView, incoming: TempToolView): boolean {
  if (incoming.revision !== current.revision) {
    return incoming.revision > current.revision
  }
  if (current.kind === 'timer' && incoming.kind === 'timer') {
    if (current.status === 'Running' && incoming.status === 'Finished') return true
    if (current.status === 'Finished' && incoming.status === 'Running') return false
  }
  return incoming.updated_ms > current.updated_ms
}

export function pickFreshestTool(current: TempToolView, incoming: TempToolView): {
  tool: TempToolView
  advanced: boolean
} {
  if (incoming.revision < current.revision) {
    return { tool: current, advanced: false }
  }
  if (incoming.revision > current.revision) {
    return { tool: incoming, advanced: true }
  }
  if (current.kind === 'timer' && incoming.kind === 'timer') {
    if (current.status === 'Running' && incoming.status === 'Finished') {
      return { tool: incoming, advanced: true }
    }
    if (current.status === 'Finished' && incoming.status === 'Running') {
      return { tool: current, advanced: false }
    }
  }
  if (incoming.updated_ms < current.updated_ms) {
    return { tool: current, advanced: false }
  }
  if (incoming.updated_ms > current.updated_ms) {
    return { tool: incoming, advanced: true }
  }
  return { tool: incoming, advanced: false }
}

/**
 * Merge a single authoritative tool snapshot (e.g. from `POST /tools/action`) into the
 * current environment's tool list without rolling back a newer revision.
 */
export function mergeSingleTool(current: TempToolView[], incoming: TempToolView): ToolMergeResult {
  const idx = current.findIndex((item) => item.id === incoming.id)
  if (idx < 0) {
    return { tools: [incoming, ...current], advanced: true }
  }
  const picked = pickFreshestTool(current[idx], incoming)
  if (picked.tool === current[idx] && !picked.advanced) {
    return { tools: current, advanced: false }
  }
  const next = current.map((item, i) => (i === idx ? picked.tool : item))
  return { tools: next, advanced: picked.advanced }
}

/**
 * Merge a full `GET /tools` list response into the current environment's tool list.
 *
 * - For tools present in both `current` and `incoming`, keep the fresher snapshot per ID
 *   (higher revision, or same-revision timer `Running -> Finished`).
 * - Tools present in `incoming` but not `current` are added (and mark `advanced = true`).
 * - Tools present in `current` but absent from `incoming`:
 *   - If `preserveMissingFromCurrent` is true (a concurrent tool write/advance happened
 *     after this `GET /tools` request started, so the list may be an older snapshot),
 *     preserve those newer cards so a stale list cannot make them vanish.
 *   - If `preserveMissingFromCurrent` is false (no concurrent write occurred while this
 *     request was in flight), respect the authoritative server list (allowing genuine
 *     deletions or an authoritative empty list `[]`).
 */
export function mergeToolList(
  current: TempToolView[],
  incoming: TempToolView[],
  preserveMissingFromCurrent: boolean,
): ToolMergeResult {
  const currentById = new Map<string, TempToolView>()
  for (const item of current) {
    currentById.set(item.id, item)
  }

  let advanced = false
  const seen = new Set<string>()
  const mergedFromIncoming: TempToolView[] = []

  for (const inc of incoming) {
    seen.add(inc.id)
    const curr = currentById.get(inc.id)
    if (!curr) {
      mergedFromIncoming.push(inc)
      advanced = true
    } else {
      const picked = pickFreshestTool(curr, inc)
      mergedFromIncoming.push(picked.tool)
      if (picked.advanced) advanced = true
    }
  }

  if (!preserveMissingFromCurrent) {
    return { tools: mergedFromIncoming, advanced }
  }

  const preservedNewer: TempToolView[] = []
  for (const curr of current) {
    if (!seen.has(curr.id)) {
      preservedNewer.push(curr)
    }
  }
  return {
    tools: preservedNewer.length > 0 ? [...preservedNewer, ...mergedFromIncoming] : mergedFromIncoming,
    advanced,
  }
}

export function createEmptyToolBusyState(): ToolBusyState {
  return { busy: {}, seq: {} }
}

export function beginToolAction(
  state: ToolBusyState,
  epoch: number,
  toolId: string,
): { state: ToolBusyState; token: ToolActionToken } | null {
  if (state.busy[toolId]) return null
  const nextSeq = (state.seq[toolId] ?? 0) + 1
  return {
    state: {
      busy: { ...state.busy, [toolId]: true },
      seq: { ...state.seq, [toolId]: nextSeq },
    },
    token: { epoch, toolId, seq: nextSeq },
  }
}

export function isCurrentToolAction(
  state: ToolBusyState,
  currentEpoch: number,
  token: ToolActionToken,
): boolean {
  return currentEpoch === token.epoch && state.seq[token.toolId] === token.seq
}

export function finishToolAction(
  state: ToolBusyState,
  currentEpoch: number,
  token: ToolActionToken,
): ToolBusyState {
  if (!isCurrentToolAction(state, currentEpoch, token)) {
    return state
  }
  if (!state.busy[token.toolId]) {
    return state
  }
  const { [token.toolId]: _done, ...restBusy } = state.busy
  return {
    busy: restBusy,
    seq: state.seq,
  }
}
