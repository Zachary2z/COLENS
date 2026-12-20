import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime, prepareVersion } from '@lensforge/core'
import { fitness, coffee, speech, travel, gallery } from '@lensforge/core/fixtures'
import { libraryButtons, appButtons, present } from '../../rayneo-rapp/product/presentation.ts'
import { Library } from '../../rayneo-rapp/product/store.ts'

const names = (buttons) => buttons.map((b) => b?.action)
function controls(version) {
  const rt = createRuntime(version, () => 100)
  return (key = 'tick', more = false) => {
    const frame = rt.dispatch(key)
    const snap = rt.snapshot()
    const before = structuredClone(snap)
    const buttons = appButtons(snap, frame, more, 100)
    assert.deepEqual(snap, before)
    assert.equal(buttons.length, 3)
    for (const button of buttons) if (button) assert.ok(button.label.trim())
    return names(buttons)
  }
}

test('library only enables valid actions, including empty offline and online states', () => {
  for (const slot of [0, 1, 2]) {
    assert.deepEqual(names(libraryButtons(0, 0, slot, false)), [undefined, undefined, undefined])
    assert.equal(libraryButtons(0, 0, slot, true)[slot].action, 'refresh')
    for (const count of [1, 2, 4])
      for (let i = 0; i < count; i++) {
        const keys = libraryButtons(i, count, slot, false)
        assert.deepEqual(keys[slot], { action: 'open', label: '进入' })
        assert.equal(names(keys).includes('earlier'), i > 0)
        assert.equal(names(keys).includes('later'), i + 1 < count)
        assert.equal(keys.filter(Boolean).length, 1 + Number(i > 0) + Number(i + 1 < count))
      }
  }
})

test('return from each layout reuses the actual Back node for Enter and preserves the selection', async () => {
  const lib = new Library(async () => {})
  for (const v of [travel, speech, fitness, coffee]) {
    await lib.install({ delivery_id: v.app_id, version: v }, 100)
    if (v === travel) await lib.dispatch('next', 100)
    const before = structuredClone(lib.frame.view)
    let commands = names(appButtons(lib.current, lib.frame, false, 100))
    if (commands.includes('more')) commands = names(appButtons(lib.current, lib.frame, true, 100))
    const back = commands.indexOf('back')
    assert.ok(back >= 0)
    await lib.dispatch('back', 100)
    assert.equal(lib.current, undefined)
    assert.equal(libraryButtons(0, lib.data.apps.length, back, false)[back].label, '进入')
    await lib.dispatch('tick', 100, lib.data.apps[0].version.app_id)
    assert.deepEqual(lib.frame.view, before)
  }
})

test('list moves forward once per click, keeping the end slot focusable and return in the menu', () => {
  const keys = controls(travel)
  assert.deepEqual(keys(), ['back', 'primary', 'next'])
  for (let i = 1; i < 5; i++) {
    assert.deepEqual(keys('next'), i === 4 ? ['previous', 'primary', 'more'] : ['more', 'primary', 'next'])
    assert.deepEqual(keys('tick', true), ['previous', 'menu', 'back'])
  }
  assert.deepEqual(keys('previous'), ['more', 'primary', 'next'])
  assert.deepEqual(keys('primary'), ['more', 'primary', 'next'])
})

test('list controls follow remapped operations rather than assuming a specific input', () => {
  const v = structuredClone(travel)
  const b = v.config.input_bindings
  ;[b.primary, b.next] = [b.next, b.primary]
  const keys = controls(v)
  assert.deepEqual(keys(), ['back', 'primary', 'next'])
  assert.deepEqual(keys('primary'), ['previous', 'primary', 'more'])
  assert.deepEqual(keys('tick', true), ['back', 'menu', 'next'])
})

test('page boundaries disable forward on primary and backward on previous', () => {
  const keys = controls(speech)
  assert.deepEqual(keys(), [undefined, 'primary', 'back'])
  assert.deepEqual(keys('primary'), ['previous', 'primary', 'back'])
  assert.deepEqual(keys('primary'), ['previous', undefined, 'back'])
  assert.deepEqual(keys('previous'), ['previous', 'primary', 'back'])
})
test('step navigation keeps timer controls and hides no-op steps', () => {
  const keys = controls(coffee)
  assert.deepEqual(keys(), ['back', 'primary', 'next'])
  assert.deepEqual(keys('next'), ['more', 'primary', 'next'])
  assert.deepEqual(keys('tick', true), ['previous', 'menu', 'back'])
  assert.deepEqual(keys('next'), ['previous', 'primary', 'back'])
  assert.deepEqual(keys('primary'), ['previous', 'primary', 'back'])
  assert.deepEqual(keys('previous'), ['more', 'primary', 'next'])
  assert.deepEqual(keys('tick', true), ['previous', 'menu', 'back'])
  assert.deepEqual(keys('previous'), ['back', 'primary', 'next'])
})

async function exitAndRestore(lib, now, reopenAt = now) {
  const before = structuredClone(lib.data)
  const bar = appButtons(lib.current, lib.frame, false, now)
  const expanded = names(bar).includes('more')
  const actions = expanded ? appButtons(lib.current, lib.frame, true, now) : bar
  if (expanded) assert.ok(names(actions).includes('menu'))
  const slot = names(actions).indexOf('back')
  assert.ok(slot >= 0, 'Back must be reachable without a runtime input')
  assert.deepEqual(lib.data, before)
  await lib.dispatch(actions[slot].action, now)
  assert.equal(lib.current, undefined)
  assert.equal(lib.frame, undefined)
  assert.equal(libraryButtons(0, 1, slot, false)[slot].action, 'open')
  assert.deepEqual(lib.data.apps, before.apps)
  assert.deepEqual(lib.data.records, before.records)
  const restored = new Library(async () => {})
  restored.restore(JSON.stringify(lib.data))
  await lib.dispatch('tick', reopenAt, before.active)
  assert.deepEqual(lib.data, before)
  await restored.dispatch('tick', reopenAt, before.active)
  // Cold restore migrates durable state and intentionally drops transient alerts.
  delete before.apps[0].state.alert
  assert.deepEqual(restored.data, before)
  return restored
}

test('middle step returns via More in all four timer states without changing the cycle', async () => {
  let lib = new Library(async () => {})
  await lib.install({ delivery_id: 'test', version: coffee }, 100)
  await lib.dispatch('next', 200)
  for (const [status, label, now, reopenAt] of [
    ['Running', '暂停', 300, 1000],
    ['Paused', '继续', 1450, 60000],
    ['Finished', '重新开始', 103750, 104000],
    ['Idle', '开始', 105000, 106000],
  ]) {
    if (status === 'Paused') await lib.dispatch('primary', now)
    if (status === 'Finished') {
      await lib.dispatch('primary', 60000)
      await lib.dispatch('tick', now)
      assert.ok(lib.frame.view.alert)
    }
    if (status === 'Idle') {
      await lib.dispatch('next', now)
      await lib.dispatch('previous', now)
    }
    assert.equal(lib.frame.view.slots.content.position, 2)
    assert.equal(lib.frame.view.slots.timer.status, status)
    const bar = appButtons(lib.current, lib.frame, false, now)
    assert.deepEqual(names(bar), ['more', 'primary', 'next'])
    assert.equal(bar[1].label, label)
    lib = await exitAndRestore(lib, now, reopenAt)
    if (status === 'Paused') assert.equal(lib.frame.view.slots.timer.remaining_ms, 43750)
    if (status === 'Running') assert.equal(lib.frame.view.slots.timer.remaining_ms, 44200)
  }
})

test('a timer event can change available commands without moving Back in an open menu', async () => {
  const version = structuredClone(coffee)
  version.config.actions.stage_done.steps.push({ op: 'step.previous', steps_key: 'steps' })
  const lib = new Library(async () => {})
  await lib.install({ delivery_id: 'test', version }, 100)
  await lib.dispatch('next', 200)
  const menu = (now) => appButtons(lib.current, lib.frame, true, now)
  assert.deepEqual(names(menu(45199)), ['previous', 'menu', 'back'])
  await lib.dispatch('tick', 45200)
  assert.equal(lib.frame.view.slots.content.position, 1)
  assert.deepEqual(names(menu(45200)), [undefined, 'menu', 'back'])
  const afterExpiry = structuredClone(lib.current)
  await lib.dispatch(menu(45200)[2].action, 45200)
  assert.equal(lib.current, undefined)
  assert.deepEqual(lib.data.apps[0], afterExpiry)
})

test('return preserves checked IDs, focus, counters, records, pages and completed progress', async () => {
  for (const [version, inputs] of [
    [travel, ['primary', 'next', 'primary']],
    [speech, ['primary', 'primary']],
    [gallery, ['primary', 'next']],
    [fitness, ['primary']],
    [fitness, Array(5).fill('primary')],
  ]) {
    const lib = new Library(async () => {})
    await lib.install({ delivery_id: 'test', version }, 100)
    for (const key of inputs) await lib.dispatch(key, 200)
    await exitAndRestore(lib, 300)
  }
})

test('all eight enabled-input combinations keep every action and a path back', () => {
  const inputs = ['previous', 'primary', 'next']
  for (let mask = 0; mask < 8; mask++) {
    const version = structuredClone(gallery)
    version.config.state.visitors.initial = 1
    const enabled = inputs.filter((_, i) => mask & (1 << i))
    for (const key of inputs) {
      if (!enabled.includes(key)) {
        version.config.actions[version.config.input_bindings[key]].when = {
          key: 'visitors',
          op: 'eq',
          value: 0,
        }
      }
    }
    const keys = controls(version)
    const main = keys()
    const actions = main.includes('more') ? [...main, ...keys('tick', true)] : main
    assert.equal(actions.filter((x) => x === 'back').length, 1)
    assert.deepEqual(
      inputs.filter((key) => actions.includes(key)),
      enabled,
    )
  }
})

test('disabled count limits, guarded completion and missing bindings leave no clickable empty slot', () => {
  const keys = controls(fitness)
  assert.deepEqual(keys(), ['back', 'primary', undefined])
  for (let i = 0; i < 4; i++) assert.deepEqual(keys('primary'), ['back', 'primary', undefined])
  assert.deepEqual(keys('primary'), ['back', undefined, undefined])
  const dual = controls(gallery)
  assert.deepEqual(dual(), ['back', 'primary', 'next'])
  assert.deepEqual(dual('primary'), ['previous', 'primary', 'more'])
  assert.deepEqual(dual('previous'), ['back', 'primary', 'next'])
})
test('a record alone is a valid effect, and previews do not commit records', async () => {
  const v = structuredClone(gallery)
  v.config.actions.enter.steps = [{ op: 'log.append', event: 'seen', payload_keys: [] }]
  let writes = 0
  const lib = new Library(async () => {
    writes++
  })
  await lib.install({ delivery_id: 'test', version: v }, 100)
  for (let i = 0; i < 3; i++)
    assert.ok(names(appButtons(lib.current, lib.frame, false, 100)).includes('primary'))
  assert.equal(writes, 1)
  assert.deepEqual(lib.data.records, [])
  await lib.dispatch('primary', 100)
  assert.equal(lib.data.records.length, 1)
})
test('validated max-length content retains every digit, separator and final character', () => {
  for (const [source, key, limit, suffix, width] of [
    [speech, 'cards', 60, '出口42号', 20],
    [travel, 'bag', 10, '共18件', 10],
    [coffee, 'steps', 24, '再加35克', 12],
  ]) {
    const v = structuredClone(source)
    const item = v.config.state[key].initial[0]
    const field = key === 'steps' ? 'title' : 'text'
    const text = '验'.repeat(limit - [...suffix].length) + suffix
    item[field] = text
    const parsed = prepareVersion(v)
    assert.equal(parsed.ok, true)
    const slots = createRuntime(parsed.value, () => 100).dispatch(key === 'bag' ? 'primary' : 'tick').view
      .slots
    const result = present(slots.content ?? slots.right)
    const lines = key === 'bag' ? [result[0].replace(/^>\[x\]/, '')] : result.slice(1)
    assert.equal(lines.join(''), text)
    for (const line of lines) assert.equal([...line].length, width)
    assert.ok(lines.at(-1).endsWith(suffix))
    item[field] += '末'
    assert.equal(prepareVersion(v).ok, false)
  }
})
