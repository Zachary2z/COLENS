import { repairedPages } from './handoff.ts'
import { fixtureDecision, scripted } from './handoff.ts'
import { paramModel, paramConsent, paramDecision } from './handoff.ts'
import { handoff } from './handoff.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRuntime, prepareVersion } from '@lensforge/core'
import { normalizeIdentifiers } from '../src/identifiers.ts'
import { fitness, speech, travel, gallery, coffee } from '@lensforge/core/fixtures'
import { Store, trace } from '../src/store.ts'
import { roleModels } from '../src/agent.ts'
import { createApi } from '../src/http.ts'
import { feasible, profile } from '../src/offer.ts'
import { supported } from '../src/capabilities.ts'

// Only model I/O is scripted. Real Fastify, SQLite, tool execution and validation.
const now = 1797370000000
const json = (data) => ({ role: 'assistant', content: JSON.stringify(data) })
const call = (name, args) => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: 'offline', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
})
const create = (schema) => call('validate_and_simulate_app', { schema })
const plan = {
  need: '现场讲稿',
  brief: '按页查看讲稿',
  benefit: '腾出双手',
  capabilities: ['text'],
  action: 'create',
}
const answer = (changes = {}, proof = {}) =>
  json({
    kind: 'answer',
    message: '先练习分段。',
    opportunity: { goal: 'S1', difficulty: 'S2', plan: { ...plan, ...changes }, ...proof },
  })
const suggest = (changes, verdict = {}) =>
  json({ kind: 'suggest', assessment: { status: 'supported', ...verdict }, plan: { ...plan, ...changes } })
const start = (label) => ({ kind: 'counter', op: 'start', label, value: 0 })
const timer = (label) => ({ kind: 'timer', op: 'start', label, duration_sec: 52 })
const events = (...commands) =>
  commands.map((command, i) => ({ at_ms: now - (commands.length - i) * 30000, command }))
function setup(t, review = 'none') {
  // Separate no-tool review inference. A scripted resolve alone never grants permission.
  const verdicts = [review].flat()
  const store = new Store(':memory:', () => now)
  const calls = [],
    personal = [],
    builder = []
  const model = (name, queue) => ({
    name,
    enabled: () => true,
    async complete(messages, tools) {
      const checked = fixtureDecision(messages, tools, calls)
      if (checked) return checked
      calls.push({ name, tools, messages: structuredClone(messages), input: JSON.parse(messages[1].content) })
      const input = calls.at(-1).input
      if (input.review === 'consent') {
        assert.equal(tools, false)
        return json({
          quote: input.request,
          action: verdicts.shift() ?? 'none',
          reference: 'presented',
          unchanged: true,
          unconditional: true,
        })
      }
      const next = queue.shift()
      assert.ok(next, 'unexpected ' + name + ' request')
      if (next instanceof Error) throw next
      return typeof next === 'function' ? next(calls.at(-1)) : scripted(next, calls, input)
    },
  })
  const agent = model('offline-personal', personal)
  const commission = handoff('create', 'unspecified', undefined, calls)
  const app = createApi(store, {
    personalModel: {
      ...agent,
      complete: (...args) => {
        if (personal[0] !== commission) return agent.complete(...args)
        personal.shift()
        return commission.complete(args[0])
      },
    },
    builderModel: model('offline-builder', builder),
  })
  t.after(async () => {
    await app.close()
    store.db.close()
  })
  const request =
    (prefix) =>
    async (path, payload, status = 200) => {
      const res = await app.inject({
        method: payload ? 'POST' : 'GET',
        url: '/api/' + prefix + path,
        payload,
      })
      assert.equal(res.statusCode, status, path + ' ' + res.body.slice(0, 320))
      return res.json()
    }
  const run = request(''),
    sim = request('sim/')
  const check = (retry = false, status = 200) => sim('proactive/check', { idle: true, retry }, status)
  const act = (c, action, status = 200) =>
    sim('proactive/feedback', { id: c.id, revision: c.revision, action }, status)
  const seed = (data = {}) => sim('simulation', { action: 'seed', ...data })
  const commissionApp = (send) => async (payload) => {
    personal.unshift(commission)
    const turn = await send('chat', payload)
    assert.notEqual(personal[0], commission)
    assert.equal(
      turn.trace.events.filter((e) => e.role === 'personal' && !e.detail.startsWith('只读核对')).length,
      1,
    )
    return turn
  }
  return {
    personal,
    builder,
    calls,
    store,
    run,
    sim,
    check,
    act,
    seed,
    create: commissionApp(run),
    simCreate: commissionApp(sim),
  }
}
const goal = '现场需要演讲提词器来分段阅读，拿着展板没手翻讲稿，怎么办？'
test('roles resolve independently, ignore probe model, and both default to production', () => {
  assert.deepEqual(roleModels({ QWEN_MODEL: 'probe' }), {
    personal: 'qwen3.8-flash',
    builder: 'qwen3.8-flash',
  })
  assert.deepEqual(roleModels({ LF_RUNTIME_MODEL: 'legacy', LF_BUILDER_MODEL: ' b ' }), {
    personal: 'legacy',
    builder: 'b',
  })
  assert.deepEqual(
    roleModels({ LF_PERSONAL_MODEL: 'p', LF_BUILDER_MODEL: '  ', LF_RUNTIME_MODEL: 'legacy' }),
    { personal: 'p', builder: 'legacy' },
  )
})
test('goal evidence is bound by server, preview and repair only use Builder, no write before accept', async (t) => {
  const s = setup(t)
  s.personal.push(answer())
  s.builder.push(create({}), json({ kind: 'create', message: '好', config: speech.config }))
  const r = await s.sim('chat', { text: goal })
  assert.equal(r.kind, 'answer')
  const a = (await s.check()).suggestion
  assert.equal(a.evidence, '现场需要演讲提词器来分段阅读 · 拿着展板没手翻讲稿')
  assert.equal(s.calls[0].input.clauses.S2, '拿着展板没手翻讲稿')
  const b = await s.act(a, 'try')
  assert.deepEqual(await s.sim('apps'), [])
  assert.equal(s.calls[1].input.original, goal)
  const models = [...r.trace.events, ...b.trace.events].filter((e) => e.step === 'model')
  assert.deepEqual(
    models.map((e) => [e.role, e.model]),
    [
      ['personal', 'offline-personal'],
      ['builder', 'offline-builder'],
      ['builder', 'offline-builder'],
      ['personal', 'offline-personal'],
    ],
  )
  assert.ok(models.every((e) => e.duration_ms >= 0))
  assert.deepEqual(
    s.calls.map((c) => c.tools),
    [false, true, false],
  )
  const hud = createRuntime(b.suggestion.preview.candidate, () => now)
  hud.dispatch('primary')
  assert.equal(hud.snapshot().state.values.cards, 1)
  assert.equal((await s.act(b.suggestion, 'accept')).status, 'saved')
  assert.equal((await s.sim('apps')).length, 1)
  assert.deepEqual(await s.run('apps'), [])
})
test('registry matches semantic needs against mandatory slots, bound operations and deployment intersection', () => {
  for (const k of [['count', 'timer', 'alert'], ['timer'], ['steps', 'timer'], ['text'], ['list']])
    assert.ok(feasible(k, supported))
  for (const k of [
    ['alert'],
    ['network'],
    ['list', 'timer'],
    ['text', 'count'],
    ['steps', 'list'],
    ['text', 'list'],
  ])
    assert.equal(feasible(k, supported), false)
  assert.equal(
    feasible(
      ['timer'],
      supported.filter((x) => x !== 'timer'),
    ),
    false,
  )
  assert.deepEqual(profile(travel), ['list'])
  assert.ok(profile(fitness).includes('count'))
  assert.ok(profile(fitness).includes('timer'))
})
test('quiet, bad references, unsupported promises, malformed hints retain direct response and developer reason', async (t) => {
  const s = setup(t)
  for (const [reply, reason, status] of [
    [json({ kind: 'answer', message: '先练习分段。' }), 'model_quiet'],
    [answer({}, { difficulty: 'S41' }), 'invalid_evidence'],
    [answer({}, { difficulty: 'S1' }), 'invalid_evidence'],
    [answer({ operations: [{}] }), 'invalid_protocol'],
    [answer({ capabilities: ['timer', 'text'] }), 'unsupported_capability'],
    [answer({ brief: '附带语音播报' }), 'unsupported_capability', 'unsupported'],
    [answer({ capabilities: ['camera'] }), 'unsupported_capability'],
  ]) {
    s.calls.offer = status ? { status } : {}
    s.personal.push(reply)
    const turn = await s.sim('chat', { text: goal })
    assert.equal(turn.message, '先练习分段。')
    assert.equal(turn.trace.events.at(-1).reason, reason)
    assert.equal((await s.check()).reason, 'no_candidate')
    assert.equal((await s.sim('discovery')).last_decision.reason, reason)
  }
  assert.equal(s.calls.length, 7)
})
test('Demo Lab seed is atomic, repeatable and read-only discovery never fabricates turns or traces', async (t) => {
  const s = setup(t)
  const a = start('装箱件数')
  const data = {
    action: 'seed',
    now_ms: now + 60000,
    apps: [travel],
    preferences: [{ scope: '*', key: '每页', value: '二行' }],
    events: events(a, a),
    settings: { repeats: 2 },
    feedback: [{ at_ms: now, sequence: ['counter.start'], scope: a.label, action: 'reject' }],
  }
  await s.run('simulation', data, 403)
  const before = await s.seed(data)
  assert.deepEqual(await s.seed(data), before)
  assert.equal(before.candidates[0].eligible, false)
  assert.equal(before.candidates[0].cooldown_until_ms, now + 7 * 86400000)
  for (const bad of [
    { traces: [] },
    { last_decision: { reason: 'offered' } },
    { apps: [{ ...travel, revision: 3 }] },
    { events: [{ command: a, at_ms: now + 999999 }] },
  ])
    await s.sim('simulation', { ...data, ...bad }, 400)
  await s.sim('simulation', { ...data, apps: [travel, travel] }, 422)
  await s.sim(
    'simulation',
    { ...data, apps: [{ ...travel, config: { ...travel.config, name: '超'.repeat(21) } }] },
    422,
  )
  assert.deepEqual(await s.sim('discovery'), before)
  assert.equal((await s.sim('preferences')).length, 1)
  assert.deepEqual(await s.sim('apps/' + travel.app_id), travel)
  assert.deepEqual(await s.sim('traces'), [])
  assert.deepEqual(await s.sim('chat'), [])
  assert.equal((await s.check()).reason, 'cooldown')
  assert.deepEqual(await s.run('preferences'), [])
  assert.deepEqual(await s.run('apps'), [])
  assert.equal(s.calls.length, 0)
})
test('Lab two histories plus one live command; explicit retry only after failed judgment, success deduplicated', async (t) => {
  const s = setup(t),
    a = start('门票核销')
  const initial = await s.seed({ events: events(a, a) })
  assert.equal(initial.candidates[0].count, 2)
  assert.equal((await s.check()).reason, 'no_candidate')
  await s.sim('chat', { text: '操作', tool: a })
  const d = await s.sim('discovery')
  assert.equal(d.candidates[0].count, 3)
  assert.equal(d.candidates[0].imported_events, 2)
  assert.equal(d.recent.at(-1).source, 'studio.command')
  assert.equal(d.candidates[0].eligible, true)
  s.personal.push(new Error('offline failure'), json({ kind: 'oops' }), json({kind:'oops'}), json({ kind: 'quiet' }))
  for (const [i, reason] of ['model_error', 'invalid_protocol'].entries()) {
    await s.check(i > 0, i === 0 ? 502 : 422)
    const item = (await s.sim('discovery')).last_decision
    assert.equal(item.reason, reason)
    assert.equal(item.retryable, true)
    assert.equal((await s.check()).reason, 'already_considered')
    assert.equal(s.calls.length, i===0?1:3)
  }
  assert.equal((await s.check(true)).reason, 'model_quiet')
  assert.equal((await s.check(true)).reason, 'already_considered')
  assert.equal(s.calls.length, 4)
})
test('do not fire at the prefix of a pair; stable interval supersedes guessed defaults and unrelated app reuse', async (t) => {
  const s = setup(t),
    a = start('校样核对'),
    b = timer('校样核对')
  await s.seed({ apps: [fitness], events: events(a, b, a, b) })
  await s.sim('chat', { tool: a, text: '操作' })
  assert.equal((await s.check()).reason, 'combination_pending')
  assert.equal(s.calls.length, 0)
  await s.sim('chat', { tool: b, text: '操作' })
  const plan = { need: '校样核对', brief: '校样核对时加一并开始倒计时', capabilities: ['count', 'timer'] }
  s.calls.offer = { purpose_match: false }

  s.personal.push(
    suggest({ ...plan, action: 'modify', target: 'A1' }, { purpose_match: false }),
    suggest({ ...plan, brief: '校样核对时开始73秒倒计时' }, { duration_sec: 73 }),
    suggest(plan),
  )
  assert.equal((await s.check()).reason, 'purpose_mismatch')
  assert.equal((await s.check(true)).reason, 'invalid_evidence')
  const card = (await s.check(true)).suggestion
  assert.equal(card.action, 'create')
  assert.match(card.brief, /52 秒/)
  assert.equal(s.calls[0].input.stable.length, 2)
  assert.equal(s.calls[0].input.stable[1].params.duration_sec, 52)
  assert.equal((await s.sim('apps/' + fitness.app_id)).revision, 1)
})
test('rejection cooling scoped by task, same function elsewhere remains eligible, open binds existing object', async (t) => {
  const s = setup(t),
    a = start('候车人数'),
    b = start('展厅客流')
  await s.seed({ preset: 'quick', apps: [gallery], events: events(a, a) })
  const same = { need: '人数统计', brief: '统计候车人数', capabilities: ['count'] }
  s.personal.push(
    suggest(same),
    suggest({ ...same, brief: '展厅客流人数统计', action: 'open', target: 'A1' }),
  )
  const card = (await s.check()).suggestion
  await s.act(card, 'reject')
  await s.sim('chat', { text: '操作', tool: a })
  assert.equal((await s.check()).reason, 'cooldown')
  await s.sim('simulation', { action: 'import', events: events(b, b).map((e) => ({ ...e, at_ms: now })) })
  const next = (await s.check()).suggestion
  assert.equal(next.action, 'open')
  assert.deepEqual((await s.act(next, 'accept')).version, gallery)
  assert.equal(s.calls.length, 2)
})
test('same prefix and same functions cannot authorize cross-purpose edits', async (t) => {
  const s = setup(t)
  const changed = { ...travel, config: { ...travel.config, name: '乐团演出清单' } }
  await s.seed({ apps: [changed] })
  const req = { text: '乐团采购要核对耗材，经常漏掉小件，怎么办？' }
  for (const action of ['open', 'modify']) {
    s.calls.offer = { purpose_match: false }

    s.personal.push(
      answer({ need: '乐团采购清单', brief: '核对采购清单', action, target: 'A1', capabilities: ['list'] }),
    )
    const r = await s.sim('chat', req)
    assert.equal(r.trace.events.at(-1).reason, 'purpose_mismatch')
    assert.equal((await s.check()).status, 'quiet')
  }
  assert.deepEqual(await s.sim('apps/' + changed.app_id), changed)
})
test('checklist proposal uses a separate trial and decline never saves', async (t) => {
  const s = setup(t)
  s.personal.push(answer({ need: '出行检查', brief: '出行时逐项核对物品', capabilities: ['list'] }))
  s.builder.push(create(travel.config))
  await s.sim('chat', { text: '出行收拾行李，每次总漏带东西，怎么核对？' })
  const next = (await s.act((await s.check()).suggestion, 'try')).suggestion
  const hud = createRuntime(next.preview.candidate, () => now)
  hud.dispatch('primary')
  assert.deepEqual(hud.snapshot().state.checked.bag, ['passport'])
  await s.act(next, 'reject')
  assert.deepEqual(await s.sim('apps'), [])
})

const countdown = (duration) => ({
  schema_version: '1.0',
  app_id: 'line',
  name: '装订定型助手',
  layout: { preset: 'single_focus' },
  state: {},
  params: { seconds: duration },
  timers: { dwell: { duration_source: { type: 'param', key: 'seconds' } } },
  components: { readout: { slot: 'content', type: 'Timer', timer_id: 'dwell', label: '定型' } },
  input_bindings: { primary: 'switch_clock' },
  actions: {
    switch_clock: { steps: [{ op: 'timer.toggle', timer_id: 'dwell' }] },
    notify: { steps: [{ op: 'alert.show', message: '时间到' }] },
  },
  events: { 'timer.dwell.finished': 'notify' },
})
const cumulative = () => {
  const c = countdown(38)
  c.layout.preset = 'dual_metric'
  c.state = { pieces: { type: 'integer', min: 0, max: 999999, initial: 0 } }
  c.components = {
    left: { type: 'Metric', slot: 'left', label: '件数', key: 'pieces' },
    right: { ...c.components.readout, slot: 'right' },
  }
  c.actions.switch_clock.steps = [
    { op: 'state.increment', key: 'pieces', value: 1 },
    { op: 'timer.reset', timer_id: 'dwell' },
    { op: 'timer.start', timer_id: 'dwell' },
  ]
  return c
}
test('standalone clock can use one registered step, scoped default and explicit duration win in order', async (t) => {
  const s = setup(t),
    pref = { scope: '装订', key: '定型时长', value: '38秒' }
  await s.seed({ preferences: [pref] })
  s.builder.push(
    create(countdown(38)),
    create(countdown(38)),
    json({ kind: 'create', message: '完成', config: countdown(61) }),
  )
  const first = await s.simCreate({ text: '新建一个装订定型助手，支持暂停并在结束提醒' })
  assert.equal(first.kind, 'created')
  assert.deepEqual(s.calls[0].input.preference_candidates, [pref])
  assert.equal(first.version.config.layout.preset, 'step_card')
  const time = { value: now }
  const rt = createRuntime(first.version, () => time.value)
  assert.equal(rt.dispatch('primary').state.timers.dwell.deadline_ms, now + 38000)
  time.value += 134
  assert.equal(rt.dispatch('primary').state.timers.dwell.status, 'Paused')
  time.value += 500
  assert.equal(rt.dispatch('primary').state.timers.dwell.deadline_ms, now + 38500)
  time.value += 37866
  assert.equal(rt.dispatch().state.timers.dwell.status, 'Finished')
  s.calls.separate = true
  s.calls.verdicts = [{ consistent: false, reason: '时长应为61秒' }]
  const second = await s.simCreate({ text: '另建一个装订定型助手，定型固定61秒' })
  assert.equal(second.kind, 'created')
  assert.equal(second.version.config.state.sequence.initial[0].duration, 61)
  assert.ok(second.trace.events.some((e) => e.step === 'decision' && !e.ok))
  assert.equal((await s.sim('preferences'))[0].value, pref.value)
  assert.equal(s.personal.length, 0)
})
test('today as scope of a cumulative metric enters Builder, one-off edit still cannot mutate a permanent app', async (t) => {
  const s = setup(t),
    wrong = cumulative()
  wrong.params.limit = 24
  wrong.state.pieces.max = { param: 'limit' }
  wrong.actions.switch_clock.steps.at(-1).when = { key: 'pieces', op: 'lt', value: { param: 'limit' } }
  s.builder.push(create(wrong), json({ kind: 'create', message: '完成', config: cumulative() }))
  s.calls.verdicts = [{ consistent: false, reason: '不应增加上限' }]
  const r = await s.simCreate({ text: '新建一个装订定型应用，累计今天处理件数，同时启动38秒倒计时。' })
  assert.equal(r.kind, 'created', JSON.stringify(r.trace))
  assert.equal(s.calls[0].name, 'offline-builder')
  assert.ok(r.trace.events.some((e) => e.step === 'decision' && !e.ok))
  const rt = createRuntime(r.version, () => now)
  for (let i = 0; i < 41; i++) rt.dispatch('primary')
  assert.equal(rt.snapshot().state.values.pieces, 41)
  assert.equal(rt.snapshot().state.timers.dwell.status, 'Running')
  s.personal.push(json({ kind: 'build', operation: 'modify', target: 'A1', scope: 'once' }))
  assert.equal((await s.sim('chat', { text: '今天改成20秒', app_id: r.version.app_id })).kind, 'clarify')
  assert.equal((await s.sim('apps/' + r.version.app_id)).revision, 1)
  assert.deepEqual(
    s.calls.map((c) => c.name),
    ['offline-builder', 'offline-builder', 'offline-personal'],
  )
})
test('ambiguous invalid timer stays rejected, declared key advice and repeat feedback visible within two repairs', async (t) => {
  const s = setup(t),
    bad = cumulative()
  bad.timers.dwell.duration_source.key = 'missing'
  bad.state.pieces.max = { param: 'quota' }
  const again = json({ kind: 'create', message: '完成', config: bad })
  s.builder.push(create({ ...bad, name: '计时草案' }), again, again)
  const r = await s.simCreate({ text: '新建一个双指标应用，计数并倒计时' })
  assert.equal(r.kind, 'error')
  assert.equal(s.calls.length, 3)
  assert.equal(r.trace.events.filter((x) => x.step === 'repair').length, 2)
  const feedback = JSON.stringify(s.calls.at(-1).messages.slice(3))
  assert.match(feedback, /找不到 missing/)
  assert.match(feedback, /找不到 quota/)
  assert.match(feedback, /同一错误/)
  assert.match(feedback, /params.*seconds/)
  assert.deepEqual(await s.sim('apps'), [])
})
test('original creation and current bindings in app context, same name cannot excuse lost timer identity', async (t) => {
  const s = setup(t)
  s.builder.push(create(cumulative()))
  const v = (await s.simCreate({ text: '新建一个装订定型助手，给封面压胶计件并计时' })).version
  s.personal.push(
    answer({
      need: '装订定型',
      brief: '在装订定型时补充提醒',
      action: 'modify',
      target: 'A1',
      capabilities: ['timer', 'count', 'alert'],
    }),
  )
  await s.sim('chat', { text: '装订定型时得同时盯着时钟和计数，经常忘记看，怎么办？' })
  const c = (await s.check()).suggestion
  assert.match(s.calls.at(-1).input.apps[0].origin, /封面压胶/)
  const other = JSON.parse(JSON.stringify(v.config).replaceAll('dwell', 'other'))
  s.builder.push(
    call('read_app', { app_id: v.app_id }),
    ...Array.from({ length: 3 }, () => json({ kind: 'modify', message: '完成', config: other })),
  )
  await s.act(c, 'try', 422)
  assert.equal((await s.sim('discovery')).last_decision.reason, 'validation_failed')
  assert.deepEqual(await s.sim('apps/' + v.app_id), v)
})
test('a rotated pair cannot bypass rejection on the first half of the next pair', async (t) => {
  const s = setup(t),
    a = start('场次'),
    b = timer('场次')
  await s.seed({
    preset: 'quick',
    events: events(a, b, a, b),
    feedback: [{ action: 'reject', at_ms: now, sequence: ['counter.start', 'timer.start'], scope: '场次' }],
  })
  assert.equal((await s.check()).reason, 'cooldown')
  await s.sim('chat', { text: '操作', tool: a })
  assert.equal((await s.check()).reason, 'combination_pending')
  await s.sim('chat', { text: '操作', tool: b })
  assert.equal((await s.check()).reason, 'cooldown')
  assert.equal(s.calls.length, 0)
})
test('one turn can resume Builder without overwriting the personal decision model event', async (t) => {
  const s = setup(t)
  s.builder.push(json({ kind: 'clarify', message: '希望核对什么？' }), create(travel.config))
  s.personal.push(json({ kind: 'resume_builder' }))
  const first = await s.simCreate({ text: '新建一个出行助手' })
  assert.equal(first.pending_task.intent, 'create')
  const second = await s.sim('chat', { text: '逐个核对我带的物品' })
  assert.equal(second.kind, 'created')
  assert.deepEqual(
    second.trace.events.filter((e) => e.step === 'model').map((e) => e.model),
    ['offline-personal', 'offline-builder', 'offline-personal'],
  )
  assert.equal(s.calls.length, 3)
})

test('offline behavior handoff distinguishes a live total from stored history and preserves explicit adjustments', async (t) => {
  const s = setup(t),
    a = start('装订定型'),
    b = timer('装订定型')
  await s.seed({ preset: 'quick', events: events(a, b, a, b) })
  const suggestion = { need: '装订定型', brief: '记录装订件数并开始倒计时', capabilities: ['count', 'timer'] }
  s.personal.push(
    suggest({ ...suggestion, capabilities: ['count', 'timer', 'storage'] }),
    suggest(suggestion),
  )
  assert.equal((await s.check()).reason, 'unsupported_capability')
  const card = (await s.check(true)).suggestion
  const config = cumulative()
  config.params.seconds = 52
  s.builder.push(create(config))
  const trial = (await s.act(card, 'try')).suggestion
  assert.equal(trial.preview.trace.repairs, 0)
  assert.ok(!profile(trial.preview.candidate).includes('storage'))
  assert.deepEqual(await s.sim('apps'), [])
  const logged = structuredClone(config)
  logged.actions.switch_clock.steps.push({ op: 'log.append', event: 'piece', payload_keys: ['pieces'] })
  s.builder.push(create(config), json({ kind: 'create', message: '逐次留存', config: logged }))
  s.calls.audit = { record_each: true }
  const changed = await s.sim('proactive/feedback', {
    action: 'adjust',
    id: trial.id,
    revision: trial.revision,
    text: '请保留每次操作的历史记录',
  })
  assert.ok(changed.trace.events.some((e) => e.issues?.some((i) => i.code === 'missing_record')))
  assert.equal(
    createRuntime(changed.suggestion.preview.candidate, () => now).dispatch('primary').records.length,
    1,
  )
  await s.act(changed.suggestion, 'accept')
  assert.equal((await s.sim('apps')).length, 1)
  assert.deepEqual(await s.run('apps'), [])
})
test('ordered material does not establish a timer or automatic advance, normal discussions remain usable', async (t) => {
  const s = setup(t)
  const text = '我按顺序查看布线说明，手套太厚不方便操作手机。'
  const decide = (message, capabilities, brief) =>
    json({
      kind: 'answer',
      message,
      opportunity: { goal: 'S1', difficulty: 'S2', plan: { ...plan, need: '布线说明', brief, capabilities } },
    })
  for (const response of [
    decide('可以使用分段定时。', ['steps'], '每页停留一段时间'),
    decide('应用会自动翻页。', ['text'], '依次查看'),
    decide('眼镜会倒计时。', ['text'], '手动阅读'),
  ]) {
    s.personal.push(json({ ...JSON.parse(response.content), effect: 'claimed' }))
    assert.equal((await s.sim('chat', { text })).kind, 'clarify')
    assert.equal((await s.sim('apps')).length, 0)
  }
  for (const message of [
    '可以。',
    '如果网页自动翻页，可以关闭这个选项。',
    '例如用定时器安排练习。',
    '眼镜不能自动翻页，需要按键。',
  ]) {
    s.personal.push(json({ kind: 'answer', message }))
    assert.equal((await s.sim('chat', { text: '说说不同阅读方式。' })).message, message)
  }
  s.personal.push(decide('可以把说明分段。', ['text'], '自动翻页'))
  s.calls.offer = { status: 'unsupported' }
  assert.equal((await s.sim('chat', { text })).message, '可以把说明分段。')
  s.calls.offer = {}
  assert.equal((await s.check()).status, 'quiet')
  s.personal.push(decide('可以逐页查看。', ['text'], '按键逐页阅读'))
  await s.sim('chat', { text })
  assert.equal((await s.check()).status, 'offered')
})

test('incomplete prose and ungrounded timer proposals fail independently of a usable direct answer', async (t) => {
  const s = setup(t)
  s.personal.push(json({ kind: 'answer', message: '可以先把不同材料摊开，', effect: 'claimed' }))
  assert.equal((await s.sim('chat', { text: '如何清点材料？' })).kind, 'clarify')
  s.personal.push(answer({ brief: '启动倒计时', capabilities: ['timer'] }))
  const r = await s.sim('chat', { text: '我想按顺序阅读标注，手上拿了东西很难翻页。' })
  assert.equal(r.message, '先练习分段。')
  assert.equal(r.trace.events.at(-1).reason, 'invalid_evidence')
  assert.equal((await s.check()).status, 'quiet')
})

test('independent conversation survives a rejected proposal without granting any action', async (t) => {
  const s = setup(t)
  const text = '我要分批晾晒标本，反复看表很麻烦。'
  for (const [message, opportunity] of [
    [
      '你希望每批定时多久？',
      { goal: 'S1', difficulty: 'S2', plan: { ...plan, capabilities: ['steps'], brief: '每批定时展示' } },
    ],
    ['可以先分批处理。每批大约需要几分钟？', { goal: 'S1' }],
    ['有多少种标本？', { goal: 'S1', difficulty: 'S1', plan }],
  ]) {
    s.personal.push(json({ kind: 'answer', message, opportunity }))
    const turn = await s.sim('chat', { text })
    assert.equal(turn.kind, 'answer')
    assert.equal(turn.message, message)
    assert.equal((await s.check()).status, 'quiet')
  }
  for (const message of ['已经启动倒计时。', '眼镜会自动感应物体。', '应用可以自动翻页。']) {
    s.personal.push(json({ kind: 'answer', message, effect: 'claimed', opportunity: { invalid: true } }))
    assert.equal((await s.sim('chat', { text })).kind, 'clarify')
  }
  const misleading = '眼镜会自动跟随你的动作。你要试试吗？'
  s.personal.push(json({ kind: 'clarify', message: misleading, effect: 'claimed' }))
  assert.notEqual((await s.sim('chat', { text })).message, misleading)
  for (const path of ['apps', 'tools', 'preferences']) assert.deepEqual(await s.sim(path), [])
})

test('key-only preferences are bounded hints, not defaults, and negation excludes a scope', async (t) => {
  const s = setup(t)
  const a = { scope: '暗房', key: '曝光时长', value: '9秒' },
    b = { ...a, scope: '拍摄', value: '3秒' }
  const other = { scope: '账目', key: '项目编号', value: '内部编号' }
  await s.seed({ preferences: [a, b, other] })
  const scopes = [[a.scope], [a.scope, b.scope], [b.scope], [], []]
  const inspect = async (text) => {
    s.calls.scopes = scopes.shift()
    s.personal.push(json({ kind: 'clarify', message: '具体用在哪种场合？' }))
    const x = await s.sim('chat', { text })
    assert.equal(x.kind, 'clarify')
    const context = s.calls.at(-1).input
    assert.doesNotMatch(JSON.stringify(context), /内部编号/)
    return context
  }
  assert.deepEqual((await inspect('我不太熟悉暗房，曝光时长怎么选？')).preference_candidates, [a])
  const amb = await inspect('印相时曝光时长怎么安排？')
  assert.deepEqual(amb.preferences, [])
  assert.deepEqual(amb.preference_candidates.map((p) => p.value).sort(), ['3秒', '9秒'])
  const scoped = await inspect('不是暗房，是拍摄，曝光时长呢？')
  assert.deepEqual(scoped.preference_candidates, [b])
  assert.deepEqual(scoped.preferences, [])
  const unrelated = await inspect('怎样整理行李？')
  assert.deepEqual(unrelated.preferences, [])
  assert.equal(unrelated.preference_candidates, undefined)
  const ignored = await inspect('暗房曝光时长怎么定？这次忽略我的偏好。')
  assert.deepEqual(ignored.preferences, [])
  assert.equal(ignored.preference_candidates, undefined)
  assert.equal((await s.sim('preferences')).length, 3)
  assert.deepEqual(await s.sim('tools'), [])
})

test('Builder receives candidate scope without prescribing a default; explicit time wins and memory stays intact', async (t) => {
  const s = setup(t),
    p = { scope: '装订', key: '定型时长', value: '38秒' }
  await s.seed({ preferences: [p] })
  s.builder.push(create(countdown(38)), json({ kind: 'create', message: '好', config: countdown(64) }))
  s.calls.verdicts = [{ consistent: false, reason: '明确指定64秒' }]

  const r = await s.sim('chat', { intent: 'create', text: '新建压胶计时器，定型时长64秒，到时提醒' })
  assert.deepEqual(s.calls[0].input.preference_candidates, [p])
  assert.deepEqual(s.calls[0].input.preferences, [])
  assert.equal(s.calls[0].input.request.includes('64'), true)
  assert.equal(r.trace.repairs, 1)
  assert.equal(r.version.config.state.sequence.initial[0].duration, 64)
  assert.equal((await s.sim('preferences'))[0].value, p.value)
})
test('trial passes source, validated minimum capability and user adjustment separately', async (t) => {
  const s = setup(t),
    text = '我需要按顺序阅读检修事项，拿着扳手不方便看纸。'
  const adjustment = '每一页只放一个检查要点'
  s.personal.push(answer({ need: '检修事项', brief: '逐页展示事项' }))
  await s.sim('chat', { text })
  const card = (await s.check()).suggestion
  s.calls.adjustmentConflict = 'unsupported'
  await s.sim(
    'proactive/feedback',
    { id: card.id, revision: card.revision, action: 'adjust', text: '还要自动感应工具' },
    422,
  )
  assert.equal(s.calls.length, 1)
  const cfg = structuredClone(speech.config)
  cfg.name = '检修事项'
  cfg.state.cards.initial.forEach((x, i) => (x.text = ['确认断电', '核对铭牌', '清点工具'][i]))
  s.builder.push(create(cfg))
  const res = await s.sim('proactive/feedback', {
    id: card.id,
    revision: card.revision,
    action: 'adjust',
    text: adjustment,
  })
  const { requirements, original } = s.calls[1].input
  assert.equal(original, text)
  assert.equal(requirements.adjustment, adjustment)
  assert.deepEqual(
    requirements.capabilities.map((c) => c.id),
    ['text'],
  )
  assert.match(requirements.capabilities[0].meaning, /手动|按键/)
  assert.match(s.calls[1].messages[0].content, /不能据此拒绝/)
  const rt = createRuntime(res.suggestion.preview.candidate, () => 0)
  assert.equal(rt.dispatch('primary').view.slots.content.title, '核对铭牌')
  assert.deepEqual(await s.sim('apps'), [])
})

test('preference limit never promotes a truncated competitor to an apparent match', async (t) => {
  const s = setup(t)
  const globals = Array.from({ length: 5 }, (_, i) => ({ scope: '*', key: '格式' + i, value: '紧凑' }))
  const hints = ['外业', '室内'].map((scope) => ({ scope, key: '抽样间隔', value: '12秒' }))
  for (const n of [4, 5]) {
    await s.seed({ preferences: [...globals.slice(0, n), ...hints] })
    s.personal.push(json({ kind: 'clarify', message: '用于什么环境？' }))
    await s.sim('chat', { text: '抽样间隔如何选？' })
    const input = s.calls.at(-1).input
    assert.equal(input.preferences.length, n)
    assert.equal(input.preference_candidates?.length ?? 0, n === 4 ? 2 : 0)
  }
})

test('Builder retains public tool output privately and normalizes only local symbols before simulation', async (t) => {
  const s = setup(t)
  const c = structuredClone(travel.config)
  c.name = 'QC 核对'
  c.state = { Parts: c.state.bag }
  c.state.Parts.initial[0] = { id: 'FuseA', text: 'FuseA', checked: false }
  c.components.items.key = 'PARTS'
  c.components.progress.key = 'parts'
  for (const a of Object.values(c.actions)) a.steps[0].key = 'Parts'
  c.actions.MarkIt = c.actions.mark
  delete c.actions.mark
  c.actions.MarkIt.label = 'MarkIt'
  c.input_bindings.primary = 'MarkIt'
  const msg = create(c),
    before = structuredClone(msg)
  s.builder.push(msg)
  const r = await s.run('chat', { intent: 'create', text: '创建一个零件核对清单，可逐条勾选' })
  assert.equal(r.kind, 'created', JSON.stringify(r.trace))
  assert.equal(s.calls.length, 1)
  assert.equal(r.trace.repairs, 0)
  assert.deepEqual(msg, before)
  const audit = s.store.db.prepare('select * from builder_audit where trace_id=?').get(r.trace.id)
  assert.deepEqual(JSON.parse(audit.output), before)
  assert.equal(JSON.parse(audit.changes).applied, true)
  assert(!JSON.stringify(r.trace).includes('tool_calls'))
  assert(r.trace.events.some((e) => e.detail.includes('MarkIt → markit')))
  assert(r.trace.events.some((e) => e.step === 'validate_and_simulate_app' && e.ok))
  const v = r.version
  assert.equal(v.config.actions.markit.label, 'MarkIt')
  assert.equal(v.config.state.parts.initial[0].text, 'FuseA')
  assert.equal(v.config.name, c.name)
  const rt = createRuntime(v, () => 0)
  assert(rt.dispatch('primary').state.checked.parts.includes('fusea'))
  assert(!rt.dispatch('primary').state.checked.parts.includes('fusea'))
})

test('case folding joins event, condition, parameter, counter, timer and log references without touching text', () => {
  const c = structuredClone(fitness.config)
  c.name = '工件抽检'
  c.params = { Limit: 3, WaitSec: 17 }
  c.state = { Samples: { ...c.state.sets, max: { param: 'LIMIT' } } }
  c.timers = { Cool: { duration_source: { type: 'param', key: 'waitSec' } } }
  c.components.progress.key = 'samples'
  c.components.rest_timer.timer_id = 'COOL'
  const a = c.actions.complete_set
  a.label = '抽检'
  a.when = { key: 'Samples', op: 'lt', value: { param: 'Limit' } }
  a.steps = [
    { op: 'state.increment', key: 'Samples', value: 1 },
    { op: 'log.append', event: 'inspection', payload_keys: ['SAMPLES'] },
    { op: 'timer.reset', timer_id: 'Cool' },
    { op: 'timer.start', timer_id: 'Cool', when: a.when },
    {
      op: 'alert.show',
      message: 'QC {value}件',
      param: 'Limit',
      when: { key: 'samples', op: 'eq', value: { param: 'Limit' } },
    },
  ]
  c.actions = { Sample: a, Ready: { steps: [{ op: 'alert.show', message: 'Cool OK' }] } }
  c.events = { 'timer.Cool.finished': 'READY' }
  c.input_bindings.primary = 'Sample'
  const v = prepareVersion({ ...fitness, config: normalizeIdentifiers(c, false).config }, supported)
  assert(v.ok, JSON.stringify(v.issues))
  let ms = 0
  const rt = createRuntime(v.value, () => ms)
  const first = rt.dispatch('primary')
  assert.deepEqual(first.records[0].payload, { samples: 1 })
  assert.equal(first.records[0].event, 'inspection')
  assert.equal(first.state.timers.cool.deadline_ms, 17000)
  ms = 17001
  assert.equal(rt.dispatch().state.alert.message, 'Cool OK')
  rt.dispatch('primary')
  assert.equal(rt.dispatch('primary').state.alert.message, 'QC 3件')
  assert.equal(rt.dispatch('primary').records.length, 0)
})

test('step IDs, current_step and navigation are linked only on creation; persisted identity errors require repair', () => {
  const c = structuredClone(coffee.config)
  c.name = '校准流程'
  c.state = { Phases: c.state.steps }
  c.state.Phases.initial.forEach((v, i) => {
    v.id = 'Slot' + i
    v.title = '校准 ' + i
  })
  c.timers.stage.duration_source.steps_key = 'Phases'
  c.components.current.steps_key = 'Phases'
  c.actions.advance.steps[0].steps_key = 'PHASES'
  c.actions.return_step.steps[0].steps_key = 'Phases'
  assert.equal(normalizeIdentifiers(c, true), undefined)
  const normalized = normalizeIdentifiers(c, false).config
  assert.equal(normalizeIdentifiers(normalized, false), undefined)
  const v = prepareVersion({ ...coffee, config: normalized }, supported)
  assert(v.ok)
  assert.equal(createRuntime(v.value, () => 0).dispatch('next').state.timers.stage.deadline_ms, 45000)
})

test('ambiguous namespaces, event collisions, dangling references and capability violations fail closed', async (t) => {
  const s = setup(t)
  for (const change of [
    (c) => {
      c.actions.Forward = c.actions.forward
    },
    (c) => {
      c.state.cards.initial[1].id = 'Opening'
    },
    (c) => {
      c.input_bindings.primary = 'Misspelled'
    },
    (c) => {
      c.required_capabilities.push('Camera')
    },
    (c) => {
      c.required_capabilities.push('camera')
    },
    (c) => {
      c.components.script.key = 'NotDefined'
    },
    (c) => {
      c.actions['wrong-name'] = c.actions.forward
    },
  ]) {
    const c = structuredClone(speech.config)
    c.input_bindings.previous = 'Rewind'
    change(c)
    const n = normalizeIdentifiers(c, false)
    assert(!prepareVersion({ ...speech, config: n.config }, supported).ok)
  }
  const timed = structuredClone(coffee.config)
  timed.events['timer.Stage.finished'] = 'stage_done'
  const res = normalizeIdentifiers(timed, false)
  assert(res.ambiguous)
  assert.equal(res.config, timed)
  const c = structuredClone(travel.config)
  c.actions.Mark = c.actions.forward
  s.builder.push(
    create(c),
    json({ kind: 'create', message: '好', config: c }),
    json({ kind: 'create', message: '好', config: c }),
  )
  const rejected = await s.sim('chat', { intent: 'create', text: '创建一份器材清单' })
  assert.equal(rejected.kind, 'error')
  assert.equal(rejected.trace.repairs, 1)
  assert(rejected.trace.events.some((e) => e.detail.includes('停止重复修复')))
  assert(rejected.trace.events.some((e) => !e.ok && e.detail.includes('大小写冲突')))
  assert.deepEqual(await s.sim('apps'), [])
})

test('plain JSON follows the same checks; unclear material and unsupported capabilities still stop', async (t) => {
  const s = setup(t)
  const c = structuredClone(speech.config)
  c.name = '取件提示'
  c.state.cards.initial.forEach((x, i) => (x.text = ['取号', '核验', '签字'][i]))
  c.input_bindings.primary = 'FORWARD'
  s.builder.push(json({ kind: 'create', message: '预览', config: c }))
  const r = await s.sim('chat', { intent: 'create', text: '做个能翻看的取件提示，依次是取号、核验、签字' })
  assert.equal(r.kind, 'created', JSON.stringify(r.trace))
  assert.match(s.calls[0].messages[0].content, /直接用已有信息生成最小可预览版本/)
  assert.equal(createRuntime(r.version, () => 0).dispatch('primary').view.slots.content.title, '核验')
  for (const [kind, text, message] of [
    ['clarify', '新建一个逐字显示原文的阅读应用', '请提供必须逐字展示的原文。'],
    ['unsupported', '新建一个自动识别路边植物的应用', '不支持自动识别。'],
  ]) {
    s.builder.push(json({ kind, message }))
    assert.equal((await s.sim('chat', { intent: 'create', text })).kind, kind)
  }
  assert.equal((await s.sim('apps')).length, 1)
})

test('repair carries the same create task for failed tool, JSON and malformed replies', async (t) => {
  for (const origin of ['tool', 'json', 'malformed']) {
    const s = setup(t),
      text = '新建零件盘点清单',
      bad = structuredClone(travel.config)
    bad.input_bindings.next = 'mark'
    const badReply =
      origin === 'tool'
        ? create(bad)
        : origin === 'json'
          ? json({ kind: 'create', message: '草案', config: bad })
          : { role: 'assistant', content: '{' }
    s.builder.push(badReply, json({ kind: 'create', message: '已校正', config: travel.config }))
    const r = await s.run('chat', { text, intent: 'create' })
    assert.equal(r.kind, 'created', JSON.stringify(r.trace))
    const next = JSON.parse(s.calls[1].messages.at(-1).content)
    assert.equal(next.phase, 'repair')
    assert.equal(next.operation, 'create')
    assert.equal(next.request, text)
    assert.equal(next.app_id, r.version.app_id)
    assert.equal(next.base_revision, null)
    assert.equal(next.preview_only, false)
    if (origin !== 'malformed')
      assert(
        next.issues.some(
          (i) => i.layer === 'simulation' && i.code === 'interaction' && i.message.includes('content.next'),
        ),
      )
    const rt = createRuntime(r.version, () => 0)
    assert.equal(rt.dispatch('next').state.values.bag, 1)
    assert.equal(rt.dispatch('primary').state.checked.bag.length, 1)
    assert.equal(rt.dispatch('previous').state.values.bag, 0)
  }
})
test('only isolated same-draft alias removal survives a conflicting repair envelope', async (t) => {
  for (const mode of ['preview', 'body', 'rebind', 'foreign', 'extra', 'first', 'target', 'ordinary']) {
    const s = setup(t)
    const c = structuredClone(gallery.config)
    c.name = '零件盘点'
    delete c.actions.group
    c.input_bindings.next = c.input_bindings.primary
    const text = '我要连续盘点零件数量，戴手套很难在手机上记数。'
    s.personal.push(answer({ need: '零件盘点', brief: '逐个计数', capabilities: ['count'] }))
    if (mode !== 'first')
      s.builder.push(({ input }) => {
        c.app_id = input.new_id
        return create(c)
      })
    s.builder.push(({ input }) => {
      const config = structuredClone(c)
      config.app_id = mode === 'foreign' ? 'other' : input.new_id
      delete config.input_bindings.next
      if (mode === 'body') config.name = '另一项任务'
      if (mode === 'rebind') Object.assign(config.input_bindings, { primary: 'leave', previous: 'enter' })
      return json({
        kind: 'modify',
        message: '修正',
        config,
        ...(mode === 'target' ? { app_id: 'other' } : {}),
        ...(mode === 'extra' ? { target: 'other' } : {}),
      })
    })
    if (mode === 'ordinary') {
      const r = await s.run('chat', { text, intent: 'create' })
      assert.equal(r.kind, 'clarify')
      assert.deepEqual(s.store.list(), [])
      continue
    }
    await s.sim('chat', { text })
    const c1 = (await s.check()).suggestion
    const r = await s.act(c1, 'try', mode === 'preview' ? 200 : 422)
    assert.deepEqual(await s.sim('apps'), [])
    if (mode === 'preview') {
      const fix = JSON.parse(s.calls.at(-1).messages.at(-1).content)
      assert.equal(fix.original, text)
      assert(fix.preview_only)
      assert.deepEqual(
        fix.requirements.capabilities.map((x) => x.id),
        ['count'],
      )
      const preview = r.suggestion.preview
      assert(preview.trace.events.some((e) => e.detail.includes('同一新建草稿')))
      const rt = createRuntime(preview.candidate, () => 0)
      assert.equal(rt.dispatch('primary').state.values.visitors, 1)
      assert.equal(rt.dispatch('previous').state.values.visitors, 0)
    }
  }
})
test('modification repair pins its revision, rejects cross-target and stale responses, retains confirmation', async (t) => {
  for (const mode of ['ok', 'switch', 'foreign', 'tool-foreign', 'stale']) {
    const s = setup(t)
    for (const v of [coffee, travel]) s.store.save(v, trace())
    const app_id = coffee.app_id,
      text = '修改应用名称为制作流程'
    const config = { ...coffee.config, name: '制作流程' }
    const invalid = { ...config, input_bindings: { ...config.input_bindings, previous: 'advance' } }
    s.builder.push(
      call('read_app', { app_id }),
      json({ kind: 'modify', message: '方案', config: invalid }),
      () => {
        if (mode === 'stale') s.store.save({ ...coffee, revision: 2 }, trace())
        return json({
          kind: mode === 'switch' ? 'create' : 'modify',
          message: '更正',
          config: mode === 'foreign' ? travel.config : config,
        })
      },
    )
    if (mode === 'tool-foreign') s.builder.splice(1, 2, create(travel.config))
    const r = await s.run('chat', { text, app_id, intent: 'modify' })
    assert.equal(s.store.read(app_id).revision, mode === 'stale' ? 2 : 1)
    assert.deepEqual(s.store.read(travel.app_id), travel)
    assert.equal(s.store.list().length, 2)
    const next = JSON.parse(s.calls.at(-1).messages.at(-1).content)
    assert.equal(next.app_id, app_id)
    assert.equal(next.base_revision, 1)
    assert.equal(next.operation, 'modify')
    if (mode !== 'tool-foreign') assert.equal(next.phase, 'repair')
    if (mode === 'ok') {
      assert.equal(r.kind, 'confirm')
      assert.equal(r.proposal.review.candidate.config.name, config.name)
      assert.equal(s.store.read(app_id).config.name, coffee.config.name)
    } else assert(['error', 'clarify'].includes(r.kind))
  }
})
test('evidence remains necessary for untimed steps and does not erase time requirements', async (t) => {
  for (const [brief, text, offered, readable = false] of [
    ['依次显示装箱顺序', '我要逐条查看装箱顺序，搬箱子时不方便拿纸。', true, true],
    ['依次显示装箱顺序', '我要按时完成装箱，搬箱子时不方便拿纸。', false],
    ['依次显示装箱顺序', '我要逐条查看装箱顺序，每步定时提醒很难手动做。', false],
    ['改善操作体验', '我要查看搬运顺序，手上有东西不方便。', false],
  ]) {
    const s = setup(t)
    s.calls.offer = { static_reading: readable }
    s.personal.push(answer({ need: '装箱顺序', capabilities: ['steps'], brief }))
    const r = await s.sim('chat', { text })
    assert.equal((await s.check()).status, offered ? 'offered' : 'quiet')
    if (offered) assert(r.trace.events.some((e) => e.detail.includes('steps → text')))
    else assert.equal(r.trace.events.at(-1).reason, 'invalid_evidence')
  }
})

const pages = (...texts) => {
  const c = structuredClone(speech.config)
  c.name = '班前提示'
  c.state.cards.initial = texts.map((text, i) => ({ id: 'p' + i, text }))
  return c
}
test('missing source cannot create from a tool or plain JSON, a supplied transcript resumes the same task', async (t) => {
  for (const kind of ['tool', 'json']) {
    const s = setup(t)
    const input = '新建名为“班前提示”的翻页应用，严格逐字展示我写的两段交接词。'
    const invented = pages('欢迎光临。', '请稍候。')
    s.builder.push(
      kind === 'tool' ? create(invented) : json({ kind: 'create', message: '好', config: invented }),
    )
    s.calls.audit = { missing: true }
    const first = await s.run('chat', { text: input, intent: 'create' })
    assert.equal(first.kind, 'clarify')
    assert.equal(first.pending_task.request, input)
    assert.equal(s.store.list().length, 0)
    assert.deepEqual(s.store.pending(), [])
    const lines = ['核验序号。', '按铃后交接！']
    s.personal.push(json({ kind: 'resume_builder', items: lines }))
    {
      assert.equal(s.builder.length, 1)
      s.builder.shift()
    }
    s.builder.push(create(pages(...lines)))
    const done = await s.run('chat', { text: '正文如下，每行一页：' + lines.join('\n') })
    assert.equal(done.kind, 'created', done.message)
    const rt = createRuntime(done.version, () => 0)
    assert.equal(rt.dispatch().view.slots.content.title, lines[0])
    assert.equal(rt.dispatch('primary').view.slots.content.title, lines[1])
    assert.equal(rt.dispatch('previous').view.slots.content.title, lines[0])
    assert.equal(s.store.list().length, 1)
  }
})
test('actual page sequence and punctuation are checked on each repair; ordinary outlines and original writing are allowed', async (t) => {
  const s = setup(t)
  const input = '帮我新建一个逐字展示的告示应用，每句一页。原文：入口在东侧。请走楼梯！'
  const bad = pages('请走楼梯！', '入口在东侧。')
  const reply = (config) => json({ kind: 'create', message: '好', config })
  s.builder.push(
    create(bad),
    reply(pages('入口在东侧。', '请走楼梯。')),
    reply(pages('入口在东侧。', '请走楼梯！')),
  )
  s.calls.audit = { items: ['入口在东侧。', '请走楼梯！'] }

  const fixed = await s.create({ text: input })
  assert.equal(fixed.kind, 'created', fixed.message)
  assert.equal(fixed.trace.repairs, 2)
  assert.equal(
    fixed.trace.events.filter((e) => e.issues?.some((x) => x.code === 'material_mismatch')).length,
    2,
  )
  assert.equal(s.store.list().length, 1)
  for (const text of [
    '根据以下要点整理一个简短提示：雨后、路面湿、放慢脚步',
    '自由创作两句关于雨后的小提示',
  ]) {
    const other = setup(t)
    other.builder.push(create(pages('雨后路滑。', '请缓步。')))
    assert.equal((await other.run('chat', { text, intent: 'create' })).kind, 'created')
  }
})
test('active trial cannot take missing text from a plan, user material survives adjustment and acceptance', async (t) => {
  const s = setup(t)
  const text = '我想在台上逐字念我写的感谢词，手里拿着奖品没法看稿。'
  const lines = ['感谢相遇。', '后会有期。']
  s.calls.offer = { missing: true }
  s.personal.push(answer({ need: '台上读稿', brief: '逐页展示文字，原文：任意一句。随意一句。' }))
  await s.sim('chat', { text })
  const card = (await s.check()).suggestion
  s.builder.push(create(pages('任意一句。', '随意一句。')))
  const refused = await s.act(card, 'try', 422)
  assert.match(refused.message, /完整材料/)
  assert.deepEqual(await s.sim('apps'), [])
  const adjust = (v, text, status = 200) =>
    s.sim('proactive/feedback', { id: v.id, revision: v.revision, action: 'adjust', text }, status)
  {
    assert.equal(s.builder.length, 1)
    s.builder.shift()
  }
  s.builder.push(create(pages(...lines)))
  s.calls.audit = { items: lines }
  const result = (await adjust(card, '原文：' + lines.join('\n'))).suggestion
  assert.equal(result.status, 'preview')
  const wrong = json({ kind: 'create', message: '好', config: pages('感谢你们。', lines[1]) })
  s.builder.push(wrong, wrong, wrong)
  s.calls.audit = {}
  await adjust(result, '只调整名称', 422)
  assert.deepEqual(await s.sim('apps'), [])
  const saved = await s.act(result, 'accept')
  assert.equal(saved.status, 'saved')
  assert.equal(createRuntime(saved.version, () => 0).dispatch().view.slots.content.title, lines[0])
})
test('editing source requires new material and confirmation, supplied literals cannot be lost in repair', async (t) => {
  const s = setup(t)
  s.store.save(speech, trace())
  const { app_id } = speech
  const change = (text) => s.run('chat', { text, app_id, intent: 'modify' })
  const read = call('read_app', { app_id })
  s.builder.push(read)
  s.calls.audit = { missing: true }
  const pending = await change('按我写的新原稿逐字替换全部正文')
  assert.equal(pending.kind, 'clarify')
  assert.equal(pending.pending_task.target.revision, 1)
  assert.deepEqual(s.store.pending(), [])
  const lines = ['开门。', '关窗。', '上锁。']
  const config = pages(...lines)
  const amend = (config) => json({ kind: 'modify', message: '好', config })
  s.personal.push(json({ kind: 'resume_builder', items: lines }))
  {
    assert.equal(s.builder.length, 1)
    s.builder.shift()
  }
  s.builder.push(read, amend(speech.config), amend(config))
  const result = await s.run('chat', { app_id, text: '原文：' + lines.join('\n') })
  assert.equal(result.kind, 'confirm', result.message)
  assert.equal(result.trace.repairs, 1)
  assert.deepEqual(s.store.read(app_id), speech)
  const accepted = await s.run('confirm', { accept: true, proposal_id: result.proposal.id })
  assert.equal(accepted.kind, 'modified')
  assert.deepEqual(s.store.entries(app_id)[1].version, speech)
  assert.equal(accepted.version.revision, 2)
  assert.deepEqual(
    accepted.version.config.state.cards.initial.map((x) => x.text),
    lines,
  )
})
test('log obligation survives JSON repair, proposed edits, confirmation and actual runtime migration', async (t) => {
  const s = setup(t)
  const c = cumulative()
  c.name = '制陶压坯'
  const logged = structuredClone(c)
  logged.actions.switch_clock.steps.push({ op: 'log.append', event: 'accepted', payload_keys: ['pieces'] })
  s.builder.push(create(c), json({ kind: 'create', message: '好', config: logged }))
  s.calls.audit = { record_each: true }

  const created = await s.run('chat', {
    intent: 'create',
    text: '做个压坯助手，每做完一件就记一笔，显示件数并开启38秒定型。',
  })
  assert.equal(created.kind, 'created', created.message)
  assert.equal(created.trace.repairs, 1)
  assert.ok(created.trace.events.some((e) => e.issues?.some((i) => i.code === 'missing_record')))
  const { app_id } = created.version
  const rt = createRuntime(created.version, () => 0)
  const history = [1, 2, 3].flatMap(() => rt.dispatch('primary').records)
  const snapshot = rt.snapshot()
  assert.deepEqual(
    history.map((r) => r.payload.pieces),
    [1, 2, 3],
  )
  const amend = (config) =>
    json({ kind: 'modify', message: '好', config: { ...config, params: { seconds: 19 }, app_id } })
  const read = call('read_app', { app_id })
  s.builder.push(read, amend(c), amend(logged))
  const edit = await s.run('chat', { text: '以后每件定型19秒，其余别改', intent: 'modify', app_id })
  assert.equal(edit.kind, 'confirm')
  assert.equal(edit.trace.repairs, 1)
  assert.deepEqual(s.store.read(app_id), created.version)
  const done = await s.run('confirm', { accept: true, proposal_id: edit.proposal.id })
  assert.equal(done.kind, 'modified')
  assert.deepEqual(s.store.entries(app_id)[1].version, created.version)
  const restored = createRuntime(done.version, () => 3000, snapshot)
  assert.equal(restored.snapshot().state.timers.dwell.deadline_ms, 38000)
  const next = restored.dispatch('primary')
  assert.equal(next.state.timers.dwell.deadline_ms, 22000)
  assert.deepEqual(
    [...history, ...next.records].map((r) => [r.revision, r.payload.pieces]),
    [
      [1, 1],
      [1, 2],
      [1, 3],
      [2, 4],
    ],
  )
  assert.deepEqual(snapshot, rt.snapshot())
})
test('insufficient, quoted and multiline materials do not mistake a title for content or command text for actions', async (t) => {
  const s = setup(t)
  s.builder.push(create(pages('清晨。', '午后。')))
  s.calls.audit = { missing: true }
  const partial = await s.run('chat', {
    intent: 'create',
    text: '新建逐字显示两句话的应用，标题为“纸上”，原文：清晨。',
  })
  assert.equal(partial.kind, 'clarify')
  assert.deepEqual(s.store.list(), [])
  const lines = ['不要按铃。', '请记录今天的时间。']
  s.personal.push(json({ kind: 'resume_builder', items: lines }))
  {
    assert.equal(s.builder.length, 1)
    s.builder.shift()
  }
  s.builder.push(create(pages(...lines)))
  const result = await s.run('chat', { text: '原文：' + lines.join('\n') })
  assert.equal(result.kind, 'created', result.message)
  assert.equal(result.trace.repairs, 0)
  assert.deepEqual(s.store.tools(), [])
  assert.deepEqual(
    result.version.config.state.cards.initial.map((x) => x.text),
    lines,
  )
})

// Only the model messages are scripted. The same HTTP routes and SQLite
// transactions used by Studio must decide what gets executed or persisted.
const buildRequest = (fields = {}) => json({ kind: 'build', operation: 'create', ...fields })
test('Personal hands off the original request across a background clause; creation has no extra review', async (t) => {
  const s = setup(t)
  const text = '每周去排练都得检查器材，麻烦帮我做个可勾选的清单，调音器和线缆。'
  const c = structuredClone(travel.config)
  c.name = '器材准备'
  c.state.bag.initial = c.state.bag.initial.slice(0, 2)
  c.state.bag.initial.forEach((x, i) => (x.text = ['调音器', '线缆'][i]))
  s.personal.push(buildRequest())
  s.builder.push(create(c))
  const result = await s.run('chat', { text, intent: 'auto' })
  assert.equal(result.kind, 'created', result.message)
  assert.deepEqual(
    s.calls.map((x) => [x.name, x.tools]),
    [
      ['offline-personal', false],
      ['offline-builder', true],
    ],
  )
  assert.deepEqual(
    result.trace.events.filter((e) => e.step === 'model').map((e) => e.role),
    ['personal', 'builder', 'personal'],
  )
  assert.equal(s.calls[1].input.request, text)
  assert.equal(s.calls[1].input.intent, 'create')
  assert.equal(s.store.list().length, 1)
  const rt = createRuntime(s.store.read(result.version.app_id), () => 0)
  assert.equal(rt.dispatch('primary').state.checked.bag.length, 1)
  assert.equal(rt.dispatch('next').state.values.bag, 1)
  assert.equal(rt.dispatch('previous').state.values.bag, 0)
  assert.equal(rt.dispatch('primary').state.checked.bag.length, 0)
})

test('handoff edits only the snapshot target; migration follows item identity after explicit acceptance', async (t) => {
  const s = setup(t)
  s.store.save(speech, trace())
  s.store.save(travel, trace())
  const { app_id } = travel
  const rt = createRuntime(travel, () => 0)
  rt.dispatch('next')
  rt.dispatch('primary')
  const next = structuredClone(travel.config)
  const items = next.state.bag.initial
  items.unshift(items.splice(1, 1)[0])
  const text = '出发之前，把第二项挪到第一项，已有进度保留。'
  s.personal.push(buildRequest({ operation: 'modify', target: 'A1' }))
  s.builder.push(call('read_app', { app_id }), json({ kind: 'modify', message: '确认一下', config: next }))
  const review = await s.run('chat', { text, app_id })
  assert.equal(review.kind, 'confirm', review.message)
  assert.equal(s.calls[1].input.selected, app_id)
  assert.equal(s.calls[1].input.base_revision, 1)
  assert.deepEqual(s.store.read(app_id), travel)
  const { version } = await s.run('confirm', { proposal_id: review.proposal.id, accept: true })
  const moved = createRuntime(version, () => 0, rt.snapshot()).dispatch()
  assert.deepEqual(moved.state.checked.bag, [items[0].id])
  assert.equal(moved.state.values.bag, 0)
  assert.equal(s.store.entries(app_id).length, 2)
  assert.deepEqual(s.store.read(speech.app_id), speech)
})

test('a model cannot grant create or modify permission, invent a target, or bypass a version conflict', async (t) => {
  const s = setup(t)
  s.store.save(speech, trace())
  s.store.save(travel, trace())
  const edit = { operation: 'modify', target: 'A1' }
  for (const [text, fields] of [
    ['经常漏东西，有什么办法？', {}],
    ['如果帮我做个新应用，会有什么变化？', {}],
    ['同事说，帮我做个应用。', {}],
    ['写下：“帮我做个新应用”', {}],
    ['我想打开上次的应用', {}],
    ['现在帮我做个临时倒计时，十秒。', {}],
    ['下周，请帮我做个应用', { target: 'A1' }],
    ['周末，帮我做个应用', { revision: 1 }],
    ['周末，帮我做个应用', edit],
    ['出发之前，把第一项移到最后。', { ...edit, target: 'A2' }],
    ['出发之前，把第一项移到最后。', { ...edit, target: 'A88' }],
    ['出发之前，把第一项移到最后。', {}],
    ['只这次，把第三项移到末尾。', edit],
  ]) {
    s.personal.push(
      fields.target === 'A88' || fields.revision
        ? buildRequest(fields)
        : json({ kind: 'clarify', message: '请确认所需的操作。' }),
    )
    const result = await s.run('chat', { text, app_id: travel.app_id })
    assert.equal(result.kind, 'clarify', text)
    assert.equal(s.calls.at(-1).name, 'offline-personal')
  }
  s.personal.push(() => {
    s.store.save({ ...travel, revision: 2 }, trace())
    return buildRequest({ ...edit, scope: 'save', evidence: '出门前，把第二项移到末尾。' })
  })
  const conflict = await s.run('chat', { text: '出门前，把第二项移到末尾。', app_id: travel.app_id })
  assert.equal(conflict.kind, 'clarify')
  assert.ok(conflict.trace.events.some((e) => e.detail === 'stale_app'))
  assert.ok(s.calls.every((c) => c.name === 'offline-personal'))
  assert.equal(s.store.list().length, 2)
  assert.deepEqual(s.store.pending(), [])
  assert.deepEqual(s.store.tools(), [])
})

test('deferred work does not invoke Builder; a negative feature constraint or quoted content is not a veto', async (t) => {
  const s = setup(t)
  for (const text of [
    '创建一个通知应用，先别生成。',
    '帮我做个眼镜提示工具，等我给出定稿再制作。',
    '新建一个看板应用，暂不保存。',
  ]) {
    // Personal explicitly defers the action.
    s.personal.push(json({ kind: 'clarify', message: '请确认所需的操作。' }))
    const result = await s.run('chat', { text })
    assert.ok(['clarify', 'answer'].includes(result.kind))
  }
  assert.deepEqual(
    s.calls.map((c) => c.name),
    Array(3).fill('offline-personal'),
  )
  assert.equal(s.calls.filter((c) => c.name === 'offline-builder').length, 0)
  assert.deepEqual(s.store.list(), [])
  const lines = ['先不要生成。', '今天不拍照。']
  s.builder.push(create(pages(...lines)))
  const done = await s.create({ text: '新建翻页应用，不要提醒，逐字显示。原文：' + lines.join('\n') })
  assert.equal(done.kind, 'created', done.message)
  assert.equal(s.calls.length, 4)
  assert.equal(s.calls.filter((c) => c.name === 'offline-builder').length, 1)
})

test('personal missing-source handoff cannot supply its own text, and a later source binds every repair', async (t) => {
  const s = setup(t)
  const text = '画廊准备开门了，帮我做个应用放馆方给的两段说明。'
  s.personal.push(buildRequest({ material: 'missing' }))
  const waiting = await s.run('chat', { text })
  assert.equal(waiting.pending_task.request, text)
  assert.equal(s.calls.length, 1)
  assert.deepEqual(s.store.list(), [])
  const lines = ['北门集合。', '请勿使用闪光灯！']
  s.personal.push(json({ kind: 'resume_builder', items: lines }))
  s.builder.push(
    create(pages('东门集合。', lines[1])),
    json({ kind: 'create', message: '好', config: pages(...lines) }),
  )
  const r = await s.run('chat', { text: '正文：' + lines.join('\n') })
  assert.equal(r.kind, 'created', r.message)
  assert.ok(r.trace.events.some((e) => e.issues?.some((i) => i.code === 'material_mismatch')))
  assert.equal(s.calls[2].input.material.body, lines.join('\n'))
  assert.equal(createRuntime(r.version, () => 0).dispatch().view.slots.content.title, lines[0])
})

test('a semantic retention constraint requires actual increments to produce records', async (t) => {
  const s = setup(t)
  const c = structuredClone(fitness.config)
  c.name = '工件检测'
  const bad = structuredClone(c)
  bad.actions.complete_set.steps = bad.actions.complete_set.steps.filter((x) => x.op !== 'log.append')
  s.personal.push(buildRequest({ record_each: true }))
  s.builder.push(create(bad), json({ kind: 'create', message: '好', config: c }))
  const r = await s.run('chat', { text: '在车间里，帮我做个检测应用，每次按键的读数我月底都要逐条核对。' })
  assert.equal(r.kind, 'created', r.message)
  assert.ok(r.trace.events.some((e) => e.issues?.some((i) => i.code === 'missing_record')))
  const rt = createRuntime(r.version, () => 0)
  for (const count of [1, 2]) assert.equal(rt.dispatch('primary').records[0].payload.sets, count)
})

test('one unambiguous duration has the same meaning in Builder and validation regardless of spelling', async (t) => {
  for (const time of ['七十五秒', '一分十五秒', '75 秒']) {
    const s = setup(t)
    const wrong = structuredClone(fitness.config)
    const correct = structuredClone(wrong)
    correct.params.rest_seconds = 75
    s.builder.push(create(wrong), json({ kind: 'create', message: '好', config: correct }))
    s.calls.verdicts = [{ consistent: false, reason: '时长不符' }]
    const r = await s.create({ text: '请新建一个批次计数应用，每次等待' + time + '再继续。' })
    assert.equal(r.kind, 'created', JSON.stringify(r.trace))
    assert.equal(s.calls[0].input.request.includes(time), true)
    assert.ok(r.trace.events.some((e) => e.step === 'decision' && !e.ok))
    assert.equal(createRuntime(r.version, () => 0).dispatch('primary').view.slots.right.remaining_ms, 75000)
  }
})

test('explicit parameter changes accept Chinese integers without opening a wider edit or invoking Builder', async (t) => {
  const s = setup(t, 'edit')
  s.store.save(fitness, trace())
  const { app_id } = fitness
  const runtime = createRuntime(fitness, () => 0)
  runtime.dispatch('primary')
  s.personal.push(paramDecision('目标调整为七组，下轮休息三十三秒，其他不变', 7, 33))
  const changed = await s.run('chat', { text: '目标调整为七组，下轮休息三十三秒，其他不变', app_id })
  assert.equal(changed.kind, 'modified', changed.message)
  assert.equal(s.calls.length, 2)
  assert.deepEqual(changed.version.config.params, { target: 7, rest_seconds: 33 })
  const resumed = createRuntime(changed.version, () => 1000, runtime.snapshot())
  assert.equal(resumed.dispatch().view.slots.right.remaining_ms, 89000)
  assert.equal(resumed.dispatch('primary').view.slots.right.remaining_ms, 33000)
  assert.equal(s.store.entries(app_id).length, 2)
})

test('a personal source cannot be invented, and a trial adjustment cannot overrule a pause', async (t) => {
  for (const text of [
    '新建一个翻页工具，把我的工作稿放进去。',
    '请创建阅读卡片，原文：稍后提供。',
    '新建查看应用，照着我给的说明展示，一个字也不能变。',
  ]) {
    const s = setup(t)
    s.builder.push(create(pages('自己生成。', '没有来源。')))
    s.calls.audit = { missing: true }
    const r = await s.create({ text })
    assert.equal(r.kind, 'clarify', text)
    assert.equal(r.pending_task.request, text)
    assert.deepEqual(s.store.list(), [])
  }
  const s = setup(t)
  s.personal.push(answer())
  await s.sim('chat', { text: goal })
  const card = (await s.check()).suggestion
  s.calls.adjustmentConflict = 'denied'
  await s.sim(
    'proactive/feedback',
    { id: card.id, revision: card.revision, action: 'adjust', text: '先别生成，等我确定。' },
    422,
  )
  assert.equal(s.calls.length, 1)
  assert.deepEqual(await s.sim('apps'), [])
  assert.equal((await s.check()).suggestion.id, card.id)
})

test('a personal source or delayed delivery is not authorization to invent text on either route', async (t) => {
  for (const dependency of [
    '根据我的值班交接稿整理。',
    '用我的展板文案。',
    '校对稿我等下再给你。',
    '我晚点提供材料。',
    '正文：待会儿发给你。',
  ]) {
    for (const handoff of [false, true]) {
      const s = setup(t)
      const text = (handoff ? '下周要用，' : '') + '请创建一个阅读应用，' + dependency
      if (handoff)
        s.personal.push(buildRequest()) // omit the source hint deliberately
      else
        s.builder.push(json({ kind: 'create', message: '已完成', config: pages('并非原稿。', '随意填入。') }))
      s.calls.audit = { missing: true }
      const waiting = await s.run('chat', handoff ? { text } : { text, intent: 'create' })
      assert.equal(waiting.kind, 'clarify', text)
      assert.equal(waiting.pending_task.request, text)
      assert.deepEqual(
        s.calls.map((c) => c.name),
        handoff ? ['offline-personal'] : [],
      )
      assert.deepEqual(s.store.list(), [])
      assert.deepEqual(s.store.pending(), [])
      assert.equal(s.store.db.prepare('SELECT count(*) n FROM versions').get().n, 0)
    }
  }
})

test('an actual source resumes a delayed request on both routes and still binds visible pages', async (t) => {
  for (const handoff of [false, true]) {
    const s = setup(t)
    const request = (handoff ? '开馆之前，' : '') + '请创建一个阅读应用，底稿我回头发。'
    if (handoff) s.personal.push(buildRequest())
    else s.builder.push(create(pages('无依据。', '未授权。')))
    s.calls.audit = { missing: true }
    assert.equal(
      (await s.run('chat', handoff ? { text: request } : { text: request, intent: 'create' })).kind,
      'clarify',
    )
    const lines = ['沿北墙向前。', '在铜门前停下。']
    s.personal.push(json({ kind: 'resume_builder', items: lines }))
    if (!handoff) {
      assert.equal(s.builder.length, 1)
      s.builder.shift()
    }
    s.builder.push(
      create(pages('沿南墙向前。', lines[1])),
      json({ kind: 'create', message: '完成', config: pages(...lines) }),
    )
    const r = await s.run('chat', { text: '原文：' + lines.join('\n') })
    assert.equal(r.kind, 'created', r.message)
    assert.equal(r.trace.repairs, 1)
    assert.ok(r.trace.events.some((e) => e.issues?.some((i) => i.code === 'material_mismatch')))
    const rt = createRuntime(s.store.read(r.version.app_id), () => 0)
    assert.equal(rt.dispatch().view.slots.content.title, lines[0])
    assert.equal(rt.dispatch('primary').view.slots.content.title, lines[1])
    assert.equal(s.store.entries(r.version.app_id).length, 1)
  }
})

test('authored examples, supplied outlines, defaults and literal promises remain usable', async (t) => {
  for (const [text, config] of [
    ['请创建一个阅读应用，帮我写两句关于星空的短文。', pages('群星闪耀。', '夜幕低垂。')],
    ['请创建一个阅读应用，帮我写两段文案，先写日出再写日落。', pages('晨光初现。', '晚霞满天。')],
    ['请创建一个阅读应用，不用我的旧稿，请自由创作两段。', pages('风起。', '云散。')],
    [
      '请创建一个阅读应用，根据我的工作稿整理要点，原文：灯光调暗，音量调低。',
      pages('调暗灯光。', '降低音量。'),
    ],
    ['请创建一个阅读应用，逐字展示，原文：“我待会儿发给你。”\n“谢谢！”', pages('我待会儿发给你。', '谢谢！')],
    ['请创建一个出行清单应用，内容你来安排。', travel.config],
  ]) {
    const s = setup(t)
    s.builder.push(json({ kind: 'create', message: '完成', config }))
    const r = await s.create({ text })
    assert.equal(r.kind, 'created', text + ' ' + JSON.stringify(r.trace.events))
    assert.equal(r.trace.repairs, 0)
  }
})

const supplies = '明天要摆摊，帮我做个能勾选的应用，包括桌布、夹子和零钱。'
const supplyPlan = {
  action: 'create',
  need: '摊位准备',
  brief: '逐件核对桌布、夹子和零钱',
  benefit: '减少遗漏',
  capabilities: ['list'],
}
test('auto build reconciles only a verified enumeration, enforcing literal visible rows even on repair', async (t) => {
  for (const extra of [{ plan: supplyPlan }, {}, { plan: supplyPlan, material: undefined }]) {
    const s = setup(t),
      c = structuredClone(travel.config)
    c.name = '摊位准备'
    c.state.bag.initial = ['桌布', '夹子', '零钱'].map((text, i) => ({ id: 's' + i, text }))
    const lost = structuredClone(c)
    lost.state.bag.initial.pop()
    s.personal.push(
      buildRequest({ brief: { items: ['桌布', '夹子', '零钱'] }, material: 'verbatim', ...extra }),
    )
    s.builder.push(create(lost), json({ kind: 'create', message: '完成', config: c }))
    const r = await s.run('chat', { text: supplies, intent: 'auto' })
    assert.equal(r.kind, 'created', r.message)
    assert.deepEqual(
      s.calls.map((x) => x.name),
      ['offline-personal', 'offline-builder', 'offline-builder'],
    )
    assert.equal(s.calls[1].input.request, supplies)
    assert(r.trace.events.some((e) => e.issues?.some((i) => i.code === 'material_mismatch')))
    const rt = createRuntime(r.version, () => 0)
    assert.equal(rt.dispatch('primary').view.slots.left.value, 1)
    assert.equal(rt.dispatch('next').view.slots.right.title, '夹子')
    assert.equal(rt.dispatch('next').view.slots.right.title, '零钱')
  }
})
test('no build authority from a plan, conflicting items/target/capabilities or deferred personal sources', async (t) => {
  for (const [text, change] of [
    [supplies, { action: 'modify' }],
    [supplies, { target: 'A8' }],
    [supplies, { capabilities: ['text'] }],
    [supplies, { brief: '桌布、夹子和零食' }],
    [supplies, { brief: '桌布、夹子和零钱、饮料' }],
    [supplies, { brief: '去掉桌布、夹子和零钱' }],
    [supplies, { operation: 'create' }],
    [supplies, { benefit: '附带语音播报' }],
    ['下周摆摊，桌布、夹子和零钱，这些要放进清单吗？', {}],
    [supplies + '还要按我的原稿展示。', {}],
  ]) {
    const s = setup(t)
    s.personal.push(json({ kind: 'clarify', message: '请确认所需的操作。' }))
    const r = await s.run('chat', { text })
    assert.equal(r.kind, 'clarify', text + ' ' + r.message)
    assert.deepEqual(
      s.calls.map((x) => x.name),
      ['offline-personal'],
    )
    assert.deepEqual(s.store.list(), [])
    assert.deepEqual(s.store.pending(), [])
  }
})
test('static page instructions exclude invented clocks and expiry alerts, explicit clocks remain available', async (t) => {
  const s = setup(t),
    c = pages('定位孔位', '复核尺寸')
  s.builder.push(create(coffee.config), json({ kind: 'create', message: '好', config: c }))
  s.calls.verdicts = [{ consistent: false, reason: '仅需手动翻页' }]
  const r = await s.create({ text: '创建一个翻页应用，依次看定位孔位、复核尺寸。' })
  assert.equal(r.kind, 'created', r.message)
  assert.ok(r.trace.events.some((e) => e.step === 'decision' && !e.ok))
  let time = 0
  const rt = createRuntime(r.version, () => time)
  assert.equal(rt.dispatch('primary').view.slots.content.title, '复核尺寸')
  time += 360000
  assert.equal(rt.dispatch().view.alert, undefined)
  assert.deepEqual(rt.snapshot().state.timers, {})
  s.builder.push(create(coffee.config))
  assert.equal(
    (await s.create({ text: '新建一个分步计时应用，需要翻页、各步计时和到点提示。' })).kind,
    'created',
  )
})
test('an unambiguous visible count unit can change the denominator, never another unit or a time', async (t) => {
  const s = setup(t, ['none', 'none', 'none', 'edit']),
    c = structuredClone(fitness.config)
  c.name = '纸样复核'
  c.components.progress.label = '已印张'
  s.builder.push(json({ kind: 'create', message: '完成', config: c }))
  const a = await s.create({ text: '创建一个纸样复核应用，计数到五，每张间隔90秒。' })
  assert.equal(a.kind, 'created', JSON.stringify(a.trace.events))
  const v = a.version
  for (const text of ['目标改为八件', '目标改为八秒', '目标改为八张可以吗']) {
    s.personal.push(paramDecision(text, 8))
    const r = await s.run('chat', { text, app_id: v.app_id })
    assert.equal(r.kind, 'clarify')
    assert.equal(s.calls.at(-1).input.review, 'consent')
    assert.deepEqual(s.store.read(v.app_id), v)
    assert.equal(s.store.entries(v.app_id).length, 1)
  }
  const before = s.calls.length
  s.personal.push(paramDecision('目标改为九张，其余不动。', 9))
  const b = await s.run('chat', { text: '目标改为九张，其余不动。', app_id: v.app_id })
  assert.equal(b.kind, 'modified', b.message)
  const f = createRuntime(b.version, () => 0).dispatch('primary')
  assert.equal(f.view.slots.left.max, 9)
  assert.equal(f.view.slots.left.value, 1)
  assert.deepEqual(s.store.entries(v.app_id)[1].version, v)
  assert.equal(s.calls.length - before, 2)
  assert.equal(s.calls.length, 9)
})
test('a reorder may not recycle IDs by position or silently drop an existing row', async (t) => {
  const s = setup(t),
    { app_id } = travel
  s.store.save(travel, trace())
  const next = structuredClone(travel.config)
  const rows = next.state.bag.initial
  rows.unshift(rows.pop())
  const renumber = structuredClone(next),
    truncated = structuredClone(next)
  renumber.state.bag.initial.forEach((x, i) => (x.id = travel.config.state.bag.initial[i].id))
  const lost = truncated.state.bag.initial.pop()
  s.calls.verdicts = [{ consistent: false, reason: '仅要求重排，额外删除了条目。' }, { consistent: true }]
  s.personal.push(buildRequest({ operation: 'modify', target: 'A1' }))
  s.builder.push(
    call('read_app', { app_id }),
    ...[renumber, truncated, next].map((config) => json({ kind: 'modify', message: '好', config })),
  )
  const r = await s.run('chat', { app_id, text: '准备出门，把最后一项挪到第一项，保留全部勾选。' })
  assert.equal(r.kind, 'confirm', r.message)
  assert.equal(r.trace.repairs, 2)
  assert.equal(r.trace.events.filter((e) => e.issues?.some((i) => i.code === 'item_identity')).length, 1)
  assert.equal(s.calls.candidates.length, 2)
  assert.deepEqual(s.calls.candidates[0].impact.collections[0].removed, [{ id: lost.id, text: lost.text }])
  assert.deepEqual(s.calls.candidates[1].impact.collections[0].removed, [])
  assert.deepEqual(r.proposal.review.candidate.config.state.bag.initial, rows)
  assert.deepEqual(s.store.read(app_id), travel)
  const saved = await s.run('confirm', { proposal_id: r.proposal.id, accept: true })
  assert.deepEqual(saved.version.config.state.bag.initial, rows)
})
test('a missing goal card may receive evidence once, never permission to act or to skip rejection cooling', async (t) => {
  const s = setup(t)
  const text = '我要在展台讲解作品，双手捧着模型不好看笔记。'
  const message = '建议做一个翻页应用，按顺序看提示。'
  const first = json({ kind: 'answer', message, follow_up: 'offer' })
  const supplement = json({
    opportunity: {
      goal: 'S1',
      difficulty: 'S2',
      plan: { ...plan, need: '展台导读', brief: '按页查看讲解提示' },
    },
  })
  for (const extra of [
    json({}),
    call('validate_and_simulate_app', { schema: coffee.config }),
    buildRequest(),
    json({ opportunity: { goal: 'S1', difficulty: 'S1', plan } }),
  ]) {
    s.personal.push(first, extra)
    const r = await s.sim('chat', { text })
    assert.equal(r.message, message)
    assert.equal(r.trace.events.filter((e) => e.step === 'model').length, 2)
    assert.equal((await s.check()).status, 'quiet')
    assert.deepEqual(await s.sim('apps'), [])
  }
  s.personal.push(first, supplement, first, supplement)
  await s.sim('chat', { text })
  const card = (await s.check()).suggestion
  assert.equal(card.source, 'goal')
  await s.act(card, 'reject')
  const r = await s.sim('chat', { text })
  assert.equal(r.trace.events.at(-1).reason, 'cooldown')
  assert.equal((await s.check()).status, 'quiet')
  assert(s.calls.every((x) => x.name === 'offline-personal' && !x.tools))
  assert.deepEqual(await s.sim('apps'), [])
})
test('ordinary conversation and conditional advice need no opportunity repair', async (t) => {
  const s = setup(t)
  for (const message of ['可以把相关信息放在一起。', '如果想记录，也可以创建一个应用。']) {
    s.personal.push(json({ kind: 'answer', message }))
    assert.equal((await s.sim('chat', { text: '今天看了画展，刚刚到家。' })).message, message)
    assert.equal((await s.check()).status, 'quiet')
  }
  assert.equal(s.calls.length, 2)
})
test('an observed pair cannot authorize a joint trigger; a benefit alone can describe verified grouping', async (t) => {
  const a = start('排版批次'),
    b = timer('排版校色')
  for (const [brief, assessment] of [
    ['一键计数并开启计时', { trigger: 'linked' }],
    [
      '计数并提供倒计时',
      { trigger: 'independent', wording: { brief: '计数并提供倒计时', benefit: '同一处完成两种操作' } },
    ],
  ]) {
    const s = setup(t)
    await s.seed({ preset: 'quick', events: events(a, b, a, b) })
    s.personal.push(
      suggest(
        {
          need: '校色批次',
          brief,
          benefit: '一次按键就能启动两项操作',
          capabilities: ['timer', 'count'],
        },
        assessment,
      ),
    )
    const r = await s.check()
    if (brief.startsWith('一键')) assert.equal(r.reason, 'invalid_evidence')
    else {
      assert.equal(r.status, 'offered')
      assert.doesNotMatch(r.suggestion.benefit, /一次按键/)
      assert.match(r.suggestion.brief, /52/)
    }
    assert.deepEqual(await s.sim('apps'), [])
  }
})
test('explicit linked operation must increase the visible count and start the clock on the same input', async (t) => {
  for (const mode of ['unsolicited', 'split', 'linked']) {
    const s = setup(t)
    s.calls.offer = {
      duration_sec: 38,
      trigger: 'linked',
      status: mode === 'unsolicited' ? 'insufficient' : 'supported',
    }
    const text =
      '扫描底片需要计数和38秒倒计时，' +
      (mode === 'unsolicited' ? '' : '希望一键完成，') +
      '两只手都忙着固定底片，切换很麻烦。'
    s.personal.push(
      answer(
        { need: '底片扫描', brief: '一键计数并启动38秒倒计时', capabilities: ['count', 'timer'] },
        { difficulty: 'S' + (mode === 'unsolicited' ? 2 : 3) },
      ),
    )
    const turn = await s.sim('chat', { text })
    const card = (await s.check()).suggestion
    if (mode === 'unsolicited') {
      assert.equal(card, undefined)
      assert.equal(turn.trace.events.at(-1).reason, 'invalid_evidence')
      continue
    }
    assert(card)
    const c = cumulative()
    if (mode === 'split') {
      c.input_bindings.next = 'begin'
      c.actions.begin = { steps: c.actions.switch_clock.steps.splice(1) }
    }
    s.builder.push(json({ kind: 'create', config: c, message: '完成' }))
    const r = await s.act(card, 'try', mode === 'split' ? 422 : 200)
    assert.match(s.calls.at(-1).input.requirements.implementation, /同一次按键/)
    assert.deepEqual(await s.sim('apps'), [])
    if (mode === 'split') assert.match(JSON.stringify(r), /同一次按键/)
    else {
      const rt = createRuntime(r.suggestion.preview.candidate, () => 0)
      const f = rt.dispatch('primary')
      assert.equal(f.view.slots.left.value, 1)
      assert.equal(f.view.slots.right.status, 'Running')
      assert.equal((await s.act(r.suggestion, 'accept')).status, 'saved')
    }
  }
})
test('same-source quota labels follow actual readings, preserving valid custom labels', async (t) => {
  for (const label of ['剩余张数', '已核对']) {
    const s = setup(t)
    const c = {
      schema_version: '1.0',
      app_id: 'proofing',
      name: '复核印件',
      layout: { preset: 'dual_metric' },
      params: { quota: 7 },
      timers: {},
      events: {},
      state: { sheets: { type: 'integer', min: 0, max: { param: 'quota' }, initial: 0 } },
      components: {
        full: { type: 'Metric', slot: 'right', key: 'sheets', label: '进度', show_max: true },
        read: { type: 'Metric', slot: 'left', key: 'sheets', label },
      },
      actions: { count: { steps: [{ op: 'state.increment', key: 'sheets', value: 1 }] } },
      input_bindings: { primary: 'count' },
    }
    s.builder.push(json({ kind: 'create', message: '完成', config: c }))
    if (label === '剩余张数') {
      s.calls.verdicts = [{ consistent: false, reason: '当前值标成余量' }]
      const corrected = structuredClone(c)
      corrected.components.read.label = '当前值'
      s.builder.push(json({ kind: 'create', message: '修正', config: corrected }))
    }
    const r = await s.create({ text: '新建一个印件复核应用，目标7张，按一下加一。' })
    assert.equal(r.kind, 'created', r.message)
    const rt = createRuntime(r.version, () => 0)
    for (let i = 0; i <= 7; i++) {
      const { left, right } = rt.dispatch(i ? 'primary' : 'tick').view.slots
      assert.equal(left.label, label === '剩余张数' ? '当前值' : label)
      assert.equal(left.value, i)
      assert.equal(right.value, i)
      assert.equal(right.max, 7)
    }
  }
})

test('ordered source content can justify static guidance, never inferred timing, automatic advance or a checklist', async (t) => {
  for (const [text, brief, expected, manual = false] of [
    ['我要依次介绍光圈、快门和感光度，手拿相机老是漏讲。', '依次展示光圈、快门、感光度', true, true],
    ['先关阀，再断电，最后挂牌。戴手套总漏步骤。', '逐页显示关阀、断电、挂牌', true, true],
    ['我要依次介绍光圈、快门和感光度，手拿相机老是漏讲。', '依次展示快门、光圈、感光度', false],
    ['我要依次介绍光圈、快门和感光度，每步计时30秒很麻烦。', '依次展示光圈、快门、感光度', false],
    ['需要依次展示开场、交流和总结，自动翻页很困难。', '依次展示开场、交流和总结', false],
    ['需要依次展示开场、交流和总结，每次勾选都很麻烦。', '依次展示开场、交流和总结', false],
    ['我要依次介绍光圈、快门和感光度，手拿相机很费劲。', '定时展示光圈、快门、感光度', false],
  ]) {
    const s = setup(t)
    s.calls.offer = { static_reading: manual }
    s.personal.push(
      answer(
        { need: '顺序指引', brief, capabilities: ['steps'] },
        { difficulty: text.startsWith('先') ? 'S4' : 'S2' },
      ),
    )
    const r = await s.sim('chat', { text })
    assert.equal((await s.check()).status, expected ? 'offered' : 'quiet', JSON.stringify(r.trace.events))
  }
})
test('behavior context reports observed span bounds without forcing an offer', async (t) => {
  const s = setup(t)
  const rows = events(...Array.from({ length: 3 }, () => [start('底片'), timer('显影')]).flat())
  rows[1].at_ms -= 5000
  await s.seed({ events: rows })
  s.personal.push(json({ kind: 'quiet' }))
  assert.equal((await s.check()).reason, 'model_quiet')
  assert.deepEqual(s.calls.at(-1).input.span_ms, { min: 25000, max: 30000 })
  assert.equal((await s.check()).reason, 'already_considered')
  assert.equal(s.calls.length, 1)
})

test('a redundant numeric plan must agree with an independently authorized creation', async (t) => {
  const text = '后台换景时，帮我做个能暂停的倒计时，35秒后提醒。'
  const p = {
    action: 'create',
    need: '换景计时',
    brief: '倒计时35秒，暂停继续，到期提醒',
    benefit: '便于协调',
    capabilities: ['timer', 'alert'],
  }
  for (const patch of [
    {},
    { target: 'A1' },
    { action: 'modify' },
    { brief: '倒计时15秒' },
    { capabilities: ['count'] },
    { brief: '倒计时35秒，自动翻页' },
  ]) {
    const s = setup(t)
    s.personal.push(
      Object.keys(patch).length
        ? json({ kind: 'clarify', message: '请确认所需的操作。' })
        : buildRequest({ plan: p }),
    )
    s.builder.push(json({ kind: 'clarify', message: '需要哪些操作？' }))
    const r = await s.run('chat', { text })
    assert.equal(s.calls.length, Object.keys(patch).length ? 1 : 2, JSON.stringify(r.trace))
    if (!Object.keys(patch).length) assert.equal(s.calls[1].input.request, text)
    assert.equal(s.store.list().length, 0)
  }
})
test('lifetime is scoped to the current task, never inferred from a bare acknowledgement', async (t) => {
  for (const reply of ['保存为应用', '先不保存', '明天再说']) {
    const s = setup(t)
    s.personal.push(buildRequest({ scope: 'unspecified' }), json({ kind: 'resume_builder' }))
    const first = await s.run('chat', { text: '帮我做个45秒的倒计时。' })
    assert.equal(first.pending_task.intent, 'create')
    s.builder.push(json({ kind: 'clarify', message: '需要什么功能？' }))
    const opt = reply === '保存为应用' ? first.option_items?.[0] : undefined
    const sel = opt ? (({ label: _l, ...rest }) => rest)(opt) : undefined
    await s.run('chat', { text: reply, ...(sel ? { selection: sel } : {}) })
    const calls = s.calls.filter((c) => c.name === 'offline-builder')
    assert.equal(calls.length, reply === '保存为应用' ? 1 : 0)
    if (calls.length) assert.match(calls[0].input.request, /45秒/)
    assert.equal(s.store.list().length, 0)
  }
})
test('negated temporary use does not override an independent veto, question or quoted instruction', async (t) => {
  for (const [text, allowed] of [
    ['新建阅读应用，并非临时使用。', true],
    ['我要一个能保存的眼镜应用，用来翻看标语。', true],
    ['确认新建翻页卡。', true],
    ['新建阅读应用，不是临时用的，先不要保存。', false],
    ['不要帮我做个应用。', false],
    ['他说“确认新建应用”，这是什么意思？', false],
    ['如果确认新建应用会发生什么？', false],
    ['新建应用，只用一次。', false],
  ]) {
    const s = setup(t)
    s.personal.push(allowed ? buildRequest() : json({ kind: 'clarify', message: '请确认所需的操作。' }))
    s.builder.push(create(pages('保护环境', '禁止明火')))
    const r = await s.run('chat', { text })
    assert.equal(r.kind === 'created', allowed, text + ' ' + r.message)
    assert.equal(s.store.list().length, Number(allowed))
  }
})
test('user rows are verified through navigation, extra facts are removed, authored prose is optional', async (t) => {
  for (const [mode, ok] of [
    ['exact', true],
    ['wrong', false],
    ['rewrite', true],
  ]) {
    const s = setup(t),
      names = ['北区12号', '南区9号'],
      raw = pages('北区12号，自备工具', mode === 'wrong' ? '南区99号' : '南区9号，下午集合')
    if (mode !== 'rewrite') s.calls.audit = { items: names }

    const draft = json({ kind: 'create', message: '生成完成', config: raw })
    s.builder.push(
      draft,
      mode === 'exact' ? json({ kind: 'create', message: '修正', config: pages(...names) }) : draft,
      draft,
    )
    const r = await s.create({
      text:
        '创建一个阅读应用，' +
        (mode === 'rewrite' ? '允许润色，' : '') +
        '依次显示：' +
        names.join('、') +
        '。',
    })
    assert.equal(s.store.list().length, Number(ok), mode + JSON.stringify(r.trace.events))
    if (ok) {
      const rt = createRuntime(r.version, () => 1)
      assert.deepEqual(
        [rt.dispatch(), rt.dispatch('primary')].map((f) => f.view.slots.content.title),
        mode === 'rewrite' ? raw.state.cards.initial.map((x) => x.text) : names,
      )
    }
  }
})

test('habit reference supplies confirmed duration only for authorized and unambiguous timer use', async (t) => {
  const base = { scope: '冲印', key: '浸泡默认时长', value: '42秒' }
  const s = setup(t)
  await s.seed({ preferences: [base, { scope: '烹饪', key: '焖煮时间', value: '95秒' }] })
  const run = async (text, n) => {
    s.personal.push(
      json({
        kind: 'action',
        operation: 'timer.start',
        basis: n === 18 ? { quote: '18 秒' } : { memory: 0 },
        duration_sec: n,
      }),
    )
    return s.sim('chat', { text })
  }
  s.calls.scopes = [base.scope]
  const text = '底片入水了，帮我按惯例计时浸泡。'
  assert.equal((await run(text, 42)).tools[0].duration_sec, 42)
  assert.deepEqual(s.calls[0].input.preference_candidates, [base])
  assert.equal((await run('本轮要浸泡 18 秒，替我开始计时。', 18)).tools[0].duration_sec, 18)
  for (const [request, n] of [
    [text, 95],
    ['请按惯例计时晾干。', 42],
    ['暂时不要按惯例计时浸泡。', 42],
    ['按惯例计时浸泡是什么意思？', 42],
    ['暂停浸泡 42 秒，帮我计时。', 42],
    ['浸泡18秒，帮我计时。', 42],
    ['浸泡42秒或18秒，帮我开始计时。', 42],
  ]) {
    s.personal.push(json({ kind: 'clarify', message: '请确认所需的操作。' }))
    assert.equal((await s.sim('chat', { text: request })).kind, 'clarify', request)
  }
  s.personal.push(json({ kind: 'answer', message: '没有提供过。', effect: 'claimed', preference: 0 }))
  assert.match((await s.sim('chat', { text: '我平时浸泡多久？' })).message, /42秒/)
  assert.equal((await s.sim('preferences')).length, 2)
  await s.seed({ preferences: [base, { ...base, scope: '染布', value: '55秒' }] })
  s.personal.push(json({ kind: 'clarify', message: '请确认所需的操作。' }))
  assert.equal((await s.sim('chat', { text })).kind, 'clarify')
  assert.deepEqual(await s.sim('tools'), [])
})
test('observed sequence permits manual grouping, not sensing or a false promise of independent controls', async (t) => {
  const s = setup(t),
    a = start('贴标件数'),
    b = timer('贴标固化')
  await s.seed({ preset: 'quick', events: events(a, b, a, b) })
  const proposal = { need: '贴标件数与固化计时', capabilities: ['count', 'timer'], benefit: '减少切换' }
  s.personal.push(
    suggest({ ...proposal, brief: '自动感知完成，记录件数并计时' }, { status: 'unsupported' }),
    suggest(
      { ...proposal, brief: '自动记录件数，并提供固化计时' },
      { trigger: 'independent', wording: { brief: '分别控制计数和52秒倒计时', benefit: '减少切换' } },
    ),
  )
  assert.equal((await s.check()).reason, 'unsupported_capability')
  const card = (await s.check(true)).suggestion
  assert.doesNotMatch(card.brief, /自动/)
  assert.match(card.brief, /52秒/)
  const c = cumulative()
  c.params.seconds = 52
  s.builder.push(create(c))
  assert.match(JSON.stringify(await s.act(card, 'try', 422)), /独立操作/)
  assert.deepEqual(await s.sim('apps'), [])
  c.input_bindings.next = 'begin'
  c.actions.begin = { steps: c.actions.switch_clock.steps.splice(1) }
  s.builder.push(create(c))
  const preview = (await s.act(card, 'try')).suggestion
  assert.match(s.calls.at(-1).input.requirements.implementation, /独立按键/)
  assert.equal((await s.act(preview, 'accept')).status, 'saved')
})

test('a validated reading card may replace extraneous timing prose, never a real timer or missing evidence', async (t) => {
  for (const [text, expected, timed = false] of [
    ['我需要阅读展板说明，总低头看手机不方便。', true],
    ['我需要阅读展板说明，每段定时翻页很困难。', false, true],
    ['我需要阅读展板说明。', false],
  ]) {
    const s = setup(t)
    const decision = JSON.parse(
      answer({ need: '阅读说明', brief: '分段显示说明', capabilities: ['steps'] }).content,
    )
    s.calls.offer = { static_reading: true, timer: timed }
    decision.cardOnly = true
    decision.message = '先把说明分成短句。也可以逐步定时。'
    s.personal.push(json(decision))
    const r = await s.sim('chat', { text })
    assert.doesNotMatch(r.message, /逐步定时/)
    assert.equal((await s.check()).status === 'offered', expected)
    assert.deepEqual(await s.sim('apps'), [])
  }
})
test('Personal selects the habit and seconds; mistaken valid seconds never rewrite the preference', async (t) => {
  const pref = { scope: '工作室颜料干燥', key: '默认时长', value: '37秒' }
  for (const [subject, n, ambiguous, ok, verdict = 'none'] of [
    ['颜料干燥', 37, false, true],
    ['画框干燥', 37, false, false, 'denied'],
    ['颜料干燥', 42, false, true],
    ['颜料干燥', 37, true, false],
  ]) {
    const s = setup(t)
    await s.seed({
      preferences: ambiguous ? [pref, { ...pref, scope: '户外颜料干燥', value: '65秒' }] : [pref],
    })
    s.personal.push(
      json(
        ambiguous || verdict === 'denied'
          ? { kind: 'clarify', message: '选哪个范围？' }
          : { basis: { memory: 0 }, kind: 'action', operation: 'timer.start', duration_sec: n },
      ),
    )
    await s.sim('chat', { text: '照我习惯的' + subject + '时长给我开始计时。' })
    const tools = await s.sim('tools')
    assert.equal(tools.length, Number(ok))
    if (ok) assert.equal(tools[0].duration_sec, n)
    assert.ok((await s.sim('preferences')).some((p) => p.scope === pref.scope && p.value === pref.value))
  }
})
test('false creation receipt can only stage the original explicit request for next-turn confirmation', async (t) => {
  const s = setup(t)
  const claim = JSON.parse(answer().content)
  claim.effect = 'claimed'
  claim.message = '已为你创建应用。'
  for (const text of ['可以给点建议吗？', '帮我做个临时倒计时。', '别人说“帮我做个提示牌”。']) {
    s.personal.push(json(claim))
    const r = await s.run('chat', { text })
    assert.equal(r.pending_task, undefined)
  }
  const text = '帮我做个开店自检表，检查玻璃、灯泡和窗帘。'
  s.personal.push(json({ ...claim, draft: 'approval' }))
  const r = await s.run('chat', { text })
  assert.equal(r.pending_task.request, text)
  assert.equal(r.kind, 'clarify')
  assert.equal(s.store.list().length, 0)
  s.builder.push(json({ kind: 'clarify', message: '需要哪几项？' }))
  const opt = r.option_items?.[0]
  assert(opt)
  const { label: _l, ...sel } = opt
  await s.run('chat', { text: opt.label, selection: sel })
  const last = s.calls.at(-1)
  assert.equal(last.name, 'offline-builder')
  assert.ok(last.input.request.startsWith(text))
  assert.doesNotMatch(last.input.request, /现场讲稿/)
})
test('enumeration clauses preserve actual item wording including ordering verbs', async (argumentsContext) => {
  // Personal supplies the exact ordered spans.
  for (const [input, first] of [
    ['顺序为开窗', '开窗'],
    ['依次是开窗', '开窗'],
    ['按顺序清点钥匙', '按顺序清点钥匙'],
  ]) {
    const items = [first, '浇水', '关灯']
    const s = setup(argumentsContext)
    const cfg = structuredClone(travel.config)
    cfg.state.bag.initial = items.map((text, i) => ({ text, id: 'row' + i }))
    s.personal.push(buildRequest({ brief: { goal: '清单', items } }))
    s.builder.push(create(cfg))
    const r = await s.run('chat', { text: '清单，' + input + '、浇水、关灯。' })
    assert.equal(r.kind, 'created')
    assert.deepEqual(
      r.version.config.state.bag.initial.map((x) => x.text),
      items,
    )
    assert.equal(
      Object.values(r.version.config.components).some((c) => c.type === 'List'),
      true,
    )
  }
})

test('handoff uses source spans and matching reachable items, not a guessed introduction', async (t) => {
  for (const [lead, items] of [
    ['我脑子里排在最前面的是', ['检查吊索', '安全与防护', 'A7号箱']],
    ['我这边得逐项核对的有', ['关泵', '上锁', '油和水']],
    ['', ['按顺序清点钥匙', '关好门窗', '零件与配件']],
  ]) {
    const s = setup(t),
      text = '搬场前帮我做个能打勾的清单，' + lead + items.join('、') + '。'
    const brief = { goal: '能打勾的清单', items }
    s.personal.push(buildRequest({ brief }))
    const c = structuredClone(travel.config)
    c.state.bag.initial = items.map((text, i) => ({ id: 'p' + i, text }))
    const lost = structuredClone(c)
    lost.state.bag.initial[0].text = items[0].slice(1)
    s.builder.push(create(lost), json({ kind: 'create', message: '完成', config: c }))
    const r = await s.run('chat', { text })
    assert.equal(r.kind, 'created', JSON.stringify(r.trace))
    assert.equal(r.trace.repairs, 1)
    assert.deepEqual(s.calls[1].input.brief, brief)
    assert.equal(s.calls[1].input.request, text)
    const rt = createRuntime(r.version, () => 1)
    assert.deepEqual(
      ['primary', 'next', 'next'].map((i) => rt.dispatch(i).view.slots.right.title),
      items,
    )
  }
})
test('source guard rejects gaps, wrong order, added rows and numbers, keeps compound names', async () => {
  const { coversRows } = await import('./handoff.ts')
  const f = '12号柜、工具与耗材、纸和笔'
  for (const rows of [
    ['号柜', '工具与耗材', '纸和笔'],
    ['12号柜', '纸和笔'],
    ['12号柜', '纸和笔', '工具与耗材'],
    ['12号柜', '工具与耗材', '纸和笔', '车票'],
  ])
    assert.equal(coversRows(f, rows, true), false)
  assert.ok(coversRows(f, ['12号柜', '工具与耗材', '纸和笔']))
})
test('model summary is optional, never a source of authority or substitute for the original', async (t) => {
  const s = setup(t)
  s.personal.push(
    buildRequest({ brief: { goal: '虚构内容' } }),
    json({ kind: 'clarify', message: '请确认所需的操作。' }),
  )
  s.builder.push(create(pages('找座位', '看号码')))
  const r = await s.run('chat', { text: '入场时，帮我做个翻页提示，找座位、看号码。' })
  assert.equal(r.kind, 'created', JSON.stringify(r.trace))
  assert.equal(s.calls[1].input.brief, undefined)
  await s.run('chat', { text: '如果创建翻页提示会怎么样？' })
  assert.equal(s.store.list().length, 1)
  assert.equal(s.calls.length, 3)
})
test('spoken resolution is bound to a current review and explicit authority, consumed once', async (t) => {
  for (const [text, ok] of [
    ['行，就按这个方案保存吧。', true],
    ['好啊', false],
    ['如果确认保存会怎样？', false],
    ['我确认，另外新增一条。', false],
    ['确认保存，去掉最后一项。', false],
    ['她说“同意保存”', false],
    ['先不保存', false],
    ['确认，不过改成9秒', false],
  ]) {
    const s = setup(t, ok ? 'memory' : 'none')
    const data = { scope: '绘图', key: '单位', value: '厘米' }
    const accept = json({ kind: 'resolve', subject: 'memory', action: 'accept' })
    s.personal.push(json({ kind: 'memory', action: 'set', data }), accept, accept)
    await s.run('chat', { text: '记住绘图单位默认用厘米。' })
    await s.run('chat', { text })
    assert.equal((await s.run('preferences')).length, Number(ok), text)
    await s.run('chat', { text: '同意保存' })
    assert.equal((await s.run('preferences')).length, Number(ok))
    assert.equal(s.calls.at(-1).input.confirmation, undefined)
  }
})
test('spoken proposal acceptance reuses review, cancellation consumes the pending id', async (t) => {
  for (const action of ['accept', 'cancel']) {
    const s = setup(t, 'edit')
    s.store.save(coffee, trace())
    const { app_id, config } = coffee
    s.builder.push(
      call('read_app', { app_id }),
      json({ kind: 'modify', message: '修改', config: { ...config, name: '慢慢来' } }),
    )
    const first = await s.run('chat', { text: '修改标题', intent: 'modify', app_id })
    assert.equal(first.kind, 'confirm')
    s.personal.push(json({ kind: 'resolve', action, subject: 'edit' }))
    const r = await s.run('chat', {
      text: action === 'accept' ? '我同意这版，请执行。' : '这份变更取消吧。',
      app_id,
    })
    assert.equal(r.kind, action === 'accept' ? 'modified' : 'cancelled', r.message)
    assert.equal(s.store.read(app_id).revision, action === 'accept' ? 2 : 1)
    assert.deepEqual(s.store.pending(), [])
    assert.equal(r.trace.events.filter((e) => e.step === 'model').length, action === 'accept' ? 2 : 1)
  }
})
test('semantic recall is bounded, scoped and available for non-time defaults', async (t) => {
  const s = setup(t),
    p = { scope: '绘画', key: '底色', value: '灰蓝' }
  await s.seed({ preferences: [p] })
  s.personal.push(json({ kind: 'answer', message: '你偏好灰蓝色。' }))
  await s.sim('chat', { text: '做版画我平常喜欢什么背景？' })
  assert.deepEqual(s.calls[0].input.preference_candidates, [p])
  assert.deepEqual(s.calls[0].input.preferences, [])
})
test('spoken lifecycle needs the latest unexpired request and preserves the original when accepted', async (t) => {
  for (const mode of ['accept', 'cancel', 'expired', 'topic']) {
    const s = setup(t, 'save'),
      text = '帮我做个45秒的倒计时。'
    s.personal.push(buildRequest({ scope: 'unspecified' }))
    const r = await s.run('chat', { text })
    if (mode === 'expired') {
      r.trace.started_ms -= 901000
      s.store.db.prepare('UPDATE turns SET data=? WHERE id=?').run(JSON.stringify(r), r.id)
    }
    if (mode === 'topic') {
      s.personal.push(json({ kind: 'answer', message: '早安。' }))
      await s.run('chat', { text: '早啊。' })
    }
    s.personal.push(
      json({ kind: 'resolve', subject: 'create', action: mode === 'cancel' ? 'cancel' : 'accept' }),
    )
    s.builder.push(create(countdown(45)))
    const out = await s.run('chat', {
      text: mode === 'cancel' ? '取消这个安排。' : '我同意，就按刚才说的保存吧。',
    })
    assert.equal(s.store.list().length, Number(mode === 'accept'), JSON.stringify(out.trace))
    if (mode === 'accept') assert.ok(s.calls.at(-1).input.request.startsWith(text))
    else assert.equal(s.calls.filter((x) => x.name === 'offline-builder').length, 0)
  }
})

test('only null references on unbound new operations can be omitted, never override authority', async (t) => {
  const s = setup(t)
  const send = async (text, fields = {}) => {
    s.personal.push(
      json({
        kind: 'action',
        operation: 'timer.start',
        basis: { quote: '23秒' },
        duration_sec: 23,
        target: null,
        item: null,
        ...fields,
      }),
    )
    return s.run('chat', { text })
  }
  s.personal.push(json({ kind: 'clarify', message: '请确认所需的操作。' }))
  assert.equal((await s.run('chat', { text: '不要计时23秒' })).kind, 'clarify')
  for (const [text, fields] of [
    ['计时23秒', { target: 'T2' }],
    ['计时23秒', { extra: null }],
    ['请计时32秒', { duration_sec: 32.1 }],
  ]) {
    assert.equal((await send(text, fields)).kind, 'clarify')
  }
  assert.equal(s.store.tools().length, 0)
  assert.equal((await send('请计时23秒')).tools[0].duration_sec, 23)
  // A wrong but well-formed decision is a model error, not a protocol rejection.
  assert.equal((await send('请计时32秒')).tools[0].duration_sec, 23)
})
test('an introductory quantity cannot consume an item number, conjunction or an action', async () => {
  const { coversRows } = await import('./handoff.ts')
  const items = ['转动手柄', '螺母与垫圈', '7号箱']
  const quote = items.join('、')
  assert.ok(('今天三个人要一起核对的有' + quote).includes(quote) && coversRows(quote, items, true))
  assert.ok(!coversRows('7号箱、木板', ['箱', '木板'], true))
})
test('static previews keep original instructions, explicit creative requests keep elaboration', async () => {
  const { creationDefaults } = await import('../src/defaults.ts')
  const raw = pages('铜板擦净，再仔细拧紧全部螺丝。', '刻度归零，请备好三支铅笔。')
  const text = '先把铜板擦净，再将刻度归零。'
  const items = repairedPages(raw, text, ['把铜板擦净', '将刻度归零'])
  assert.deepEqual(
    items.config.state.cards.initial.map((x) => x.text),
    ['把铜板擦净', '将刻度归零'],
  )
  assert.equal(
    creationDefaults(raw)?.config.state.cards.initial[0].text ?? raw.state.cards.initial[0].text,
    raw.state.cards.initial[0].text,
    text + '允许扩写。铜板擦净、刻度归零',
  )
})

test('temporary modifiers require an explicit start and do not replace another session', async (t) => {
  const s = setup(t)
  const send = async (text) => {
    s.personal.push(
      json({ kind: 'action', operation: 'timer.start', basis: { quote: '37秒' }, duration_sec: 37 }),
    )
    return s.run('chat', { text })
  }
  for (const text of ['本轮请启动37秒倒计时。', '请另外开个37秒的计时。'])
    assert.equal((await send(text)).tools[0].duration_sec, 37)
  const before = s.store.tools()
  for (const text of [
    '上次启动37秒倒计时。',
    '这轮先别开37秒倒计时。',
    '另开37秒的计时还是暂停？',
    '请重新开始37秒倒计时。',
    '这次单独38秒倒计时。',
  ]) {
    s.personal.push(json({ kind: 'clarify', message: '请确认所需的操作。' }))
    assert.equal((await s.run('chat', { text })).kind, 'clarify', text)
  }
  assert.deepEqual(s.store.tools(), before)
})

test('create evidence distinguishes a modifier of supplied content from a restriction on the write', async (t) => {
  const items = ['点亮灯塔', '拉响汽笛', '收缆']
  for (const lead of ['按航线排的话是', '本轮依次检查', '这回需要做的有']) {
    const s = setup(t)
    const text = '出港前，帮我做个可打勾的清单，' + lead + items.join('、') + '。'
    s.personal.push(buildRequest({ brief: { items } }))
    const c = structuredClone(travel.config)
    c.state.bag.initial = items.map((text, i) => ({ id: 'p' + i, text }))
    s.builder.push(create(c))
    const r = await s.run('chat', { text })
    assert.equal(r.kind, 'created', JSON.stringify(r.trace))
    assert.deepEqual(
      s.calls.map((x) => x.name),
      ['offline-personal', 'offline-builder'],
    )
    assert.equal(s.calls[1].input.request, text)
    assert.equal(s.store.list().length, 1)
    assert(!r.pending_task)
    const runtime = createRuntime(r.version, () => 0)
    assert.deepEqual(
      ['primary', 'next', 'next'].map((k) => runtime.dispatch(k).view.slots.right.title),
      items,
    )
  }
})
test('a proposed build cannot authorize itself against an indirect, negative or temporary instruction', async (t) => {
  for (const text of [
    '船长说，帮我做个打勾应用。',
    '如果有空的话，帮我做个清单。',
    '“帮我做个清单”是什么意思？',
    '请不要建应用。',
    '帮我做个计数应用，只是个例子。',
    '新建一个检查应用，只这次用。',
    '新建一个清单，本轮仅限一次，点火、关灯。',
    '我想打开之前的翻页应用。',
    '新建一个清单，甲、乙，等我发通知再保存。',
    '只是咨询，帮我做个阅读工具要多久？',
  ]) {
    const s = setup(t)
    s.personal.push(json({ kind: 'clarify', message: '请确认所需的操作。' }))
    const r = await s.run('chat', { text })
    assert(!r.pending_task, text)
    assert.equal(s.store.list().length, 0, text)
    assert.equal(s.calls.filter((x) => x.name === 'offline-builder').length, 0, text)
  }
})
test('ambiguous lifetime binds the original request and brief to one unmodified confirmation', async (t) => {
  for (const mode of ['yes', 'cancel', 'mixed', 'topic', 'expired']) {
    const s = setup(t, mode === 'yes' ? 'save' : 'none'),
      text = '我想要个倒计时，持续45秒。'
    s.personal.push(buildRequest({ scope: 'unspecified', brief: { goal: '倒计时' } }))
    const first = await s.run('chat', { text })
    assert.equal(first.pending_task?.request, text)
    assert.equal(s.store.meta('pending_build').id, first.id)
    assert.equal(s.calls.length, 1)
    if (mode === 'expired') {
      first.trace.started_ms -= 901000
      s.store.db.prepare('UPDATE turns SET data=? WHERE id=?').run(JSON.stringify(first), first.id)
    }
    if (mode === 'topic') {
      s.personal.push(json({ kind: 'answer', message: '晚上好。' }))
      await s.run('chat', { text: '晚上好。' })
    }
    const yes = json({ kind: 'resolve', subject: 'create', action: 'accept' })
    s.personal.push(
      mode === 'cancel' ? json({ kind: 'resolve', subject: 'create', action: 'cancel' }) : yes,
      yes,
    )
    s.builder.push(create(countdown(45)))
    const out = await s.run('chat', {
      text:
        mode === 'cancel'
          ? '取消刚才的安排。'
          : mode === 'mixed'
            ? '确认，但改成一分钟。'
            : '请按原方案保存吧。',
    })
    if (mode === 'yes') {
      assert.equal(out.kind, 'created', JSON.stringify(out.trace))
      assert.equal(s.calls.at(-1).input.brief.goal, '倒计时')
      assert(s.calls.at(-1).input.request.startsWith(text))
    }
    await s.run('chat', { text: '请按原方案保存吧。' })
    assert.equal(s.calls.filter((c) => c.name === 'offline-builder').length, Number(mode === 'yes'), mode)
    assert.equal(s.store.list().length, Number(mode === 'yes'), mode)
  }
})

test('operation aliases retain strict authorization, target, schema and change review', async (t) => {
  for (const [choice, allowed] of [
    [{ kind: 'modify', target: 'A1', brief: { needs: ['把第一项移到最后'] } }, true],
    [{ kind: 'modify', target: 'A3' }, false],
    [{ kind: 'create', target: 'A1' }, false],
    [{ kind: 'modify', target: 'A1', operation: 'create' }, false],
    [{ kind: 'modify', target: 'A1', force: true }, false],
    [{ kind: 'modify', target: 'A1', brief: { needs: '移到最后' } }, false],
    [{ kind: 'modify' }, false],
  ]) {
    const s = setup(t)
    s.store.save(travel, trace())
    const { app_id, config } = travel
    const next = structuredClone(config)
    next.state.bag.initial.push(next.state.bag.initial.shift())
    s.personal.push(json({ ...choice, scope: 'save', evidence: '出发前，把第一项移到最后。' }))
    s.builder.push(call('read_app', { app_id }), json({ kind: 'modify', message: '已移动', config: next }))
    const r = await s.run('chat', { text: '出发前，把第一项移到最后。', app_id })
    assert.equal(r.kind === 'confirm', allowed, JSON.stringify(r.trace))
    assert.equal(s.calls.length, allowed ? 3 : 1)
    assert.deepEqual(s.store.read(app_id), travel)
  }
})
test('exclusions are distinct from unsupported claims in the same proposal', async (t) => {
  const { unsupportedPromise } = await import('../src/offer.ts')
  for (const line of ['按键翻页，无需摄像头或语音播报。', '不用联网、后台推送。', '不依赖语音和自动翻页'])
    assert(!unsupportedPromise(line, { status: 'supported' }), line)
  for (const line of [
    '不需要联网，语音播报。',
    '无需按键，自动识别。',
    '不用摄像头也能语音播报',
    '无需语音，支持后台推送。',
  ])
    assert(unsupportedPromise(line, { status: 'unsupported' }), line)
  const s = setup(t)
  s.personal.push(answer({ brief: '手动翻页查看讲稿，无需声音或摄像头。' }))
  await s.sim('chat', { text: goal })
  assert.equal((await s.check()).suggestion.action, 'create')
})
test('an answer about a pending preference is never an execution receipt', async (t) => {
  const s = setup(t)
  s.personal.push(
    json({ kind: 'memory', action: 'set', data: { scope: '烘焙', key: '温度', value: '180度' } }),
    json({ kind: 'answer', message: '已保存设置。', effect: 'claimed' }),
  )
  const a = await s.run('chat', { text: '记住烘焙温度默认180度。' })
  const b = await s.run('chat', { text: '我同意这个设置，请保存。' })
  assert.equal(b.kind, 'clarify')
  assert.match(b.message, /偏好尚未更改/)
  assert.deepEqual(await s.run('preferences'), [])
  assert.equal(
    (await s.run('preferences', { review_id: a.memory_review.id, accept: true }))[0].value,
    '180度',
  )
})

test('a confirmation reference can only point to the sole actionable review in this exact turn', async (t) => {
  for (const [subject, text, ok] of [
    ['confirmation', '同意，请保存。', true],
    ['confirmation', '先不要保存。', false],
    ['confirmation', '我确认，换成毫米。', false],
    ['edit', '确认执行。', false],
    [undefined, '确认执行。', false],
  ]) {
    const s = setup(t, ok ? 'memory' : 'none')
    const data = { scope: '木刻', key: '单位', value: '厘米' }
    const binding = json({ kind: 'resolve', action: 'accept', subject })
    s.personal.push(json({ kind: 'memory', action: 'set', data }), binding, binding)
    await s.run('chat', { text: '请记住木刻默认单位为厘米。' })
    await s.run('chat', { text })
    assert.equal((await s.run('preferences')).length, Number(ok), text)
    await s.run('chat', { text: '同意，请保存。' })
    assert.equal((await s.run('preferences')).length, Number(ok))
    assert.equal(s.calls.at(-1).input.confirmation, undefined)
  }
})
test('trial pages abbreviating source verbs still preserve full ordered instructions', async () => {
  const { creationDefaults } = await import('../src/defaults.ts')
  const raw = pages('操作一：样本封存，交接给值班员。', '操作二：编号登记，送到二楼。')
  const src = '先将样本封存，再把编号登记。'
  const brief = '按页显示：将样本封存、把编号登记。'
  const result = repairedPages(raw, src, ['将样本封存', '把编号登记'])
  assert.deepEqual(
    result.config.state.cards.initial.map((x) => x.text),
    ['将样本封存', '把编号登记'],
  )
  for (const plan of ['按页显示：编号登记、样本封存。', '仅显示样本封存。']) {
    const constrained = creationDefaults(raw)
    assert(!constrained?.fixes.some((f) => f.includes('静态试用')), src + plan)
  }
})

const notConsent = [
  '我还没批准。',
  '等我决定了再确认。',
  '要是主管同意就执行。',
  '请他先确认。',
  '“同意保存”这几个字。',
  '请按原方案保存，但把时间缩短。',
  '确认，材料需要换。',
  '撤销确认。',
  '确认后会怎样？',
  '我同意，明天再保存。',
]
test('forced accept and resume cannot create from deferred or qualified consent', async (t) => {
  for (const kind of ['resolve', 'resume_builder'])
    for (const text of [...notConsent, '取消这个方案。', '同意保存偏好。']) {
      const s = setup(t)
      s.personal.push(
        buildRequest({ scope: 'unspecified' }),
        json(kind === 'resolve' ? { kind, subject: 'create', action: 'accept' } : { kind }),
      )
      s.builder.push(create(countdown(45)))
      const a = await s.run('chat', { text: '我想要个倒计时，持续45秒。' })
      assert(a.pending_task)
      await s.run('chat', { text })
      assert.equal(s.calls.filter((c) => c.name === 'offline-builder').length, 0, text)
      assert.deepEqual(s.store.list(), [])
    }
})
test('a bad accept preserves the exact edit card and stable data for explicit review', async (t) => {
  for (const text of [...notConsent, '我同意，但第三项放在最前面。', '请保存这个设置。']) {
    const s = setup(t)
    s.store.save(coffee, trace())
    const { app_id, config } = coffee
    s.builder.push(
      call('read_app', { app_id }),
      json({ kind: 'modify', message: '改名', config: { ...config, name: '慢慢来' } }),
    )
    const a = await s.run('chat', { text: '修改标题', intent: 'modify', app_id })
    s.personal.push(json({ kind: 'resolve', action: 'accept', subject: 'edit' }))
    await s.run('chat', { text, app_id })
    assert.deepEqual(s.store.read(app_id), coffee, text)
    assert.equal(s.store.pending()[0].proposal.id, a.proposal.id)
    assert.equal(s.store.entries(app_id).length, 1)
    const done = await s.run('confirm', { proposal_id: a.proposal.id, accept: true })
    assert.equal(done.version.revision, 2)
    await s.run('confirm', { proposal_id: a.proposal.id, accept: true }, 409)
    assert.equal(s.store.entries(app_id).length, 2)
  }
})
test('deleting a preference requires explicit present consent to deletion', async (t) => {
  for (const text of [
    ...notConsent,
    '等我确认删除',
    '她同意删除',
    '确认偏好',
    '确认保存偏好',
    '我确认删除，但只删第一项。',
    '请确认删除这条偏好。',
    '确认删除偏好',
  ]) {
    const s = setup(t, ['确认删除偏好', '请确认删除这条偏好。'].includes(text) ? 'delete' : 'none')
    const data = { scope: '手帐', key: '颜色', value: '蓝色' }
    const before = await s.run('preferences', { action: 'set', data, confirm: true })
    s.personal.push(
      json({ kind: 'memory', action: 'delete', key: data.key, scope: data.scope }),
      json({ kind: 'resolve', action: 'accept', subject: 'memory' }),
    )
    const a = await s.run('chat', { text: '删除手帐颜色偏好。' })
    assert(a.memory_review)
    await s.run('chat', { text })
    const ok = ['确认删除偏好', '请确认删除这条偏好。'].includes(text)
    assert.deepEqual(await s.run('preferences'), ok ? [] : before, text)
    if (!ok)
      assert.deepEqual(await s.run('preferences', { review_id: a.memory_review.id, accept: false }), before)
  }
})
test('memory direct commands bind only a current unique unconsumed review', async (t) => {
  for (const mode of ['ambiguous', 'expired', 'consumed', 'intervening error']) {
    const s = setup(t)
    const set = json({ kind: 'memory', action: 'set', data: { scope: '纸张', key: '规格', value: 'A4' } })
    s.personal.push(set, set)
    const ask = () => s.run('chat', { text: '记住纸张默认规格 A4' })
    const a = await ask()
    if (mode === 'ambiguous') await ask()
    if (mode === 'consumed') await s.run('preferences', { review_id: a.memory_review.id, accept: false })
    if (mode === 'expired') {
      a.trace.started_ms -= 901000
      s.store.db.prepare('UPDATE turns SET data=? WHERE id=?').run(JSON.stringify(a), a.id)
    }
    if (mode === 'intervening error') {
      const tr = trace()
      s.store.record({
        id: tr.id,
        request: { text: '换个话题' },
        trace: tr,
        kind: 'error',
        message: '未完成',
      })
    }
    s.personal.unshift(json({ kind: 'resolve', subject: 'memory', action: 'accept' }))
    await s.run('chat', { text: '确认保存偏好' })
    assert.deepEqual(await s.run('preferences'), [], mode)
  }
})

test('approval against a superseded version cannot overwrite the newer app or preference', async (t) => {
  const s = setup(t, ['edit', 'memory'])
  const { app_id, config } = coffee
  s.store.save(coffee, trace())
  s.builder.push(
    call('read_app', { app_id }),
    json({ kind: 'modify', message: '标题', config: { ...config, name: '我的步骤' } }),
  )
  const proposal = await s.run('chat', { text: '修改标题', intent: 'modify', app_id })
  assert(proposal.proposal)
  const newer = { ...coffee, revision: 2, config: { ...config, name: '另一个标题' } }
  s.store.save(newer, trace())
  s.personal.push(json({ kind: 'resolve', action: 'accept', subject: 'edit' }))
  await s.run('chat', { text: '请按原方案保存吧。', app_id }, 409)
  assert.deepEqual(s.store.read(app_id), newer)
  assert.equal(s.store.entries(app_id).length, 2)
  const data = { scope: '刻印', key: '字体', value: '楷体' }
  const [pref] = await s.run('preferences', { action: 'set', data, confirm: true })
  s.personal.push(json({ kind: 'memory', action: 'set', data: { ...data, value: '宋体' } }))
  const rev = await s.run('chat', { text: '请记住以后刻印字体用宋体。' })
  assert(rev.memory_review)
  const changed = await s.run('preferences', {
    action: 'set',
    id: pref.id,
    revision: pref.revision,
    data: { ...data, value: '仿宋' },
    confirm: true,
  })
  s.personal.push(json({ kind: 'resolve', subject: 'memory', action: 'accept' }))
  await s.run('chat', { text: '确认保存偏好' }, 409)
  assert.deepEqual(await s.run('preferences'), changed)
})
test('direct lifetime choice cannot revive an expired application request', async (t) => {
  const s = setup(t)
  s.personal.push(buildRequest({ scope: 'unspecified' }))
  const first = await s.run('chat', { text: '帮我做个45秒的倒计时。' })
  assert(first.pending_task)
  first.trace.started_ms -= 901000
  s.store.db.prepare('UPDATE turns SET data=? WHERE id=?').run(JSON.stringify(first), first.id)
  const opt = first.option_items?.[0]
  assert(opt)
  const { label: _l, ...sel } = opt
  await s.run('chat', { text: opt.label, selection: sel })
  assert.deepEqual(s.store.list(), [])
  assert.equal(s.calls.length, 1)
})

test('older versions and settings cannot approve the pending replacement', async (t) => {
  for (const text of ['请按上一版保存吧', '保存之前的版本', '确认原版本', '请保存之前的提案']) {
    const s = setup(t)
    s.store.save(coffee, trace())
    const { app_id, config } = coffee
    s.builder.push(
      call('read_app', { app_id }),
      json({ kind: 'modify', message: '改名', config: { ...config, name: '新标题' } }),
    )
    const a = await s.run('chat', { text: '修改标题', intent: 'modify', app_id })
    s.personal.push(json({ kind: 'resolve', action: 'accept', subject: 'edit' }))
    await s.run('chat', { text, app_id })
    assert.deepEqual(s.store.read(app_id), coffee)
    assert.equal(s.store.entries(app_id).length, 1)
    assert.equal(s.store.pending()[0].proposal.id, a.proposal.id)
  }
  for (const text of ['保存原设置', '请按之前的偏好保存', '确认上一个设置', '同意，保存原偏好']) {
    const s = setup(t)
    const data = { scope: '打印', key: '纸张', value: 'A4' }
    const before = await s.run('preferences', { action: 'set', data, confirm: true })
    s.personal.push(
      json({ kind: 'memory', action: 'set', data: { ...data, value: 'A5' } }),
      json({ kind: 'resolve', action: 'accept', subject: 'memory' }),
    )
    const a = await s.run('chat', { text: '记住打印默认纸张改成A5。' })
    assert(a.memory_review)
    await s.run('chat', { text })
    assert.deepEqual(await s.run('preferences'), before)
    assert.deepEqual(await s.run('preferences', { review_id: a.memory_review.id, accept: false }), before)
  }
})

test('choice requires a persistence grant across resolution, resumption and direct selection', async (t) => {
  for (const route of ['resolve', 'resume_builder'])
    for (const reply of ['确认', '请执行吧', '我同意这个安排']) {
      const s = setup(t, 'none')
      const text = '我想要个倒计时，持续45秒。'
      s.personal.push(
        buildRequest({ scope: 'unspecified', brief: { goal: '倒计时' } }),
        json(route === 'resolve' ? { kind: route, subject: 'create', action: 'accept' } : { kind: route }),
      )
      s.builder.push(create(countdown(45)))
      const first = await s.run('chat', { text })
      const expires = s.store.lifecycle(first).expires
      const again = await s.run('chat', { text: reply })
      assert.equal(again.kind, 'clarify')
      assert.equal(again.pending_task.request, text)
      assert.equal(s.store.lifecycle(again).expires, expires)
      assert.equal(s.store.confirmation(first), undefined)
      assert.equal(s.calls.filter((x) => !x.input.review).length, 2)
      assert.ok(s.calls.length <= 3)
      assert.deepEqual(s.store.list(), [])
      const opt = again.option_items?.[0]
      assert(opt)
      const { label: _l, ...sel } = opt
      const done = await s.run('chat', { text: opt.label, selection: sel })
      assert.equal(done.kind, 'created')
      assert.equal(s.calls.at(-1).input.brief.goal, '倒计时')
      assert.equal(s.calls.at(-1).input.request, text + '\n用户补充：保存为应用')
      assert.equal(s.store.list().length, 1)
    }
})

test('repeating a choice cannot extend the original deadline or undo cancellation', async (t) => {
  for (const mode of ['cancel', 'timeout']) {
    const s = setup(t)
    s.personal.push(buildRequest({ scope: 'unspecified' }), json({ kind: 'resume_builder' }))
    await s.run('chat', { text: '帮我做个45秒的倒计时。' })
    const again = await s.run('chat', { text: '确认' })
    assert.equal(s.store.confirmation(again), 'create')
    if (mode === 'timeout') {
      s.store.putMeta('lifecycle_choice', { ...s.store.lifecycle(again), expires: Date.now() - 1 })
    } else {
      s.personal.push(json({ kind: 'resolve', subject: 'create', action: 'cancel' }))
      assert.equal((await s.run('chat', { text: '取消这个方案' })).kind, 'cancelled')
      s.personal.push(json({ kind: 'resolve', subject: 'create', action: 'accept' }))
    }
    await s.run('chat', { text: '保存为应用' })
    assert.equal(s.calls.filter((c) => c.name === 'offline-builder').length, 0)
    assert.deepEqual(s.store.list(), [])
  }
})

test('discussion becomes a commission only on a new request and a user citation cannot cite assistant copy', async (t) => {
  for (const genuine of [true, false]) {
    const s = setup(t)
    const lines = ['红箱归档。', '绿箱发运。']
    s.personal.push(json({ kind: 'answer', message: '分两箱很清楚，也可以贴颜色标签。' }))
    await s.run('chat', { text: '交班时我通常写：' + lines.join('\n') })
    const text = '把前面两句逐字做成翻页应用'
    s.personal.push(
      buildRequest({
        material: 'verbatim',
        evidence: text,
        scope: 'save',
        materials: (genuine ? lines : ['贴颜色标签']).map((quote) => ({ ref: 'H1', quote })),
      }),
    )
    const review = await s.run('chat', { text })
    assert.equal(s.store.list().length, 0)
    if (!genuine) {
      assert(!review.pending_task)
      continue
    }
    assert.equal(review.kind, 'clarify')
    assert(review.suggestions?.length, review.message)
    s.builder.push(create(pages(...lines)))
    const opt = review.option_items?.[0]
    assert(opt)
    const { label: _l, ...sel } = opt
    const r = await s.run('chat', { text: opt.label, selection: sel })
    assert.equal(r.kind, 'created', JSON.stringify(r.trace))
    assert.deepEqual(
      r.version.config.state.cards.initial.map((x) => x.text),
      lines,
    )
    assert.deepEqual(s.calls.at(-1).input.commission.effective.materials, lines)
  }
})

test('pending material can use explicitly adopted assistant content without repeating the copy', async (t) => {
  const s = setup(t)
  const lines = ['先验票。', '再取号。']
  s.personal.push(json({ kind: 'answer', message: lines.join('') }))
  await s.run('chat', { text: '入口如何引导？' })
  s.personal.push(buildRequest({ material: 'missing' }))
  const r = await s.run('chat', { text: '请建一个翻页应用，放接待说明' })
  assert.ok(r.pending_task)
  const text = '就用你刚才给的两句话'
  s.personal.push(
    json({
      kind: 'resume_builder',
      evidence: text,
      relation: 'supply',
      items: lines,
      materials: [{ speaker: 'answer', quote: lines.join(''), ref: 'H1' }],
    }),
  )
  s.builder.push(create(pages(...lines)))
  const done = await s.run('chat', { text })
  assert.equal(done.kind, 'created', JSON.stringify(done.trace))
  assert.deepEqual(
    done.version.config.state.cards.initial.map((x) => x.text),
    lines,
  )
})

test('a material continuation may explicitly request verbatim items from the pending user turn', async (t) => {
  const lines = ['选纸', '折角', '压平']
  for (const variant of ['valid', 'wrong excerpt', 'invented item', 'missing items']) {
    const s = setup(t)
    const quote = lines.join('、')
    s.personal.push(buildRequest({ material: 'missing' }))
    const first = await s.run('chat', { text: '做个分页应用，内容是' + quote })
    assert.ok(first.pending_task)
    s.personal.push(json({
      kind: 'resume_builder', relation: 'supply', revision: 1, material: 'verbatim',
      items: variant === 'missing items' ? undefined : variant === 'invented item' ? [...lines, '粘合'] : lines,
      materials: [{ ref: 'H1', speaker: 'user', quote: variant === 'wrong excerpt' ? '其他' : quote }],
    }))
    s.builder.push(create(pages(...lines)))
    const done = await s.run('chat', { text: '用原来的就行' })
    if (variant === 'valid') {
      assert.equal(done.kind, 'created', JSON.stringify(done.trace))
      assert.deepEqual(done.version.config.state.cards.initial.map((x) => x.text), lines)
      assert.equal(s.store.list().length, 1)
    } else {
      assert.equal(s.builder.length, 1)
      assert.equal(s.store.list().length, 0)
    }
  }
})
