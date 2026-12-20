import { expect, it } from 'vitest'
import { advance, createRuntime, migrate, receiveVersion, restoreSnapshot } from '../src/index.js'
import { fitness, gallery } from '../src/fixtures.js'
import { copy, unwrap } from './helpers.js'

// Older generated programs guarded both reset and start. On the final input
// neither ran, so the preceding cycle could outlive its counter.
function legacy() {
  const v = copy(fitness)
  const a = v.config.actions.complete_set
  a.steps[2].when = a.when
  return v
}

it('finishes early without losing the completion alert or running the old callback', () => {
  const v = legacy()
  let now = 0
  const r = createRuntime(v, () => now)
  for (let i = 0; i < 4; i++) r.dispatch('primary')
  now = 89999
  const last = r.dispatch('primary')
  expect(last.state.timers.rest).toEqual({ status: 'Idle' })
  expect(last.records.map((x) => x.event)).toEqual(['set_done'])
  now++
  expect(r.dispatch().view.alert).toBe('5 组全部完成')
  expect(r.dispatch('primary').records).toEqual([])
  now += 3000
  expect(r.dispatch().view.alert).toBeUndefined()
  expect(createRuntime(v, () => now, r.snapshot()).dispatch().records).toEqual([])
})

it('keeps normal expiry but clears only its transient reminder when the last input arrives', () => {
  const v = legacy()
  v.config.actions.complete_set.steps.pop() // no new message to mask a stale one
  let now = 0
  const r = createRuntime(v, () => now)
  for (let i = 0; i < 4; i++) r.dispatch('primary')
  now = 90000
  const due = r.dispatch()
  expect(due.view.alert).toBe('休息结束，开始下一组')
  expect(due.records.map((x) => x.event)).toEqual(['rest_done'])
  expect(r.dispatch('primary').view.alert).toBeUndefined()
  expect(r.dispatch().records).toEqual([])
})

it.each([4, 2])('cancels on lowering the target to %i and never revives it on a later increase', (target) => {
  const v = legacy()
  const r = createRuntime(v, () => 123)
  for (let i = 0; i < 4; i++) r.dispatch('primary')
  const next = copy(v)
  next.revision++
  next.config.params.target = target
  const s = unwrap(receiveVersion(v.app_id, next, r.snapshot()))
  expect(s.state.values.sets).toBe(target)
  expect(s.state.timers.rest).toEqual({ status: 'Idle' })
  const raised = migrate({ ...v, revision: 3 }, s)
  expect(raised.timers.rest.status).toBe('Idle')
  expect(r.snapshot().state.timers.rest).toEqual({ status: 'Running', cycle_ms: 90000, deadline_ms: 90123 })
})

it.each([
  { status: 'Running', deadline_ms: 10 },
  { status: 'Paused', remaining_ms: 1 },
] as const)('repairs a legacy completed snapshot with a %s interval before any callback', (timer) => {
  const version = legacy()
  const state = migrate(version)
  state.values.sets = 5
  state.timers.rest = timer
  const restored = unwrap(restoreSnapshot(version.app_id, { version, state }))
  expect(restored.state.timers.rest).toEqual({ status: 'Idle' })
  const late = advance(version, state, 'tick', 1000)
  expect(late.view.alert).toBeUndefined()
  expect(late.records).toEqual([])
  expect(late.state.timers.rest.status).toBe('Idle')
})

it('uses the actual bound reference, not names, layout, shared duration, or an equal parameter', () => {
  const v = copy(gallery)
  const c = v.config
  c.params = { capacity: 2, threshold: 2, seconds: 7 }
  const enter = c.actions.enter
  for (const id of ['between', 'independent', 'other']) {
    c.timers[id] = { duration_source: { type: 'param', key: 'seconds' } }
    enter.steps.push({
      op: 'timer.start',
      timer_id: id,
      when:
        id === 'independent'
          ? undefined
          : { key: 'visitors', op: 'lt', value: { param: id === 'between' ? 'capacity' : 'threshold' } },
    })
    c.events['timer.' + id + '.finished'] = id
    c.actions[id] = { steps: [{ op: 'log.append', event: id, payload_keys: [] }] }
  }
  let now = 0
  const r = createRuntime(v, () => now)
  r.dispatch('primary')
  now = 10
  const end = r.dispatch('primary')
  expect(end.state.timers.between.status).toBe('Idle')
  now = 7000
  expect(r.dispatch().records.map((x) => x.event)).toEqual(['independent', 'other'])
})

it('does not revive a stale completed snapshot if the first restore also raises the goal', () => {
  const version = legacy()
  const state = migrate(version)
  state.values.sets = 5
  state.timers.rest = { status: 'Running', deadline_ms: 90000 }
  const next = copy(version)
  next.revision++
  next.config.params.target = 8
  const after = migrate(next, { version, state })
  expect(after.timers.rest).toEqual({ status: 'Idle' })
  expect(advance(next, after, 'primary', 500).state.timers.rest).toEqual({
    status: 'Running',
    cycle_ms: 90000,
    deadline_ms: 90500,
  })
})

it('skips an obsolete due callback if an earlier simultaneous event completed the counter', () => {
  const v = legacy()
  v.config.timers.aux = v.config.timers.rest
  v.config.events['timer.aux.finished'] = 'finish'
  v.config.actions.finish = {
    steps: [
      { op: 'state.increment', key: 'sets', value: 1 },
      { op: 'alert.show', message: '独立提醒', auto_dismiss_ms: 1000 },
    ],
  }
  const state = migrate(v)
  state.values.sets = 4
  state.timers.aux = state.timers.rest = { status: 'Running', deadline_ms: 1 }
  const f = advance(v, state, 'tick', 1)
  expect(f.state.values.sets).toBe(5)
  expect(f.view.alert).toBe('独立提醒')
  expect(f.records).toEqual([])
})

// A different input binding and stride from the original single-step counter.
function batch(op: 'lt' | 'lte', value: number) {
  const v = copy(gallery)
  const c = v.config
  c.state.visitors = { type: 'integer', min: 0, initial: 0, max: 6 }
  c.params = { delay: 12 }
  c.timers.wait = { duration_source: { type: 'param', key: 'delay' } }
  const when = { key: 'visitors', op, value }
  c.actions.enter.steps = [
    { op: 'state.increment', key: 'visitors', value: 2 },
    { op: 'timer.reset', timer_id: 'wait', when },
    { op: 'timer.start', timer_id: 'wait', when },
  ]
  c.actions.notify = {
    steps: [
      { op: 'alert.show', message: '到时', auto_dismiss_ms: 3000 },
      { op: 'log.append', event: 'elapsed', payload_keys: [] },
    ],
  }
  c.events['timer.wait.finished'] = 'notify'
  c.input_bindings.next = 'enter'
  c.input_bindings.primary = 'group'
  return v
}

it.each([
  ['lt', 6],
  ['lte', 5],
] as const)('treats integer %s %i identically across completion and restore', (op, value) => {
  const v = batch(op, value)
  let now = 0
  const r = createRuntime(v, () => now)
  r.dispatch('next')
  now = 500
  expect(r.dispatch('next').state.timers.wait).toEqual({
    status: 'Running',
    cycle_ms: 12000,
    deadline_ms: 12500,
  })
  now = 501
  const end = r.dispatch('next')
  expect(end.state.values.visitors).toBe(6)
  expect(end.state.timers.wait.status).toBe('Idle')
  const snapshot = r.snapshot()
  snapshot.state.timers.wait = { status: 'Running', deadline_ms: 12500 }
  now = 12500
  for (const frame of [r.dispatch(), createRuntime(v, () => now, snapshot).dispatch()]) {
    expect(frame.view.alert).toBeUndefined()
    expect(frame.records).toEqual([])
  }
})

it.each(['timer.start', 'timer.toggle'] as const)(
  'keeps a manual %s usable at the limit across restore',
  (op) => {
    const v = batch('lt', 6)
    v.config.actions.group.steps = [{ op, timer_id: 'wait' }]
    let now = 10
    const r = createRuntime(v, () => now)
    // Reach the limit with no overlapping cycle to isolate the manual start.
    for (let i = 0; i < 3; i++) {
      r.dispatch('next')
      now += 12000
      r.dispatch()
    }
    const manual = r.dispatch('primary')
    expect(manual.state.timers.wait).toEqual({ status: 'Running', cycle_ms: 12000, deadline_ms: now + 12000 })
    const restored = createRuntime(v, () => now, unwrap(restoreSnapshot(v.app_id, r.snapshot())))
    now += 12000
    const due = restored.dispatch()
    expect(due.view.alert).toBe('到时')
    expect(due.records.map((x) => x.event)).toEqual(['elapsed'])
    expect(restored.dispatch().records).toEqual([])
  },
)

it('does not infer equivalence from a stride or an unrelated adjustable threshold', () => {
  for (const threshold of [4, { param: 'threshold' }]) {
    const v = batch('lte', 4)
    v.config.params.threshold = 5
    v.config.actions.enter.steps[2].when!.value = threshold
    const state = migrate(v)
    state.values.visitors = 6
    state.timers.wait = { status: 'Running', deadline_ms: 12000 }
    expect(advance(v, state, 'tick', 12000).view.alert).toBe('到时')
  }
})

it('allows multiple equivalent automatic starts for one counter without treating reset as a start', () => {
  const v = batch('lte', 5)
  v.config.actions.group = batch('lt', 6).config.actions.enter
  v.config.actions.leave.steps = [{ op: 'timer.reset', timer_id: 'wait' }]
  const r = createRuntime(v, () => 0)
  r.dispatch('next')
  r.dispatch('primary')
  expect(r.dispatch('next').state.timers.wait.status).toBe('Idle')
})

it.each(['action', 'step'])('shares manual and automatic controls at the same %s boundary', (scope) => {
  const v = legacy()
  const c = v.config
  const gate = { when: c.actions.complete_set.when }
  c.actions.control = {
    ...(scope === 'action' ? gate : {}),
    steps: [{ op: 'timer.toggle', timer_id: 'rest', ...(scope === 'step' ? gate : {}) }],
  }
  c.actions.again = { steps: [{ op: 'state.reset', key: 'sets' }] }
  c.input_bindings.next = 'control'
  c.input_bindings.previous = 'again'
  let now = 0
  const r = createRuntime(v, () => now)
  expect(r.dispatch('next').state.values.sets).toBe(0)
  now = 300
  expect(r.dispatch('next').state.timers.rest.status).toBe('Paused')
  now = 2000
  const next = copy(v)
  next.revision++
  next.config.params.target = 2
  next.config.params.rest_seconds = 40
  const after = createRuntime(next, () => now, unwrap(receiveVersion(v.app_id, next, r.snapshot())))
  expect(after.dispatch('next').state.timers.rest).toEqual({
    status: 'Running',
    cycle_ms: 90000,
    deadline_ms: 91700,
  })
  const first = after.dispatch('primary')
  expect(first.state.timers.rest).toEqual({ status: 'Running', cycle_ms: 40000, deadline_ms: 42000 })
  expect(first.records[0].payload.sets).toBe(1)
  after.dispatch('next')
  expect(after.dispatch('primary').view.alert).toBe('2 组全部完成')
  expect(after.dispatch('next').state.timers.rest.status).toBe('Idle')
  expect(after.dispatch('primary').records).toEqual([])
  const reset = after.dispatch('previous')
  expect(reset.view.alert).toBeUndefined()
  expect(reset.state.values.sets).toBe(0)
  now = 92000
  expect(after.dispatch().records).toEqual([])
  expect(after.dispatch('primary').state.values.sets).toBe(1)
  expect(after.dispatch('previous').state.timers.rest.status).toBe('Idle')
})

it('restores a nonzero initial value without stopping a separately bound timer', () => {
  const v = batch('lt', 6)
  const c = v.config
  const d = c.state.visitors
  if (d.type !== 'integer') throw Error()
  d.initial = 2
  c.timers.other = copy(c.timers.wait)
  c.actions.group.steps = [{ op: 'timer.start', timer_id: 'other' }]
  c.actions.leave.steps = [{ op: 'state.reset', key: 'visitors' }]
  c.input_bindings.previous = 'leave'
  const r = createRuntime(v, () => 10)
  r.dispatch('primary')
  expect(r.dispatch('next').state.values.visitors).toBe(4)
  const restored = r.dispatch('previous')
  expect(restored.state.values.visitors).toBe(2)
  expect(restored.state.timers.wait.status).toBe('Idle')
  expect(restored.state.timers.other.status).toBe('Running')
})
