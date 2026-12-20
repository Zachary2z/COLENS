import assert from 'node:assert/strict'
import test from 'node:test'
import { createRuntime, receiveVersion } from '@lensforge/core'
import { fitness, travel } from '@lensforge/core/fixtures'
import { Store, trace } from '../src/store.ts'
import { createApi } from '../src/http.ts'
import { handoff } from './handoff.ts'

const answer = (x) => ({ role: 'assistant', content: JSON.stringify(x) })
const stop = (c) => {
  c.actions.complete_set.steps = c.actions.complete_set.steps.filter((s) => s.op !== 'log.append')
}
const remove = (c) => c.state.bag.initial.splice(1, 1)
function edit(t, base, change, verdicts = []) {
  const store = new Store(':memory:')
  store.save(base, trace())
  const config = structuredClone(base.config)
  delete config.required_capabilities
  change(config)
  const calls = { verdicts },
    receipts = []
  const model = handoff('modify', 'unspecified', undefined, calls)
  let read = false
  const api = createApi(store, {
    personalModel: {
      ...model,
      resultReplies: true,
      async complete(messages, tools) {
        const input = JSON.parse(messages[1].content)
        if (input.result) {
          if (input.review) return answer({ consistent: true })
          receipts.push(input.result)
          return answer({ status: input.result.status, effect: input.result.effect, message: '离线说明' })
        }
        return model.complete(messages, tools)
      },
    },
    builderModel: {
      name: 'offline',
      enabled: () => true,
      async complete(messages, tools) {
        if (!read && tools) {
          read = true
          return {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                type: 'function',
                id: 'read',
                function: { name: 'read_app', arguments: JSON.stringify({ app_id: base.app_id }) },
              },
            ],
          }
        }
        return answer({ kind: 'modify', config, message: '候选' })
      },
    },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const post = async (path, payload, status = 200) => {
    const r = await api.inject({ method: 'POST', url: '/api/' + path, payload })
    assert.equal(r.statusCode, status, r.body.slice(0, 220))
    return r.json()
  }
  return {
    store,
    calls,
    receipts,
    config,
    reset: () => {
      read = false
    },
    run: (text) => post('chat', { intent: 'auto', app_id: base.app_id, text }),
    approve: (turn, accept = true, status = 200) =>
      post('confirm', { proposal_id: turn.proposal.id, accept }, status),
  }
}
test('review and reply use stable identity, not shifted JSON array indices; combine remove, replace, add and reorder', async (t) => {
  const s = edit(t, travel, (c) => {
    remove(c)
    const a = c.state.bag.initial
    a.unshift(a.pop())
    a.splice(2, 1, { id: 'power', text: '备用电池', checked: false })
    a.push({ id: 'bag', text: '帆布包', checked: false })
  })
  const r = await s.run('删掉车票，把充电器换成备用电池，关窗挪到最前，再加帆布包')
  assert.equal(r.kind, 'confirm')
  assert.deepEqual(s.store.read(travel.app_id), travel)
  const facts = s.calls.candidates[0].impact
  assert.deepEqual(s.receipts[0].app.impact, facts)
  assert.deepEqual(
    facts.collections[0].removed.map((x) => x.text),
    ['确认车票', '手机充电器'],
  )
  assert.deepEqual(
    facts.collections[0].added.map((x) => x.text),
    ['备用电池', '帆布包'],
  )
  const run = createRuntime(travel, () => 0)
  for (const input of ['primary', 'next', 'primary', 'next', 'primary', 'next']) run.dispatch(input)
  const v = (await s.approve(r)).version
  const state = receiveVersion(v.app_id, v, run.snapshot()).value.state
  assert.equal(v.config.state.bag.initial[state.values.bag].id, 'keys')
  assert.deepEqual(state.checked.bag, ['passport'])
  assert.deepEqual(s.store.entries(v.app_id).at(-1).version, travel)
  await s.approve(r, true, 409)
  assert.equal(s.store.entries(v.app_id).length, 2)
})
test('withdraw one recording action only; retain local history, progress, timer and other emissions', async (t) => {
  const s = edit(t, fitness, stop)
  const r = await s.run('以后每次加一时不用再记，休息结束的记录要留')
  assert.equal(r.kind, 'confirm')
  const impact = s.receipts[0].app.impact
  assert.deepEqual(
    impact.removedEffects.map((x) => x.step.event),
    ['set_done'],
  )
  assert.deepEqual(
    impact.logsAfter.map((x) => x.step.event),
    ['rest_done'],
  )
  assert.equal(impact.historicalRecords, 'unchanged')
  let now = 0
  const live = createRuntime(fitness, () => now)
  const history = live.dispatch('primary').records
  assert.equal(history[0].event, 'set_done')
  const snapshot = live.snapshot()
  const v = (await s.approve(r)).version
  const next = createRuntime(v, () => now, receiveVersion(v.app_id, v, snapshot).value)
  assert.deepEqual(next.snapshot().state.timers, snapshot.state.timers)
  const frame = next.dispatch('primary')
  assert.equal(frame.state.values.sets, 2)
  assert.deepEqual(frame.records, [])
  now += v.config.params.rest_seconds * 1000
  const end = next.dispatch()
  assert.ok(end.view.alert)
  assert.deepEqual(
    [...history, ...end.records].map((x) => [x.event, x.revision]),
    [
      ['set_done', 1],
      ['rest_done', 2],
    ],
  )
  assert.deepEqual(s.store.entries(v.app_id).at(-1).version, fitness)
})
test('accidental effect loss vetoed before proposal; reusing rejected config cannot bypass veto', async (t) => {
  const s = edit(
    t,
    fitness,
    (c) => {
      stop(c)
      c.components.progress.label = '进度'
    },
    [{ consistent: false, reason: '额外停止记录' }],
  )
  const r = await s.run('把计数标签改成进度')
  assert.equal(r.kind, 'error')
  assert.equal(r.trace.repairs, 1)
  assert.ok(r.trace.events.some((e) => e.detail.includes('未改变已被否决')))
  assert.equal(s.calls.candidates.length, 1)
  assert.equal(s.calls.candidates[0].impact.removedEffects[0].step.event, 'set_done')
  assert.deepEqual(s.store.pending(), [])
  assert.deepEqual(s.store.read(fitness.app_id), fitness)
})
test('cancel, expired, tampered proposal including diff and changed base cannot authorize removal', async (t) => {
  for (const mode of ['cancel', 'expired', 'tampered', 'base']) {
    const s = edit(t, travel, remove)
    const r = await s.run('请移除第二项')
    assert.equal(r.kind, 'confirm')
    const id = r.proposal.id
    if (mode === 'cancel') assert.equal((await s.approve(r, false)).kind, 'cancelled')
    if (mode === 'expired') {
      const key = 'review:' + id
      s.store.putMeta(key, { ...s.store.meta(key), expires: 1 })
    }
    if (mode === 'base')
      s.store.save({ ...travel, revision: 2, config: { ...travel.config, name: '新版' } }, trace())
    if (mode === 'tampered') {
      r.proposal.review.candidate.config.name = '越权'
      r.proposal.review.diff.push({ op: 'replace', path: '/name', value: '越权' })
      s.store.db.prepare('UPDATE turns SET data=? WHERE id=?').run(JSON.stringify(r), r.id)
    }
    await s.approve(r, true, 409)
    assert.equal(s.store.entries(travel.app_id).length, mode === 'base' ? 2 : 1)
    assert.deepEqual(s.store.read(travel.app_id).config.state, travel.config.state)
  }
})
test('revision can remove a pre-existing item absent from the earlier request; old approval is consumed', async (t) => {
  const s = edit(t, travel, (c) => c.state.bag.initial.push({ id: 'extra', text: '水壶', checked: false }))
  const a = await s.run('再加水壶')
  assert.equal(a.kind, 'confirm')
  remove(s.config)
  s.reset()
  s.calls.build = { changes: [{ part: 'requirement', op: 'remove', value: '确认车票' }] }
  const b = await s.run('再删去确认车票')
  assert.equal(b.kind, 'confirm', JSON.stringify(b.trace).slice(-720))
  assert.notEqual(a.proposal.id, b.proposal.id)
  await s.approve(a, true, 409)
  assert.deepEqual(s.store.read(travel.app_id), travel)
  const v = (await s.approve(b)).version
  assert.deepEqual(
    v.config.state.bag.initial.map((x) => x.id),
    ['passport', 'charger', 'keys', 'windows', 'extra'],
  )
  assert.equal(s.store.entries(v.app_id).length, 2)
})
test('retained logger moved before the increment still fails actual emission validation', async (t) => {
  const s = edit(t, fitness, (c) => {
    const a = c.actions.complete_set.steps
    a.unshift(a.splice(1, 1)[0])
  })
  const r = await s.run('更新下显示')
  assert.equal(r.kind, 'error')
  assert.ok(r.trace.events.some((x) => x.issues?.some((i) => i.code === 'missing_record')))
  assert.deepEqual(s.store.read(fitness.app_id), fitness)
  assert.deepEqual(s.store.pending(), [])
})
test('a candidate for another application cannot enter confirmation', async (t) => {
  const s = edit(t, travel, (c) => {
    remove(c)
    c.app_id = fitness.app_id
  })
  s.store.save(fitness, trace())
  const r = await s.run('删除第二项')
  assert.equal(r.kind, 'error')
  assert.equal(r.proposal, undefined)
  for (const v of [travel, fitness])
    assert.deepEqual(
      s.store.entries(v.app_id).map((e) => e.version),
      [v],
    )
})

for (const [rename, early, required] of [
  [true, false, false],
  [false, true, false],
  [true, true, false],
  [true, true, true],
])
  test(
    'bound input records the resulting count ' + JSON.stringify({ rename, early, required }),
    async (t) => {
      const s = edit(t, fitness, (c) => {
        const action = c.actions[c.input_bindings.primary]
        c.components.progress.label = '已完成'
        if (early) action.steps.unshift(action.steps.splice(1, 1)[0])
        if (rename) {
          delete c.actions[c.input_bindings.primary]
          c.actions.submit = action
          c.input_bindings.primary = 'submit'
        }
      })
      if (required) s.calls.audit = { record_each: true }
      const r = await s.run('改一下进度标签')
      assert.deepEqual(s.store.read(fitness.app_id), fitness)
      if (early) {
        assert.equal(r.kind, 'error')
        assert.equal(r.proposal, undefined)
        assert.ok(r.trace.events.some((e) => e.issues?.some((i) => i.code === 'missing_record')))
        assert.deepEqual(s.store.pending(), [])
        return
      }
      assert.equal(r.kind, 'confirm')
      const v = (await s.approve(r)).version
      const rt = createRuntime(v, () => 0)
      rt.dispatch('primary')
      const frame = rt.dispatch('primary')
      assert.equal(frame.state.values.sets, 2)
      assert.deepEqual(
        frame.records.map((x) => x.payload.sets),
        [2],
      )
    },
  )

test('dependent reads follow writes, independent steps do not create false removals', async () => {
  const { impact } = await import('../src/impact.ts')
  const { recordIssue } = await import('../src/records.ts')
  const v = structuredClone(fitness)
  const steps = v.config.actions.complete_set.steps
  const log = steps.splice(1, 1)[0]
  steps.push(log)
  assert.deepEqual(impact(fitness, v).removedEffects, [])
  steps.unshift(steps.pop())
  assert.equal(impact(fitness, v).removedEffects[0].step.event, log.event)
  assert.equal(impact(fitness, v).addedEffects[0].precedingWrites.length, 0)
  log.event = 'another_event'
  assert.equal(recordIssue(v, false, fitness)?.code, 'missing_record')
  const arrival = structuredClone(fitness)
  const expiry = arrival.config.actions.rest_done.steps
  expiry.push({ op: 'state.increment', key: 'sets', value: 1 })
  assert.equal(recordIssue(arrival, false, fitness)?.code, 'missing_record')
  expiry.unshift(expiry.pop())
  assert.equal(recordIssue(arrival, false, fitness), undefined)
  const down = structuredClone(fitness)
  const first = down.config.actions.complete_set.steps
  first[0].value = -1
  first.unshift(first.splice(1, 1)[0])
  assert.equal(recordIssue(down, false, fitness)?.code, 'missing_record')
})
