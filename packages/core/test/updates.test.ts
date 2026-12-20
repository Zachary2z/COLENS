import { it, expect, describe } from 'vitest'
import {
  restoreSnapshot,
  acknowledge,
  applyUpdate,
  createRuntime,
  migrate,
  receiveVersion,
  reviewUpdate,
  temporaryRuntime,
  type AppVersion,
} from '../src/index.js'
import { fitness, coffee } from '../src/fixtures.js'
import { copy, unwrap } from './helpers.js'

function newVersion(source: AppVersion, params: Record<string, number> = {}) {
  const v = copy(source)
  v.revision++
  Object.assign(v.config.params, params)
  return v
}
function progress() {
  const r = createRuntime(fitness, () => 100)
  for (let i = 0; i < 3; i++) r.dispatch('primary')
  return r.snapshot()
}

describe('stable updates', () => {
  it('3/5 → 3/8, old cycle runs to deadline, next uses the new duration', () => {
    const before = progress()
    const intent = { target: 8, rest_seconds: 60 }
    const v = newVersion(fitness, intent)
    const review = unwrap(reviewUpdate(fitness, v, intent))
    expect(review.diff.map((p) => p.path).sort()).toEqual(['/params/rest_seconds', '/params/target'])
    expect(review.needs_confirmation).toBe(false)
    const after = unwrap(applyUpdate(before, v, intent))
    expect(after.state.timers.rest).toEqual({ status: 'Running', cycle_ms: 90000, deadline_ms: 90100 })
    const r = createRuntime(after.version, () => 50100, after)
    const frame = r.dispatch()
    expect(frame.view.slots.left).toMatchObject({ value: 3, max: 8 })
    expect(frame.view.slots.right).toMatchObject({ seconds: 40 })
    expect(r.dispatch('primary').view.slots.right).toMatchObject({ seconds: 60 })
    for (let i = 0; i < 4; i++) r.dispatch('primary')
    expect(r.dispatch().view.alert).toBe('8 组全部完成')
    expect(before.version.config.params.target).toBe(5)
  })
  it('clips compatible numbers, drops deleted keys, resets changed types and initializes additions', () => {
    const v = newVersion(fitness, { target: 2 })
    const s = progress()
    expect(migrate(v, s).values.sets).toBe(2)
    v.config.state = {
      sets: { type: 'steps', initial: [{ id: 'one', title: 'One', duration: 10 }] },
      extra: { type: 'integer', min: 0, max: 10, initial: 7 },
    }
    v.config.timers = {}
    s.state.values.removed = 23
    const state = migrate(v, s)
    expect(state.values).toEqual({ sets: 0, extra: 7 })
    expect(state.timers).toEqual({})
  })
  it('reorders by stable step ID, preserves paused time, resets if selected step disappears', () => {
    let t = 0
    const app = createRuntime(coffee, () => t)
    app.dispatch('next')
    t = 1687
    app.dispatch('primary')
    const v = newVersion(coffee)
    const steps = v.config.state.steps
    if (steps.type !== 'steps') throw Error()
    steps.initial.shift()
    steps.initial[0].duration = 70
    const kept = unwrap(receiveVersion(v.app_id, v, app.snapshot()))
    expect(kept.state.values.steps).toBe(0)
    expect(kept.state.timers.stage).toEqual({ status: 'Paused', cycle_ms: 45000, remaining_ms: 43313 })
    steps.initial.shift()
    expect(unwrap(receiveVersion(v.app_id, v, app.snapshot())).state.timers.stage.status).toBe('Idle')
  })
  it('requires explicit review for an extra edit, even when the requested parameter is correct', () => {
    const s = progress(),
      intent = { target: 8 }
    const v = newVersion(fitness, intent)
    v.config.input_bindings.next = 'rest_done'
    const review = unwrap(reviewUpdate(fitness, v, intent))
    expect(review.needs_confirmation).toBe(true)
    expect(applyUpdate(s, v, intent)).toMatchObject({
      ok: false,
      issues: [{ code: 'confirmation_required' }],
    })
    expect(unwrap(applyUpdate(s, v, intent, review)).state.values.sets).toBe(3)
    v.config.name = '另一个名称'
    expect(applyUpdate(s, v, intent, review).ok).toBe(false)
  })
  it('rejects wrong, incomplete and undeclared intent for automatic changes', () => {
    const v = newVersion(fitness, { target: 7 })
    for (const intent of [{ target: 8 }, { target: 7, rest_seconds: 60 }, {}, { target_extra: 7 }] as Record<
      string,
      number
    >[]) {
      expect(unwrap(reviewUpdate(fitness, v, intent)).needs_confirmation).toBe(true)
    }
    expect(reviewUpdate(fitness, newVersion(fitness)).ok).toBe(false)
  })
  it('preserves stable version and state on invalid, stale or foreign input', () => {
    const stable = progress(),
      before = copy(stable)
    for (const input of [
      undefined,
      {},
      newVersion(fitness, { rest_seconds: 0 }),
      fitness,
      newVersion(coffee),
      { ...fitness, revision: 1.1 },
    ]) {
      expect(applyUpdate(stable, input).ok).toBe(false)
      expect(stable).toEqual(before)
    }
  })
  it('isolates a temporary override, including counters and logs', () => {
    const before = progress()
    const session = unwrap(temporaryRuntime(before, { rest_seconds: 15 }, () => 800))
    const next = session.dispatch('primary')
    expect(next.view.slots.right).toMatchObject({ seconds: 15 })
    expect(next.state.values.sets).toBe(4)
    expect(next).not.toHaveProperty('records')
    expect(before).toEqual(progress())
    expect(temporaryRuntime(before, { unknown: 5 }, () => 0).ok).toBe(false)
    expect(temporaryRuntime(before, { rest_seconds: -5 }, () => 0).ok).toBe(false)
  })
})

describe('transport-neutral snapshots', () => {
  it('allows skipped revisions on devices, handles repeats, rejects collisions and rollback', () => {
    const stable = progress()
    const next = newVersion(fitness, { target: 9 })
    next.revision = 5
    expect(reviewUpdate(fitness, next).ok).toBe(false)
    const id = fitness.app_id
    const applied = unwrap(receiveVersion(id, next, stable))
    expect(applied.state.values.sets).toBe(3)
    expect(unwrap(receiveVersion(id, next, applied))).toBe(applied)
    next.config.params.target = 6
    for (const bad of [next, fitness, coffee, { ...next, app_id: 'other' }])
      expect(receiveVersion(id, bad, applied).ok).toBe(false)
    expect(applied.version.config.params.target).toBe(9)
  })
  it('requires actual matching revision and identity for application proof', () => {
    const target = { app_id: 'a', revision: 2 }
    expect(acknowledge(target, { app_id: 'b', revision: 2 }, 'ack').status).toBe('pending')
    expect(acknowledge(target, { app_id: 'a', revision: 1 }, 'readback').status).toBe('pending')
    expect(acknowledge(target, target, 'ack')).toEqual({ status: 'applied', target, proof: 'ack' })
  })
})

it('checks persisted identity, revision, clock data and config before restoring', () => {
  const s = progress(),
    id = fitness.app_id
  expect(unwrap(restoreSnapshot(id, copy(s)))).toEqual(s)
  for (const bad of [
    null,
    {},
    { ...s, state: null },
    { ...s, state: { ...s.state, app_id: 'unrelated' } },
    { ...s, state: { ...s.state, revision: 42 } },
    { ...s, state: { ...s.state, timers: { rest: { status: 'Paused', remaining_ms: -1 } } } },
    { ...s, version: { ...s.version, config: {} } },
  ])
    expect(restoreSnapshot(id, bad).ok).toBe(false)
  expect(restoreSnapshot('other', s).ok).toBe(false)
})
