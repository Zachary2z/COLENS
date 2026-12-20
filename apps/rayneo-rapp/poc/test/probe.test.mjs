import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { act, initial, parseConfig, remaining, restore } from '../src/probe.ts'

const load = name => parseConfig(readFileSync(new URL('../res/' + name + '.json', import.meta.url), 'utf8'))
const fitness = load('fitness')
const coffee = load('coffee')

test('training: 90s rest, deadline across reload, clamp at five, reset', () => {
  let p = act(fitness, initial(fitness), 'primary', 1000)
  assert.equal(p.index, 1)
  assert.equal(remaining(p, 1000), 90)
  p = restore(fitness, JSON.stringify(p))
  assert.equal(remaining(p, 61000), 30)
  assert.equal(remaining(p, 92000), 0)
  for (let n = 0; n < 6; n++) p = act(fitness, p, 'primary', 93000 + n)
  assert.deepEqual(p, {index: 5, seconds: 0, deadline: 0})
  assert.deepEqual(act(fitness, p, 'reset', 95000), initial(fitness))
})

test('steps: pause, resume, expire, restart, both boundaries, independent durations', () => {
  let p = initial(coffee)
  const press = (op, t) => { p = act(coffee, p, op, t) }
  press('previous', 0)
  assert.equal(p.seconds, 30)
  press('primary', 0)
  press('primary', 10000)
  assert.equal(remaining(p, 50000), 20)
  press('primary', 50000)
  assert.equal(remaining(p, 70000), 0)
  press('primary', 71000)
  assert.equal(remaining(p, 71000), 30)
  press('next', 72000)
  assert.equal(remaining(p, 73000), 44)
  press('next', 74000)
  press('next', 75000)
  assert.equal(remaining(p, 75000), 59)
  assert.equal(p.index, 2)
  press('previous', 76000)
  assert.deepEqual(p, {index: 1, seconds: 45, deadline: 0})
})

test('reject unknown layouts, empty steps, invalid time, malformed saved state', () => {
  for (const c of [{...coffee, layout:'other'}, {...coffee, steps:[]}, {...fitness, rest:-1}])
    assert.throws(() => parseConfig(JSON.stringify(c)))
  for (const s of ['{', '{"index":3,"seconds":30,"deadline":0}'])
    assert.deepEqual(restore(coffee, s), initial(coffee))
})

test('configuration determines time, independent of title and record order', () => {
  const c = parseConfig(JSON.stringify({ ...coffee, title:'分段练习', steps:[{label:'A', seconds:17}] }))
  assert.equal(initial(c).seconds, 17)
})
