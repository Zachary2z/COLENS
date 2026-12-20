import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRuntime } from '@lensforge/core'
import { gallery } from '@lensforge/core/fixtures'
import { Store } from '../src/store.ts'
import { createApi } from '../src/http.ts'
import { handoff } from './handoff.ts'

function setup(t, verdicts = [], limits = []) {
  const store = new Store(':memory:')
  const calls = { verdicts }
  const generated = []
  const api = createApi(store, {
    personalModel: handoff('create', 'unspecified', undefined, calls),
    builderModel: {
      enabled: () => true,
      name: 'offline-builder',
      async complete(messages) {
        const input = JSON.parse(messages[1].content)
        const c = structuredClone(gallery.config)
        c.app_id = input.new_id
        delete c.required_capabilities
        const limit = limits.shift() ?? 8
        c.state.visitors.max = limit
        c.actions.enter.when = { key: 'visitors', op: 'lt', value: limit }
        c.actions.enter.steps.push({
          op: 'alert.show',
          message: '已满',
          when: { key: 'visitors', op: 'eq', value: limit },
          auto_dismiss_ms: 1200,
        })
        generated.push({ messages: structuredClone(messages), c })
        return { role: 'assistant', content: JSON.stringify({ kind: 'create', config: c, message: '候选' }) }
      },
    },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  return {
    calls,
    store,
    generated,
    async run(text) {
      const r = await api.inject({ method: 'POST', url: '/api/chat', payload: { text, intent: 'auto' } })
      assert.equal(r.statusCode, 200)
      return r.json()
    },
  }
}
test('same offline candidate is evaluated on Core observations, not on request wording', async (t) => {
  let baseline
  for (const text of [
    '每收一张票记一次，八张后停下并提醒。',
    '做个检票应用，不显示倒计时，收齐八张时提醒并停止。',
  ]) {
    const { calls, store, generated, run } = setup(t)
    const r = await run(text)
    assert.equal(r.kind, 'created', r.message)
    assert.equal(generated.length, 1)
    assert.equal(r.trace.repairs, 0)
    assert.equal(store.list().length, 1)
    const v = store.read(r.version.app_id)
    assert.equal(store.entries(v.app_id).length, 1)
    const { app_id, ...body } = v.config
    baseline ??= body
    assert.deepEqual(body, baseline)
    assert(!Object.values(v.config.components).some((x) => x.type === 'Timer'))
    assert.equal(calls.candidates.length, 1)
    const review = calls.candidates[0]
    assert.equal(review.request, text)
    assert.deepEqual(review.candidate, v.config)
    const [edge] = review.samples.find((x) => x.input === 'primary').edges
    assert.equal(edge.edge.view.alert, '已满')
    assert(!edge.repeat.view.alert)
    let time = 0
    const rt = createRuntime(v, () => time)
    for (let i = 1; i <= 8; i++) assert.equal(rt.dispatch('primary').view.alert, i === 8 ? '已满' : undefined)
    time = 1300
    assert(!rt.dispatch().view.alert)
    const last = rt.dispatch('primary')
    assert.equal(last.state.values.visitors, 8)
    assert(!last.view.alert)
  }
})
test('offline read-only comparison cannot authorize actions, bypass mismatch or replace the approved object', async (t) => {
  for (const verdict of [
    { consistent: false, reason: '未按要求保留交互' },
    { consistent: true, action: 'save' },
    { kind: 'create' },
  ]) {
    const { store, generated, calls, run } = setup(t, [verdict])
    const r = await run('做一个统计进场人数的应用')
    assert.equal(r.kind, 'error', r.message)
    assert.equal(store.list().length, 0)
    assert.deepEqual(store.pending(), [])
    assert.equal(calls.candidates.length, 1)
    assert.equal(generated.length, verdict.consistent === false ? 2 : 1)
    if (verdict.consistent === false) {
      assert.equal(r.trace.repairs, 1)
      assert.ok(r.trace.events.some((e) => e.detail.includes('未改变已被否决')))
      assert(generated[1].messages.at(-1).content.includes(verdict.reason))
    }
  }
})

test('a technically valid wrong limit needs a changed candidate and fresh comparison before the first write', async (t) => {
  const mismatch = { consistent: false, reason: '入场容量与委托不符' }
  const { store, run, calls, generated } = setup(t, [mismatch, { consistent: true }], [11, 5])
  const r = await run('给小放映室做个入场计数，五人满员提醒并停下。')
  assert.equal(r.kind, 'created', r.message)
  assert.equal(r.trace.repairs, 1)
  assert.equal(generated.length, 2)
  assert.deepEqual(
    calls.candidates.map((x) => x.candidate.state.visitors.max),
    [11, 5],
  )
  assert.ok(generated[1].messages.at(-1).content.includes(mismatch.reason))
  assert.equal(store.list().length, 1)
  const version = store.read(r.version.app_id)
  assert.equal(version.revision, 1)
  assert.equal(store.entries(version.app_id).length, 1)
  assert.deepEqual(version.config, calls.candidates[1].candidate)
  const rt = createRuntime(version, () => 0)
  for (let i = 1; i <= 6; i++) assert.equal(rt.dispatch('primary').state.values.visitors, Math.min(i, 5))
})
