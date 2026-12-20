import test from 'node:test'
import assert from 'node:assert/strict'
import { createApi } from '../src/http.ts'
import { Store } from '../src/store.ts'
import { preferences } from '../src/memory.ts'

// Pass literal protocol messages to Fastify. No inferred evidence, authority or verdict.
function session(t) {
  const store = new Store(':memory:')
  const calls = []
  let decision
  const model = {
    name: 'literal',
    enabled: () => true,
    resultReplies: true,
    async complete(messages) {
      const input = JSON.parse(messages[1].content)
      calls.push(input)
      const reply = input.result
        ? {
            status: input.result.status,
            effect: input.result.effect,
            message: '测试回执 ' + input.result.status,
          }
        : decision.shift()
      return { role: 'assistant', content: JSON.stringify(reply) }
    },
  }
  const api = createApi(store, { personalModel: model, builderModel: model })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  async function send(text, raw, intent = 'auto') {
    decision = Array.isArray(raw) ? raw : [raw]
    const res = await api.inject({ url: '/api/chat', method: 'POST', payload: { text, intent } })
    assert.equal(res.statusCode, 200)
    return res.json()
  }
  return { store, send, calls, events: () => store.db.prepare('select count(*) n from event_log').get().n }
}
const timer = (duration_sec, basis) => ({ kind: 'action', operation: 'timer.start', duration_sec, basis })
const failures = (r) => r.trace.events.filter((e) => !e.ok).map((e) => e.detail)

test('final duration is independent of optional legacy excerpts or calculations', async (t) => {
  const s = session(t)
  const cases = [
    ['平时50秒，但这次90秒', { quote: '90秒' }],
    ['90秒一次，架上有3本书，旧设置是15秒', { quote: '90秒' }],
    ['帮我计时1.5分钟', { quote: '1.5分钟' }],
    ['帮我计时1分30秒', { quote: '1分30秒' }],
    ['每段45秒，连续2段合计计时', { calc: 'multiply', left: { quote: '45秒' }, right: { quote: '2' } }],
  ]
  for (const [text, basis] of cases) {
    const r = await s.send(text, timer(90, basis))
    assert(r.tools, text + JSON.stringify(failures(r)))
    assert.equal(r.tools[0].duration_sec, 90)
    assert.equal(s.calls.at(-1).result.status, 'completed')
    assert.equal(r.message_source, 'personal')
  }
  assert.equal(s.events(), cases.length)
  assert.equal(s.calls.length, 2 * cases.length)
  for (const [text, basis, n] of [
    ['90秒', { quote: '90秒' }, 30],
    ['1.5分钟', { quote: '5分钟' }, 300],
  ]) {
    assert.equal((await s.send(text, timer(n, basis))).tools[0].duration_sec, n)
  }
  const writes = s.events()
  assert.equal(writes, cases.length + 2)
  for (const [text, basis, n] of [
    ['2分钟', { tool: 'T99' }, 120],
    ['2分钟', { memory: 0 }, 120],
  ]) {
    const r = await s.send(text, timer(n, basis))
    assert.deepEqual(failures(r), ['stale_reference'])
    assert.equal(s.events(), writes)
    assert.equal(s.calls.at(-1).result.status, 'no_action')
  }
})
test('confirmed memory, explicitly adopted answer and live tool are separate sources', async (t) => {
  const s = session(t)
  const data = { scope: '烘焙', key: '静置时长', value: '50秒' }
  await s.send('通常静置多久？', { kind: 'answer', message: '可以先试试半分钟。' })
  const a = await s.send('那就按你的建议计时', timer(30, { speaker: 'answer', ref: 'H1', quote: '半分钟' }))
  assert.equal(a.tools[0].duration_sec, 30)
  const b = await s.send('再开个一样长的', timer(30, { tool: 'T1' }))
  assert.notEqual(a.tools[0].id, b.tools[0].id)
  const draft = await s.send('请记住烘焙默认静置50秒', { kind: 'memory', action: 'set', data })
  assert.deepEqual(preferences(s.store), [])
  assert(draft.memory_review)
  const save = await s.send('按原方案保存', [
    { kind: 'resolve', action: 'accept', subject: 'memory' },
    { quote: '按原方案保存', action: 'memory', reference: 'presented', unconditional: true, unchanged: true },
  ])
  assert.equal(preferences(s.store)[0]?.value, data.value, JSON.stringify(failures(save)))
  assert.equal((await s.send('给第3盘按惯例计时', timer(50, { memory: 0 }))).tools[0].duration_sec, 50)
  assert.equal((await s.send('第4盘这次90秒', timer(90, { quote: '90秒' }))).tools[0].duration_sec, 90)
  assert.equal(preferences(s.store)[0].value, data.value)
})
test('selected note position never comes from replacement payload; unmatched item and stale parent do not write', async (t) => {
  const s = session(t)
  await s.send('记一下交接', { kind: 'action', operation: 'note.start', text: '交接' })
  await s.send('追加封存', { kind: 'action', operation: 'note.append', target: 'N1', text: '封存' })
  const body = '复核第2条，倒计时30秒，再移除第3项'
  const msg = '第一条改为' + body
  const replace = { kind: 'action', operation: 'note.replace', item: 'N1.1', position: '第一条', text: body }
  for (const [over, reason] of [
    [{ item: 'N1.2' }, 'item_conflict'],
    [{ position: 2 }, 'item_conflict'],
    [{ target: 'N2' }, 'parent_conflict'],
    [{ item: 'N5.1' }, 'unknown_ref'],
  ]) {
    assert.deepEqual(failures(await s.send(msg, { ...replace, ...over })), ['note.replace ' + reason])
    assert.equal(s.events(), 2)
  }
  await s.send(msg, replace)
  assert.deepEqual(
    s.store.tools()[0].items.map((i) => i.text),
    [body, '封存'],
  )
  assert.equal(s.events(), 3)
  const next = '更正第4页，第2版'
  const v = await s.send('第一条改为' + next, { ...replace, position: 1, text: next })
  assert.deepEqual(
    v.tools[0].items.map((x) => x.text),
    [next, '封存'],
  )
  assert.equal(s.events(), 4)
})
test('model abstention, malformed protocol, scope mismatch and semantically wrong valid decision have different outcomes', async (t) => {
  const s = session(t)
  const text = '别启动两分钟倒计时'
  const cmd = timer(120, { quote: '两分钟' })
  const ok = await s.send(text, { kind: 'answer', message: '好。' })
  assert.deepEqual(failures(ok), [])
  assert.equal(ok.message, '好。')
  assert.equal(s.calls.length, 1)
  const invalid = await s.send(text, { ...cmd, authorized: false })
  assert.deepEqual(failures(invalid), ['timer.start invalid_fields shape'])
  const mismatch = await s.send('启动两分钟倒计时', cmd, 'create')
  assert.deepEqual(failures(mismatch), ['operation_conflict'])
  assert.equal(s.events(), 0)
  assert.deepEqual(s.store.tools(), [])
  // A structurally valid but semantically wrong model can start a transient tool.
  // This is a risk measurement. It is NOT a successful denial test.
  const mistaken = await s.send(text, cmd)
  assert.equal(mistaken.tools[0].status, 'Running')
  assert.equal(s.events(), 1)
  assert.equal(s.store.list().length, 0)
})

test('wire: final values alone drive timer and counter; reads and explicit targets require no echoed request', async (t) => {
  const s = session(t)
  const start = { kind: 'action', operation: 'timer.start', duration_sec: 20 }
  const timers = []
  for (const text of [
    '上次用了120秒，这次只倒计时20秒。',
    '这次只倒计时20秒，上次用了120秒。',
    '这次按刚才讨论的间隔倒数',
    '原样再来一轮',
  ]) {
    const r = await s.send(text, start)
    const [state] = r.tools
    assert.equal(state.duration_sec, 20)
    const { actions, ...stored } = state
    assert.deepEqual(s.store.tool(state.id), stored)
    timers.push(state)
    assert.equal(s.calls.at(-1).result.tools[0].duration_sec, 20)
  }
  assert.equal(new Set(timers.map((t) => t.id)).size, 4)
  const pause = await s.send('暂停上一轮之前那个', { kind: 'action', operation: 'timer.pause', target: 'T2' })
  assert.equal(pause.tools[0].id, timers[2].id)
  assert.equal(s.store.tool(timers[2].id).status, 'Paused')
  assert.equal(s.store.tool(timers[3].id).status, 'Running')
  const first = await s.send('原有12台，还留着2台，建个计数', {
    kind: 'action',
    operation: 'counter.start',
    value: 2,
  })
  const id = first.tools[0].id
  for (const [text, op, args, n] of [
    ['总数翻倍', 'add', { delta: 2 }, 4],
    ['借走一半', 'add', { delta: -2 }, 2],
    ['换成一打', 'set', { value: 12 }, 12],
  ]) {
    const r = await s.send(text, { kind: 'action', operation: 'counter.' + op, target: 'C1', ...args })
    assert.equal(r.tools[0].id, id)
    assert.equal(s.store.tool(id).value, n)
    assert.equal(s.calls.at(-1).result.tools[0].value, n)
  }
  const read = await s.send('剩下的呢？', { kind: 'query', target: 'C1' })
  assert.equal(read.tools[0].value, 12)
  assert.equal(s.store.tool(id).revision, 4)
  assert.equal(s.calls.length, 20)
  assert.equal(s.events(), 10)
  const before = s.store.tools()
  for (const patch of [
    { duration_sec: 0 },
    { duration_sec: 86401 },
    { duration_sec: 1.25 },
    { basis: { ref: 'H99', speaker: 'user' } },
    { basis: { tool: 'T99' } },
    { basis: { memory: 88 } },
    { basis: { quote: 'now', other: 1 } },
    { revision: 1 },
  ]) {
    const r = await s.send('再来一轮', { ...start, ...patch })
    assert.equal(r.kind, 'clarify')
    assert.equal(s.calls.at(-1).result.status, 'no_action')
    assert.equal(s.events(), 10)
    assert.deepEqual(s.store.tools(), before)
  }
})

import { fitness } from '@lensforge/core/fixtures'
import { trace } from '../src/store.ts'
test('wire: parameter roles use the same values only with independent scoped consent and actual candidate approval', async (t) => {
  const change = {
    kind: 'build',
    operation: 'modify',
    target: 'A1',
    scope: 'save',
    adjustments: [
      { role: 'duration', value: 20 },
      { role: 'target', value: 8 },
    ],
  }
  const approve = { action: 'edit', reference: 'presented', unchanged: true, unconditional: true }
  for (const text of [
    '上次是120秒和18个，这回设20秒和8个',
    '目标换成8个，休息20秒，旧方案是18个和120秒',
    '改成前面讨论的长度和数量',
  ]) {
    const s = session(t)
    s.store.save(fitness, trace())
    const rejected = await s.send(text, [change, { ...approve, action: 'none' }])
    assert.equal(rejected.kind, 'clarify')
    assert.deepEqual(s.store.read(fitness.app_id), fitness)
    const done = await s.send(text, [change, approve, { consistent: true }])
    assert.equal(done.kind, 'modified', JSON.stringify(failures(done)))
    assert.deepEqual(s.store.read(fitness.app_id).config.params, { target: 8, rest_seconds: 20 })
    assert.equal(s.store.entries(fitness.app_id).length, 2)
    assert.deepEqual(
      s.calls.slice(-4).map((x) => x.review ?? x.result?.status),
      [undefined, 'consent', 'comparison', 'completed'],
    )
  }
})

test('wire: accepted invitation cannot consume a superseded parameter source', async (t) => {
  const s = session(t)
  const start = { kind: 'action', operation: 'counter.start' }
  const src = (await s.send('第一批有七件', { ...start, value: 7 })).tools[0]
  const target = (await s.send('第二批先算两件', { ...start, value: 2 })).tools[0]
  const offer = await s.send('两批调成一样行吗？', {
    kind: 'answer',
    message: '要把第二批改成和第一批一样吗？',
    invite: {
      command: { kind: 'action', operation: 'counter.set', target: 'C1', value: 7, basis: { tool: 'C2' } },
    },
  })
  assert.equal(offer.kind, 'clarify')
  assert.equal(s.store.meta('tool_invitation').sources[0].id, src.id)
  const stable = s.store.tool(target.id)
  s.store.putTool({ ...s.store.tool(src.id), revision: 2, value: 9 })
  await s.send('好', [
    { kind: 'resume_builder', relation: 'accept' },
    { action: 'tool', reference: 'presented', unchanged: true, unconditional: true },
  ])
  assert.deepEqual(s.store.tool(target.id), stable)
  assert.equal(s.events(), 2)
  assert.equal(s.calls.at(-1).result.status, 'no_action')
})
