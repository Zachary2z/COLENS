import { prepareTarget } from './capabilities.ts'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import {
  AppSchema,
  discoveryPresets,
  type Capability,
  type DiscoveryDecision,
  type DiscoveryReason,
  type ExecutionTrace,
  type ObservedAction,
  TempCommandSchema,
  type DiscoverySettings,
  type DiscoveryState,
  type ChatTurn,
} from '@lensforge/core'
import { operations } from './tools.ts'
import { preferenceInput, changeMemory } from './memory.ts'
import { Store, Problem, event } from './store.ts'

const minute = 60000
export const day = 1440 * minute
const settings = z.strictObject({
  repeats: z.int().min(2).max(20),
  short_minutes: z.int().min(1).max(1440),
  history_days: z.int().min(1).max(30),
  defer_hours: z.number().positive().max(720),
  reject_days: z.number().positive().max(90),
})
const history = z.array(z.strictObject({ at_ms: z.int().nonnegative(), command: TempCommandSchema })).max(100)
const feedbackInput = z.strictObject({
  action: z.enum(['reject', 'defer']),
  at_ms: z.int().nonnegative(),
  sequence: z
    .array(
      z
        .string()
        .refine((op) =>
          operations.some(
            (o) =>
              o.operation === op &&
              ['change', 'create'].includes(o.policy.effect) &&
              !o.policy.withdrawSession,
          ),
        ),
    )
    .min(1)
    .max(3),
  scope: z.string().trim().min(1).max(40).optional(),
})
const simulation = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('configure'),
    preset: z.enum(['daily', 'quick']).optional(),
    settings: settings.partial().optional(),
  }),
  z.strictObject({ action: z.literal('advance'), minutes: z.int().positive().max(525600) }),
  z.strictObject({ action: z.literal('reset') }),
  z.strictObject({
    action: z.literal('seed'),
    preset: z.enum(['daily', 'quick']).optional(),
    settings: settings.partial().optional(),
    now_ms: z.int().nonnegative().max(8640000000000000).optional(),
    events: history.optional(),
    preferences: z.array(preferenceInput).max(20).optional(),
    apps: z
      .array(z.strictObject({ app_id: z.string(), revision: z.literal(1), config: AppSchema }))
      .max(10)
      .optional(),
    feedback: z.array(feedbackInput).max(20).optional(),
  }),
  z.strictObject({
    action: z.literal('import'),
    events: history.min(1),
  }),
])
export const config = (store: Store) => store.meta<DiscoverySettings>('settings') ?? discoveryPresets.daily
type Observation = ObservedAction & {
  instance: string
  created: boolean
  seq: number
  at: number
  source: NonNullable<DiscoveryState['recent']>[number]['source']
}
export function observations(store: Store) {
  const now = store.behaviorNow(),
    since = now - config(store).history_days * day
  const rows = store.db
    .prepare(
      `SELECT e.*, t.data AS turn, tr.data AS trace_data
 FROM event_log e
 LEFT JOIN turns t ON t.id=e.turn_id
 LEFT JOIN traces tr ON tr.id=e.turn_id
 WHERE e.at_ms BETWEEN ? AND ?
   AND json_valid(e.params) AND json_valid(e.result)
 ORDER BY e.at_ms DESC,e.seq DESC LIMIT 1000`,
    )
    .all(since, now)
  const result: Observation[] = []
  const cancelled = new Set<string>(),
    invalidated = new Set<string>(),
    seen = new Set<string>()
  for (const row of rows) {
    const op = row.tool + '.' + row.operation
    const spec = operations.find((o) => o.operation === op)
    if (!spec || spec.policy.effect === 'query') continue
    const p = JSON.parse(String(row.params))
    if (p?.effect !== spec.policy.effect) continue
    const resultData = JSON.parse(String(row.result))
    const simulated = store.simulation && row.source === 'simulation.import'
    if (!simulated) {
      if (row.source === 'studio.tool') {
        if (!resultData || !row.trace_data) continue
        const tr: ExecutionTrace = JSON.parse(String(row.trace_data))
        if (
          spec.policy.effect === 'create' ||
          tr.id !== row.turn_id ||
          tr.outcome !== 'tool_action' ||
          seen.has(tr.id) ||
          p.basis !== 'tool_action' ||
          typeof p.action_id !== 'string' ||
          p.base_revision !== resultData.revision - 1 ||
          resultData.id !== row.target_id ||
          resultData.kind !== spec.kind ||
          !tr.events.some((e) => e.step === 'tool' && e.ok && e.detail === op + ' · v' + resultData.revision)
        )
          continue
        seen.add(tr.id)
      } else {
        if (!resultData || !row.turn || !['studio.command', 'studio.chat'].includes(String(row.source)))
          continue
        const turn: ChatTurn = JSON.parse(String(row.turn))
        const actual = turn.tools?.[0]
        const basis = row.source === 'studio.command' ? 'direct_command' : 'structured_decision'
        if (
          !actual ||
          actual.revision !== resultData.revision ||
          (row.source === 'studio.command') !== Boolean(turn.request.tool) ||
          (spec.policy.effect === 'create' ? actual.revision !== 1 : p.base_revision !== actual.revision - 1) ||
          seen.has(turn.id) ||
          actual.id !== row.target_id ||
          actual.kind !== spec.kind ||
          turn.kind !== 'answer' ||
          p.basis !== basis ||
          !turn.trace.events.some(
            (e) => e.step === 'tool' && e.ok && e.detail === op + ' · v' + actual.revision,
          )
        )
          continue
        seen.add(turn.id)
      }
    }
    const target = String(row.target_id) + (resultData.item_id ? '/' + resultData.item_id : '')
    // Corrections are facts, not recurring needs. Conservatively exclude the
    // preceding change for that object as well.
    if (spec.policy.withdrawSession) cancelled.add(target)
    if (cancelled.has(target)) continue
    if (spec.policy.effect === 'correct') {
      invalidated.add(target)
      continue
    }
    if (invalidated.delete(target)) continue
    const params: Observation['params'] = {}
    for (const [k, v] of Object.entries(p)) {
      if (!Object.hasOwn(spec.guide.fields ?? {}, k)) continue
      if (typeof v === 'number' || (typeof v === 'string' && k !== 'text')) params[k] = v
    }
    result.push({
      source: row.source as Observation['source'],
      instance: String(row.target_id),
      created: spec.policy.effect === 'create',
      seq: Number(row.seq),
      at: Number(row.at_ms),
      op,
      params,
    })
  }
  return result.reverse()
}

export function diagnose(
  store: Store,
  source: DiscoveryDecision['source'],
  reason: DiscoveryReason,
  t?: ExecutionTrace,
  retryable = false,
  failure_code?: DiscoveryDecision['failure_code'],
) {
  const item: DiscoveryDecision = {
    source,
    reason,
    at_ms: store.behaviorNow(),
    ...(t && { trace_id: t.id }),
    ...(retryable && { retryable: true }),
    ...(failure_code && { failure_code }),
  }
  store.putMeta('last_decision', item)
  if (t) {
    if (failure_code) event(t, 'guard', failure_code, false)
    const ok = ![
      'invalid_protocol',
      'invalid_evidence',
      'unsupported_capability',
      'purpose_mismatch',
      'ambiguous_target',
      'model_error',
      'validation_failed',
      'stale_version',
    ].includes(reason)
    event(t, ok ? 'decision' : 'guard', '主动建议 · ' + reason, ok)
    t.events.at(-1)!.reason = reason
  }
  return reason
}
export const normalize = (s: string) => s.toLowerCase().replace(/\s/g, '')
export const patternKey = (sequence: string, scope = '') =>
  'pattern:' + JSON.stringify([sequence, normalize(scope)])
export function cooldowns(store: Store) {
  return store.db
    .prepare('SELECT * FROM feedback WHERE until_ms>? ORDER BY at_ms DESC')
    .all(store.behaviorNow())
    .map((r) => {
      const keys: string[] = JSON.parse(String(r.keys_json))
      const key = keys.find((k) => k.startsWith('pattern:'))?.slice(8)
      const [sequence, scope] = key?.startsWith('[') ? JSON.parse(key) : [key, '']
      if (key && !key.startsWith('[')) keys.push(patternKey(key))
      return {
        action: r.action as 'reject' | 'defer' | 'accept',
        until_ms: Number(r.until_ms),
        sequence,
        scope,
        keys,
      }
    })
}
export function cooling(store: Store, keys: string[]) {
  return cooldowns(store).some((row) => row.keys.some((k) => keys.includes(k)))
}

export function discovery(store: Store): DiscoveryState {
  const data = observations(store),
    active = cooldowns(store)
  const candidates = patterns(store, true, data)
    .slice(0, 12)
    .map((p) => {
      const until =
        Math.max(0, ...active.filter((a) => a.keys.includes(p.key)).map((a) => a.until_ms)) || undefined
      return {
        sequence: p.sequence,
        ...(p.scope && { scope: p.scope }),
        count: p.count,
        threshold: config(store).repeats,
        window: p.window,
        stable: p.stable,
        eligible: p.ready && !p.pending && !until,
        imported_events: p.imported,
        ...(until && { cooldown_until_ms: until }),
      }
    })
  return {
    simulation: store.simulation,
    now_ms: store.behaviorNow(),
    settings: config(store),
    evidence_count: data.length,
    candidates,
    recent: data.slice(-16).map(({ op, params, at, source }) => ({ op, params, at_ms: at, source })),
    cooldowns: active.map(({ keys, ...x }) => x),
    last_decision: store.meta<DiscoveryDecision>('last_decision') ?? undefined,
  }
}
export function configure(store: Store, raw: unknown, available?: readonly Capability[]) {
  if (!store.simulation) throw new Problem(403, '仅允许在模拟环境操作')
  const input = simulation.parse(raw)
  store.atomic(() => {
    if (input.action === 'reset' || input.action === 'seed') {
      for (const table of [
        'discovery',
        'feedback',
        'user_preferences',
        'memory_reviews',
        'temp_tools',
        'event_log',
        'versions',
        'turns',
        'traces',
        'builder_audit',
        'decisions',
        'deliveries',
      ])
        store.db.exec('DELETE FROM ' + table)
      if (input.action === 'reset') return
    }
    if (input.action === 'configure' || input.action === 'seed') {
      const base = input.preset ? discoveryPresets[input.preset] : config(store)
      store.putMeta('settings', settings.parse({ ...base, ...input.settings }))
      if (input.action === 'configure') return
      if (input.now_ms !== undefined) store.putMeta('offset', input.now_ms - store.clock())
      const now = store.behaviorNow()
      for (const data of input.preferences ?? [])
        changeMemory(store, { action: 'set', data, confirm: true }, 'settings')
      for (const app of input.apps ?? []) {
        const checked = prepareTarget(app, available)
        if (!checked.ok || store.entries(app.app_id).length) throw new Problem(422, '模拟应用无效或重复')
        // Seed only input data. Never manufacture a Builder run or a successful trace.
        store.db.prepare('INSERT INTO versions VALUES(?,?,?)').run(
          app.app_id,
          1,
          JSON.stringify({
            version: checked.value,
            created_ms: now,
            diff: [],
            trace_id: 'simulation.seed',
          }),
        )
      }
      for (const f of input.feedback ?? []) {
        if (f.at_ms > now) throw new Problem(400, '不能导入未来反馈')
        const cfg = config(store),
          duration = f.action === 'defer' ? (cfg.defer_hours * day) / 24 : cfg.reject_days * day
        store.db
          .prepare('INSERT INTO feedback VALUES(?,?,?,?,?)')
          .run(
            randomUUID(),
            f.at_ms,
            f.at_ms + duration,
            f.action,
            JSON.stringify([patternKey(f.sequence.join(' → '), f.scope)]),
          )
      }
    }
    if (input.action === 'advance') {
      store.putMeta('offset', (store.meta<number>('offset') ?? 0) + input.minutes * minute)
    } else
      for (const { at_ms, command } of input.events ?? []) {
        if (at_ms > store.behaviorNow()) throw new Problem(400, '不能导入未来行为')
        const op = operations.find((o) => o.kind === command.kind && o.op === command.op)!
        const params = { ...command, effect: op.policy.effect, basis: 'simulation' }
        if ('text' in params) Reflect.deleteProperty(params, 'text')
        store.toolEvent(
          randomUUID(),
          at_ms,
          'simulation.import',
          command.kind,
          command.op,
          'id' in command ? command.id : randomUUID(),
          params,
          { simulated: true },
        )
      }
  })
  return discovery(store)
}

// Only fold contiguous changes belonging to the same newly created tool. A long
// gap may separate occurrences, never the actions within one occurrence.
export function patterns(store: Store, includePartial = false, data = observations(store)) {
  const now = store.behaviorNow(),
    cfg = config(store),
    gap = cfg.short_minutes * minute
  const candidates = []
  const positions = new Map(data.map((o, i) => [o, i]))
  const endOfRun = (o: Observation) => {
    let j = positions.get(o)!
    if (o.created)
      while (data[j + 1]?.instance === o.instance && !data[j + 1].created && data[j + 1].at - o.at <= gap) j++
    return j
  }
  for (const size of [3, 2, 1]) {
    const groups = new Map<string, Observation[][]>()
    for (let i = 0; i + size <= data.length; i++) {
      const slice = [data[i]]
      while (slice.length < size) {
        const next = data[endOfRun(slice.at(-1)!) + 1]
        if (!next) break
        slice.push(next)
      }
      if (slice.length !== size) continue
      if (slice.at(-1)!.at - slice[0].at > gap) continue
      const names = slice.map((x) => x.op)
      if (size > 1 && new Set(names).size === 1) continue
      const label = slice.map((x) => x.params.label ?? x.params.title).find((v) => typeof v === 'string')
      const key = patternKey(names.join(' → '), String(label ?? ''))
      const occurrences = groups.get(key) ?? []
      if (occurrences.length && occurrences.at(-1)!.some((x) => x.seq === slice[0].seq)) continue
      occurrences.push(slice)
      groups.set(key, occurrences)
    }
    for (const [key, all] of groups) {
      const [sequence, scope] = JSON.parse(key.slice(8)) as [string, string]
      const recent = all.filter((a) => a[0].at >= now - gap)
      const short = recent.length >= cfg.repeats
      const dates = new Set(all.map((a) => new Date(a[0].at).toDateString()))
      const local = short || dates.size < 2
      const hits = local ? recent : all
      const ready = hits.length >= cfg.repeats
      if (!hits.length || (!includePartial && !ready)) continue
      const stable = hits[0].map(({ op, params }, i) => ({
        op,
        params: Object.fromEntries(
          Object.entries(params).filter(([k, v]) => hits.every((a) => a[i].params[k] === v)),
        ),
      }))
      const window = local ? cfg.short_minutes + ' 分钟' : cfg.history_days + ' 天'
      const spans = hits.map((a) => a.at(-1)!.at - a[0].at)
      const last = hits.at(-1)!.at(-1)!
      // Defer the prefix of a previously repeated pair. Never schedule a model call here.
      const follow = hits.length >= 2 ? data[endOfRun(hits.at(-2)!.at(-1)!) + 1]?.op : undefined
      const pending =
        size < 3 &&
        endOfRun(last) === data.length - 1 &&
        now - last.at < 15000 &&
        hits.length >= 2 &&
        hits.slice(-Math.min(hits.length, 3), -1).every((a) => {
          const after = data[endOfRun(a.at(-1)!) + 1]
          return (
            after &&
            !a.some((entry) => entry.op === after.op) &&
            after.op === follow &&
            after.at - a[0].at <= gap
          )
        })
      candidates.push({
        ready,
        pending,
        scope,
        key,
        imported: hits.flat().filter((x) => x.source === 'simulation.import').length,
        sequence,
        count: hits.length,
        window,
        recurrence: local ? 'recent' : 'cross_day',
        stable,
        ids: hits.flat().map((x) => x.seq),
        evidence: window + '内 ' + sequence + ' 共 ' + hits.length + ' 次' + (scope ? ' · ' + scope : ''),
        last: last.at,
        tail: last.seq,
        // No identities, timestamps or note contents go to the model.
        intermediate: hits.slice(-3).map((hit) =>
          hit.slice(0, -1).map((o) =>
            data
              .slice(positions.get(o)! + 1, endOfRun(o) + 1)
              .map((x) => x.op)
              .slice(0, 12),
          ),
        ),
        ...(size > 1 && { span_ms: { min: Math.min(...spans), max: Math.max(...spans) } }),
      })
    }
  }
  // In AB AB A, a rotated BA also reaches threshold. Wait for B before
  // considering that sequence. A completed AB has as many hits as its tail.
  const prefix = candidates.find((p) => p.ready && p.pending && p.stable.length === 1)
  if (prefix)
    for (const p of candidates) if (p.tail === prefix.tail && p.count < prefix.count) p.pending = true
  return candidates.sort(
    (a, b) => b.last - a.last || b.tail - a.tail || b.stable.length - a.stable.length || b.count - a.count,
  )
}
