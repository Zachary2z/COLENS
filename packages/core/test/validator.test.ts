import { describe, it, expect } from 'vitest'
import { prepareVersion, validate, registry, simulate, type AppConfig } from '../src/index.js'
import { fitness, coffee, gallery } from '../src/fixtures.js'
import { copy, unwrap } from './helpers.js'

function invalid(input: unknown, layer: string, path: string) {
  const result = validate(input)
  if (result.ok) throw Error('Unexpected valid config')
  expect(result.issues).toContainEqual(expect.objectContaining({ layer, path, code: expect.any(String) }))
}
const c = fitness.config

describe('strict format and references', () => {
  it('accepts all three hand-authored fixtures with resolved dependencies', () => {
    for (const v of [fitness, coffee, gallery]) {
      expect(unwrap(prepareVersion(v))).toEqual(v)
      expect(unwrap(simulate(v))).toBeGreaterThan(0)
      expect(v.config.input_bindings.back).toBe('system.back')
    }
    expect(c.required_capabilities).toEqual(['alert', 'display', 'input', 'state', 'storage', 'timer'])
    expect(gallery.config.required_capabilities).toEqual(['display', 'input', 'state'])
    expect(coffee.config.required_capabilities).toContain('steps')
  })
  it('injects safe back and 3 second alerts with no mutation of input', () => {
    const raw = {
      ...c,
      input_bindings: { primary: 'complete_set' },
      actions: { ...c.actions, rest_done: { steps: [{ op: 'alert.show', message: '完成' }] } },
    }
    const cfg = unwrap(validate(raw))
    expect(cfg.input_bindings.back).toBe('system.back')
    expect(raw.input_bindings).not.toHaveProperty('back')
    expect(cfg.actions.rest_done.steps[0]).toHaveProperty('auto_dismiss_ms', 3000)
    invalid(
      { ...raw, input_bindings: { ...raw.input_bindings, back: 'complete_set' } },
      'schema',
      '/input_bindings/back',
    )
  })
  it.each([
    null,
    {},
    [],
    42,
    '{}',
    { ...c, schema_version: '0.5' },
    { ...c, script: 'doSomething()' },
    { ...c, layout: { preset: 'metric_list' } },
    { ...c, actions: { run: { steps: [{ op: 'eval', code: 'foo()' }] } } },
  ])('rejects malformed, unimplemented and executable objects #%#', (value) => {
    expect(validate(value).ok).toBe(false)
  })
  it.each(['__proto__', 'constructor', 'prototype', 'a/b'])('rejects unsafe dictionary key %s', (key) => {
    invalid({ ...c, params: { ...c.params, [key]: 99 } }, 'schema', '/params/' + key.replace('/', '~1'))
  })
  it('reports exact paths for all missing references', () => {
    const bad = copy(c)
    bad.params = {}
    bad.actions.complete_set.when!.key = 'missing'
    bad.events['timer.unknown.finished'] = 'other'
    bad.input_bindings.previous = 'bad'
    bad.actions.rest_done.steps = [{ op: 'log.append', event: 'foo', payload_keys: ['x'] }]
    for (const path of [
      '/state/sets/max/param',
      '/actions/complete_set/when/key',
      '/timers/rest/duration_source/key',
      '/events/timer.unknown.finished',
      '/input_bindings/previous',
      '/actions/rest_done/steps/0/payload_keys/0',
      '/actions/complete_set/steps/3/when/value/param',
      '/actions/complete_set/steps/4/param',
    ]) {
      invalid(bad, 'reference', path)
    }
  })
  it('rejects increment of a steps collection', () => {
    const bad = copy(coffee.config)
    bad.actions.advance.steps = [{ op: 'state.increment', key: 'steps', value: 1 }]
    invalid(bad, 'reference', '/actions/advance/steps/0/key')
  })
})

describe('display constraints, logic and capabilities', () => {
  it('enforces slot types, conflicts, coverage and visible text limits', () => {
    const bad = copy(c)
    bad.components.rest_timer.slot = 'left'
    invalid(bad, 'layout', '/components/rest_timer/slot')
    invalid(bad, 'layout', '/components')
    invalid({ ...c, name: '字'.repeat(21) }, 'layout', '/name')
    invalid({ ...c, layout: { preset: 'step_card' } }, 'layout', '/components/progress/slot')
  })
  it('checks duration, initial value, step IDs and parameter interpolation', () => {
    invalid({ ...c, params: { target: -1, rest_seconds: 91 } }, 'logic', '/state/sets')
    invalid({ ...c, params: { target: 8, rest_seconds: 0 } }, 'logic', '/params/rest_seconds')
    const steps = copy(coffee.config)
    if (steps.state.steps.type !== 'steps') throw Error()
    steps.state.steps.initial[1].id = 'bloom'
    invalid(steps, 'logic', '/state/steps/initial/1/id')
    const bad = copy(c)
    bad.actions.rest_done.steps = [{ op: 'alert.show', message: '{value}', auto_dismiss_ms: 250 }]
    invalid(bad, 'logic', '/actions/rest_done/steps/0/message')
  })
  it('rejects recursive starts, oversize actions and excessive simultaneous work', () => {
    invalid(
      { ...c, events: { 'timer.rest.finished': 'complete_set' } },
      'logic',
      '/events/timer.rest.finished',
    )
    const bad = copy(c)
    bad.actions.rest_done.steps = Array(17).fill(bad.actions.rest_done.steps[0])
    invalid(bad, 'schema', '/actions/rest_done/steps')
    bad.actions.rest_done.steps.pop()
    for (const k of ['a', 'b', 'c']) {
      bad.timers[k] = bad.timers.rest
      bad.events['timer.' + k + '.finished'] = 'rest_done'
    }
    invalid(bad, 'logic', '/events')
  })
  it.each(['camera', 'speaker', 'microphone'])('rejects unavailable features including %s', (cap) => {
    invalid({ ...c, required_capabilities: [cap] }, 'capability', '/required_capabilities/0')
  })
  it('does not trust omitted capabilities or a model-supplied empty list', () => {
    const cfg: AppConfig = { ...c, required_capabilities: [] }
    const result = prepareVersion(
      { ...fitness, config: cfg },
      registry.capabilities.filter((k) => k !== 'timer'),
    )
    expect(result).toMatchObject({ ok: false, issues: [{ layer: 'capability', code: 'unavailable' }] })
  })
})

it('blocks hardcoded guards that duplicate the editable limit', () => {
  const bad = copy(c)
  bad.actions.complete_set.when!.value = 5
  invalid(bad, 'logic', '/actions/complete_set/when/value')
})
it('simulation catches an entirely inert app despite valid references', () => {
  const bad = copy(fitness)
  bad.config.actions.complete_set.when!.op = 'gt'
  expect(validate(bad.config).ok).toBe(true)
  expect(prepareVersion(bad)).toMatchObject({ ok: false, issues: [{ layer: 'simulation', code: 'inert' }] })
})
