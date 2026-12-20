import test from 'node:test'
import assert from 'node:assert/strict'
import { createApi } from '../src/http.ts'
import { Store } from '../src/store.ts'
import { qwen } from '../src/agent.ts'
import { completionStream } from '../src/stream.ts'
import { readProgress } from '../../studio/src/progress.ts'

const model = () =>
  qwen(
    {
      QWEN_MODEL: 'qwen4-max',
      QWEN_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      DASHSCOPE_API_KEY: 'fixture',
    },
    () => true,
    () => true,
    { enable_thinking: true, reasoning_effort: 'low' },
  )
function wire(text: string, mime = 'text/event-stream') {
  const bytes = new TextEncoder().encode(text)
  return new Response(
    new ReadableStream({
      start(c) {
        for (const b of bytes) c.enqueue(Uint8Array.of(b))
        c.close()
      },
    }),
    { headers: { 'content-type': mime } },
  )
}
function frames(parts, reason = 'stop') {
  return (
    [
      ...parts.map((delta) => ({ choices: [{ index: 0, delta }] })),
      { choices: [{ index: 0, delta: {}, finish_reason: reason }] },
      { choices: [], usage: { total_tokens: 31, completion_tokens_details: { reasoning_tokens: 5 } } },
    ]
      .map((x) => 'data: ' + JSON.stringify({ model: 'qwen4-max', ...x }) + '\r\n\r\n')
      .join('') + 'data: [DONE]\n\n'
  )
}
const fragment = (args, first = false) => ({
  tool_calls: [
    {
      index: 0,
      ...(first ? { id: 't1', type: 'function' } : {}),
      function: { ...(first ? { name: 'read_app' } : {}), arguments: args },
    },
  ],
})
test('only outbound continuation carries the intact encrypted frame; tools and usage survive arbitrary UTF-8 splits', async (t) => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_, opts) => {
    requests.push(JSON.parse(opts.body))
    return wire(
      requests.length === 1
        ? frames(
            [
              { reasoning_content: 'private' },
              { encrypted_content: 'opaque==' },
              fragment('{"a":', true),
              fragment('"测试"}'),
            ],
            'tool_calls',
          )
        : frames([{ content: '{"结' }, { content: '果":1}' }]),
    )
  })
  const m = model()
  let stats
  const a = await m.complete([], true, (x) => (stats = x))
  assert.equal(stats.usage.reasoning_tokens, 5)
  assert.equal(stats.usage.total_tokens, 31)
  assert.equal(a.tool_calls[0].function.arguments, '{"a":"测试"}')
  assert.doesNotMatch(JSON.stringify(a), /opaque|private/)
  const b = await m.complete([a, { role: 'tool', tool_call_id: 't1', content: '{}' }], false)
  assert.equal(b.content, '{"结果":1}')
  assert.match(requests[1].messages[0].content, /JSON/)
  assert.equal(requests[1].messages[1].encrypted_content, 'opaque==')
  assert.equal(requests[1].messages[1].reasoning_content, undefined)
  for (const r of requests) {
    assert.equal(r.thinking_display, 'summarized')
    assert(r.preserve_thinking && r.stream && r.enable_thinking)
  }
})
test('missing completion, partial tools, error frames and repeated ciphertext fail closed', async () => {
  for (const s of [
    frames([{ content: 'ok' }]).split('[DONE]')[0],
    frames([fragment('abc')], 'tool_calls'),
    frames([{ encrypted_content: 'a' }, { encrypted_content: 'b' }, { content: '{}' }]),
    'data: {"error":{}}\n\n',
    'data: [DONE]\n\n',
  ]) {
    await assert.rejects(completionStream(wire(s), false))
  }
})
test('chat streams stages and only a sealed public summary. No raw thought, ciphertext or internal assessment in the event stream or history', async (t) => {
  const store = new Store(':memory:'),
    api = createApi(store, { model: model() })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  let n = 0
  t.mock.method(globalThis, 'fetch', async () => {
    const first = ++n === 1
    return wire(
      frames([
        { reasoning_content: first ? '公开摘要' : '不可见' },
        ...(n === 2 ? [] : [{ encrypted_content: 'opaque' }]),
        {
          content: JSON.stringify({ kind: 'answer', message: '你好' }),
        },
      ]),
    )
  })
  for (const url of ['/api/chat', '/api/sim/chat']) {
    const r = await api.inject({
      url,
      method: 'POST',
      headers: { accept: 'application/x-ndjson' },
      payload: { text: '你好' },
    })
    const updates = []
    const final = await readProgress(
      wire(r.body, 'application/x-ndjson'),
      (x) => updates.push(x),
      () => Error(),
    )
    assert.equal(final.message, '你好')
    assert.equal(updates[0].stage, 'received')
    assert.ok(updates.some((x) => x.stage === 'understand'))
    assert.equal(updates.filter((x) => x.summary).length, url === '/api/chat' ? 1 : 0)
    assert.doesNotMatch(r.body, /opaque|不可见/)
    assert.doesNotMatch(JSON.stringify(store.history()), /摘要|opaque|不可见/)
  }
  assert.equal(store.history().length, 1)
  assert.equal(n, 2)
})
test('interrupted browser stream cannot execute or infer success; independent spaces each execute once', async (t) => {
  const store = new Store(':memory:'),
    api = createApi(store)
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const post = (url, value) =>
    api.inject({
      method: 'POST',
      url,
      headers: { accept: 'application/x-ndjson' },
      payload: { text: '测试', tool: { kind: 'counter', op: 'start', value } },
    })
  const [a, b] = await Promise.all([post('/api/chat', 2), post('/api/sim/chat', 7)])
  assert.match(a.body, /"stage":"tool"/)
  assert.notEqual(a.body, b.body)
  await assert.rejects(
    readProgress(
      wire(a.body.split('{"type":"result"')[0]),
      () => {},
      () => Error(),
    ),
  )
  assert.equal(store.history().length, 1)
  assert.equal(store.tools().length, 1)
  assert.equal((await api.inject('/api/sim/chat')).json().length, 1)
})
test('Plan credentials are rejected even with standard host; upstream timeout never retries', async (t) => {
  assert.throws(() =>
    qwen(
      {
        QWEN_MODEL: 'qwen4-max',
        QWEN_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        DASHSCOPE_API_KEY: 'sk-sp-fixture',
      },
      () => true,
      () => true,
    ),
  )
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (_, o) => {
    requests++
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: '))
          o.signal.addEventListener('abort', () => c.error(Error('timeout')))
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    )
  })
  const controller = new AbortController()
  const pending = model().complete([], false, undefined, controller.signal)
  controller.abort()
  await assert.rejects(pending)
  assert.equal(requests, 1)
})
test('the Studio parser rejects duplicate or truncated final receipts without replaying', async () => {
  const line = JSON.stringify({ type: 'result', result: { kind: 'created' } }) + '\n'
  for (const data of [line + line, line.slice(0, -3), line + '{'])
    await assert.rejects(
      readProgress(
        wire(data),
        () => {},
        () => Error(),
      ),
    )
})
