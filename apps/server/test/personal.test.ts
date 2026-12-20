import { fixtureDecision, scripted } from './handoff.ts'
import { paramModel, paramConsent, paramDecision } from './handoff.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRuntime, receiveVersion, TempCommandSchema } from '@lensforge/core'
import { fitness, gallery, coffee, travel, personalExamples } from '@lensforge/core/fixtures'
import { Store, trace } from '../src/store.ts'
import { createApi } from '../src/http.ts'
import { qwen } from '../src/agent.ts'

// Only model outputs are scripted. Fastify, validation, SQLite, app versions and tools run normally.
const answer = (kind = 'answer', message = '离线回答') => ({
  role: 'assistant',
  content: JSON.stringify({ kind, message }),
})
const json = (data) => ({ role: 'assistant', content: JSON.stringify(data) })
const action = (operation, fields = {}) => json({ kind: 'action', operation, ...fields })
const call = (name, args) => ({
  role: 'assistant',
  content: null,
  tool_calls: [
    {
      id: 'offline',
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
})
function setup(t, { withModel = true, file = ':memory:' } = {}) {
  let now = 100000
  const store = new Store(file, () => now)
  const replies = [],
    calls = []
  const model = {
    name: 'offline-personal-double',
    enabled: () => true,
    async complete(messages, tools) {
      const checked = fixtureDecision(messages, tools, calls)
      if (checked) return checked
      calls.push({ messages: structuredClone(messages), tools })
      assert.ok(replies.length, 'unexpected model request')
      const reply = replies.shift()
      if (typeof reply === 'function') return reply()
      if (reply instanceof Error) throw reply
      return scripted(reply, calls, JSON.parse(messages[1].content))
    },
  }
  const api = createApi(store, withModel ? { model } : {})
  t.after(async () => {
    await api.close()
    if (store.db.isOpen) store.db.close()
  })
  const post = async (payload, status = 200) => {
    const res = await api.inject({ url: '/api/chat', method: 'POST', payload })
    assert.equal(res.statusCode, status, res.body)
    return res.json()
  }
  const send = (text, reply, extra = {}) => {
    replies.push(reply)
    return post({ text, ...extra })
  }
  const command = (tool) => post({ text: '卡片操作', tool })
  const events = () => store.db.prepare('SELECT * FROM event_log ORDER BY seq').all()
  const context = () => JSON.parse(calls.at(-1).messages[1].content)
  const list = async () => (await api.inject('/api/tools')).json()
  return {
    store,
    api,
    replies,
    calls,
    post,
    command,
    events,
    send,
    context,
    list,
    advance: (ms) => {
      now += ms
    },
  }
}
const target = ({ id, revision }) => ({ id, revision })
const card = (turn) => {
  assert.equal(turn.kind, 'answer', turn.message)
  assert.equal(turn.tools.length, 1)
  return turn.tools[0]
}

test('shared examples validate, real card commands work without a model across SQLite restart', async (t) => {
  const file = join(mkdtempSync(join(tmpdir(), 'lensforge-personal-')), 'isolated.sqlite')
  for (const v of personalExamples(123).tools) for (const a of v.actions) TempCommandSchema.parse(a.command)
  const s = setup(t, { file, withModel: false })
  const timer = card(await s.command({ kind: 'timer', op: 'start', duration_sec: 30 }))
  assert.equal(timer.deadline_ms, 130000)
  s.advance(913)
  const paused = card(await s.command(timer.actions[0].command))
  assert.equal(paused.remaining_ms, 29087)
  assert.equal((await s.command(timer.actions[0].command)).kind, 'clarify')
  assert.equal(s.events().length, 2)
  s.store.db.close()
  const r = setup(t, { file, withModel: false })
  r.advance(50000)
  assert.deepEqual((await r.list())[0], paused)
  const resumed = card(await r.command(paused.actions[0].command))
  assert.equal(resumed.deadline_ms, 179087)
  r.advance(29086)
  assert.equal((await r.list())[0].status, 'Running')
  r.advance(1)
  assert.equal((await r.list())[0].status, 'Finished')
  assert.equal((await r.command(resumed.actions[0].command)).kind, 'clarify')
  const result = card(await r.command({ kind: 'timer', op: 'query', ...target(resumed) }))
  assert.equal(result.status, 'Finished')
  assert.deepEqual(result.actions, [])
  assert.equal(r.events().length, 4)
  assert.ok(r.events().every((x) => x.source === 'studio.command'))
  assert.equal(r.store.history().length, 6)
  assert.equal(r.store.list().length, 0)
})

test('offline model chooses actual temporary tools, task switch, pause, continue, query and cancel', async (t) => {
  const s = setup(t)
  const a = card(
    await s.send(
      '帮我临时倒计时 3 分钟',
      action('timer.start', { basis: { quote: '3 分钟' }, duration_sec: 180 }),
    ),
  )
  assert.equal(a.deadline_ms, 280000)
  assert.deepEqual(
    s.context().actions.map((d) => d.operation),
    ['timer.start', 'counter.start', 'note.start'],
  )
  s.advance(1159)
  const p = card(await s.send('暂停它', action('timer.pause', { target: 'T1' })))
  assert.equal(s.context().current.focus, 'T1')
  assert.equal(p.remaining_ms, 178841)
  const c = card(
    await s.send(
      '另记一下数量，已经有三件',
      action('counter.start', { basis: { quote: '三' }, label: '数量', value: 3, unit: '件' }),
    ),
  )
  s.advance(7000)
  const resumed = card(await s.send('继续之前那个倒计时', action('timer.resume', { target: 'T1' })))
  assert.equal(s.context().current.focus, 'C1')
  assert.equal(s.context().tools.find((x) => x.ref === 'T1').remaining_ms, p.remaining_ms)
  assert.equal(resumed.deadline_ms, 287000)
  const query = card(await s.send('还有多久', json({ kind: 'query', target: 'T1' })))
  assert.equal(query.revision, resumed.revision)
  const cancelled = card(await s.send('取消这个倒计时', action('timer.cancel', { target: 'T1' })))
  assert.equal(cancelled.status, 'Idle')
  assert.equal(s.events().length, 6)
  assert.equal(s.calls.length, 6)
  assert.ok(
    s
      .events()
      .every((x) => x.source === 'studio.chat' && x.turn_id && JSON.parse(x.result).id === x.target_id),
  )
  assert.deepEqual(s.store.list(), [])
})
test('temporary counter corrects without changing selected HUD, unrelated tools or versions', async (t) => {
  const s = setup(t)
  s.store.save(fitness, trace())
  const hud = { app_id: fitness.app_id, intent: 'auto' }
  const initial = card(
    await s.send('临时记一下已经有四个', action('counter.start', { basis: { quote: '四' }, value: 4 }), hud),
  )
  const add = card(
    await s.send('再加两个', action('counter.add', { basis: { quote: '两' }, target: 'C1', delta: 2 }), hud),
  )
  assert.equal(add.value, 6)
  const fixed = card(
    await s.send(
      '不对，改成5个',
      action('counter.set', { basis: { quote: '5' }, target: 'C1', value: 5 }),
      hud,
    ),
  )
  assert.equal(fixed.value, 5)
  assert.equal((await s.command({ ...fixed.actions[1].command, delta: -6 })).kind, 'clarify')
  assert.equal(card(await s.command(fixed.actions[1].command)).value, 4)
  assert.equal(s.events().length, 4)
  assert.equal(s.store.entries(fitness.app_id).length, 1)
  const change = '目标改成8组，下轮休息60秒，其他不变'
  s.replies.push(paramDecision(change, 8, 60), paramConsent(change))
  assert.equal((await s.post({ ...hud, text: '目标改成8组，下轮休息60秒，其他不变' })).kind, 'modified')
  assert.equal(s.calls.length, 5)
})
test('note correction targets a stable item, unknown items and stale revisions fail without writes', async (t) => {
  const s = setup(t)
  const n = card(await s.send('记一下借投影线', action('note.start', { text: '借投影线' })))
  const next = card(await s.send('再加一条，拿门卡', action('note.append', { target: 'N1', text: '拿门卡' })))
  const fix = {
    op: 'replace',
    ...target(next),
    item_id: n.items[0].id,
    text: '还投影线',
  }
  const result = card(
    await s.send(
      '第一条改成还投影线',
      action('note.replace', { position: '第一条', item: 'N1.1', text: fix.text }),
    ),
  )
  assert.deepEqual(
    result.items.map((i) => i.text),
    ['还投影线', '拿门卡'],
  )
  assert.equal(result.items[0].id, n.items[0].id)
  assert.equal((await s.command({ kind: 'note', ...fix })).kind, 'clarify')
  assert.equal(
    (
      await s.command({
        kind: 'note',
        ...fix,
        ...target(result),
        item_id: randomUUID(),
      })
    ).kind,
    'clarify',
  )
  assert.deepEqual((await s.list())[0], result)
  assert.equal(s.events().length, 3)
  assert.equal(JSON.parse(s.events()[2].result).item_id, n.items[0].id)
  assert.ok(!JSON.stringify(s.store.traces()).includes('投影线'))
  assert.ok(!JSON.stringify(s.events()).includes('投影线'))
})

test('invalid commands, wrong role, fabricated targets and multiple tool calls are not events', async (t) => {
  const s = setup(t)
  for (const tool of [
    { kind: 'timer', op: 'start', duration_sec: 0 },
    { kind: 'counter', op: 'start', value: 1.2 },
    { kind: 'note', op: 'start', text: ' ' },
    { kind: 'timer', op: 'start', duration_sec: 90, source: 'device' },
  ])
    await s.post({ text: 'x', tool }, 400)
  await s.post(
    {
      text: 'x',
      intent: 'create',
      tool: { kind: 'note', op: 'start', text: 'a' },
    },
    400,
  )
  const two = call('temp_counter', { op: 'start', value: 2 })
  two.tool_calls.push(...call('temp_timer', { op: 'start', duration_sec: 3 }).tool_calls)
  for (const r of [
    two,
    call('temp_note', {
      op: 'append',
      text: 'x',
      id: randomUUID(),
      revision: 1,
    }),
    call('validate_and_simulate_app', { schema: fitness.config }),
    call('temp_timer', { op: 'start', duration_sec: 100000 }),
    call('open_app', { app_id: 'unknown' }),
    call('temp_counter', { op: 'start', value: 5, extra: 1 }),
    {
      role: 'assistant',
      content: JSON.stringify({
        kind: 'create',
        message: '假的',
        config: fitness.config,
      }),
    },
  ]) {
    assert.equal((await s.send('帮我看看', r)).kind, 'clarify')
  }
  assert.equal(s.events().length, 0)
  assert.deepEqual(await s.list(), [])
  assert.deepEqual(s.store.list(), [])
})
test('SQLite failure rolls back tool state, event and success trace together', async (t) => {
  const s = setup(t)
  s.store.db.exec("CREATE TRIGGER fail BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT,'no write'); END")
  await s.post({ text: 'x', tool: { kind: 'counter', op: 'start', value: 4 } }, 500)
  assert.deepEqual(await s.list(), [])
  assert.deepEqual(s.events(), [])
  assert.deepEqual(s.store.traces(), [])
})

test('consultation and clarification use bounded recent context without historical schemas or device state', async (t) => {
  const s = setup(t)
  s.store.save(travel, trace())
  await s.post({ text: '打开', app_id: travel.app_id, intent: 'open' })
  await s.send('最早的一条不应重复注入', answer())
  for (let i = 0; i < 8; i++) await s.send('问题' + i + '问'.repeat(800), answer())
  const turn = await s.send('接着说', answer('clarify', '你要了解哪部分？'))
  assert.equal(turn.kind, 'clarify')
  const ctx = s.context()
  assert.equal(ctx.recent.length, 10)
  assert.ok(ctx.recent.at(-1).user.startsWith('问题7'))
  assert.equal(ctx.recent.at(-1).user, '问题7' + '问'.repeat(800))
  assert.doesNotMatch(JSON.stringify(ctx), /护照和签证|input_bindings|traces|delivery_id/)
  assert.equal((await s.send('上一问的第一部分', answer())).kind, 'answer')
  assert.equal(s.context().current.clarification, turn.message)
  assert.equal(s.store.history().length, 12)
  assert.deepEqual(
    s.events().map((e) => e.operation),
    ['open'],
  )
})
test('same layout, different purpose: match by actual operations, read, recommend and open stable version', async (t) => {
  const s = setup(t)
  for (const v of [fitness, gallery]) s.store.save(v, trace())
  const rt = createRuntime(fitness, () => 100)
  for (let i = 0; i < 3; i++) rt.dispatch('primary')
  const { app_id } = fitness
  const read = await s.send('有哪些操作和参数？', json({ kind: 'read_app', target: 'A2' }))
  assert.match(read.message, /90/)
  assert.deepEqual(
    s.context().apps.map((a) => a.ref),
    ['A1', 'A2'],
  )
  const recommended = await s.send(
    '需要记录一个数量并在每次后倒计时，已有合适的吗？',
    json({ kind: 'find_apps', targets: ['A2'] }),
  )
  assert.equal(recommended.kind, 'answer')
  assert.match(recommended.referenced_apps[0].purpose, /启动计时/)
  assert.ok(
    s
      .context()
      .apps.find((x) => x.name === fitness.config.name)
      .operations.includes('timer.start'),
  )
  assert.ok(
    !s
      .context()
      .apps.find((x) => x.name === gallery.config.name)
      .operations.includes('timer.start'),
  )
  assert.equal(s.context().apps.length, 2)
  s.replies.push(json({ evidence: '打开它', kind: 'open_app', target: 'A2' }))
  const opened = await s.post({ text: '打开它', app_id: gallery.app_id })
  assert.equal(opened.kind, 'opened')
  assert.deepEqual(opened.version, fitness)
  assert.equal(s.calls.length, 3)
  assert.deepEqual(receiveVersion(app_id, opened.version, rt.snapshot()).value, rt.snapshot())
  const reused = await s.send(
    '继续用能计数和联动倒计时的那个',
    json({ evidence: '继续用能计数和联动倒计时的那个', kind: 'open_app', target: 'A1' }),
  )
  assert.deepEqual(reused.version, fitness)
  assert.equal(s.store.entries(app_id).length, 1)
  assert.equal(s.store.delivery(app_id), undefined)
  assert.deepEqual(
    s.events().map((x) => x.operation),
    ['read', 'find', 'open', 'open'],
  )
})
test('ambiguous app references require a choice even with a selected HUD, explicit selection is honored', async (t) => {
  const s = setup(t)
  const v = {
    ...fitness,
    app_id: 'other',
    config: { ...fitness.config, app_id: 'other' },
  }
  for (const a of [fitness, v]) s.store.save(a, trace())
  const r = await s.send('打开刚才那个计数工具', json({ kind: 'open_app', target: 'A1' }))
  assert.equal(r.kind, 'clarify')
  assert.equal(r.choices.length, 2)
  const ambiguous = await s.send('有哪些可以用', json({ kind: 'find_apps', targets: ['A1', 'A2'] }))
  assert.equal(ambiguous.choices.length, 2)
  s.replies.push(json({ kind: 'open_app', target: 'A1' }), json({ kind: 'open_app', target: 'A1' }))
  const pronoun = await s.post({ text: '打开它', app_id: v.app_id })
  assert.equal(pronoun.kind, 'clarify')
  assert.equal((await s.post({ text: '打开健身助手', app_id: v.app_id })).kind, 'clarify')
  const chosen = await s.post({
    text: '打开',
    intent: 'open',
    app_id: v.app_id,
  })
  assert.deepEqual(chosen.version, v)
  assert.deepEqual(
    s.events().map((e) => e.operation),
    ['find', 'open'],
  )
})
test('explicit duplicate is clarified, explicit separate creation stays on Builder, no silent temporary change', async (t) => {
  const s = setup(t)
  s.store.save(fitness, trace())
  s.replies.push(json({ kind: 'find_apps', targets: ['A1'] }))
  const found = await s.post({ text: '创建一个健身助手' })
  assert.equal(found.referenced_apps[0].app_id, fitness.app_id)
  assert.equal(s.store.list().length, 1)
  const duplicate = await s.send(
    '创建一个工具',
    call('validate_and_simulate_app', { schema: fitness.config }),
    { intent: 'create' },
  )
  assert.equal(duplicate.kind, 'clarify')
  assert.equal(s.store.list().length, 1)
  s.replies.push(json({ kind: 'build', operation: 'create' }))
  s.calls.separate = true
  const another = await s.send(
    '另建一个健身助手',
    call('validate_and_simulate_app', { schema: fitness.config }),
  )
  assert.equal(another.kind, 'created')
  assert.notEqual(another.version.app_id, fitness.app_id)
  assert.deepEqual(
    s.calls.map((c) => c.tools),
    [false, true, false, true],
  )
  s.replies.push(json({ kind: 'build', operation: 'modify', target: 'A1', scope: 'once' }))
  const r = await s.post({ text: '今天目标改为9组', app_id: fitness.app_id })
  assert.equal(r.kind, 'clarify')
  assert.equal(s.store.read(fitness.app_id).revision, 1)
  assert.equal(s.store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='preferences'").get().n, 0)
})
test('Builder clarification can resume with the original brief, explicit creation uses no classification round', async (t) => {
  const s = setup(t)
  const initial = await s.send('新建一个分步工具', answer('clarify', '每步要多少秒？'), { intent: 'create' })
  assert.equal(initial.pending_task.intent, 'create')
  assert.equal(s.calls.length, 1)
  s.replies.push(
    json({ kind: 'resume_builder' }),
    call('validate_and_simulate_app', { schema: coffee.config }),
  )
  const done = await s.post({ text: '分别30、45、60秒' })
  assert.equal(done.kind, 'created')
  assert.equal(s.calls.length, 3)
  assert.match(s.context().request, /新建一个分步工具/)
  assert.match(s.context().request, /分别30、45、60秒/)
  assert.equal(done.trace.events.filter((e) => e.step === 'model').length, 3)
  assert.equal(done.trace.events.filter((e) => e.step === 'validate_and_simulate_app').length, 2)
  assert.equal(s.store.history().length, 2)
})
test('switching tasks does not approve a pending modification, confirmation retains server checks', async (t) => {
  const s = setup(t)
  s.store.save(coffee, trace())
  const { app_id, config } = coffee
  s.replies.push(call('read_app', { app_id }), {
    role: 'assistant',
    content: JSON.stringify({
      kind: 'modify',
      message: '修改',
      config: { ...config, name: '分段' },
    }),
  })
  const proposal = await s.post({ text: '修改标题', intent: 'modify', app_id })
  assert.equal(proposal.kind, 'confirm')
  const note = await s.send('先帮我记一条备忘，拿电池', action('note.start', { text: '拿电池' }))
  assert.ok(note.tools)
  assert.equal(s.context().pending[0].app, 'A1')
  assert.equal(s.store.entries(app_id).length, 1)
  const decision = await s.api.inject({
    method: 'POST',
    url: '/api/confirm',
    payload: { proposal_id: proposal.proposal.id, accept: true },
  })
  assert.equal(decision.json().version.revision, 2)
  await s.send('现在呢', answer())
  assert.deepEqual(s.context().pending, [])
  assert.deepEqual(
    s.events().map((x) => x.tool),
    ['note'],
  )
})
test('offline Qwen transport uses one JSON-only non-thinking request for personal and native tools for Builder', async (t) => {
  const s = setup(t, { withModel: false })
  const requests = [],
    replies = []
  t.mock.method(globalThis, 'fetch', async (_, opts) => {
    const payload = JSON.parse(opts.body)
    const { result, review } = JSON.parse(payload.messages[1].content)
    if (JSON.parse(payload.messages[1].content).requested_operation === 'create' && !payload.tools)
      return Response.json({ choices: [{ message: fixtureDecision(payload.messages, false) }] })
    if (review === 'comparison') {
      assert.equal(payload.tools, undefined)
      if (result) assert.equal(result.synchronized, false)
      else assert.ok(JSON.parse(payload.messages[1].content).candidate)
      return Response.json({ choices: [{ message: json({ consistent: true }) }] })
    }
    if (result) {
      replies.push(payload)
      return Response.json({
        choices: [
          {
            message: json({
              status: result.status,
              effect: result.effect,
              message: result.effect === 'tool' ? '刚刚记了一次。' : '应用已经建好。',
            }),
          },
        ],
      })
    }
    requests.push(JSON.parse(opts.body))
    return Response.json({
      choices: [
        {
          message:
            requests.length === 1
              ? action('counter.start', { basis: { quote: '一' }, value: 1 })
              : call('validate_and_simulate_app', { schema: fitness.config }),
        },
      ],
    })
  })
  const api = createApi(s.store, {
    model: qwen(
      {
        QWEN_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        DASHSCOPE_API_KEY: 'offline-test',
        QWEN_MODEL: 'qwen3.8-flash',
      },
      () => true,
      () => true,
    ),
  })
  t.after(() => api.close())
  const r = await api.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { text: '先记一次' },
  })
  assert.equal(card(r.json()).value, 1)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].enable_thinking, false)
  assert.equal(requests[0].tools, undefined)
  assert.deepEqual(requests[0].response_format, { type: 'json_object' })
  assert.equal(requests[0].parallel_tool_calls, undefined)
  assert.ok(JSON.parse(requests[0].messages[1].content).actions.some((x) => x.operation === 'counter.start'))
  const created = await api.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { text: '新建一个工具', intent: 'create' },
  })
  assert.equal(created.json().kind, 'created')
  assert.equal(requests.length, 2)
  assert.equal(replies.length, 2)
  assert.equal(r.json().message, '刚刚记了一次。')
  assert.equal(r.json().message_source, 'personal')
  assert.equal(created.json().message, '应用已经建好。')
  assert.deepEqual(
    replies.map((p) => JSON.parse(p.messages[1].content).result.effect),
    ['tool', 'library'],
  )
  for (const p of replies) {
    assert.equal(p.tools, undefined)
    assert.deepEqual(p.response_format, { type: 'json_object' })
    assert.equal(p.model, requests[0].model)
  }
  assert.equal(requests[1].parallel_tool_calls, false)
  assert.equal(requests[1].response_format, undefined)
  assert.deepEqual(
    requests[1].tools.map((t) => t.function.name),
    ['read_app', 'validate_and_simulate_app'],
  )
})

test('an older queried card stays in scope, note previews use original positions and only visible IDs', async (t) => {
  const s = setup(t)
  let n = card(await s.send('新建一条记事，借线', action('note.start', { text: '借线' })))
  for (let i = 2; i <= 7; i++)
    n = card(
      await s.command({
        kind: 'note',
        op: 'append',
        ...target(n),
        text: '条目' + i,
      }),
    )
  await s.command({ kind: 'counter', op: 'start', value: 2 })
  const fix = action('note.replace', { position: '第一条', item: 'N1.1', text: '还线' })
  assert.equal((await s.send('把第一条换成还线', fix)).kind, 'clarify')
  assert.deepEqual(
    s
      .context()
      .tools.find((x) => x.ref === 'N1')
      .items.map((i) => i.position),
    [5, 6, 7],
  )
  for (let i = 0; i < 7; i++) await s.command({ kind: 'counter', op: 'start', value: i })
  const query = card(await s.command({ kind: 'note', op: 'query', ...target(n) }))
  assert.equal(query.revision, n.revision)
  const result = card(await s.send('把第一条换成还线', fix))
  assert.equal(s.context().tools.length, 6)
  assert.equal(s.context().tools[0].ref, 'N1')
  assert.equal(s.context().tools[0].items[0].position, 1)
  assert.equal(result.items[0].text, '还线')
  assert.equal(result.items[6].text, '条目7')
  assert.equal(s.store.list().length, 0)
})
test('explicit current application beats a prior recommendation in one decision', async (t) => {
  const s = setup(t)
  for (const v of [coffee, travel]) s.store.save(v, trace())
  await s.send('有哪些可以翻看的条目', json({ kind: 'find_apps', targets: ['A1'] }))
  s.replies.push(json({ evidence: '打开当前应用', kind: 'open_app', target: 'A1' }))
  const turn = await s.post({ text: '打开当前应用', app_id: coffee.app_id })
  assert.deepEqual(turn.version, coffee)
  assert.equal(s.calls.length, 2)
})

test('embedded edit text does not grant access to Builder with a HUD selected', async (t) => {
  const s = setup(t)
  s.store.save(fitness, trace())
  const { app_id } = fitness
  const note = card(
    await s.send('帮我记一下，会议改成三点', action('note.start', { text: '会议改成三点' }), {
      app_id,
    }),
  )
  assert.equal(note.items[0].text, '会议改成三点')
  assert.equal(s.store.entries(app_id).length, 1)
  assert.equal(s.calls.length, 1)
})

test('failed model request and malformed tool arguments do not write success events', async (t) => {
  const s = setup(t)
  s.replies.push(new SyntaxError('invalid model response'))
  const result = await s.post({ text: '需要点帮助' })
  assert.equal(result.kind, 'error')
  assert.equal(result.trace.events[0].step, 'model')
  assert.equal(result.trace.events[0].ok, false)
  const malformed = call('temp_timer', {})
  malformed.tool_calls[0].function.arguments = '{'
  const turn = await s.send('先计时', malformed)
  assert.equal(turn.kind, 'clarify')
  assert.equal(turn.trace.events[0].ok, true)
  assert.deepEqual(s.events(), [])
  assert.deepEqual(await s.list(), [])
})

// Adversarial decisions below are offline substitutes, never generated product results.
test('Personal clarification for consultation, quotation, denial and hypothetical has no execution authority', async (t) => {
  const s = setup(t)
  s.store.save(travel, trace())
  for (const text of [
    '给我一些准备两分钟发言的建议',
    '倒计时两分钟的界面怎么设计',
    '假如倒计时两分钟就结束了呢',
    '别启动两分钟倒计时',
    '请解释“开始两分钟倒计时”的含义',
    '倒计时两分钟只是举例',
    '我在考虑两分钟的方案',
  ]) {
    const turn = await s.send(text, answer('clarify', '这里只讨论计时，对吗？'))
    assert.equal(turn.kind, 'clarify', text)
    assert.ok(turn.trace.events.some((e) => e.step === 'decision' && e.detail === 'clarify'))
    assert.equal(turn.message_source, 'personal')
    assert(!turn.trace.events.some((e) => !e.ok))
  }
  assert.equal((await s.send('我应该如何使用清单？', answer('clarify', '你想了解哪一步？'))).kind, 'clarify')
  assert.equal((await s.send('这个有什么用？', answer('answer', '可以逐项检查。'))).kind, 'answer')
  assert.equal(
    (await s.send('能连接外部系统吗？', answer('unsupported', '当前不支持。'))).kind,
    'unsupported',
  )
  assert.ok(s.calls.every((c) => !c.tools))
  assert.deepEqual(await s.list(), [])
  assert.deepEqual(s.events(), [])
  assert.equal(s.store.entries(travel.app_id).length, 1)
})
test('registry exposes only executable operations, never physical identities, and rejects hidden commands', async (t) => {
  const s = setup(t)
  const n = card(await s.send('请记下取样', action('note.start', { text: '取样' })))
  assert.deepEqual(
    s.context().actions.map((x) => x.operation),
    ['timer.start', 'counter.start', 'note.start'],
  )
  const timer = card(
    await s.send(
      '开始一分三十秒倒计时',
      action('timer.start', { basis: { quote: '一分三十秒' }, duration_sec: 90 }),
    ),
  )
  const invalid = await s.send('继续计时', action('timer.resume', { target: 'T1' }))
  assert.equal(invalid.kind, 'clarify')
  assert.match(invalid.trace.events.at(-1).detail, /unavailable/)
  const context = s.context()
  assert.ok(!JSON.stringify(context).includes(n.id))
  assert.ok(!JSON.stringify(context).includes(timer.id))
  assert.ok(!JSON.stringify(context).includes(n.items[0].id))
  assert.doesNotMatch(JSON.stringify(context), /revision|item_id|tool_id/)
  assert.deepEqual(context.tools.find((x) => x.ref === 'T1').allowed.sort(), [
    'query',
    'timer.cancel',
    'timer.pause',
  ])
  assert.ok(!context.actions.some((x) => x.operation === 'timer.resume'))
  const replace = context.actions.find((x) => x.operation === 'note.replace')
  assert.equal(replace.binding, 'item')
  assert.deepEqual(replace.required, ['text'])
  assert.equal(replace.fields.text.maxLength, 400)
  for (const d of [
    action('timer.pause', { target: 'N1' }),
    action('timer.pause', { target: 'T1', revision: 1 }),
    action('timer.pause', { target: timer.id }),
    action('timer.pause', { target: 'T2' }),
    action('timer.start', { duration_sec: 500000 }),
    json({ kind: 'query', target: 'T1', op: 'cancel' }),
  ]) {
    assert.equal((await s.send('暂停倒计时', d)).kind, 'clarify')
  }
  assert.equal(s.events().length, 2)
  assert.equal(s.calls.length, 9)
})
test('query cannot mutate, zero delta cannot turn into a query, events distinguish reads from corrections', async (t) => {
  const s = setup(t)
  const start = card(
    await s.send('开始计数，从9开始', action('counter.start', { basis: { quote: '9' }, value: 9 })),
  )
  for (const d of [
    action('counter.add', { target: 'C1', delta: 0 }),
    json({ kind: 'query', target: 'C1', delta: 2 }),
    json({ kind: 'query', target: 'C1', value: 2 }),
  ]) {
    assert.equal((await s.send('我刚才加了2个后总数是多少？', d)).kind, 'clarify')
  }
  assert.deepEqual(card(await s.send('那现在是多少？', json({ kind: 'query', target: 'C1' }))), start)
  const corrected = card(
    await s.send('总数改为八', action('counter.set', { basis: { quote: '八' }, target: 'C1', value: 8 })),
  )
  assert.equal(corrected.value, 8)
  assert.equal(s.context().recent.at(-1).outcome, 'query')
  assert.equal(s.context().recent.at(-2).outcome, 'rejected')
  assert.deepEqual(
    s.events().map((e) => JSON.parse(e.params).effect),
    ['create', 'query', 'correct'],
  )
  assert.ok(s.events().every((e) => JSON.parse(e.params).basis === 'structured_decision'))
  await s.command(corrected.actions[0].command)
  assert.equal(JSON.parse(s.events().at(-1).params).basis, 'direct_command')
  assert.equal(JSON.parse(s.events().at(-1).params).base_revision, corrected.revision)
})
test('rejected history is not editable state, no silent new/append fallback or conflicting item substitution', async (t) => {
  const s = setup(t)
  assert.equal(
    (await s.send('记下周一领书', action('note.append', { target: 'N1', text: '周一领书' }))).kind,
    'clarify',
  )
  assert.equal(
    (await s.send('再添一条，洗车', json({ kind: 'clarify', message: '请确认所需的操作。' }))).kind,
    'clarify',
  )
  assert.equal(s.context().recent[0].outcome, 'rejected')
  assert.doesNotMatch(JSON.stringify(s.context()), /周一领书/)
  assert.deepEqual(await s.list(), [])
  const saved = card(await s.send('帮我记一下，洗车', action('note.start', { text: '洗车' })))
  for (const d of [
    json({ kind: 'clarify', message: '请确认所需的操作。' }),
    action('note.replace', { item: 'N1.1', text: '周二领书' }),
    action('note.replace', { item: 'N1.1', text: '周二' }),
  ]) {
    assert.equal((await s.send('第一条里的周一换成周二', d)).kind, 'clarify')
  }
  assert.deepEqual((await s.list())[0], saved)
  const next = card(await s.send('追加周一领书', action('note.append', { target: 'N1', text: '周一领书' })))
  assert.equal(
    (
      await s.send(
        '第二条改为领券',
        action('note.replace', { position: '第二条', item: 'N1.1', text: '领券' }),
      )
    ).kind,
    'clarify',
  )
  const corrected = card(
    await s.send(
      '第二条的周一改为周三',
      action('note.replace', { item: 'N1.2', span: { before: '周一', after: '周三' }, text: '周三领书' }),
    ),
  )
  assert.equal(corrected.id, next.id)
  assert.deepEqual(
    corrected.items.map((x) => x.id),
    next.items.map((x) => x.id),
  )
  assert.deepEqual(
    corrected.items.map((x) => x.text),
    ['洗车', '周三领书'],
  )
  assert.equal(s.events().length, 3)
  assert.equal(JSON.parse(s.events()[2].result).item_id, next.items[1].id)
})
test('explicit tool references must agree with any supplied labels and creation order', async (t) => {
  const s = setup(t)
  const a = card(
    await s.command({
      kind: 'timer',
      op: 'start',
      duration_sec: 80,
      label: '左侧',
    }),
  )
  s.advance(100)
  const b = card(
    await s.command({
      kind: 'timer',
      op: 'start',
      duration_sec: 70,
      label: '右侧',
    }),
  )
  assert.equal((await s.send('暂停它', answer('clarify', '暂停哪一个？'))).kind, 'clarify')
  assert.equal(
    (await s.send('暂停左侧', action('timer.pause', { label_ref: '左侧', target: 'T1' }))).kind,
    'clarify',
  )
  s.advance(50)
  const paused = card(await s.send('暂停左侧', action('timer.pause', { label_ref: '左侧', target: 'T2' })))
  assert.equal(paused.id, a.id)
  assert.equal(
    (await s.send('最早那个还剩多久', json({ kind: 'query', order: 'oldest', target: 'T2' }))).kind,
    'clarify',
  )
  assert.equal(
    card(await s.send('最早那个还剩多久', json({ kind: 'query', order: 'oldest', target: 'T1' }))).id,
    a.id,
  )
  assert.equal((await s.list()).find((x) => x.id === b.id).revision, 1)
  assert.equal(s.events().length, 4)
})
test('decision snapshot rejects concurrent revision changes including reads and app changes', async (t) => {
  const s = setup(t)
  const a = card(await s.command({ kind: 'counter', op: 'start', value: 3 }))
  const stale = await s.send('再加两个', () => {
    s.store.putTool({
      kind: 'counter',
      id: a.id,
      label: a.label,
      updated_ms: 123,
      revision: 2,
      value: 19,
    })
    return action('counter.add', { basis: { quote: '2' }, target: 'C1', delta: 2 })
  })
  assert.equal(stale.kind, 'clarify')
  assert.equal((await s.list())[0].value, 19)
  assert.equal(
    (
      await s.send('还有多少', () => {
        s.store.putTool({
          kind: 'counter',
          id: a.id,
          label: a.label,
          updated_ms: 124,
          revision: 3,
          value: 20,
        })
        return json({ kind: 'query', target: 'C1' })
      })
    ).kind,
    'clarify',
  )
  s.store.save(travel, trace())
  const conflict = await s.send('继续用勾选条目的那个', () => {
    s.store.save({ ...travel, revision: 2 }, trace())
    return json({ kind: 'open_app', target: 'A1' })
  })
  assert.match(conflict.trace.events.at(-1).detail, /stale_app/)
  assert.equal(s.events().length, 1)
  assert.equal(s.calls.length, 3)
})
test('a valid snapshot is still checked at execution time after timer expiry', async (t) => {
  const s = setup(t)
  await s.command({ kind: 'timer', op: 'start', duration_sec: 2 })
  const result = await s.send('暂停', () => {
    s.advance(2100)
    return action('timer.pause', { target: 'T1' })
  })
  assert.equal(result.kind, 'clarify')
  assert.equal((await s.list())[0].status, 'Finished')
  assert.equal(s.events().length, 1)
})
test('only format errors get one reply-only repair, no protocol switching, no retry after a write', async (t) => {
  const s = setup(t)
  const malformed = { role: 'assistant', content: '{' }
  s.replies.push(malformed, answer('answer', '给出建议'))
  const recovered = await s.post({ text: '有什么建议' })
  assert.equal(recovered.kind, 'answer')
  assert.equal(recovered.trace.events.filter((e) => e.step === 'repair').length, 1)
  assert.equal(s.calls.length, 2)
  s.replies.push(malformed, malformed)
  assert.equal((await s.post({ text: '继续说明' })).kind, 'clarify')
  assert.equal(s.calls.length, 4)
  s.replies.push(malformed, action('timer.start', { duration_sec: 60 }))
  assert.equal((await s.post({ text: '开始一分钟计时' })).kind, 'clarify')
  assert.equal(s.calls.length, 6)
  assert.equal(
    (await s.send('开始一分钟计时', call('temp_timer', { op: 'start', duration_sec: 60 }))).kind,
    'clarify',
  )
  assert.equal(s.calls.length, 7)
  assert.equal(s.events().length, 0)
  const ok = await s.send(
    '开始一分钟计时',
    action('timer.start', { basis: { quote: '一分钟' }, duration_sec: 60 }),
  )
  assert.equal(ok.tools[0].status, 'Running')
  assert.equal(s.calls.length, 8)
  assert.equal(s.events().length, 1)
  s.store.db.exec(
    "CREATE TRIGGER fail_model_turn BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT,'no write'); END",
  )
  s.replies.push(action('timer.pause', { target: 'T1' }))
  await s.post({ text: '暂停' }, 500)
  assert.equal(s.calls.length, 9)
  assert.equal((await s.list())[0].status, 'Running')
  assert.equal(s.events().length, 1)
})
test('an unrelated decision cannot persist preferences or continue Builder without a valid task', async (t) => {
  const s = setup(t)
  assert.equal((await s.send('继续吧', json({ kind: 'resume_builder' }))).kind, 'clarify')
  await s.send('新建一个计数工具', answer('clarify', '初始值是多少？'))
  const cancelled = await s.send('不用了，取消吧', json({ kind: 'resume_builder' }))
  assert.equal(cancelled.kind, 'clarify')
  assert.equal(s.calls.length, 3)
  assert.deepEqual(s.store.list(), [])
  assert.deepEqual(s.events(), [])
})

test('content reference binds only a unique matching note, no arbitrary parent or forced version', async (t) => {
  const s = setup(t)
  const note = card(await s.command({ kind: 'note', op: 'start', text: '向柜台领取发票' }))
  await s.command({
    kind: 'note',
    op: 'append',
    ...target(note),
    text: '给客户寄送文件',
  })
  const fix = action('note.replace', { item: 'N1.1', text: '联系仓库' })
  for (const text of [
    '把给客户寄送文件改为联系仓库',
    '把向前台领取发票改为联系仓库',
    '把不存在的条目改为联系仓库',
  ]) {
    assert.equal((await s.send(text, fix)).kind, 'clarify')
  }
  assert.equal(
    (
      await s.send(
        '把领取发票改为联系仓库',
        action('note.replace', {
          item: 'N1.1',
          target: 'N2',
          text: '联系仓库',
        }),
      )
    ).kind,
    'clarify',
  )
  // Locating a unique suffix is insufficient to drop the preceding words.
  const before = s.store.tool(note.id)
  assert.equal((await s.send('把领取发票改为联系仓库', fix)).kind, 'clarify')
  const whole = '把领取发票那条改为联系仓库'
  const foreign = action('note.replace', {
    item: 'N1.1',
    target: 'N2',
    text: '联系仓库',
  })
  assert.equal((await s.send(whole, foreign)).kind, 'clarify')
  assert.deepEqual(s.store.tool(note.id), before)
  assert.equal(s.events().length, 2)
  const updated = card(
    await s.send(
      whole,
      action('note.replace', {
        item: 'N1.1',
        text: '联系仓库',
        span: { whole: true, before: '领取发票', selector: '领取发票那条', after: '联系仓库' },
      }),
    ),
  )
  assert.equal(updated.id, note.id)
  assert.deepEqual(
    updated.items.map((x) => x.text),
    ['联系仓库', '给客户寄送文件'],
  )
  assert.equal(updated.items[0].id, note.items[0].id)
  assert.deepEqual(updated.items[1], before.items[1])
  assert.equal(s.events().length, 3)
})
test('a bounded snapshot does not falsely establish that only one object exists', async (t) => {
  const s = setup(t)
  await s.command({ kind: 'timer', op: 'start', duration_sec: 32 })
  for (let i = 0; i < 5; i++) await s.command({ kind: 'counter', op: 'start', value: i })
  await s.command({ kind: 'timer', op: 'start', duration_sec: 31 })
  const result = await s.send('暂停它', action('timer.pause', { target: 'T1', order: 'oldest' }))
  assert.equal(result.kind, 'clarify')
  assert.equal(s.context().tools.length, 6)
  assert.equal(s.context().totals.timer, 2)
  assert.equal(s.events().length, 7)
})
test('invalid command data and model abstention are distinct from successful signed deltas', async (t) => {
  const s = setup(t)
  await s.command({ kind: 'counter', op: 'start', value: 10 })
  for (const [text, d] of [
    ['倒计时两分钟', action('timer.start', { duration_sec: '2' })],
    ['记下：倒计时三分钟', json({ kind: 'clarify', message: '请确认所需的操作。' })],
    ['倒计时五秒还是六秒', json({ kind: 'clarify', message: '请确认所需的操作。' })],
    ['再加三次', json({ kind: 'clarify', message: '请确认所需的操作。' })],
    ['这条不用记', json({ kind: 'clarify', message: '请确认所需的操作。' })],
    ['改成7个', json({ kind: 'clarify', message: '请确认所需的操作。' })],
    ['我想了解计数器', json({ kind: 'clarify', message: '请确认所需的操作。' })],
  ]) {
    assert.equal((await s.send(text, d)).kind, 'clarify', text)
  }
  assert.equal(
    card(await s.send('减三次', action('counter.add', { basis: { quote: '三' }, target: 'C1', delta: -3 })))
      .value,
    7,
  )
  assert.equal(s.events().length, 2)
})
test('scope guards are traced and distinct from successful deterministic edits and card commands', async (t) => {
  const s = setup(t, { withModel: false })
  s.store.save(fitness, trace())
  for (const text of ['这次目标改成九组', '今天休息改成2分钟']) {
    const turn = await s.post({ text, app_id: fitness.app_id })
    assert.equal(turn.trace.events.at(-1).step, 'guard')
    assert.equal(turn.trace.events.at(-1).ok, false)
    assert.equal(turn.kind, 'clarify')
  }
  assert.deepEqual(s.store.read(fitness.app_id), fitness)
  assert.deepEqual(s.events(), [])
  assert.equal(s.calls.length, 0)
})

test('direct requests can be polite, and each duration representation must agree with the saved deadline', async (t) => {
  const s = setup(t)
  const samples = [
    ['帮我倒计时一分半', 90, '一分半'],
    ['倒计时一个半小时', 5400, '一个半小时'],
    ['能帮我倒计时两分钟吗？', 120, '两分钟'],
    ['请开始两分半（150秒）的倒计时', 150, '两分半'],
    ['可以给我设个半小时的倒计时吗?', 1800, '半小时'],
    ['收拾完桌面再走，临时计时四分零五秒就好。', 245, '四分零五秒'],
  ]
  for (const [text, seconds, quote] of samples) {
    const result = card(
      await s.send(text, action('timer.start', { basis: { quote }, duration_sec: seconds })),
    )
    assert.equal(result.status, 'Running')
    assert.equal(result.deadline_ms, 100000 + seconds * 1000)
  }
  assert.equal(s.events().length, samples.length)
  assert.equal(s.calls.length, samples.length)
})

test('timer mentions, UI questions, quotations and inconsistent or incomplete durations do not authorize starts', async (t) => {
  const s = setup(t)
  const samples = [
    ['倒计时五分钟只是个例子', 300],
    ['计时三分钟的按钮在哪里', 180],
    ['倒计时四分钟这几个字要放大', 240],
    ['屏幕上显示的是，计时九十秒', 90],
    ['可以给我介绍一下半小时倒计时吗？', 1800],
    ['能帮我倒计时九十秒吗？先别操作', 90],
    ['“给我计时半分钟”', 30],
    ['请开始两分半（120秒）的倒计时', 150],
    ['计时一分半', 60],
    ['开始一分钟两分钟倒计时', 180],
    ['倒计时3.5分钟', 300],
  ]
  for (const [text, seconds] of samples) {
    const r = await s.send(text, json({ kind: 'clarify', message: '请确认所需的操作。' }))
    assert.equal(r.kind, 'clarify', text)
    assert.equal(r.message_source, 'personal')
    assert.ok(r.trace.events.some((e) => e.step === 'decision' && e.detail === 'clarify'))
    assert.ok(!r.trace.events.some((e) => !e.ok))
  }
  const reply = await s.send('半分钟的倒计时适合放在页面哪个位置？', answer())
  assert.equal(reply.kind, 'answer')
  assert.equal(s.calls.length, samples.length + 1)
  assert.deepEqual(s.events(), [])
  assert.deepEqual(await s.list(), [])
})

test('note bodies can contain negations, numbers, quotes and commands without triggering app or hardware checks', async (t) => {
  const s = setup(t)
  s.store.save(fitness, trace())
  const hud = { app_id: fitness.app_id, intent: 'auto' }
  for (const [text, body] of [
    ['请记下：明天不用带电脑', '明天不用带电脑'],
    ['帮我记一下：给妈妈买两盒牛奶', '给妈妈买两盒牛奶'],
    ['记一句\n明天别忘了拍照，检查3张样片。', '明天别忘了拍照，检查3张样片。'],
    ['写下「现在还剩多少？不要启动倒计时」', '现在还剩多少？不要启动倒计时'],
    ['新建一条记事，打开应用后把目标改成9组', '打开应用后把目标改成9组'],
  ]) {
    const note = card(await s.send(text, action('note.start', { text: body }), hud))
    assert.equal(note.items[0].text, body)
    assert.equal(s.context().request, text)
  }
  assert.equal(s.events().length, 5)
  assert.deepEqual(s.store.read(fitness.app_id), fitness)
  assert.ok(s.calls.every((c) => c.tools === false))
})

test('numeric and quoted payloads cannot authorize another effect or an abbreviated note', async (t) => {
  const s = setup(t)
  s.store.save(travel, trace())
  const first = card(await s.command({ kind: 'counter', op: 'start', value: 3 }))
  for (const [text, d] of [
    ['帮我记一下：给妈妈买两盒牛奶', action('note.start', { payload: '给妈妈买两盒牛奶', text: '牛奶' })],
    ['帮我记一下去前台取三张票', action('note.start', { payload: '去前台取三张票', text: '取三张票' })],
    ['记一下：备好1.5米线缆', action('note.start', { text: '备好15米线缆' })],
    [
      '记下：发货到北门，收货前电话确认',
      action('note.start', { payload: '发货到北门，收货前电话确认', text: '发货到北门' }),
    ],
    ['不用记下：周末集合', json({ kind: 'clarify', message: '请确认所需的操作。' })],
    ['“记一下：资料存档”', json({ kind: 'clarify', message: '请确认所需的操作。' })],
  ])
    assert.equal((await s.send(text, d)).kind, 'clarify', text)
  assert.deepEqual(await s.list(), [first])
  assert.equal(s.events().length, 1)
})

test('append and replace preserve all qualifiers and the payload cannot select its own parent', async (t) => {
  const s = setup(t)
  const n = card(
    await s.command({
      kind: 'note',
      op: 'start',
      title: '备料',
      text: '周一发货',
    }),
  )
  const append = (text) => action('note.append', { target: 'N1', text })
  const replace = (text) => action('note.replace', { position: '第一条', item: 'N1.1', text })
  const body = '不带电池，带2条线'
  s.calls.audit = { note_result: body }
  assert.equal((await s.send('再添一条：' + body, append('带2条线'))).kind, 'clarify')
  s.calls.audit = { note_result: '周五发货，分两批' }
  assert.equal((await s.send('第一条改成周五发货，分两批', replace('周五发货'))).kind, 'clarify')
  s.calls.audit = { note_result: '周三发货' }
  assert.equal((await s.send('第一条的周一改为周三', replace('周三'))).kind, 'clarify')
  s.calls.audit = {}
  assert.deepEqual(await s.list(), [n])
  const fixed = card(
    await s.send(
      '第一条里的周一换成周四',
      action('note.replace', { item: 'N1.1', text: '周四发货', span: { before: '周一', after: '周四' } }),
    ),
  )
  assert.equal(fixed.items[0].text, '周四发货')
  const added = card(await s.send('再添一条：' + body, append(body)))
  assert.equal(added.items[1].text, body)
  const edited = card(await s.send('第一条改成周五发货，分两批', replace('周五发货，分两批')))
  assert.deepEqual(
    edited.items.map((x) => x.text),
    ['周五发货，分两批', body],
  )
  const literal = card(await s.send('第一条改为：不要发货，等通知', replace('不要发货，等通知')))
  assert.equal(literal.items[0].text, '不要发货，等通知')
  await s.command({ kind: 'note', op: 'start', title: '收件', text: '先签收' })
  const before = await s.list()
  for (const choice of [
    answer('clarify', '要放在哪一份记事？'),
    action('note.append', { target: 'N1', label_ref: '备料', text: '收件' }),
  ]) {
    assert.equal((await s.send('追加一条：收件', choice)).kind, 'clarify')
    assert.deepEqual(await s.list(), before)
    assert.equal(s.events().length, 6)
  }
  // Even a mistaken choice of a valid parent resolves only by the selected ref.
  const actual = card(await s.send('追加一条：收件', append('收件')))
  assert.equal(actual.id, before[0].id)
  assert.equal(actual.items.at(-1).text, '收件')
  assert.deepEqual(
    (await s.list()).find((x) => x.id === n.id),
    before.find((x) => x.id === n.id),
  )
  assert.equal(s.events().length, 7)
})

test('only blank optional note titles are omitted from structured model decisions', async (t) => {
  const s = setup(t)
  const request = '请记下：到服务台登记两人。'
  const text = '到服务台登记两人。'
  s.calls.audit = { note_result: text }
  for (const fields of [
    { title: '', text: '  ' },
    { title: '' },
    { title: null, text },
    { title: false, text },
    { title: '字'.repeat(41), text },
    { title: '', text, extra: true },
    { title: ' ', text, revision: 1 },
    { title: '', text: '登记两人。' },
  ])
    assert.equal((await s.send(request, action('note.start', fields))).kind, 'clarify')
  assert.deepEqual(s.events(), [])
  assert.deepEqual(await s.list(), [])
  for (const title of ['', ' \t\n　', '登记事项']) {
    const turn = await s.send(request, action('note.start', { title, text }))
    const n = card(turn)
    assert.equal(n.title, title.trim() || '临时记事')
    assert.equal(n.items[0].text, text)
    assert.equal(
      turn.trace.events.some((e) => e.detail.includes('空标题')),
      !title.trim(),
    )
  }
  assert.equal(s.events().length, 3)
  await s.post({ text: '卡片操作', tool: { kind: 'note', op: 'start', title: '', text } }, 400)
  assert.equal(
    (await s.send('帮我计数，从三开始', action('counter.start', { label: '', value: 3 }))).kind,
    'clarify',
  )
  assert.equal(s.events().length, 3)
})

test('extra note parent must match the visible item, preserving strict fields, identity and original-content checks', async (t) => {
  const s = setup(t)
  const a = card(await s.command({ kind: 'note', op: 'start', text: '收好蓝伞' }))
  const b = card(await s.command({ kind: 'note', op: 'start', text: '收好雨衣' }))
  const before = await s.list()
  const input = '把收好蓝伞换成归还蓝伞'
  const d = { item: 'N2.1', target: 'N2', text: '归还蓝伞' }
  for (const override of [
    { target: 'N1' },
    { target: 'N20' },
    { target: a.id },
    { target: null },
    { target: '' },
    { target: ['N2'] },
    { item: 'N2.2' },
    { item: 'N1.1' },
    { item: undefined },
    { item: a.items[0].id },
    { text: undefined },
    { text: ' ' },
    { title: '' },
    { unexpected: 1 },
    { revision: 1 },
    { id: a.id },
    { item_id: a.items[0].id },
  ]) {
    const turn = await s.send(input, action('note.replace', { ...d, ...override }))
    assert.equal(turn.kind, 'clarify', JSON.stringify(override))
    assert.equal(
      turn.trace.events.some((e) => e.step === 'tool'),
      false,
    )
  }
  assert.deepEqual(await s.list(), before)
  assert.equal(s.events().length, 2)
  const ok = await s.send(input, action('note.replace', d))
  const result = card(ok)
  assert.equal(result.id, a.id)
  assert.equal(result.items[0].id, a.items[0].id)
  assert.equal(result.items[0].text, d.text)
  assert.equal(result.revision, 2)
  assert.deepEqual(
    (await s.list()).find((x) => x.id === b.id),
    b,
  )
  assert.ok(ok.trace.events.some((e) => e.detail.includes('已核对条目归属')))
  assert.equal(s.events().length, 3)
})

test('matching redundant parent cannot bypass original text checks or a concurrent note revision', async (t) => {
  const s = setup(t)
  const a = card(await s.command({ kind: 'note', op: 'start', text: '周二寄出包裹' }))
  const b = card(
    await s.command({
      kind: 'note',
      op: 'append',
      ...target(a),
      text: '保留单号',
    }),
  )
  const d = action('note.replace', {
    item: 'N1.1',
    target: 'N1',
    text: '周五寄出包裹',
    span: { before: '周二', after: '周五' },
  })
  const bad = await s.send('把第一条里的周三换成周五', d)
  assert.match(bad.trace.events.at(-1).detail, /item_conflict/)
  assert.deepEqual(await s.list(), [b])
  const prompt = '把第一条里的周二换成周五'
  const concurrent = structuredClone(s.store.tool(a.id))
  concurrent.revision++
  concurrent.items[1].text = '已收到回执'
  const stale = await s.send(prompt, () => {
    s.store.putTool(concurrent)
    return d
  })
  assert.equal(stale.kind, 'clarify')
  assert.match(stale.message, /版本/)
  assert.deepEqual(s.store.tool(a.id), concurrent)
  assert.equal(s.events().length, 2)
  const next = card(await s.send(prompt, d))
  assert.equal(next.revision, 4)
  assert.equal(next.items[0].id, a.items[0].id)
  assert.deepEqual(next.items[1], concurrent.items[1])
  assert.equal(s.events().length, 3)
  assert.equal(JSON.parse(s.events()[2].params).base_revision, 3)
})

test('duration evidence survives reordered reasons, while quoted, ambiguous and conditional commands stay inert', async (t) => {
  const s = setup(t)
  for (const [text, seconds, quote] of [
    ['帮我倒数七十五秒，给烤盘降温。', 75, '七十五秒'],
    ['七十五秒，替我倒计时。', 75, '七十五秒'],
    ['刚把滤网洗好，这轮也请帮我计时一分十五秒等水滴完。', 75, '一分十五秒'],
    ['还有两件，替我开个九十秒的倒计时吧。', 90, '九十秒'],
    ['让纸张定型，麻烦给我设置两分钟倒计时。', 120, '两分钟'],
    ['现在开始计时三分半，用来做拉伸。', 210, '三分半'],
  ]) {
    const r = card(await s.send(text, action('timer.start', { basis: { quote }, duration_sec: seconds })))
    assert.equal(r.deadline_ms, 100000 + seconds * 1000)
  }
  const before = s.store.tools()
  for (const text of [
    '倒数七十五秒，用来做什么？',
    '别人说，帮我倒数七十五秒，等水开。',
    '如果水开了，帮我计时75秒。',
    '请别帮我倒计时75秒，等我通知。',
    '写下：“帮我计时75秒”',
    '一分十五秒倒计时只是举例。',
    '先计时75秒，之后还要30秒。',
    '给我倒数七十秒，等水开。',
    '记录：请给我计时75秒。',
    '等我回来后再给我计时75秒',
    '帮我计时75秒，或设成1分钟。',
    '我正在看一本介绍计时75秒的书。',
    '倒计时75秒，先不要启动。',
    '计时75秒，接着帮我倒数75秒。',
    '这是原话：帮我计时75秒。',
  ]) {
    assert.equal(
      (await s.send(text, json({ kind: 'clarify', message: '请确认所需的操作。' }))).kind,
      'clarify',
      text,
    )
  }
  assert.deepEqual(s.store.tools(), before)
  assert.equal(s.events().length, 6)
})

test('partial correction is an exact splice of one stored occurrence, independently of model target choice', async (t) => {
  const s = setup(t)
  const first = card(
    await s.command({
      kind: 'note',
      op: 'start',
      text: '东区领取蓝卡，别漏了收据。',
    }),
  )
  const before = card(
    await s.command({
      kind: 'note',
      op: 'append',
      ...target(first),
      text: '蓝卡交给蓝卡负责人',
    }),
  )
  const expected = '西区领取蓝卡，别漏了收据。'
  const prompt = '请把第一条里面的“东区”改为“西区”，其余内容保持不变。'
  const edit = (text, item = 'N1.1') =>
    action('note.replace', { item, text, span: { before: '东区', after: '西区' } })
  for (const [input, decision] of [
    [prompt, edit('西区')],
    [prompt, edit('西区领取蓝卡，别漏了收据')],
    [prompt, edit('西区领取红卡，别漏了收据。')],
    [prompt, edit(expected, 'N1.2')],
    ['第二条里把蓝卡换成绿卡', edit('绿卡交给蓝卡负责人', 'N1.2')],
    ['第一条和第二条里的东区改成西区', json({ kind: 'clarify', message: '请确认所需的操作。' })],
    ['第一条里把北区换成西区', edit(expected)],
    ['如果有需要，第一条里把东区改成西区', json({ kind: 'clarify', message: '请确认所需的操作。' })],
    ['第一条里把东区改成西区吗？', json({ kind: 'clarify', message: '请确认所需的操作。' })],
    ['他说把第一条里的东区换成西区', json({ kind: 'clarify', message: '请确认所需的操作。' })],
    ['不要把第一条里的东区改为西区', json({ kind: 'clarify', message: '请确认所需的操作。' })],
  ])
    assert.equal((await s.send(input, decision)).kind, 'clarify', input)
  assert.deepEqual(s.store.tool(before.id).items, before.items)
  const done = card(
    await s.send(
      prompt,
      action('note.replace', { item: 'N1.1', text: expected, span: { before: '东区', after: '西区' } }),
    ),
  )
  assert.deepEqual(done.items, [{ ...before.items[0], text: expected }, before.items[1]])
  assert.equal(done.revision, 3)
  assert.equal(s.events().length, 3)
})

test('a trailing purpose does not grant or revoke permission; refusals never become behavior evidence', async (t) => {
  const s = setup(t)
  const start = json({ kind: 'clarify', message: '请确认所需的操作。' })
  for (const text of [
    '我没让你帮我倒数45秒。',
    '倒数四十五秒，这只是个比方。',
    '不要倒数45秒后再开始。',
    '有人说，帮我倒数45秒。',
    '如果要计时45秒，应该怎么做？',
    '倒数45秒还是30秒？',
  ]) {
    assert.equal((await s.send(text, start)).kind, 'clarify', text)
  }
  assert.deepEqual(s.events(), [])
  assert.deepEqual(s.store.tools(), [])
  assert.deepEqual((await s.api.inject('/api/discovery')).json().candidates, [])
  for (const [text, quote] of [
    ['倒数四十五秒后我去取样。', '四十五秒'],
    ['帮我倒计时45秒，之后我来处理。', '45秒'],
  ]) {
    const timer = card(await s.send(text, action('timer.start', { duration_sec: 45, basis: { quote } })))
    assert.equal(timer.deadline_ms, 145000)
  }
})

test('unqualified partial correction cannot turn into a destructive rewrite', async (t) => {
  const s = setup(t)
  const a = card(
    await s.command({
      kind: 'note',
      op: 'start',
      text: '南区取号，再去窗口签字。',
    }),
  )
  const b = card(
    await s.command({
      kind: 'note',
      op: 'append',
      ...target(a),
      text: '取快递',
    }),
  )
  const replace = (text) => action('note.replace', { item: 'N1.1', text })
  for (const [input, wrong] of [
    ['把南区换成北区。', '北区'],
    ['把签字换成缴费。', '缴费'],
    ['把取号改成问询。', '问询'],
    ['把南区换成北区。', '北区取号。'],
  ]) {
    assert.equal((await s.send(input, replace(wrong))).kind, 'clarify')
    assert.deepEqual(s.store.tool(b.id).items, b.items)
  }
  const expected = '北区取号，再去窗口签字。'
  const next = card(
    await s.send(
      '把南区换成北区。',
      action('note.replace', { item: 'N1.1', text: expected, span: { before: '南区', after: '北区' } }),
    ),
  )
  assert.deepEqual(next.items, [{ ...b.items[0], text: expected }, b.items[1]])
  assert.equal(next.revision, 3)
})

test('a trailing object is still a fragment even after a location or recipient', async (t) => {
  const s = setup(t)
  const a = card(await s.command({ kind: 'note', op: 'start', text: '给邻居送鲜花' }))
  const b = card(
    await s.command({
      kind: 'note',
      op: 'append',
      ...target(a),
      text: '交停车费',
    }),
  )
  const update = (text) =>
    action('note.replace', { item: 'N1.1', text, span: { before: '鲜花', after: '水果' } })
  const before = s.store.tool(b.id)
  assert.equal((await s.send('把鲜花换成水果', update('水果'))).kind, 'clarify')
  assert.deepEqual(s.store.tool(b.id), before)
  const result = card(await s.send('把鲜花换成水果', update('给邻居送水果')))
  assert.equal(result.items[0].text, '给邻居送水果')
  assert.deepEqual(result.items[1], b.items[1])
})

test('a partial note edit keeps the recipient or place regardless of suffix length and item count', async (t) => {
  for (const [prefix, old, next] of [
    ['给队友', '预订返程车票', '换早班车'],
    ['在西门', '领取工作证', '归还钥匙'],
    ['从港口', '出发前往南岸', '返回住处'],
  ]) {
    const s = setup(t)
    const a = card(await s.command({ kind: 'note', op: 'start', text: prefix + old }))
    const b = card(
      await s.command({
        kind: 'note',
        op: 'append',
        ...target(a),
        text: '取快递',
      }),
    )
    const before = s.store.tool(b.id)
    const edit = (text, item = 'N1.1') =>
      action('note.replace', { item, text, span: { before: old, after: next } })
    const request = '把' + old + '改成' + next
    for (const decision of [edit(next), edit(prefix + next, 'N1.2')]) {
      assert.equal((await s.send(request, decision)).kind, 'clarify')
      assert.deepEqual(s.store.tool(b.id), before)
      assert.equal(s.events().length, 2)
    }
    const saved = card(await s.send(request, edit(prefix + next)))
    assert.deepEqual(saved.items, [{ ...b.items[0], text: prefix + next }, b.items[1]])
    assert.equal(saved.revision, 3)
    assert.equal(s.events().length, 3)
  }
})

test('known semantic errors are executable low-risk decisions, not evidence of model understanding', async (t) => {
  for (const [text, d] of [
    ['帮我记一下：给妈妈买两盒牛奶', action('counter.start', { value: 2 })],
    ['写下：再加两次', action('counter.add', { target: 'C1', delta: 2 })],
    ['第二条改为：准备7份', action('counter.set', { target: 'C1', value: 7 })],
    ['请记下：打开清单', json({ kind: 'open_app', target: 'A1' })],
    ['请记下：倒计时半小时', action('timer.start', { duration_sec: 1800 })],
    ['帮我记一下去前台取三张票', action('counter.start', { value: 3 })],
    ['倒计时两分钟', action('timer.start', { basis: { quote: '两分钟' }, duration_sec: 2 })],
    ['我刚才加了2个后总数是多少？', action('counter.add', { target: 'C1', delta: 2 })],
    ['我刚才加了2个后总数是多少？', action('counter.set', { target: 'C1', value: 2 })],
    ['我应该如何使用清单？', json({ kind: 'open_app', target: 'A1' })],
  ]) {
    const s = setup(t)
    s.store.save(travel, trace())
    await s.command({ kind: 'counter', op: 'start', value: 3 })
    const r = await s.send(text, d)
    const raw = JSON.parse(d.content)
    assert.equal(s.events().length, 2)
    assert.equal(s.store.entries(travel.app_id).length, 1)
    if (raw.kind === 'open_app') assert.equal(r.version.app_id, travel.app_id)
    else if (raw.operation === 'timer.start') assert.equal(r.tools[0].duration_sec, raw.duration_sec)
    else assert.equal(r.tools[0].value, raw.value ?? 3 + raw.delta)
  }
})
