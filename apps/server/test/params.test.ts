import { paramModel, paramConsent, paramDecision } from './handoff.ts'
import { handoff } from './handoff.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { coffee, fitness, gallery } from '@lensforge/core/fixtures'
import { createRuntime, prepareVersion, receiveVersion } from '@lensforge/core'
import { decide, chat, qwen, runtimeModel } from '../src/agent.ts'
import { parameterEdit } from '../src/params.ts'
import { Store, trace } from '../src/store.ts'
import { createApi } from '../src/http.ts'

function setup(t, ...versions) {
  const store = new Store(':memory:')
  for (const v of versions) store.save(v, trace())
  t.after(() => store.db.close())
  return store
}
const edit = '目标改成 8 组，下轮休息 60 秒，其他不变'
test('default model, runtime override and non-thinking request (offline transport)', async (t) => {
  const name = runtimeModel({ QWEN_MODEL: 'qwen-plus' })
  assert.equal(name, 'qwen3.8-flash')
  assert.equal(runtimeModel({ LF_RUNTIME_MODEL: 'qwen3.7-plus' }), 'qwen3.7-plus')
  const model = qwen(
    {
      QWEN_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      DASHSCOPE_API_KEY: 'offline-test',
      QWEN_MODEL: name,
    },
    () => true,
    () => true,
  )
  const bodies = []
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    bodies.push(JSON.parse(opts.body))
    return Response.json({ choices: [{ message: { content: 'test' } }] })
  })
  await model.complete([], true)
  await model.complete([], false)
  assert.deepEqual(
    bodies.map((b) => [b.model, b.enable_thinking]),
    [
      [name, false],
      [name, false],
    ],
  )
})

test('HTTP parameter edit with Personal approval is durable, scoped and preserves running timer', async (t) => {
  const store = setup(t, fitness, coffee)
  const inactive = createApi(store)
  const denied = await inactive.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { app_id: fitness.app_id, text: edit },
  })
  assert.equal(denied.json().kind, 'clarify')
  assert.deepEqual(store.read(fitness.app_id), fitness)
  await inactive.close()
  const api = createApi(store, {
    personalModel: paramModel([8, 60], [8, 60], [8, 60], [8, 120]),
  })
  t.after(() => api.close())
  const { app_id } = fitness
  let now = 500
  const rt = createRuntime(fitness, () => now)
  for (let i = 0; i < 3; i++) rt.dispatch('primary')
  now += 18000
  const post = async (text) =>
    (await api.inject({ method: 'POST', url: '/api/chat', payload: { app_id, text, intent: 'auto' } })).json()
  const result = await post(edit)
  assert.equal(result.kind, 'modified')
  assert.deepEqual(result.version, {
    ...fitness,
    revision: 2,
    config: { ...fitness.config, params: { target: 8, rest_seconds: 60 } },
  })
  assert.equal(result.trace.model, 'offline-adjustment')
  assert.deepEqual(
    result.trace.events.map((e) => e.step),
    [
      'model',
      'decision',
      'model',
      'guard',
      'read_app',
      'guard',
      'validate_and_simulate_app',
      'model',
      'decision',
      'guard',
      'save',
    ],
  )
  assert.ok(result.trace.events.every((e) => e.ok))
  assert.match(result.trace.events[5].detail, /确定性参数修改/)
  const entry = store.entries(app_id)[0]
  assert.equal(entry.trace_id, result.trace.id)
  assert.deepEqual(store.traces()[0], result.trace)
  assert.deepEqual(entry.diff.map((op) => [op.op, op.path, op.value]).sort(), [
    ['replace', '/params/rest_seconds', 60],
    ['replace', '/params/target', 8],
  ])
  const migrated = receiveVersion(app_id, result.version, rt.snapshot())
  assert.ok(migrated.ok)
  const next = createRuntime(result.version, () => now, migrated.value)
  assert.equal(next.dispatch().view.slots.left.value, 3)
  assert.equal(next.dispatch().view.slots.left.max, 8)
  assert.equal(next.dispatch().view.slots.right.remaining_ms, 72000)
  now += 72000
  assert.ok(next.dispatch().view.alert)
  assert.equal(next.dispatch('primary').view.slots.right.remaining_ms, 60000)
  assert.equal((await post(edit)).kind, 'answer')
  assert.equal(store.entries(app_id).length, 2)
  assert.equal((await post('目标改为8组，休息改成1分钟')).kind, 'answer')
  assert.equal((await post('目标改为8组，休息改成2分钟')).kind, 'modified')
  assert.deepEqual(store.entries(app_id)[0].diff, [
    { op: 'replace', path: '/params/rest_seconds', value: 120 },
  ])
  assert.deepEqual(store.read(coffee.app_id), coffee)
})

test('explicit name or only app, different parameter keys, lowering the upper bound clips progress', async (t) => {
  const store = setup(t, gallery)
  const rt = createRuntime(gallery, () => 1)
  for (let i = 0; i < 5; i++) rt.dispatch('primary')
  const reduction = await chat(store, { text: '请把上限设为3人' }, paramModel([3]))
  assert.equal(reduction.kind, 'confirm')
  assert.deepEqual(store.read(gallery.app_id), gallery)
  const first = decide(store, reduction.proposal.id, true)
  assert.equal(first.kind, 'modified')
  assert.deepEqual(first.version.config.params, { capacity: 3 })
  assert.equal(receiveVersion(gallery.app_id, first.version, rt.snapshot()).value.state.values.visitors, 3)
  store.save(fitness, trace())
  const next = await chat(store, { text: '帮我把展厅客流的上限调整为 99 人。' }, paramModel([99]))
  assert.deepEqual(next.version.config.params, { capacity: 99 })
  assert.deepEqual(store.read(fitness.app_id), fitness)
})

test('out-of-range edit, duplicated bound and inert program fail closed before save', async (t) => {
  const store = setup(t, fitness)
  const invalidValues = paramModel([null, 86460], [1000000])
  for (const text of ['休息改成1441分钟', '目标改成1000000组']) {
    const turn = await chat(store, { text }, invalidValues)
    assert.equal(turn.kind, 'error')
    assert.ok(turn.trace.events.some((e) => !e.ok && e.issues?.length))
    assert.deepEqual(store.read(fitness.app_id), fitness)
  }
  const v = structuredClone(gallery)
  v.config.actions = {
    enter: {
      steps: [{ op: 'state.increment', key: 'visitors', value: 1 }],
      when: { key: 'visitors', op: 'lt', value: 1 },
    },
  }
  v.config.input_bindings = { primary: 'enter', back: 'system.back' }
  assert(prepareVersion(v).ok)
  const other = setup(t, v)
  const invalid = await chat(other, { text: '上限改为1人' }, paramModel([1]))
  assert.equal(invalid.kind, 'error')
  assert.equal(invalid.trace.events.at(-1).issues[0].code, 'duplicate_bound')
  assert.deepEqual(other.read(v.app_id), v)
  v.config.state.visitors.initial = 1
  v.config.actions.enter.when.value = { param: 'capacity' }
  const ready = prepareVersion(v)
  assert(ready.ok)
  const inert = setup(t, ready.value)
  const rejected = await chat(inert, { text: '上限修改为1人' }, paramModel([1]))
  assert.equal(rejected.kind, 'error')
  assert.equal(rejected.trace.events.at(-1).issues[0].layer, 'simulation')
  assert.equal(inert.entries(v.app_id).length, 1)
})

test('ambiguous or temporary target cannot auto-commit', async (t) => {
  const store = setup(t, fitness, gallery)
  for (const input of [
    { text: edit },
    { text: '把展厅客流的上限设为10人', app_id: fitness.app_id },
    ...['今天', '这次', '本轮', '仅下轮', '临时'].map((scope) => ({
      app_id: fitness.app_id,
      text: scope + '目标改为8组',
    })),
  ])
    assert.equal((await chat(store, input)).kind, 'clarify')
  assert.equal((await chat(store, { intent: 'open', text: edit, app_id: fitness.app_id })).kind, 'opened')
  assert.deepEqual(store.read(fitness.app_id), fitness)
  assert.deepEqual(store.read(gallery.app_id), gallery)
})
test('no partial, implicit, ambiguous, unit-conflicting or shared-key writes', async (t) => {
  const store = setup(t, fitness)
  for (const text of [
    '8组',
    '8组60秒',
    '目标8组',
    '不要改成8组',
    '能不能改成8组？',
    '如果目标改成8组',
    '目标改成1 2组',
    '目标改成8.5组',
    '目标改成-1组',
    '目标改成0组',
    '休息设为0秒',
    '目标改为90秒',
    '休息改成8组',
    '目标改成8人',
    '休息改为60',
    '增加2组',
    '目标改成8组，改成9组',
    '目标改成8组或9组',
    '目标改成8组并删除计时器',
    '下轮休息60秒并换个名字',
    '目标改成8组，增加倒计时',
    '本次休息改成1分钟',
  ]) {
    const reviews = []
    const result = await chat(
      store,
      { text, app_id: fitness.app_id },
      {
        enabled: () => true,
        name: 'offline',
        async complete(messages) {
          const input = JSON.parse(messages[1].content)
          reviews.push(input.review ?? 'decision')
          return input.review === 'consent' ? paramConsent(text, false) : paramDecision(text, 8)
        },
      },
    )
    assert.equal(result.kind, 'clarify', text)
    assert.deepEqual(reviews, ['decision', 'consent'])
    assert.deepEqual(store.read(fitness.app_id), fitness)
  }
  assert.equal(parameterEdit(coffee, [{ role: 'duration', value: 60 }]), undefined)
  for (const n of ['18', '-8', '8.5', '8秒', '8 2'])
    assert.equal(parameterEdit(fitness, [{ role: 'target', value: n }]), undefined)
  const v = structuredClone(fitness)
  v.config.timers.second = structuredClone(v.config.timers.rest)
  assert.equal(
    parameterEdit(v, [
      { role: 'target', value: 8 },
      { role: 'duration', value: 60 },
    ]),
    undefined,
  )
  assert.equal(parameterEdit(v, [{ role: 'duration', value: 60 }]), undefined)
  v.config.timers.second.duration_source.key = 'target'
  assert.equal(
    parameterEdit(v, [
      { role: 'target', value: 8 },
      { role: 'target', value: 9 },
    ]),
    undefined,
  )
  assert.equal(parameterEdit(v, [{ role: 'target', value: 8 }]), undefined)
  const other = structuredClone(gallery)
  assert.equal(parameterEdit(other, [{ role: 'duration', value: 8 }]), undefined)
  other.config.actions.group.when = { key: 'groups', op: 'lt', value: { param: 'capacity' } }
  assert.equal(parameterEdit(other, [{ role: 'target', value: 9 }]), undefined)
  delete other.config.actions.group.when
  other.config.state.groups.max = { param: 'capacity' }
  assert.equal(parameterEdit(other, [{ role: 'target', value: 9 }]), undefined)
})
test('complex request still uses Builder and cannot silently commit even an in-scope subset', async (t) => {
  const store = setup(t, fitness)
  const config = structuredClone(fitness.config)
  config.params.target = 8
  let calls = 0
  const result = await chat(
    store,
    { text: '目标改为8组，顺便修改提示文案', app_id: fitness.app_id },
    handoff('modify'),
    undefined,
    {
      name: 'offline-test',
      enabled: () => true,
      complete: async () => {
        calls++
        return { role: 'assistant', content: JSON.stringify({ kind: 'modify', message: '候选', config }) }
      },
    },
  )
  assert.equal(calls, 2)
  assert.equal(result.kind, 'confirm')
  assert.equal(result.proposal.review.needs_confirmation, true)
  assert.deepEqual(store.read(fitness.app_id), fitness)
})

test('duration binds to a unique startable timer regardless of its HUD slot', async (t) => {
  const v = structuredClone(fitness)
  const c = v.config
  const metric = Object.values(c.components).find((x) => x.type === 'Metric')
  c.components = { value: { ...metric, slot: 'content' } }
  c.layout.preset = 'single_focus'
  assert.ok(prepareVersion(v).ok)
  const store = setup(t, v)
  const api = createApi(store, { personalModel: paramModel([8, 60]), focusTargets: { web: true, rapp: true } })
  t.after(() => api.close())
  const result = (await api.inject({
    method: 'POST', url: '/api/chat', payload: { text: edit, app_id: v.app_id, intent: 'auto' },
  })).json()
  assert.equal(result.kind, 'modified')
  assert.deepEqual(store.read(v.app_id), {
    ...v,
    revision: 2,
    config: { ...c, params: { target: 8, rest_seconds: 60 } },
  })
  const rt = createRuntime(result.version, () => 0)
  assert.equal(rt.dispatch('primary').state.timers.rest.deadline_ms, 60000)
  c.input_bindings = { back: 'system.back' }
  assert.equal(parameterEdit(v, [{ role: 'duration', value: 50 }]), undefined)
})
