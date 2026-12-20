import { handoff } from './handoff.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { registry, limits, createRuntime, receiveVersion } from '@lensforge/core'
import { speech, travel, coffee } from '@lensforge/core/fixtures'
import { Library } from '../../rayneo-rapp/product/store.ts'
import { lines, present } from '../../rayneo-rapp/product/presentation.ts'
import { commonCapabilities, describeCapabilities, supported } from '../src/capabilities.ts'
import { Store, trace } from '../src/store.ts'
import { createApi } from '../src/http.ts'

test('registry guidance reflects all active adapters and excludes reserved or unsupported options', () => {
  const prompt = describeCapabilities(Object.assign([...supported], {webReset:true}))
  assert.doesNotMatch(describeCapabilities(),/state\.reset/)
  for (const word of [
    ...registry.operations,
    ...Object.keys(registry.components),
    ...Object.keys(registry.layouts),
    ...registry.events,
  ])
    assert.ok(prompt.includes(word), word)
  for (const word of registry.reserved.components) assert.ok(!prompt.includes(word))
  const partial = describeCapabilities(commonCapabilities(supported, ['display', 'input', 'state', 'text']))
  assert.match(partial, /content.next/)
  assert.match(partial, /single_focus/)
  assert.doesNotMatch(
    partial,
    /List|metric_list|list.toggle|Timer|step_card|timer.start|log.append|alert.show/,
  )
  assert.doesNotMatch(describeCapabilities(['display', 'state', 'input']), /content.next/)
})
function setup(t, replies, capabilities = supported) {
  const store = new Store(':memory:')
  const calls = []
  const api = createApi(store, {
    personalModel: handoff('selected'),
    capabilities,
    model: {
      name: 'offline-test-double',
      enabled: () => true,
      async complete(messages) {
        calls.push(structuredClone(messages))
        const reply = replies.shift()
        assert.ok(reply)
        return reply.tool
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  type: 'function',
                  id: 'test',
                  function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
                },
              ],
            }
          : { role: 'assistant', content: JSON.stringify({ message: 'offline', ...reply }) }
      },
    },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  async function post(url, payload) {
    const res = await api.inject({ method: 'POST', url: '/api/' + url, payload })
    return { statusCode: res.statusCode, ...res.json() }
  }
  return { post, store, calls }
}
for (const v of [speech, travel])
  test('offline Builder tool, simulation and SQLite save ' + v.config.layout.preset, async (t) => {
    const { post, store, calls } = setup(t, [
      { tool: 'validate_and_simulate_app', args: { schema: v.config } },
    ])
    const result = await post('chat', { text: '创建无计时内容', intent: 'create' })
    assert.equal(result.kind, 'created')
    assert.ok(calls[0][0].content.includes(describeCapabilities()))
    assert.deepEqual(store.read(result.version.app_id), result.version)
    assert.equal(calls.length, 1)
    assert.equal(result.version.config.layout.preset, v.config.layout.preset)
    assert.equal(result.trace.events.filter((e) => e.step === 'validate_and_simulate_app').length, 2)
  })
test('offline invalid navigation is repaired before save, not silently accepted', async (t) => {
  const invalid = structuredClone(travel.config)
  delete invalid.input_bindings.previous
  const { post, store } = setup(t, [
    { kind: 'create', config: invalid },
    { kind: 'create', config: travel.config },
  ])
  const result = await post('chat', { text: '创建可双向移动的内容' })
  assert.equal(result.kind, 'created')
  assert.ok(result.trace.events.some((e) => e.step === 'repair'))
  assert.equal(store.entries(result.version.app_id).length, 1)
})
test('target capabilities constrain both model guidance and save/sync despite declarations', async (t) => {
  const { post, store, calls } = setup(
    t,
    Array(3).fill({ kind: 'create', config: { ...travel.config, required_capabilities: [] } }),
    supported.filter((c) => c !== 'list'),
  )
  const denied = await post('chat', { text: '创建新应用' })
  assert.equal(denied.kind, 'error')
  assert.equal(store.list().length, 0)
  assert.doesNotMatch(calls[0][0].content, /metric_list|list.toggle/)
  store.save(travel, trace())
  assert.equal((await post('sync', { app_id: travel.app_id, revision: 1 })).statusCode, 409)
})
test('server-owned reorder proposal only migrates after confirmation', async (t) => {
  const { app_id } = travel
  const config = structuredClone(travel.config)
  config.state.bag.initial.reverse()
  const { post, store } = setup(t, [
    { tool: 'read_app', args: { app_id } },
    { kind: 'modify', config },
  ])
  store.save(travel, trace())
  const r = createRuntime(travel, () => 0)
  r.dispatch('next')
  r.dispatch('primary')
  const proposal = await post('chat', { intent: 'modify', text: '调整顺序', app_id })
  assert.equal(proposal.kind, 'confirm')
  assert.equal(store.read(app_id).revision, 1)
  const saved = await post('confirm', { proposal_id: proposal.proposal.id, accept: true })
  assert.equal(saved.kind, 'modified')
  const next = receiveVersion(app_id, store.read(app_id), r.snapshot())
  assert.equal(next.value.state.values.bag, 3)
  assert.deepEqual(next.value.state.checked.bag, ['ticket'])
})
test('Library reopens both apps, migrates stable IDs and retains prior version on failure', async () => {
  let json = ''
  const save = async (s) => {
    json = s
  }
  const first = new Library(save)
  await first.install({ delivery_id: 'a', version: travel }, 0)
  await first.dispatch('next', 1)
  await first.dispatch('primary', 2)
  assert.equal(present(first.frame.view.slots.right)[1], '>[x]确认车票')
  await first.dispatch('back', 3)
  await first.install({ delivery_id: 'b', version: speech }, 4)
  await first.dispatch('primary', 5)
  const second = new Library(save)
  second.restore(json)
  await second.dispatch('tick', 6)
  assert.equal(second.frame.view.slots.content.id, 'example')
  await second.dispatch('tick', 7, travel.app_id)
  assert.equal(second.frame.view.slots.left.value, 1)
  const version = structuredClone(travel)
  version.revision = 2
  version.config.state.bag.initial.reverse()
  await second.install({ delivery_id: 'c', version }, 8)
  assert.equal(second.frame.view.slots.right.position, 4)
  assert.equal(second.frame.view.slots.right.id, 'ticket')
  assert.equal(second.frame.view.slots.left.value, 1)
  const before = json
  version.revision++
  version.config.state.bag.initial[0].text = '字'.repeat(limits.item + 1)
  await assert.rejects(second.install({ delivery_id: 'd', version }, 9))
  assert.equal(json, before)
  assert.equal(second.current.version.revision, 2)
})
test('rapp splits at code points, keeping the final instruction, quantity and full labels', () => {
  for (const [v, n, width] of [
    [speech, limits.page, 20],
    [coffee, limits.step, 12],
  ]) {
    const slot = createRuntime(v, () => 0).dispatch().view.slots.content
    slot.title = '𠮷'.repeat(n - 3) + '加5克'
    const body = present(slot).slice(1)
    assert.ok(body.every((row) => [...row].length <= width))
    assert.equal(body.join(''), slot.title)
  }
  const name = '界'.repeat(limits.name)
  assert.equal(lines(name, limits.name, 2).join(''), name)
  const timer = createRuntime(coffee, () => 0).dispatch().view.slots.timer
  timer.label = '字'.repeat(limits.label)
  assert.ok(present(timer)[0].startsWith(timer.label))
})
