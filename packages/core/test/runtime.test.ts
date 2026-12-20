import { copy } from './helpers.js'
import { describe, expect, it } from 'vitest'
import { advance, createRuntime, migrate, prepareVersion, simulate, type AppVersion } from '../src/index.js'
import { fitness, coffee, gallery } from '../src/fixtures.js'

function run(version: AppVersion) {
  let t = 0
  const app = createRuntime(version, () => t)
  return {
    ...app,
    at: (ms: number) => {
      t = ms
      return app
    },
  }
}

describe('timer cycles', () => {
  it('Idle → Running → Paused → Running → Finished → Running, no rounding when pausing', () => {
    const r = run(coffee)
    expect(r.dispatch().view.slots.timer).toMatchObject({ status: 'Idle', seconds: 30 })
    r.dispatch('primary')
    for (let i = 1; i <= 5; i++) {
      const pause = r.at(i * 100).dispatch('primary')
      expect(pause.state.timers.stage).toEqual({
        status: 'Paused',
        cycle_ms: 30000,
        remaining_ms: 30000 - i * 100,
      })
      expect(pause.view.slots.timer).toMatchObject({ seconds: 30 })
      expect(r.dispatch('primary').state.timers.stage).toEqual({
        status: 'Running',
        cycle_ms: 30000,
        deadline_ms: 30000,
      })
    }
    expect(r.at(29999).dispatch().view.slots.timer).toMatchObject({ remaining_ms: 1, seconds: 1 })
    expect(r.at(30000).dispatch().view.slots.timer).toMatchObject({ status: 'Finished', seconds: 0 })
    expect(r.at(30001).dispatch('primary').state.timers.stage).toEqual({
      status: 'Running',
      cycle_ms: 30000,
      deadline_ms: 60001,
    })
  })
  it('preserves fractional seconds across pauses, snapshot restore and wall time away', () => {
    const r = run(coffee)
    r.dispatch('primary')
    r.at(4501).dispatch('primary')
    const resumed = createRuntime(coffee, () => 90000, r.snapshot())
    expect(resumed.dispatch('primary').state.timers.stage).toEqual({
      status: 'Running',
      cycle_ms: 30000,
      deadline_ms: 115499,
    })
    const reopened = createRuntime(coffee, () => 120000, resumed.snapshot())
    expect(reopened.dispatch().view.alert).toBe('本段结束')
    expect(reopened.dispatch().state.timers.stage.status).toBe('Finished')
  })
  it('ignores duplicate start and emits once on a late tick, even after saving and reopening', () => {
    const v = copy(fitness)
    v.config.actions.start = { steps: [{ op: 'timer.start', timer_id: 'rest' }] }
    v.config.input_bindings.next = 'start'
    const r = run(v)
    r.dispatch('primary')
    expect(r.at(70000).dispatch('next').state.timers.rest).toEqual({
      status: 'Running',
      cycle_ms: 90000,
      deadline_ms: 90000,
    })
    const f = r.at(100000).dispatch()
    expect(f.records.map((e) => e.event)).toEqual(['rest_done'])
    expect(f.view.alert).toBeTruthy()
    expect(r.dispatch().records).toHaveLength(0)
    const saved = r.snapshot()
    expect(createRuntime(v, () => 110000, saved).dispatch().records).toHaveLength(0)
    expect(r.at(102999).dispatch('primary').state.values.sets).toBe(2)
    expect(r.at(103000).dispatch().view.alert).toBeUndefined()
  })
  it('handles simultaneous expiry before a new input, in timer ID order', () => {
    const v = copy(fitness)
    v.config.timers.aux = v.config.timers.rest
    v.config.actions.complete_set.steps.push({ op: 'timer.start', timer_id: 'aux' })
    v.config.events['timer.aux.finished'] = 'report'
    v.config.actions.report = { steps: [{ op: 'log.append', event: 'aux_done', payload_keys: [] }] }
    expect(prepareVersion(v).ok).toBe(true)
    const r = run(v)
    r.dispatch('primary')
    const f = r.at(90000).dispatch('primary')
    expect(f.records.map((e) => e.event)).toEqual(['aux_done', 'rest_done', 'set_done'])
    expect(r.dispatch().records).toEqual([])
  })
  it('rejects invalid clocks and mismatched state', () => {
    const s = migrate(coffee)
    expect(() => advance(coffee, s, 'tick', NaN)).toThrow(/clock/)
    expect(() => advance(coffee, { ...s, revision: 4 }, 'tick', 0)).toThrow(/mismatch/)
  })
})

describe('data-driven input and output', () => {
  it('uses pre-action and per-step guards, caps sets and logs exactly one record per set', () => {
    const r = run(fitness)
    for (let i = 1; i <= 5; i++) {
      const f = r.dispatch('primary')
      expect(f.records).toEqual([
        { event: 'set_done', at_ms: 0, app_id: fitness.app_id, revision: 1, payload: { sets: i } },
      ])
      expect(f.view.slots.left).toMatchObject({ max: 5, value: i })
      expect(f.state.timers.rest.status).toBe(i < 5 ? 'Running' : 'Idle')
    }
    const end = r.dispatch('primary')
    expect(end.view.alert).toBe('5 组全部完成')
    expect(end.records).toHaveLength(0)
    expect(end.state.values.sets).toBe(5)
    expect(r.dispatch('back').back).toBe(true)
    expect(r.dispatch('next').state).toEqual(end.state)
  })
  it('30/45/60 seconds, previous resets, boundaries cancel downstream timer operations', () => {
    const r = run(coffee)
    r.dispatch('primary')
    expect(r.at(40).dispatch('previous').view.slots.timer).toMatchObject({ remaining_ms: 29960 })
    expect(r.dispatch('next').view.slots.timer).toMatchObject({ status: 'Running', seconds: 45 })
    expect(r.dispatch('next').view.slots.timer).toMatchObject({ status: 'Running', seconds: 60 })
    const end = r.at(1040).dispatch('next')
    expect(end.view.slots.timer).toMatchObject({ seconds: 59 })
    expect(end.view.slots.content).toMatchObject({ position: 3, total: 3 })
    expect(r.dispatch('previous').view.slots.timer).toMatchObject({ status: 'Idle', seconds: 45 })
  })
  it('independent non-training counters clamp both ways on dual_metric', () => {
    const r = run(gallery)
    expect(r.dispatch('previous').state.values.visitors).toBe(0)
    for (let i = 0; i < 85; i++) r.dispatch('primary')
    expect(r.dispatch('next').state.values).toEqual({ visitors: 80, groups: 1 })
    expect(r.dispatch('previous').state.values).toEqual({ visitors: 79, groups: 1 })
  })
  it('rejects even a same-layout snapshot with identical state keys from another app', () => {
    const r = run(fitness)
    r.dispatch('primary')
    const other = { ...fitness, app_id: 'second', config: { ...fitness.config, app_id: 'second' } }
    expect(() => createRuntime(other, () => 0, r.snapshot())).toThrow(/identity/)
    expect(run(other).dispatch().state.values.sets).toBe(0)
    const bad = r.snapshot()
    bad.state.app_id = 'third'
    expect(() => migrate(fitness, bad)).toThrow(/identity/)
  })
  it('does not leak returned objects into subsequent dispatch, simulation or persisted data', () => {
    const r = run(fitness)
    const first = r.dispatch('primary')
    first.state.values.sets = 42
    r.snapshot().version.config.params.target = 10
    expect(simulate(fitness)).toEqual(simulate(fitness))
    expect(r.dispatch().view.slots.left).toMatchObject({ value: 1, max: 5 })
    expect(r.snapshot()).not.toHaveProperty('records')
  })
  it('advance is deterministic, pure and bounded even for a trusted caller that bypassed validation', () => {
    const v = copy(gallery)
    const s = migrate(v)
    expect(advance(v, s, 'primary', 200)).toEqual(advance(v, s, 'primary', 200))
    expect(s.values.visitors).toBe(0)
    v.config.actions.enter.steps = Array(65).fill(v.config.actions.enter.steps[0])
    expect(() => advance(v, s, 'primary', 200)).toThrow(/budget/)
    expect(simulate(v)).toMatchObject({ ok: false, issues: [{ layer: 'simulation' }] })
  })
})

it('regresses five 900 ms runs previously rounded to zero elapsed seconds', () => {
  const r = run(coffee)
  r.dispatch('primary')
  for (let i = 1; i <= 5; i++) {
    r.at(900 * i).dispatch('primary')
    r.dispatch('primary')
  }
  expect(r.dispatch().state.timers.stage).toEqual({ status: 'Running', cycle_ms: 30000, deadline_ms: 30000 })
  expect(r.at(30000).dispatch().state.timers.stage.status).toBe('Finished')
  expect(r.at(34500).dispatch().view.alert).toBeUndefined()
})
it('resolves control labels from bound actions for identical layouts', () => {
  expect(run(gallery).dispatch().view.input_labels).toMatchObject({
    primary: '入场',
    previous: '离场',
    back: '返回',
  })
  expect(run(fitness).dispatch().view.input_labels.primary).toBe('完成一组')
})
