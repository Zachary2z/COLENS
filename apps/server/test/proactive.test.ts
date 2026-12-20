import { fixtureDecision, scripted } from './handoff.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRuntime, receiveVersion } from '@lensforge/core'
import { fitness, speech, travel, proactiveExamples } from '@lensforge/core/fixtures'
import { Store, trace } from '../src/store.ts'
import { createApi } from '../src/http.ts'
import { patterns } from '../src/evidence.ts'

// Only model replies are scripted. All calls traverse the real HTTP routes.
const json = (data) => ({ role: 'assistant', content: JSON.stringify(data) })
const call = (name, args) => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } }],
})
const create = (config) => call('validate_and_simulate_app', { schema: config })
const plan = {
  need: '分屏阅读',
  brief: '分成多页查看说明',
  benefit: '双手不用拿着纸稿',
  action: 'create',
  capabilities: ['text'],
}
const goal = '用演讲提词器现场讲解',
  difficulty = '拿展品时没手翻稿'
const request = { text: '明天要' + goal + '，' + difficulty + '，有什么办法？', intent: 'auto' }
const answer = (changes = {}, evidence = {}) =>
  json({
    kind: 'answer',
    message: '先把内容拆成几个要点。',
    opportunity: { goal: 'S1', difficulty: 'S2', plan: { ...plan, ...changes }, ...evidence },
  })
const suggestion = (changes = {}) =>
  json({ kind: 'suggest', assessment: { status: 'supported' }, plan: { ...plan, ...changes } })
const counter = { kind: 'counter', op: 'start', value: 4 }
const pref = { scope: '讲解', key: '排版', value: '每页只放一个要点' }
const ref = ({ id, revision }) => ({ id, revision })
const day = 86400000
function setup(t, file = ':memory:') {
  let now = Date.UTC(2026, 8, 10, 8)
  const store = new Store(file, () => now)
  const calls = [],
    queue = [],
    pushes = []
  const api = createApi(store, {
    device: true,
    push: async (...a) => pushes.push(a),
    model: {
      name: 'offline-4b-double',
      enabled: () => true,
      async complete(messages, tools) {
        const checked = fixtureDecision(messages, tools, calls)
        if (checked) return checked
        calls.push({ messages: structuredClone(messages), tools })
        const reply = queue.shift()
        assert.ok(reply, 'unexpected offline model call')
        return typeof reply === 'function' ? reply() : scripted(reply, calls, JSON.parse(messages[1].content))
      },
    },
  })
  t.after(async () => {
    await api.close()
    if (store.db.isOpen) store.db.close()
  })
  function client(sim = false) {
    const run = async (path, payload, status = 200) => {
      const res = await api.inject({
        method: payload ? 'POST' : 'GET',
        url: '/api/' + (sim ? 'sim/' : '') + path,
        payload,
      })
      assert.equal(res.statusCode, status, path + ' ' + res.body)
      return res.json()
    }
    return {
      run,
      check: (idle = true, status = 200) => run('proactive/check', { idle }, status),
      act: (card, action, status = 200, text) =>
        run('proactive/feedback', { ...ref(card), action, ...(text && { text }) }, status),
      cmd: (tool) => run('chat', { text: '卡片', tool }),
      send: (text) => run('chat', { text }),
      pref: (data, status) => run('preferences', data, status),
    }
  }
  return {
    ...client(),
    sim: client(true),
    store,
    queue,
    calls,
    pushes,
    now: () => now,
    advance: (n) => (now += n),
    api,
  }
}

test('goal rides the original answer, no draft save, idempotent idle display, immutable preview and accept once', async (t) => {
  const s = setup(t)
  s.queue.push(answer(), create(speech.config))
  const r = await s.run('chat', request)
  assert.equal(r.kind, 'answer')
  assert.match(r.message, /要点/)
  assert.equal(r.opportunity, undefined)
  assert.equal((await s.check(false)).status, 'quiet')
  const { suggestion: a } = await s.check()
  assert.deepEqual((await s.check()).suggestion, a)
  assert.equal(a.source, 'goal')
  assert.ok(a.evidence.includes(goal))
  assert.equal(s.calls.length, 1)
  await s.act(a, 'accept', 409)
  const { suggestion: b } = await s.act(a, 'try')
  assert.equal(b.status, 'preview')
  assert.equal(s.calls[1].tools, true)
  assert.ok(b.preview.trace.events.some((e) => e.step === 'validate_and_simulate_app' && e.ok))
  createRuntime(b.preview.candidate, () => 0).dispatch('next')
  assert.deepEqual(await s.run('apps'), [])
  assert.equal(s.store.history().length, 1)
  assert.equal(s.store.pending().length, 0)
  await s.act(a, 'accept', 409)
  await s.run('proactive/feedback', { ...ref(b), action: 'accept', candidate: fitness }, 400)
  const accepted = await s.act(b, 'accept')
  assert.deepEqual(accepted.version, b.preview.candidate)
  assert.equal(accepted.status, 'saved')
  await s.act(b, 'accept', 409)
  assert.equal(s.store.list().length, 1)
  assert.equal(s.store.list()[0].sync.status, 'saved')
  assert.deepEqual(s.pushes, [])
  assert.equal(s.calls.length, 2)
})

test('quiet for incomplete, unsupported and ungrounded goal hints; no unsolicited model round', async (t) => {
  const s = setup(t)
  for (const reply of [
    json({ kind: 'answer', message: '可以' }),
    answer({}, { difficulty: '没有提过的困难' }),
    answer({ operations: ['fetch'] }),
    answer({ target: 'A1', action: 'open' }),
  ]) {
    s.queue.push(reply)
    assert.equal((await s.run('chat', request)).kind, 'answer')
    assert.equal((await s.check()).status, 'quiet')
  }
  assert.equal(s.calls.length, 4)
})
test('semantic reuse checks actual bindings and components, explicit open bypasses cooldown', async (t) => {
  const s = setup(t)
  s.store.save(speech, trace())
  s.store.save(travel, trace())
  s.queue.push(answer({ action: 'open', target: 'A1' }), answer({ action: 'open', target: 'A2' }), answer())
  await s.run('chat', request)
  assert.equal((await s.check()).status, 'quiet')
  await s.run('chat', request)
  const a = (await s.check()).suggestion
  assert.equal(a.target.app_id, speech.app_id)
  const result = await s.act(a, 'accept')
  assert.equal(result.status, 'opened')
  assert.deepEqual(result.version, speech)
  await s.run('chat', request)
  assert.equal((await s.check()).status, 'quiet')
  assert.equal((await s.run('chat', { text: '打开', intent: 'open', app_id: speech.app_id })).kind, 'opened')
  assert.equal(s.calls.length, 3)
  assert.equal(s.store.entries(speech.app_id).length, 1)
})
test('modify uses Builder read_app, review and stable revision; stale confirmation never overwrites', async (t) => {
  const s = setup(t)
  s.store.save(fitness, trace())
  const live = createRuntime(fitness, () => 100)
  live.dispatch('primary')
  const before = live.snapshot()
  const change = {
    action: 'modify',
    target: 'A1',
    capabilities: ['count'],
    brief: '把应用名称调整为训练进度',
  }
  const config = { ...fitness.config, name: '训练进度' }
  s.queue.push(
    answer(change),
    call('read_app', { app_id: fitness.app_id }),
    json({ kind: 'modify', message: '已拟好', config }),
  )
  await s.run('chat', { text: '健身时要跟进训练进度，腾不出手看手机，怎么办？' })
  const a = (await s.check()).suggestion
  const b = (await s.act(a, 'try')).suggestion
  assert.equal(b.preview.diff[0].path, '/name')
  assert.ok(b.preview.trace.events.some((e) => e.step === 'read_app'))
  assert.deepEqual(live.snapshot(), before)
  assert.deepEqual(s.store.read(fitness.app_id), fitness)
  assert.deepEqual(s.store.pending(), [])
  s.store.save({ ...fitness, revision: 2 }, trace())
  await s.act(b, 'accept', 409)
  assert.equal(s.store.entries(fitness.app_id).length, 2)
  assert.equal((await s.check()).status, 'quiet')
})
test('adjust open to isolated change, acceptance preserves compatible progress and does not sync', async (t) => {
  const s = setup(t)
  s.store.save(speech, trace())
  const live = createRuntime(speech, () => 50)
  live.dispatch('next')
  const input = live.snapshot()
  const config = { ...speech.config, name: '导览提示' }
  s.queue.push(
    answer({ action: 'open', target: 'A1' }),
    call('read_app', { app_id: speech.app_id }),
    json({ kind: 'modify', message: '待确认', config }),
  )
  await s.run('chat', request)
  const a = (await s.check()).suggestion
  const b = (await s.act(a, 'adjust', 200, '名称换成导览提示')).suggestion
  assert.equal(b.action, 'modify')
  assert.equal(s.store.read(speech.app_id).revision, 1)
  const v = (await s.act(b, 'accept')).version
  assert.equal(v.revision, 2)
  assert.equal(v.config.name, config.name)
  assert.deepEqual(receiveVersion(v.app_id, v, input).value.state.values, input.state.values)
  assert.equal(s.pushes.length, 0)
})

test('preview rejects tampering, duplicate, expiry, refusal and failed bounded repair', async (t) => {
  for (const mode of ['tamper', 'duplicate', 'expire', 'reject', 'broken']) {
    const s = setup(t)
    s.queue.push(
      answer(),
      ...(mode === 'broken'
        ? [
            create({}),
            json({ kind: 'create', message: 'x', config: { name: '仍缺少展示内容' } }),
            json({ kind: 'create', message: 'y', config: {} }),
          ]
        : [create(speech.config)]),
    )
    await s.run('chat', request)
    const a = (await s.check()).suggestion
    if (mode === 'broken') {
      await s.act(a, 'try', 422)
      assert.equal(s.calls.length, 4)
    } else {
      const b = (await s.act(a, 'try')).suggestion
      if (mode === 'tamper') {
        const draft = s.store.meta('active')
        draft.card.preview.candidate.config.name = '替换'
        s.store.putMeta('active', draft)
      }
      if (mode === 'duplicate') s.store.save(speech, trace())
      if (mode === 'expire') s.advance(31 * 60000)
      if (mode === 'reject') await s.act(b, 'reject')
      await s.act(b, 'accept', 409)
    }
    assert.equal(s.store.list().length, mode === 'duplicate' ? 1 : 0)
    assert.deepEqual(s.pushes, [])
  }
})

test('confirmed executed event evidence, not queries, corrections, failures or unattributed rows', async (t) => {
  const s = setup(t)
  const first = (await s.cmd(counter)).tools[0]
  await s.cmd({ ...ref(first), kind: 'counter', op: 'query' })
  await s.cmd({ ...ref(first), kind: 'counter', op: 'add', delta: -20 })
  assert.equal((await s.run('discovery')).evidence_count, 1)
  const changed = (await s.cmd({ ...ref(first), kind: 'counter', op: 'add', delta: 1 })).tools[0]
  await s.cmd({ ...ref(changed), kind: 'counter', op: 'set', value: 12 })
  for (const source of ['studio.command', 'simulation.import', 'device'])
    s.store.toolEvent(
      randomUUID(),
      s.now(),
      source,
      'counter',
      'start',
      first.id,
      { effect: 'create', basis: 'direct_command' },
      first,
    )
  assert.equal((await s.run('discovery')).evidence_count, 1)
  assert.equal((await s.check()).status, 'quiet')
  s.queue.push(
    json({ kind: 'action', operation: 'counter.start', value: 4, basis: { quote: '4' } }),
    json({ kind: 'action', operation: 'counter.start', value: 4, basis: { quote: '4' } }),
    json({ kind: 'quiet' }),
  )
  for (let i = 0; i < 2; i++) await s.send('开始计数，从4开始')
  assert.equal((await s.run('discovery')).evidence_count, 3)
  assert.equal((await s.check(false)).status, 'quiet')
  assert.equal(s.calls.length, 2)
  assert.equal((await s.check()).status, 'quiet')
  assert.equal((await s.check()).status, 'quiet')
  assert.equal(s.calls.length, 3)
  assert.deepEqual(patterns(s.store)[0].stable, [{ op: 'counter.start', params: { value: 4 } }])
  s.advance(31 * 60000)
  assert.deepEqual(patterns(s.store), [])
})
test('short and multi-day sequences of unrelated commands produce real aggregates, never copy note text', async (t) => {
  const s = setup(t)
  for (let i = 0; i < 3; i++) {
    await s.cmd({ ...counter, value: i })
    await s.cmd({ kind: 'note', op: 'start', text: '不应出现在行为摘要里' })
    if (i !== 2) s.advance(day)
  }
  const p = patterns(s.store)[0]
  assert.equal(p.sequence, 'counter.start → note.start')
  assert.equal(p.count, 3)
  assert.equal(p.window, '7 天')
  assert.deepEqual(p.stable[0].params, {})
  s.queue.push(suggestion())
  const a = (await s.check()).suggestion
  assert.equal(a.source, 'behavior')
  assert.match(a.evidence, /3 次/)
  assert.doesNotMatch(JSON.stringify(s.calls), /不应出现在行为摘要里/)
  assert.equal(s.calls.length, 1)
  assert.deepEqual((await s.check()).suggestion, a)
  await s.act(a, 'reject')
  await s.cmd(counter)
  await s.cmd({ kind: 'note', op: 'start', text: '复查' })
  assert.equal((await s.check()).status, 'quiet')
  assert.equal(s.calls.length, 1)
  s.advance(8 * day)
  assert.deepEqual(patterns(s.store), [])
})
test('goal and behavior share cooldown, defer expires; goal expires on task switch', async (t) => {
  const s = setup(t)
  s.queue.push(answer(), suggestion(), answer(), answer(), json({ kind: 'answer', message: '换个话题' }))
  await s.run('chat', request)
  const a = (await s.check()).suggestion
  assert.equal((await s.act(a, 'defer')).status, 'deferred')
  for (let i = 0; i < 3; i++) await s.cmd(counter)
  assert.equal((await s.check()).status, 'quiet')
  await s.run('chat', request)
  assert.equal((await s.check()).status, 'quiet')
  s.advance(day)
  await s.run('chat', request)
  const b = (await s.check()).suggestion
  assert.notEqual(a.id, b.id)
  await s.send('说个笑话')
  assert.equal((await s.check()).status, 'quiet')
  await s.act(b, 'try', 409)
})
test('simulation has separate data, behavior clock, validated import, reset and no delivery', async (t) => {
  const s = setup(t),
    sim = s.sim
  const initial = await s.run('discovery')
  const timer = { kind: 'timer', op: 'start', duration_sec: 15 }
  const real = (await s.cmd(timer)).tools[0]
  const simulated = (await sim.cmd(timer)).tools[0]
  const sample = proactiveExamples(s.now())
  await s.run('simulation', { action: 'reset' }, 403)
  await sim.run('simulation', { action: 'configure', preset: 'quick', settings: { repeats: 1 } }, 400)
  const quick = await sim.run('simulation', {
    action: 'configure',
    preset: 'quick',
    settings: { reject_days: 1, defer_hours: 0.5 },
  })
  assert.equal(quick.settings.repeats, 2)
  const history = sample.simulation
  await sim.run(
    'simulation',
    { action: 'import', events: [...history.events, { at_ms: s.now() + 1, command: counter }] },
    400,
  )
  assert.equal((await sim.run('discovery')).evidence_count, 1)
  await sim.run('simulation', history)
  s.queue.push(suggestion(), create(speech.config))
  const a = (await sim.check()).suggestion
  assert.equal(a.source, 'behavior')
  const preview = (await sim.act(a, 'try')).suggestion
  await s.act(preview, 'accept', 409)
  const saved = (await sim.act(preview, 'accept')).version
  await sim.run('sync', { app_id: saved.app_id, revision: 1 }, 403)
  assert.deepEqual(s.pushes, [])
  await sim.pref(sample.preference)
  const later = await sim.run('simulation', { action: 'advance', minutes: 2000 })
  assert.equal(later.now_ms, s.now() + 2000 * 60000)
  assert.deepEqual(await sim.run('tools'), [simulated])
  assert.deepEqual(await s.run('tools'), [real])
  assert.equal((await s.run('discovery')).now_ms, initial.now_ms)
  assert.deepEqual(await s.run('preferences'), [])
  assert.deepEqual(await s.run('apps'), [])
  assert.equal(s.store.history().length, 1)
  assert.equal(s.store.traces().length, 1)
  const reset = await sim.run('simulation', { action: 'reset' })
  assert.equal(reset.evidence_count, 0)
  assert.equal(reset.now_ms, s.now())
  assert.equal(reset.settings.repeats, 3)
  for (const path of ['preferences', 'chat', 'tools', 'traces', 'apps'])
    assert.deepEqual(await sim.run(path), [])
  assert.deepEqual(await s.run('tools'), [real])
})

test('persisted preference review, explicit confirmation, relevant defaults only, stale edits and deletion', async (t) => {
  const file = join(mkdtempSync(join(tmpdir(), 'lf-4b-')), 'db.sqlite')
  const s = setup(t, file)
  const set = json({ kind: 'memory', action: 'set', data: pref })
  s.queue.push(json({ kind: 'clarify', message: '请确认所需的操作。' }), set)
  assert.equal((await s.send('今天讲解只放一个要点')).memory_review, undefined)
  assert.deepEqual(await s.run('preferences'), [])
  const proposed = await s.send('以后讲解时每页只放一个要点')
  const review_id = proposed.memory_review.id
  assert.deepEqual(await s.run('preferences'), [])
  s.store.db.close()
  const r = setup(t, file)
  const [saved] = await r.pref({ review_id, accept: true })
  assert.equal(saved.source, 'chat')
  await r.pref({ review_id, accept: true }, 409)
  await r.pref({ action: 'set', data: pref }, 400)
  await r.pref({ action: 'set', data: { ...pref, scope: '无关主题', value: '保密' }, confirm: true })
  r.calls.scopes = [pref.scope]
  r.queue.push(
    json({ kind: 'build', operation: 'create' }),
    () => {
      const ctx = JSON.parse(r.calls.at(-1).messages[1].content)
      assert.deepEqual(ctx.preferences, [pref])
      const cfg = structuredClone(speech.config)
      cfg.state.cards.initial[0].text = ctx.preferences[0].value
      return create(cfg)
    },
    json({ kind: 'memory', action: 'list' }),
    json({ kind: 'memory', action: 'delete', scope: pref.scope, key: pref.key }),
  )
  const version = (await r.send('新建一个讲解提词应用')).version
  assert.equal(version.config.state.cards.initial[0].text, pref.value)
  const listed = await r.send('列出我的所有偏好')
  assert.match(listed.message, /每页只放/)
  const del = await r.send('忘记讲解的排版偏好')
  const edited = await r.pref({
    action: 'set',
    ...ref(saved),
    data: { ...pref, value: '换个标题' },
    confirm: true,
  })
  await r.pref({ review_id: del.memory_review.id, accept: true }, 409)
  await r.pref({ action: 'delete', ...ref(saved), confirm: true }, 409)
  const remaining = await r.pref({ action: 'delete', ...ref(edited[0]), confirm: true })
  assert.equal(remaining.length, 1)
  assert.deepEqual(r.store.read(version.app_id), version)
})

test('behavior can suggest a stable value but never writes a preference without confirmation', async (t) => {
  const s = setup(t)
  for (let i = 0; i < 3; i++) await s.cmd(counter)
  s.queue.push(
    suggestion({
      action: 'preference',
      capabilities: [],
      preference: { scope: '*', key: '起始数', value: '4' },
    }),
  )
  const a = (await s.check()).suggestion
  assert.equal(a.action, 'preference')
  assert.deepEqual(await s.run('preferences'), [])
  await s.act(a, 'try', 409)
  const confirmed = await s.act(a, 'accept')
  assert.equal(confirmed.preference.source, 'behavior')
  assert.equal((await s.run('preferences'))[0].value, '4')
  await s.act(a, 'accept', 409)
})

test('chat review is not a confirmed setting, edits with HUD selected never edit the app, deleted values leave context', async (t) => {
  const s = setup(t)
  s.store.save(speech, trace())
  const update = { ...pref, value: '最多八个字' }
  const set = (data) => json({ kind: 'memory', action: 'set', data })
  const approve = (quote, action) => [
    json({ kind: 'resolve', subject: 'memory', action: 'accept' }),
    json({ quote, action, reference: 'presented', unconditional: true, unchanged: true }),
  ]
  s.queue.push(
    set(pref),
    ...approve('确认偏好', 'memory'),
    set(update),
    ...approve('确认保存偏好', 'memory'),
    json({ kind: 'memory', action: 'delete', key: pref.key, scope: pref.scope }),
    ...approve('确认删除偏好', 'delete'),
    json({ kind: 'answer', message: '继续聊。' }),
  )
  const proposed = await s.send('以后讲解偏好每页只放一个要点')
  assert.equal(proposed.memory_review.change.confirm, undefined)
  await s.pref(proposed.memory_review.change, 400)
  assert.deepEqual(await s.run('preferences'), [])
  await s.send('确认偏好')
  const [first] = await s.run('preferences')
  assert.equal(first.value, pref.value)
  const edit = await s.run('chat', { text: '把讲解排版偏好改为最多八个字', app_id: speech.app_id })
  assert.equal(edit.memory_review.change.id, first.id)
  await s.send('确认保存偏好')
  const [next] = await s.run('preferences')
  assert.equal(next.revision, 2)
  assert.equal(next.value, update.value)
  await s.send('删除讲解排版偏好')
  await s.send('确认删除偏好')
  assert.deepEqual(await s.run('preferences'), [])
  await s.send('讲解怎么组织比较好？')
  assert.equal(s.calls.length, 10)
  assert.equal(
    s.calls.filter((x) => JSON.parse(x.messages[1].content).review === 'consent' && !x.tools).length,
    3,
  )
  const context = JSON.parse(s.calls.at(-1).messages[1].content)
  assert.deepEqual(context.preferences, [])
  assert.doesNotMatch(JSON.stringify(context), /最多八个字|每页只放一个要点/)
  assert.deepEqual(s.store.read(speech.app_id), speech)
})

test('cancelled and expired memory reviews stay uncommitted, unanswered reviews suppress discovery', async (t) => {
  const s = setup(t)
  for (let i = 0; i < 3; i++) await s.cmd(counter)
  const set = json({ kind: 'memory', action: 'set', data: pref })
  s.queue.push(set, json({ kind: 'resolve', subject: 'memory', action: 'cancel' }), set)
  const first = (await s.send('以后默认按要点排版')).memory_review
  assert.equal((await s.check()).status, 'quiet')
  assert.ok((await s.run('chat')).at(-1).memory_review)
  await s.send('取消偏好')
  assert.equal((await s.run('chat')).at(-2).memory_review, undefined)
  await s.pref({ review_id: first.id, accept: true }, 409)
  const second = (await s.send('以后默认按要点排版')).memory_review
  s.advance(900001)
  await s.pref({ review_id: second.id, accept: true }, 409)
  assert.deepEqual(await s.run('preferences'), [])
  assert.equal(s.calls.length, 3)
})

test('recheck plan capabilities and reject valid but unrelated Builder output, then allow explicit retry', async (t) => {
  const s = setup(t)
  s.queue.push(answer(), create(travel.config), create(speech.config))
  await s.run('chat', request)
  const a = (await s.check()).suggestion
  await s.act(a, 'try', 422)
  assert.deepEqual(s.store.list(), [])
  const b = (await s.act(a, 'try')).suggestion
  const results = await Promise.all(
    [1, 2].map(() =>
      s.api.inject({
        method: 'POST',
        url: '/api/proactive/feedback',
        payload: { ...ref(b), action: 'accept' },
      }),
    ),
  )
  assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409])
  assert.equal(s.store.list().length, 1)
  assert.equal(s.store.db.prepare('select count(*) as n from feedback').get().n, 1)
  assert.deepEqual(s.pushes, [])
})

test('failed feedback insert rolls back stable version, busy checks do not race trial', async (t) => {
  const s = setup(t)
  const { promise, resolve } = Promise.withResolvers()
  const started = Promise.withResolvers()
  s.queue.push(answer(), () => {
    started.resolve()
    return promise
  })
  await s.run('chat', request)
  const a = (await s.check()).suggestion
  const inflight = s.act(a, 'try')
  await started.promise
  assert.equal((await s.check()).status, 'quiet')
  await s.act(a, 'try', 409)
  resolve(create(speech.config))
  const b = (await inflight).suggestion
  s.store.db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON feedback BEGIN SELECT RAISE(ABORT,'offline fault');END",
  )
  await s.act(b, 'accept', 500)
  assert.deepEqual(await s.run('apps'), [])
  assert.equal((await s.check()).suggestion.revision, b.revision)
  assert.equal(s.calls.length, 2)
})

test('do not suppress unrelated goals with the same operations; prefer a matching existing app', async (t) => {
  const s = setup(t)
  const other = { goal: 'S1', difficulty: 'S2' }
  const tour = { text: '引导参观时，没有空手拿路线图，怎么办？' }
  s.queue.push(
    answer(),
    answer(),
    answer({ need: '看稿提示' }),
    answer({ need: '引导参观' }, other),
    answer({ action: 'open', target: 'A1', need: speech.config.name }, other),
  )
  await s.run('chat', request)
  await s.act((await s.check()).suggestion, 'reject')
  await s.run('chat', request)
  assert.equal((await s.check()).status, 'quiet')
  await s.run('chat', request)
  assert.equal((await s.check()).status, 'quiet')
  await s.run('chat', tour)
  assert.equal((await s.check()).status, 'offered')
  s.store.save(speech, trace())
  await s.run('chat', { text: '用演讲提词器引导参观，没有空手拿路线图，怎么办？' })
  const a = (await s.check()).suggestion
  assert.equal(a.action, 'open')
  assert.equal(a.target.app_id, speech.app_id)
})

test('correction identifies the actual note item, duplicate event and cancelled session are not positive evidence', async (t) => {
  const s = setup(t)
  const initial = (await s.cmd({ kind: 'note', op: 'start', text: '第一份' })).tools[0]
  const second = (await s.cmd({ ...ref(initial), kind: 'note', op: 'append', text: '下一份' })).tools[0]
  await s.cmd({ ...ref(second), kind: 'note', op: 'replace', item_id: initial.items[0].id, text: '修正' })
  const timer = (await s.cmd({ kind: 'timer', op: 'start', duration_sec: 10 })).tools[0]
  const paused = (await s.cmd({ kind: 'timer', op: 'pause', ...ref(timer) })).tools[0]
  await s.cmd({ kind: 'timer', op: 'cancel', ...ref(paused) })
  s.store.db.exec(
    "insert into event_log select null,turn_id,at_ms,source,tool,operation,target_id,params,result from event_log where operation='append'",
  )
  assert.equal((await s.run('discovery')).evidence_count, 1)
  for (let i = 0; i < 2; i++) await s.cmd({ kind: 'note', op: 'start', text: '另一份' })
  assert.deepEqual(patterns(s.store), [])
})

test('changed evidence invalidates a suggestion before trial or memory commit; settings are isolated', async (t) => {
  const s = setup(t)
  for (let i = 0; i < 3; i++) await s.cmd(counter)
  s.queue.push(
    suggestion({
      action: 'preference',
      capabilities: [],
      preference: { scope: '*', key: '初始值', value: '4' },
    }),
  )
  const a = (await s.check()).suggestion
  await s.cmd({ ...counter, value: 5 })
  await s.act(a, 'accept', 409)
  assert.deepEqual(await s.run('preferences'), [])
  const sim = s.sim
  await sim.run('simulation', { action: 'configure', preset: 'quick' })
  await sim.run('simulation', proactiveExamples(s.now()).simulation)
  s.queue.push(suggestion())
  const b = (await sim.check()).suggestion
  await sim.run('simulation', { action: 'configure', preset: 'daily' })
  await sim.act(b, 'try', 409)
  assert.equal((await sim.check()).status, 'quiet')
  assert.equal(s.calls.length, 2)
})

test('explicit creation still goes to Builder; scoped preference supersedes a global default and cannot drive edits', async (t) => {
  const s = setup(t)
  await s.pref({ action: 'set', data: { ...pref, scope: '*', value: '不应进入请求' }, confirm: true })
  await s.pref({ action: 'set', data: pref, confirm: true })
  s.calls.scopes = [pref.scope]
  s.queue.push(json({ kind: 'build', operation: 'create' }), create(speech.config))
  const initial = (await s.send('新建一个讲解应用，参考我的偏好，但首屏只写标题')).version
  const first = JSON.parse(s.calls[1].messages[1].content)
  assert.deepEqual(first.preferences, [pref])
  assert.match(first.request, /首屏只写标题/)
  assert.equal(s.calls[1].tools, true)
  const cfg = { ...initial.config, name: '讲解助手' }
  s.queue.push(
    call('read_app', { app_id: initial.app_id }),
    json({ kind: 'modify', message: '待确认', config: cfg }),
  )
  const turn = await s.run('chat', { intent: 'modify', app_id: initial.app_id, text: '名称改成讲解助手' })
  assert.equal(turn.kind, 'confirm')
  assert.equal(JSON.parse(s.calls[2].messages[1].content).preferences, undefined)
  assert.deepEqual(s.store.read(initial.app_id), initial)
})

test('disabled model allows settings and tools, invalid behavior decision never authorizes side effects', async (t) => {
  const s = setup(t)
  for (let i = 0; i < 3; i++) await s.cmd(counter)
  s.queue.push(json({ kind: 'suggest', plan, extra: true }))
  await s.check(true, 422)
  assert.equal((await s.check()).status, 'quiet')
  assert.deepEqual(s.store.list(), [])
  assert.equal(s.calls.length, 1)
  const offline = createApi(s.store)
  t.after(() => offline.close())
  await s.cmd(counter)
  const result = await offline.inject({
    method: 'POST',
    url: '/api/proactive/check',
    payload: { idle: true },
  })
  assert.equal(result.statusCode, 503)
  assert.equal((await offline.inject({ method: 'GET', url: '/api/tools' })).json().length, 4)
  assert.equal(
    (
      await offline.inject({
        method: 'POST',
        url: '/api/preferences',
        payload: { action: 'set', confirm: true, data: pref },
      })
    ).json()[0].source,
    'settings',
  )
})

test('Builder preview of a precise adjustment rejects unrelated changes; exact diff still requires accept', async (t) => {
  const s = setup(t)
  s.store.save(fitness, trace())
  const config = { ...fitness.config, params: { ...fitness.config.params, target: 8 } }
  const edit = (cfg) => [
    call('read_app', { app_id: fitness.app_id }),
    json({ kind: 'modify', message: '调整', config: cfg }),
  ]
  s.queue.push(
    answer({ action: 'open', target: 'A1', capabilities: ['count'] }),
    ...edit({ ...config, name: '额外变更' }),
    json({ kind: 'clarify', message: '需要改名吗？' }),
    ...edit(config),
  )
  await s.run('chat', { text: '健身时要跟进训练进度，腾不出手看手机，怎么办？' })
  const a = (await s.check()).suggestion
  const text = '目标改为8组，其他不变'
  s.calls.verdicts = [{ consistent: false, reason: '改名超出请求范围' }]
  await s.act(a, 'adjust', 422, text)
  assert.equal(s.calls.candidates.at(-1).candidate.name, '额外变更')
  assert.deepEqual(s.store.read(fitness.app_id), fitness)
  const b = (await s.act(a, 'adjust', 200, text)).suggestion
  assert.deepEqual(b.preview.diff, [{ op: 'replace', path: '/params/target', value: 8 }])
  assert.equal(s.calls.length, 6)
  assert.deepEqual(s.store.read(fitness.app_id), fitness)
  assert.deepEqual((await s.act(b, 'accept')).version.config, config)
  assert.equal(s.pushes.length, 0)
})

test('declined purpose is bounded context and a repeated proposal cannot reappear via the reply', async (t) => {
  const s = setup(t)
  s.queue.push(answer(), answer())
  await s.run('chat', request)
  const { suggestion } = await s.check()
  await s.act(suggestion, 'reject')
  const follow = await s.run('chat', request)
  assert.ok(JSON.parse(s.calls.at(-1).messages[1].content).declined.length)
  assert.equal(follow.message_source, 'system')
  assert.equal((await s.check()).status, 'quiet')
  assert.equal(s.store.list().length, 0)
})

test('a reviewed withdrawal in an isolated trial needs fresh acceptance and retains other log events', async (t) => {
  const s = setup(t)
  s.store.save(fitness, trace())
  const cfg = structuredClone(fitness.config)
  cfg.actions.complete_set.steps = cfg.actions.complete_set.steps.filter((x) => x.op !== 'log.append')
  s.queue.push(
    answer({ action: 'open', target: 'A1', capabilities: ['count', 'timer', 'storage'] }),
    call('read_app', { app_id: fitness.app_id }),
    json({ kind: 'modify', config: cfg, message: '候选' }),
  )
  await s.run('chat', { text: '训练计数和休息总要切换，怎么方便一点？' })
  const card = (await s.check()).suggestion
  s.calls.audit = { release: ['storage'] }
  const preview = (await s.act(card, 'adjust', 200, '关闭计数记录，保留到期记录')).suggestion
  assert.equal(preview.status, 'preview')
  assert.ok(preview.preview.diff.length)
  assert.match(preview.brief, /完成一组/)
  assert.match(preview.brief, /历史记录不删除/)
  assert.equal((await s.check()).suggestion.brief, preview.brief)
  assert.deepEqual(s.store.read(fitness.app_id), fitness)
  assert.equal(s.calls.candidates.at(-1).impact.removedEffects[0].step.event, 'set_done')
  await s.act(card, 'accept', 409)
  const v = (await s.act(preview, 'accept')).version
  assert.equal(v.revision, 2)
  assert.deepEqual(createRuntime(v, () => 0).dispatch('primary').records, [])
  await s.act(preview, 'accept', 409)
  assert.equal(s.store.entries(fitness.app_id).length, 2)
})

test('matching create invitation with an opportunity only offers trial; conflicting sources and cooldown cannot leave a second path', async (t) => {
  const s = setup(t)
  const d = JSON.parse(answer().content)
  const invite = { operation: 'create', evidence: request.text }
  s.queue.push(
    json({ ...d, invite: { ...invite, source: 'open-meteo' } }),
    json({ ...d, invite }),
    json({ ...d, invite }),
  )
  const bad = await s.run('chat', request)
  assert.equal(bad.kind, 'clarify')
  assert.equal((await s.check()).status, 'quiet')
  const turn = await s.run('chat', request)
  assert.equal(turn.message, d.message)
  assert.equal(turn.pending_task, undefined)
  const offered = await s.check()
  assert.equal(offered.status, 'offered')
  assert.equal(offered.suggestion.action, 'create')
  await s.act(offered.suggestion, 'reject')
  const suppressed = await s.run('chat', request)
  assert.equal(suppressed.pending_task, undefined)
  assert.equal((await s.check()).status, 'quiet')
  assert.equal(s.store.list().length, 0)
  assert.equal(s.calls.length, 3)
})

test('same-instance changes between repeated operations carry evidence, unrelated objects break the pair',async t=>{
  for(const related of [true,false]){
    const s=setup(t)
    for(let i=0;i<3;i++){
      const a=(await s.cmd(counter)).tools[0]
      if(i===2){
        if(related) {
          const b=(await s.cmd({...ref(a),kind:'counter',op:'add',delta:1})).tools[0]
          await s.cmd({...ref(b),kind:'counter',op:'add',delta:-1})
        }else await s.cmd({kind:'note',op:'start',text:'另一件事'})
      }
      await s.cmd({kind:'timer',op:'start',duration_sec:60})
    }
    const pair=patterns(s.store).find(x=>x.sequence==='counter.start → timer.start')
    if(!related){assert.equal(pair,undefined);continue}
    assert.equal(pair.count,3)
    s.queue.push(json({kind:'quiet'}))
    assert.equal((await s.check()).reason,'model_quiet')
    const input=JSON.parse(s.calls[0].messages[1].content)
    assert.equal(input.evidence.sequence,pair.sequence)
    assert.deepEqual(input.evidence.intervening_actions.at(-1),[['counter.add','counter.add']])
    assert.equal((await s.check()).reason,'already_considered')
  }
})

test('behavior schema repair is once, path-only and does not authorize persistence', async t=>{
  const s=setup(t)
  for(let i=0;i<3;i++)await s.cmd(counter)
  s.queue.push(json({kind:'suggest',plan,assessment:{status:'BAD_PRIVATE_VALUE'}}),suggestion())
  const r=await s.check()
  assert.equal(r.status,'offered')
  assert.equal(s.calls.length,2)
  assert.match(s.calls[1].messages[0].content,/assessment.status invalid_value/)
  assert.doesNotMatch(JSON.stringify([s.calls[1],r.trace]),/BAD_PRIVATE_VALUE/)
  assert.equal(s.store.list().length,0)
  await s.act(r.suggestion,'reject')
  assert.equal((await s.check()).reason,'cooldown')
  assert.equal(s.calls.length,2)
})

test('budget exhaustion before or during trial preserves the offer and is not a validation failure',async t=>{
  const s=setup(t)
  for(let i=0;i<3;i++)await s.cmd(counter)
  s.queue.push(suggestion())
  const card=(await s.check()).suggestion
  let remaining=0
  const model={name:'offline',enabled:()=>remaining>0,exhausted:()=>!remaining,
    async complete(){
      remaining--
      return create(speech.config)
    }}
  const offline=createApi(s.store,{model})
  t.after(()=>offline.close())
  for(const n of [0,1]){
    remaining=n
    const r=await offline.inject({method:'POST',url:'/api/proactive/feedback',payload:{...ref(card),action:'try'}})
    assert.equal(r.statusCode,429,r.body)
    assert.equal((await s.run('discovery')).last_decision.failure_code,'local_budget_exhausted')
    assert.equal((await s.check()).suggestion.id,card.id)
    assert.equal((await offline.inject('/api/health')).json().model_exhausted,true)
    assert.deepEqual(s.store.list(),[])
  }
  s.queue.push(create(speech.config))
  const preview=(await s.act(card,'try')).suggestion
  assert.equal(preview.status,'preview')
  assert.equal(s.store.list().length,0)
})

test('invalid JSON is repairable once; a bad reference never schedules a structural retry',async t=>{
  const s=setup(t)
  for(let i=0;i<3;i++)await s.cmd(counter)
  s.queue.push({role:'assistant',content:'{'},suggestion({action:'open',target:'A99'}))
  const r=await s.check()
  assert.equal(r.reason,'ambiguous_target')
  const log=JSON.stringify(r.trace.events)
  assert.match(log,/invalid_json/)
  assert.match(log,/unknown_reference/)
  assert.equal((await s.check()).reason,'already_considered')
  assert.equal(s.calls.length,2)
  assert.deepEqual(s.store.list(),[])
})

test('an unexpected post-decision error is reported separately without storing its text or retrying automatically',async t=>{
  const s=setup(t)
  for(let i=0;i<3;i++)await s.cmd(counter)
  const write=s.store.putMeta.bind(s.store)
  s.store.putMeta=(key,value)=>{
    if(key==='considered')throw Error('PRIVATE_DIAGNOSTIC')
    return write(key,value)
  }
  s.queue.push(json({kind:'quiet'}))
  await s.check(true,500)
  const d=(await s.run('discovery')).last_decision
  assert.equal(d.failure_code,'internal_error')
  assert.notEqual(d.reason,'invalid_protocol')
  assert.equal((await s.check()).reason,'already_considered')
  assert.equal(s.calls.length,1)
  assert.doesNotMatch(JSON.stringify(await s.run('traces')),/PRIVATE_DIAGNOSTIC/)
})
