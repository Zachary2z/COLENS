import assert from 'node:assert/strict'
import test from 'node:test'
import { travel } from '@lensforge/core/fixtures'
import { Store } from '../src/store.ts'
import { createApi } from '../src/http.ts'
import { qwen } from '../src/agent.ts'

const details = ['封条', '收据', '入库单']
const adopt = '请把刚才的三项做成打勾清单。'
function setup(t) {
  const store = new Store(':memory:')
  const model = qwen(
    {
      QWEN_MODEL: 'qwen4-max',
      QWEN_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      DASHSCOPE_API_KEY: 'fixture',
    },
    () => true,
    () => true,
    { enable_thinking: true, reasoning_effort: 'low' },
  )
  const api = createApi(store, { model })
  const steps = [],
    requests = []
  t.after(async () => {
    await api.close()
    store.db.close()
    assert.equal(steps.length, 0)
  })
  t.mock.method(globalThis, 'fetch', async (_, opts) => {
    const body = JSON.parse(opts.body)
    requests.push(body)
    const step = steps.shift()
    if (!step) throw Error('unexpected call')
    const data = JSON.parse(body.messages[1].content)
    const reply = typeof step === 'function' ? step(data) : step
    if (reply.tool_calls) return Response.json({ choices: [{ finish_reason: 'tool_calls', message: reply }] })
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }],
    })
  })
  async function send(text, ...decisions) {
    steps.push(...decisions)
    const start = requests.length
    const r = await api.inject({
      method: 'POST',
      url: '/api/chat',
      payload: typeof text === 'string' ? { text } : text,
    })
    assert.equal(r.statusCode, 200)
    assert.equal(requests.length - start, decisions.length, JSON.stringify(r.json().trace))
    for (const b of requests.slice(start)) {
      if (b.tools) assert.equal(b.response_format, undefined)
      else {
        assert.equal(b.response_format.type, 'json_object')
        assert.match(b.messages[0].content, /JSON/)
      }
    }
    return r.json()
  }
  return { store, send, requests }
}
const reply = ({ result }) => ({ status: result.status, effect: result.effect, message: '结果见卡片。' })
test('wire: single answer, adopted material, actual candidate evidence and receipt in four distinct calls', async (t) => {
  const { store, send, requests } = setup(t)
  const answer = details.join('、')
  await send('入库前查哪几项？', { kind: 'answer', message: answer })
  const config = structuredClone(travel.config)
  config.state.bag.initial = config.state.bag.initial.slice(0, 3).map((x, i) => ({ ...x, text: details[i] }))
  const r = await send(
    adopt,
    {
      kind: 'build',
      operation: 'create',
      scope: 'save',
      materials: [{ ref: 'H1', speaker: 'answer', quote: answer }],
      brief: { items: details },
    },
    { kind: 'create', message: '候选', config },
    ({ candidate, samples }) => ({
      consistent:
        candidate.state.bag.initial.map((x) => x.text).join('、') === answer &&
        samples.some(
          (x) =>
            x.input === 'primary' &&
            x.after_input.checked.bag.length === 1 &&
            x.after_reopen.checked.bag[0] === x.after_input.checked.bag[0],
        ),
    }),
    reply,
  )
  assert.equal(r.kind, 'created', JSON.stringify(r.trace))
  assert.equal(store.list().length, 1)
  const payloads = requests.slice(1).map((x) => JSON.parse(x.messages[1].content))
  assert.equal(payloads[0].previous.answer, answer)
  assert.equal(payloads[1].commission.effective.citations[0].quote, answer)
  assert.equal(payloads[2].review, 'comparison')
  const projection = [{ kind: 'List', count: details.length, items: details }]
  assert.deepEqual(payloads[2].visible_content, projection)
  assert.deepEqual(payloads[3].result.app.visible_content, projection)
  assert.equal(payloads[3].result.effect, 'library')
})
test('history cannot invent a source, cross speaker roles or authorize a write by itself', async (t) => {
  const { store, send } = setup(t)
  await send('说个例子', { kind: 'answer', message: '茶杯' })
  for (const [ref, speaker, quote] of [
    ['H2', 'answer', '茶杯'],
    ['H1', 'user', '茶杯'],
    ['H1', 'answer', '杯盖'],
  ]) {
    const r = await send(
      adopt,
      {
        kind: 'build',
        operation: 'create',
        scope: 'save',
        evidence: adopt,
        materials: [{ ref, speaker, quote }],
      },
      reply,
    )
    assert.equal(r.kind, 'clarify')
  }
  assert.deepEqual(store.list(), [])
})
test('wire: tool starts once, uses a cited duration and preference proposal has no write', async (t) => {
  const { store, send } = setup(t)
  await send('需要多久？', { kind: 'answer', message: '建议留出45秒。' })
  const evidence = '按你说的时长开始倒数'
  const timer = await send(
    evidence,
    {
      kind: 'action',
      operation: 'timer.start',
      duration_sec: 45,
      evidence,
      material: { ref: 'H1', speaker: 'answer', quote: '45秒' },
    },
    reply,
  )
  assert.equal(store.tools()[0].status, 'Running')
  assert.equal(timer.tools[0].duration_sec, 45)
  const turn = await send(
    '以后休息默认50秒',
    { kind: 'memory', action: 'set', data: { scope: '休息', key: '时长', value: '50秒' } },
    reply,
  )
  assert.ok(turn.memory_review)
  assert.equal(store.db.prepare('SELECT count(*) n FROM user_preferences').get().n, 0)
})

test('a bound revision can supply original items when Personal hands over the full edited set', async (t) => {
  const { store, send } = setup(t)
  const { trace } = await import('../src/store.ts')
  const { groundedItems } = await import('../src/material.ts')
  store.save(travel, trace())
  const config = structuredClone(travel.config)
  const rows = config.state.bag.initial
  rows.unshift(rows.pop())
  rows.push({ ...rows[0], id: 'seal', text: '封签' })
  const items = rows.map((row) => row.text)
  const evidence = '末项提到开头，最后再加封签'
  const choice = {
    kind: 'build',
    operation: 'modify',
    target: 'A1',
    scope: 'save',
    evidence,
    brief: { items },
  }
  assert.equal(groundedItems(items, [evidence], travel), true)
  assert.equal(groundedItems(items, [evidence]), false)
  assert.equal(groundedItems([...items, items[0]], [evidence], travel), false)
  const request = { text: evidence, app_id: travel.app_id }
  const invalid = await send(request, { ...choice, brief: { items: [...items, '虚构物件'] } }, reply)
  assert.equal(invalid.kind, 'clarify')
  assert.equal(store.read(travel.app_id).revision, travel.revision)
  const r = await send(
    request,
    choice,
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'read',
          type: 'function',
          function: {
            name: 'read_app',
            arguments: JSON.stringify({ app_id: travel.app_id }),
          },
        },
      ],
    },
    { kind: 'modify', message: '候选', config },
    ({ candidate, prior }) => ({
      consistent:
        prior.state.bag.initial.length + 1 === rows.length &&
        JSON.stringify(candidate.state.bag.initial) === JSON.stringify(rows),
    }),
    reply,
  )
  assert.equal(r.kind, 'confirm', JSON.stringify(r.trace))
  assert.equal(store.read(travel.app_id).revision, travel.revision)
})

test('turn linkage disambiguates the exact executed tool, never redirects to another instance', async (t) => {
  const { send, store } = setup(t)
  for (const duration_sec of [75, 100]) {
    await send(
      '定时' + duration_sec + '秒',
      { kind: 'action', operation: 'timer.start', duration_sec, basis: { quote: duration_sec + '秒' } },
      reply,
    )
  }
  const [current, older] = store.tools()
  const pause = await send(
    '让它停一会',
    (ctx) => {
      assert.equal(ctx.previous.tool, 'T1')
      return {
        kind: 'action',
        operation: 'timer.pause',
        target: 'T1',
        link: { mode: 'follow', ref: ctx.previous.ref },
      }
    },
    reply,
  )
  assert.equal(pause.tools?.[0].id, current.id, JSON.stringify(pause.trace))
  assert.equal(store.tool(current.id).status, 'Paused')
  const conflict = await send(
    '还是它',
    (ctx) => ({
      kind: 'action',
      operation: 'timer.pause',
      target: 'T2',
      link: { mode: 'follow', ref: ctx.previous.ref },
    }),
    reply,
  )
  assert.equal(conflict.kind, 'clarify')
  assert.deepEqual(store.tool(older.id), older)
  for (const value of [3, 7])
    await send(
      '从' + value + '开始计数',
      { kind: 'action', operation: 'counter.start', value, basis: { quote: String(value) } },
      reply,
    )
  const counted = await send(
    '再加2',
    (ctx) => ({
      kind: 'action',
      operation: 'counter.add',
      basis: { quote: '2' },
      target: 'C1',
      delta: 2,
      link: { mode: 'follow', ref: ctx.previous.ref },
    }),
    reply,
  )
  assert.equal(counted.tools?.[0].value, 9, JSON.stringify(counted.trace))
  assert.equal(
    store
      .tools()
      .filter((x) => x.kind === 'counter')
      .at(-1).value,
    3,
  )
})

test('adopted discussion can supply context without requiring entire paragraphs as visible labels', async (t) => {
  const { store, send, requests } = setup(t)
  const answer = details.map((item) => item + '：检查有无遗漏，交接前确认完整。').join('\n')
  await send('交接注意哪些事？', { kind: 'answer', message: answer })
  const cfg = structuredClone(travel.config)
  cfg.state.bag.initial = cfg.state.bag.initial.slice(0, 3).map((x, i) => ({ ...x, text: details[i] }))
  const r = await send(
    adopt,
    {
      kind: 'build',
      operation: 'create',
      scope: 'save',
      materials: [{ ref: 'H1', speaker: 'answer', quote: answer }],
    },
    { kind: 'create', config: cfg, message: '候选' },
    ({ candidate, effective }) => ({
      consistent:
        effective.citations[0].quote === answer &&
        candidate.state.bag.initial.every((x, i) => x.text === details[i]),
    }),
    reply,
  )
  assert.equal(r.kind, 'created', JSON.stringify(r.trace))
  assert.deepEqual(
    store.read(r.version.app_id).config.state.bag.initial.map((x) => x.text),
    details,
  )
  const handoff = JSON.parse(requests[2].messages[1].content)
  assert.equal(handoff.commission.effective.citations[0].quote, answer)
  assert.equal(handoff.material, undefined)
})
