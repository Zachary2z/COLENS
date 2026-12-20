import { it, expect } from 'vitest'
import { createRuntime, prepareVersion, receiveVersion, restoreSnapshot } from '../src/index.js'
import { unwrap } from './helpers.js'
const app_id = 'focus'
function version(seconds = 90, revision = 1) {
  return {
    app_id,
    revision,
    config: {
      schema_version: '1.0',
      app_id,
      name: '冲洗',
      layout: { preset: 'single_focus' },
      params: { duration: seconds },
      state: {},
      timers: {
        timer: { duration_source: { type: 'param', key: 'duration' } },
      },
      components: {
        slot: {
          type: 'Timer',
          slot: 'content',
          timer_id: 'timer',
          label: '冲洗',
        },
      },
      actions: {
        toggle: { steps: [{ op: 'timer.toggle', timer_id: 'timer' }] },
        reset: { steps: [{ op: 'timer.reset', timer_id: 'timer' }] },
      },
      input_bindings: { primary: 'toggle', previous: 'reset' },
    },
  }
}
it.each([true, false])('holds the cycle through migration and restore, paused=%s', (paused) => {
  let time = 100
  const a = unwrap(prepareVersion(version()))
  let r = createRuntime(a, () => time)
  expect(r.dispatch().view.slots.content).toMatchObject({
    cycle_ms: 90000,
    remaining_ms: 90000,
  })
  r.dispatch('primary')
  time += 20001
  if (paused) r.dispatch('primary')
  const saved = unwrap(restoreSnapshot(app_id, JSON.parse(JSON.stringify(r.snapshot()))))
  const next = unwrap(receiveVersion(app_id, version(60, 2), saved))
  r = createRuntime(next.version, () => time, next)
  if (paused) {
    time += 90000
    r.dispatch('primary')
  }
  expect(r.dispatch().view.slots.content).toMatchObject({
    remaining_ms: 69999,
    cycle_ms: 90000,
    status: 'Running',
  })
  time += 69999
  expect(r.dispatch().view.slots.content).toMatchObject({
    status: 'Finished',
    remaining_ms: 0,
  })
  expect(r.dispatch('primary').view.slots.content).toMatchObject({
    cycle_ms: 60000,
    remaining_ms: 60000,
  })
  expect(r.dispatch('previous').view.slots.content).toMatchObject({
    status: 'Idle',
    cycle_ms: 60000,
  })
})
it('preserves unknown legacy denominators without guessing or accepting corrupt bounds', () => {
  const v = unwrap(prepareVersion(version()))
  const rt = createRuntime(v, () => 100)
  rt.dispatch('primary')
  const snap = rt.snapshot()
  snap.state.timers.timer = { status: 'Running', deadline_ms: 90100 }
  const r = createRuntime(v, () => 200, unwrap(restoreSnapshot(app_id, snap)))
  for (const key of ['tick', 'primary', 'primary'] as const)
    expect(r.dispatch(key).view.slots.content).not.toHaveProperty('cycle_ms')
  snap.state.timers.timer = {
    status: 'Paused',
    remaining_ms: 70000,
    cycle_ms: 60000,
  }
  expect(unwrap(restoreSnapshot(app_id, snap)).state.timers.timer).not.toHaveProperty('cycle_ms')
  snap.state.timers.timer.cycle_ms = -1
  expect(restoreSnapshot(app_id, snap).ok).toBe(false)
})
it('single metric requires a real goal for show_max and visible interaction', () => {
  const config = {
    ...version().config,
    timers: {},
    state: {
      n: {
        type: 'integer',
        min: 0,
        max: 999999 as number | { param: string },
        initial: 0,
      },
    },
    params: { quota: 9 },
    actions: {
      inc: { steps: [{ op: 'state.increment', key: 'n', value: 1 }] },
    },
    input_bindings: { primary: 'inc' },
    components: {
      slot: {
        slot: 'content',
        type: 'Metric',
        label: '累计',
        key: 'n',
        show_max: false,
      },
    },
  }
  const run = () => prepareVersion({ app_id, revision: 1, config })
  expect(createRuntime(unwrap(run()), () => 0).dispatch('primary').view.slots.content).toEqual({
    type: 'Metric',
    label: '累计',
    value: 1,
  })
  config.components.slot.show_max = true
  expect(run().ok).toBe(false)
  config.state.n.max = { param: 'quota' }
  expect(createRuntime(unwrap(run()), () => 0).dispatch('primary').view.slots.content).toMatchObject({
    value: 1,
    max: 9,
  })
  config.state.n.initial = 9
  expect(run().ok).toBe(false)
})
it('rejects hidden steps, dead clocks and missing references', () => {
  const v = version()
  expect(
    prepareVersion({
      ...v,
      config: {
        ...v.config,
        state: {
          rows: {
            type: 'steps',
            initial: [{ id: 'a', title: 'A', duration: 8 }],
          },
        },
        timers: {
          timer: {
            duration_source: { type: 'current_step', steps_key: 'rows' },
          },
        },
      },
    }).ok,
  ).toBe(false)
  v.config.actions.toggle.steps[0].op = 'timer.reset'
  expect(prepareVersion(v).ok).toBe(false)
  v.config.components.slot.timer_id = 'missing'
  expect(prepareVersion(v).ok).toBe(false)
})

it('restarting a cycle dismisses only that timer’s expiry, including same-tick input', () => {
  const v = version(5)
  const a = unwrap(
    prepareVersion({
      ...v,
      config: {
        ...v.config,
        events: { 'timer.timer.finished': 'expired' },
        actions: {
          ...v.config.actions,
          expired: { steps: [{ op: 'alert.show', message: '结束' }] },
          manual: { steps: [{ op: 'alert.show', message: '保留' }] },
        },
        input_bindings: { ...v.config.input_bindings, next: 'manual' },
      },
    }),
  )
  let now = 0
  const rt = createRuntime(a, () => now)
  rt.dispatch('primary')
  now += 5000
  expect(rt.dispatch().view.alert).toBe('结束')
  expect(rt.dispatch('primary').view.alert).toBeUndefined()
  now += 5000
  expect(rt.dispatch('primary').view.alert).toBeUndefined()
  now += 5000
  rt.dispatch('next')
  expect(rt.dispatch('primary').view.alert).toBe('保留')
})
