import type { ChatTurn } from '@lensforge/core'
import type { Store } from './store.ts'
import { memoryTurn } from './memory.ts'
import { operations } from './tools.ts'

// The raw turn stays in SQLite. H references identify rows only inside this SQLite space.
// A failed command is context, never a successful example or editable content.
function pair(store: Store, t: ChatTurn) {
  if (memoryTurn(t)) return
  const action = store.turnOperation(t.id)
  const rejected =
    !action &&
    !t.version &&
    (t.kind === 'error' ||
      (t.kind === 'clarify' &&
        t.trace.events.some((e) => !e.ok && ['guard', 'decision', 'tool'].includes(e.step))))
  // Never replay rejected note material or a denied write as a suggested value.
  const privateAttempt =
    rejected &&
    !t.pending_task &&
    t.trace.events.some((e) => ['decision', 'guard', 'tool'].includes(e.step) && e.detail.includes('note.'))
  const effect = action && operations.find((a) => a.kind === action.tool && a.op === action.op)?.policy.effect
  return {
    outcome: action
      ? (effect ?? action.op)
      : rejected
        ? 'rejected'
        : t.kind === 'clarify'
          ? 'clarifying'
          : t.kind,
    operation: action && action.tool + '.' + action.op,
    source: action?.source,
    user: privateAttempt ? undefined : t.request.text,
    answer: !privateAttempt && t.message_source === 'personal' ? t.message : undefined,
    status: !privateAttempt && t.message_source !== 'personal' ? t.message : undefined,
    options: store.currentTurn(t) ? t.suggestions : undefined,
  }
}
// Conservative estimate, not billing. Reserve envelope, tools and output
// separately; a whole turn is the minimum unit of recent conversation.
const cost = (x: unknown) => Math.ceil(Buffer.byteLength(JSON.stringify(x)) / 2)
function room(fixed: unknown) {
  const limit = Number(process.env.LF_CONTEXT_TOKENS)
  const soft = Number.isSafeInteger(limit) && limit > 0 ? limit : 32768
  return Math.min(soft, Math.max(0, 65536 - 8192 - cost(fixed)))
}
const none = (_?: string): string | undefined => undefined
type Resolve = typeof none
function project(store: Store, row: Record<string, unknown>, app: Resolve, tool: Resolve) {
  const t: ChatTurn = JSON.parse(String(row.data))
  const p = pair(store, t)
  if (!p) return
  return {
    ...p,
    ref: 'H' + row.rowid,
    tool: tool(t.tools?.[0]?.id),
    app: app(t.version?.app_id),
    references: t.referenced_apps?.map((a) => app(a.app_id)).filter(Boolean),
    choices: store.currentTurn(t)
      ? t.choices?.map((a) => (store.read(a.app_id).revision === a.revision ? app(a.app_id) : undefined))
      : undefined,
  }
}
type Pair = NonNullable<ReturnType<typeof project>>
// Extractive index only. Keep the two speakers separate, with the state of
// the decision. Never persist ephemeral app/tool refs, or feed this to a guard.
function digest(store: Store, row: Record<string, unknown>, p: Pair) {
  const key = 'context:' + row.id
  const old = store.meta<Record<string, unknown>>(key)
  if (old) return old
  const t: ChatTurn = JSON.parse(String(row.data))
  const excerpt = (value?: string) => {
    if (!value || cost(value) <= 112) return value
    const words = Array.from(value)
    return words.slice(0, 36).join('') + ' … ' + words.slice(-32).join('')
  }
  const item = {
    ref: p.ref,
    user: excerpt(p.user),
    response: excerpt(p.answer ?? p.status),
    outcome: p.outcome,
    operation: p.operation,
    relation: t.trace.events.find((e) => e.detail.startsWith('关联 '))?.detail,
    open_at_turn: t.pending_task?.intent,
    options: t.suggestions?.map(excerpt),
    app: t.version?.config.name,
  }
  store.putMeta(key, item)
  return item
}
export function contextManager(store: Store, app: Resolve = none, tool: Resolve = none) {
  function history(fixed: unknown, appId?: string, skip?: string) {
    const budget = room(fixed)
    let left = budget,
      archive = 0,
      overflow = false,
      omitted = false
    const recent: Pair[] = [],
      earlier: Record<string, unknown>[] = []
    const rows = store.db.prepare(
      "SELECT rowid,id,data FROM turns WHERE id!=? AND (? IS NULL OR json_extract(data,'$.version.app_id')=?) ORDER BY rowid DESC",
    )
    for (const row of rows.iterate(skip ?? '', appId ?? null, appId ?? null)) {
      const p = project(store, row, app, tool)
      if (!p) continue
      const size = cost(p)
      if (!overflow && size <= left) {
        recent.unshift(p)
        left -= size
        continue
      }
      if (!overflow) archive = Math.max(left, Math.ceil(budget / 6))
      overflow = true
      const summary = digest(store, row, p)
      if ((archive -= cost(summary)) < 0) {
        omitted = true
        break
      }
      earlier.unshift(summary)
    }
    return {
      recent,
      earlier: overflow ? earlier : undefined,
      searchable_history: omitted || overflow || undefined,
    }
  }
  function lookup(ref?: string, query?: string) {
    if (ref && !/^H[1-9]\d{0,14}$/.test(ref)) return
    if (!ref && !query?.trim()) return
    if (ref) {
      const row = store.db.prepare('SELECT rowid,data FROM turns WHERE rowid=?').get(Number(ref.slice(1)))
      return row && project(store, row, app, tool)
    }
    // Bind search terms as data. Rank pairs as a unit, then enforce the
    // same visibility checks as for recent turns (including revoked facts).
    const terms = [...new Set(query!.trim().split(/\s+/u))]
    if (terms.length > 16 || query!.length > 500) return
    const rows = store.db
      .prepare(
        `SELECT rowid,data,
      (SELECT count(*) FROM json_each(?) WHERE
        instr(json_extract(turns.data,'$.request.text'), value)>0 OR
        instr(json_extract(turns.data,'$.message'), value)>0) hits
      FROM turns WHERE hits>0 ORDER BY hits DESC,rowid DESC`,
      )
      .iterate(JSON.stringify(terms))
    for (const row of rows) {
      const p = project(store, row, app, tool)
      if (p && terms.filter((k) => p.user?.includes(k) || p.answer?.includes(k)).length === row.hits) return p
    }
  }
  function previous() {
    const row = store.db.prepare('SELECT rowid,data FROM turns ORDER BY rowid DESC LIMIT 1').get()
    return row && project(store, row, app, tool)
  }
  return { history, lookup, previous }
}
export function priorPair(store: Store, previous?: ChatTurn) {
  return previous && pair(store, previous)
}
export function appContext(store: Store, id?: string, fixed: unknown = {}) {
  if (!id) return []
  return contextManager(store)
    .history(fixed, id)
    .recent.map((p) => [p.user ?? '', p.answer ?? p.status ?? ''])
}
