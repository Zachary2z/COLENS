import type { Action, Condition } from './schema.js'
import type {
  AppConfig,
  AppVersion,
  Frame,
  HudView,
  Input,
  RuntimeState,
  Snapshot,
  TimerState,
  UserData,
} from './contracts.js'
import { limits } from './contracts.js'
export * from './contracts.js'
export * from './data.js'
import { projectData } from './data.js'

export function resolve(c: AppConfig, n: Condition['value']): number {
  return typeof n === 'number' ? n : c.params[n.param]
}
export function remaining(timer: TimerState, now: number): number {
  if (timer.status === 'Running') return Math.max(0, timer.deadline_ms - now)
  return timer.status === 'Paused' ? timer.remaining_ms : 0
}
function duration(c: AppConfig, s: RuntimeState, id: string): number {
  const source = c.timers[id].duration_source
  if (source.type === 'param') return 1000 * c.params[source.key]
  const def = c.state[source.steps_key]
  if (def.type !== 'steps') throw Error('Invalid step reference')
  return 1000 * def.initial[s.values[source.steps_key]].duration
}
function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(n, min))
}
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

// Unknown legacy cycles stay unknown until the next fresh start.
function cycle(ms?: number, remaining = 0) {
  return ms && Number.isSafeInteger(ms) && ms >= remaining && ms > 0 && ms <= 86400000 ? { cycle_ms: ms } : {}
}

function restoreTimer(t?: TimerState): TimerState {
  if (t?.status === 'Running' && Number.isSafeInteger(t.deadline_ms) && t.deadline_ms > 0)
    return { status: 'Running', deadline_ms: t.deadline_ms, ...cycle(t.cycle_ms) }
  if (
    t?.status === 'Paused' &&
    Number.isSafeInteger(t.remaining_ms) &&
    t.remaining_ms > 0 &&
    t.remaining_ms <= 86400000
  )
    return { status: 'Paused', remaining_ms: t.remaining_ms, ...cycle(t.cycle_ms, t.remaining_ms) }
  return { status: t?.status === 'Finished' ? 'Finished' : 'Idle' }
}

// Count every bound start, including toggles and independent manual controls.
// Schema 1.0 snapshots don't identify which input started the current cycle.
export function counterIntervals(c: AppConfig) {
  const starts = new Map<string, number>()
  const intervals = []
  for (const input of ['primary', 'next', 'previous'] as const) {
    const name = c.input_bindings[input]
    if (!name) continue
    const { steps } = c.actions[name]
    for (const [index, step] of steps.entries()) {
      if (step.op !== 'timer.start' && step.op !== 'timer.toggle') continue
      const { timer_id: id } = step
      // An action guard is evaluated before its steps. It cannot prove a
      // post-increment boundary when that same state was modified.
      const gate = c.actions[name].when
      const when =
        step.when ??
        (gate &&
        !steps
          .slice(0, index)
          .some((s) => (s.op === 'state.increment' || s.op === 'state.reset') && s.key === gate.key)
          ? gate
          : undefined)
      if (c.timers[id]?.duration_source.type !== 'param') continue
      starts.set(id, (starts.get(id) ?? 0) + 1)
      if (!when || (when.op !== 'lt' && when.op !== 'lte')) continue
      const { key, value } = when
      const def = c.state[key]
      if (def?.type !== 'integer') continue
      const max = resolve(c, def.max)
      const sameBound =
        typeof def.max === 'number'
          ? value === def.max
          : typeof value !== 'number' && value.param === def.max.param
      // For integers x <= N-1 is x < N. Never equate unrelated parameters
      // based on their current values, or assume anything about the stride.
      const predecessor = when.op === 'lte' && value === max - 1
      if (!sameBound && !predecessor) continue
      const increment = steps.findIndex((op) => op.op === 'state.increment' && op.key === key && op.value > 0)
      const linked = increment >= 0
      const guarded = (when.op === 'lt' || predecessor) && increment < index
      intervals.push({
        input,
        name,
        index,
        id,
        key,
        max,
        guarded,
        linked,
        bound: when.value,
        actionGuard: !step.when,
      })
    }
  }
  // Implicit cancellation is safe only when every start shares the same counter.
  const anchors = intervals.filter((x) => x.linked)
  return intervals
    .filter((x) => anchors.some((y) => y.id === x.id && y.key === x.key))
    .map((interval, _, candidates) => {
      const count = starts.get(interval.id)!
      const ambiguous =
        count > 1 &&
        candidates.filter((other) => other.guarded && other.id === interval.id && other.key === interval.key)
          .length !== count
      return { ...interval, guarded: interval.guarded && !ambiguous, ambiguous }
    })
}

function cancelCompletedIntervals(
  intervals: ReturnType<typeof counterIntervals>,
  s: RuntimeState,
  values = s.values,
) {
  for (const { guarded, id, key, max } of intervals) {
    if (!guarded || !(values[key] >= max)) continue
    const timer = s.timers[id]
    if (timer?.status === 'Running' || timer?.status === 'Paused') s.timers[id] = { status: 'Idle' }
    if (s.alert?.timer_id === id) delete s.alert
  }
}

// Both configs must come from validation. Never use layout or transport as identity.
export function migrate(version: AppVersion, old?: Snapshot): RuntimeState {
  const { app_id, revision, config: c } = version
  if (c.app_id !== app_id || !Number.isSafeInteger(revision) || revision < 1) throw Error('Invalid version')
  const s: RuntimeState = { app_id, revision, values: {}, timers: {} }
  const prior = old?.version
  if (
    old &&
    (prior?.app_id !== app_id ||
      prior.config.app_id !== app_id ||
      old.state.app_id !== app_id ||
      old.state.revision !== prior.revision ||
      prior.revision > revision)
  )
    throw Error('Snapshot identity or version mismatch')
  for (const [k, def] of Object.entries(c.state)) {
    const prev = prior?.config.state[k]
    const value = old?.state.values[k]
    if (def.type === 'integer') {
      const n =
        prev?.type === 'integer' && value !== undefined && Number.isSafeInteger(value) ? value : def.initial
      s.values[k] = clamp(n, def.min, resolve(c, def.max))
    } else {
      const compatible = prev?.type === def.type ? prev : undefined
      const index = compatible && value !== undefined && Number.isInteger(value) ? value : 0
      const id = compatible?.initial[index]?.id
      const found = def.initial.findIndex((item) => item.id === id)
      s.values[k] = found >= 0 ? found : clamp(index, 0, def.initial.length - 1)
      if (def.type === 'list') {
        const known = new Set(compatible?.initial.map((item) => item.id))
        const checked = old?.state.checked?.[k]
        s.checked ??= {}
        s.checked[k] = def.initial
          .filter((item) => (known.has(item.id) && checked ? checked.includes(item.id) : item.checked))
          .map((item) => item.id)
      }
    }
  }
  for (const [id, t] of Object.entries(c.timers)) {
    const src = t.duration_source
    const before = prior?.config.timers[id]?.duration_source
    let compatible = before?.type === src.type
    if (src.type === 'current_step' && before?.type === 'current_step') {
      const k = src.steps_key
      const a = prior?.config.state[k],
        b = c.state[k]
      compatible =
        !!old &&
        k === before.steps_key &&
        a?.type === 'steps' &&
        b.type === 'steps' &&
        a.initial[old.state.values[k]]?.id === b.initial[s.values[k]].id
    }
    s.timers[id] = restoreTimer(compatible ? old?.state.timers[id] : undefined)
  }
  // A legacy snapshot can arrive directly with a higher target. Never revive
  // an interval that was already obsolete under the saved version.
  if (old && old.version.revision < revision)
    cancelCompletedIntervals(counterIntervals(old.version.config), s, old.state.values)
  cancelCompletedIntervals(counterIntervals(c), s)
  return s
}

function matches(c: AppConfig, s: RuntimeState, when?: Condition): boolean {
  if (!when) return true
  const n = s.values[when.key],
    v = resolve(c, when.value)
  switch (when.op) {
    case 'lt':
      return n < v
    case 'gt':
      return n > v
    case 'lte':
      return n <= v
    case 'gte':
      return n >= v
    case 'eq':
      return n === v
  }
}

function render(c: AppConfig, s: RuntimeState, now: number): HudView {
  const slots: HudView['slots'] = {}
  for (const item of Object.values(c.components)) {
    if (item.type === 'Data') continue
    if (item.type === 'Metric') {
      const def = c.state[item.key]
      if (def.type === 'list') {
        slots[item.slot] = {
          type: 'Metric',
          label: item.label,
          value: s.checked![item.key].length,
          ...(item.show_max ? { max: def.initial.length } : {}),
        }
        continue
      }
      if (def.type !== 'integer') throw Error('Invalid metric')
      slots[item.slot] = {
        type: item.type,
        label: item.label,
        value: s.values[item.key],
        ...(item.show_max ? { max: resolve(c, def.max) } : {}),
      }
    } else if (item.type === 'Timer') {
      const t = s.timers[item.timer_id]
      const ms = t.status === 'Idle' ? duration(c, s, item.timer_id) : remaining(t, now)
      slots[item.slot] = {
        type: item.type,
        label: item.label,
        status: t.status,
        remaining_ms: ms,
        ...cycle(t.status === 'Idle' ? ms : 'cycle_ms' in t ? t.cycle_ms : undefined, ms),
        seconds: Math.ceil(ms / 1000),
      }
    } else if (item.type === 'Text' || item.type === 'List') {
      const def = c.state[item.key]
      if (def.type !== 'pages' && def.type !== 'list') throw Error('Invalid content')
      const cursor = s.values[item.key]
      const { id, text } = def.initial[cursor]
      const focus = { id, title: text, position: cursor + 1, total: def.initial.length }
      if (item.type === 'Text') slots[item.slot] = { type: 'Text', ...focus }
      else {
        const start = Math.max(0, Math.min(cursor - 1, focus.total - limits.visibleRows))
        const rows = def.initial
          .slice(start, start + limits.visibleRows)
          .map(({ id, text }) => ({ id, text, checked: s.checked![item.key].includes(id) }))
        slots[item.slot] = { type: 'List', ...focus, rows }
      }
    } else if (item.type === 'Step') {
      const def = c.state[item.steps_key],
        index = s.values[item.steps_key]
      if (def.type !== 'steps') throw Error('Invalid steps')
      slots[item.slot] = {
        type: item.type,
        title: def.initial[index].title,
        position: index + 1,
        total: def.initial.length,
      }
    }
  }
  const inputs = Object.keys(c.input_bindings) as Input[]
  const input_labels: HudView['input_labels'] = { back: '返回' }
  for (const key of inputs) {
    const name = c.input_bindings[key]
    if (name && key !== 'back' && c.actions[name].label) input_labels[key] = c.actions[name].label
  }
  return {
    app_id: c.app_id,
    revision: s.revision,
    name: c.name,
    layout: c.layout.preset,
    slots,
    inputs,
    input_labels,
    ...(s.alert ? { alert: s.alert.message } : {}),
  }
}

// No interval or I/O. The caller owns the clock and commits the returned state and records.
export function advance(version: AppVersion, state: RuntimeState, input: Input | 'tick', now: number): Frame {
  const { config: c, revision, app_id } = version
  if (state.app_id !== app_id || app_id !== c.app_id || state.revision !== revision)
    throw Error('State mismatch')
  if (!Number.isSafeInteger(now) || now < 0 || now > Number.MAX_SAFE_INTEGER - 86400000)
    throw Error('Invalid clock')
  const s = copy(state)
  const records: UserData[] = []
  if (s.alert && s.alert.until_ms <= now) delete s.alert
  let refresh = false
  let budget = 64
  function execute(action: Action, sourceTimer?: string) {
    if (!matches(c, s, action.when)) return
    for (const op of action.steps) {
      if (--budget < 0) throw Error('Action budget exceeded')
      if (!matches(c, s, op.when)) continue
      switch (op.op) {
        case 'data.refresh':
          refresh = true
          break
        case 'state.reset': {
          const def = c.state[op.key]
          if (def.type !== 'integer') throw Error('Invalid reset')
          s.values[op.key] = def.initial
          if (s.alert?.state_key === op.key) delete s.alert
          for (const { guarded, key, id } of intervals) {
            if (!guarded || key !== op.key) continue
            s.timers[id] = { status: 'Idle' }
            if (s.alert?.timer_id === id) delete s.alert
          }
          break
        }
        case 'state.increment': {
          const def = c.state[op.key]
          if (def.type !== 'integer') throw Error('Invalid increment')
          s.values[op.key] = clamp(s.values[op.key] + op.value, def.min, resolve(c, def.max))
          break
        }
        case 'list.toggle': {
          const def = c.state[op.key]
          if (def.type !== 'list') throw Error('Invalid list')
          const id = def.initial[s.values[op.key]].id
          const checked = s.checked![op.key]
          const index = checked.indexOf(id)
          if (index < 0) checked.push(id)
          else checked.splice(index, 1)
          break
        }
        case 'content.next':
        case 'content.previous': {
          const def = c.state[op.key]
          if (def.type !== 'pages' && def.type !== 'list') throw Error('Invalid content')
          const next = s.values[op.key] + (op.op === 'content.next' ? 1 : -1)
          if (next < 0 || next >= def.initial.length) return
          s.values[op.key] = next
          break
        }
        case 'step.next':
        case 'step.previous': {
          const k = op.steps_key,
            def = c.state[k]
          if (def.type !== 'steps') throw Error('Invalid step')
          const next = s.values[k] + (op.op === 'step.next' ? 1 : -1)
          // A boundary cancels downstream effects such as starting another timer.
          if (next < 0 || next >= def.initial.length) return
          s.values[k] = next
          break
        }
        case 'timer.reset':
          if (s.alert?.timer_id === op.timer_id) delete s.alert
          s.timers[op.timer_id] = { status: 'Idle' }
          break
        case 'timer.toggle':
        case 'timer.start': {
          const id = op.timer_id,
            t = s.timers[id]
          if (t.status === 'Running') {
            if (op.op === 'timer.toggle')
              s.timers[id] = { status: 'Paused', remaining_ms: remaining(t, now), ...cycle(t.cycle_ms) }
          } else {
            // A new cycle supersedes only its own expiry, never a manual or sibling alert.
            if (t.status !== 'Paused' && s.alert?.timer_id === id) delete s.alert
            const ms = t.status === 'Paused' ? t.remaining_ms : duration(c, s, id)
            s.timers[id] = {
              status: 'Running',
              deadline_ms: now + ms,
              ...cycle(t.status === 'Paused' ? t.cycle_ms : ms),
            }
          }
          break
        }
        case 'alert.show':
          s.alert = {
            message: op.message.replace('{value}', () => String(c.params[op.param!])),
            until_ms: now + op.auto_dismiss_ms,
            ...(sourceTimer
              ? { timer_id: sourceTimer }
              : op.when &&
                  Object.values(c.actions).some((a) =>
                    a.steps.some((s) => s.op === 'state.reset' && s.key === op.when!.key),
                  )
                ? { state_key: op.when.key }
                : {}),
          }
          break
        case 'log.append': {
          const payload: Record<string, number> = {}
          for (const key of op.payload_keys) payload[key] = s.values[key]
          records.push({ app_id, revision, event: op.event, at_ms: now, payload })
          break
        }
        default:
          throw Error('Unsupported operation')
      }
    }
  }
  // Discard stale deadlines before collecting events, including on a late first tick.
  const intervals = counterIntervals(c)
  cancelCompletedIntervals(intervals, s)
  // Mark the entire due batch before callbacks. No event can recursively enter advance.
  const due = Object.keys(s.timers)
    .filter((id) => s.timers[id].status === 'Running' && remaining(s.timers[id], now) === 0)
    .sort()
  for (const id of due) s.timers[id] = { status: 'Finished' }
  for (const id of due) {
    const action = c.events['timer.' + id + '.finished']
    if (!action) continue
    // An earlier callback in this batch may have completed the counter.
    const linked = intervals.filter((x) => x.guarded && x.id === id)
    if (!linked.some(({ key, max }) => s.values[key] >= max)) execute(c.actions[action], id)
  }
  if (input !== 'back' && input !== 'tick' && Object.hasOwn(c.input_bindings, input)) {
    const name = c.input_bindings[input]
    if (name) execute(c.actions[name])
  }
  if (due.length || input !== 'tick') cancelCompletedIntervals(intervals, s)
  const view = render(c, s, now)
  if (c.data) view.input_labels.primary = '刷新'
  return {
    ...(refresh ? { refresh: true as const } : {}),
    state: s,
    view: projectData(view, c, undefined, now),
    records,
    back: input === 'back',
  }
}

export function createRuntime(version: AppVersion, clock: () => number, previous?: Snapshot) {
  const stable = copy(version)
  let state = migrate(stable, previous)
  return {
    dispatch(input: Input | 'tick' = 'tick') {
      const frame = advance(stable, state, input, clock())
      state = copy(frame.state)
      return frame
    },
    snapshot(): Snapshot {
      return copy({ version: stable, state })
    },
  }
}

// Web and assistant projections share the same input semantics. A dry run
// neither commits records nor dispatches the returned refresh signal.
const TIMER_PRIMARY_LABELS = {
  Idle: '开始',
  Running: '暂停',
  Paused: '继续',
  Finished: '重新开始',
} as const

const TIMER_SECONDARY_LABELS = {
  Idle: '开始计时',
  Running: '暂停计时',
  Paused: '继续计时',
  Finished: '重新计时',
} as const

export function inputProjection(v: AppVersion, state: RuntimeState, now: number) {
  const baseline = advance(v, state, 'tick', now)
  const idle = JSON.stringify(baseline.state)
  const { view } = baseline
  return (['primary', 'next', 'previous'] as const).flatMap((input) => {
    const id = v.config.input_bindings[input]
    if (!id) return []
    const action = v.config.actions[id]
    const probe = advance(v, baseline.state, input, now)
    const enabled = !!probe.refresh || !!probe.records.length || JSON.stringify(probe.state) !== idle
    const single = action.steps.length === 1 ? action.steps[0] : undefined
    const timer =
      single?.op === 'timer.toggle' &&
      Object.values(v.config.components).find((x) => x.type === 'Timer' && x.timer_id === single.timer_id)
    const slot = timer && view.slots[timer.slot]
    const dynamic =
      slot && slot.type === 'Timer' && (input === 'primary' || !view.input_labels[input])
        ? input === 'primary'
          ? TIMER_PRIMARY_LABELS
          : TIMER_SECONDARY_LABELS
        : undefined
    const label =
      dynamic && slot && slot.type === 'Timer'
        ? dynamic[slot.status]
        : (view.input_labels[input] ?? { primary: '确认', next: '下一步', previous: '上一步' }[input])
    return [{ input, label, enabled, labels: dynamic, refresh: !!probe.refresh }]
  })
}

export function requiresWebRuntime(config: AppConfig) {
  return Object.values(config.actions).some((a) => a.steps.some((s) => s.op === 'state.reset'))
}
