import test from 'node:test'
import assert from 'node:assert/strict'
import { qwen } from '../src/agent.ts'
import { createApi } from '../src/http.ts'
import { Store } from '../src/store.ts'
import { readProgress } from '../../studio/src/progress.ts'

const query = '最近的智能眼镜产品有什么新变化？'
const ask = { kind: 'web_search', query }
const answer = { kind: 'answer', message: '你好！' }
const receipt = { x_tools: { search: { count: 1 } } }
function setup(t, { enabled = true, limit = 10, streaming = true } = {}) {
  const store = new Store(':memory:')
  const model = qwen(
    {
      QWEN_MODEL: 'qwen4-max',
      QWEN_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      DASHSCOPE_API_KEY: 'fixture',
      LF_PERSONAL_WEB_SEARCH: enabled ? '1' : '0',
    },
    () => limit-- > 0,
    () => limit > 0,
    streaming ? { enable_thinking: true, reasoning_effort: 'low' } : { enable_thinking: false },
  )
  const api = createApi(store, { model })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const requests = [],
    replies = []
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const body = JSON.parse(options.body)
    requests.push(body)
    assert.ok(replies.length, 'unexpected request')
    const [value, usage, tools] = replies.shift()
    if (value instanceof Response) return value
    const message = { content: typeof value === 'string' ? value : JSON.stringify(value), tool_calls: tools }
    if (!body.stream) return Response.json({ choices: [{ message, finish_reason: 'stop' }], usage })
    const chunks = [
      { choices: [{ index: 0, delta: message }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage },
    ]
    return new Response(
      chunks.map((x) => 'data: ' + JSON.stringify(x) + '\n\n').join('') + 'data: [DONE]\n\n',
      {
        headers: { 'content-type': 'text/event-stream' },
      },
    )
  })
  async function chat(text, intent = 'auto') {
    const res = await api.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { accept: 'application/x-ndjson' },
      payload: { text, intent },
    })
    const stages = [],
      drafts = []
    const result = await readProgress(
      new Response(res.body),
      (p) => {
        if (p.stage) stages.push(p.stage)
        if (p.draft) drafts.push(p.draft)
      },
      () => Error(),
    )
    return { result, stages, drafts }
  }
  return { store, model, chat, requests, replies }
}

test('only the isolated public question goes to search; streaming receipt survives reload and follow-up', async (t) => {
  const { chat, requests, replies, store, model } = setup(t)
  replies.push([answer], [ask], ['公开回答', receipt], [answer], [answer])
  await chat('私人备注甲')
  const { result, stages } = await chat('请帮我查一下智能眼镜的最新情况')
  assert.equal(result.message, '公开回答')
  assert.equal(result.message_source, 'personal')
  assert.equal(
    store
      .history()
      .at(-1)
      .trace.events.find((e) => e.usage?.search_count)?.usage.search_count,
    1,
  )
  assert.deepEqual(
    stages.filter((s) => s === 'search'),
    ['search'],
  )
  assert.equal(requests[1].response_format.type, 'json_object')
  assert.match(JSON.stringify(requests[1]), /私人备注甲/)
  const lookup = requests[2]
  assert.equal(lookup.messages.length, 2)
  assert.deepEqual(lookup.messages[1], { role: 'user', content: query })
  assert.doesNotMatch(
    JSON.stringify(lookup),
    /私人备注甲|preferences|pending_task|previous|encrypted_content/,
  )
  assert.equal(lookup.tools, undefined)
  assert.equal(lookup.response_format, undefined)
  assert.equal(lookup.include_tool_usage, true)
  assert.equal(lookup.search_options.forced_search, true)
  await chat('能再说得通俗些吗？')
  assert.match(JSON.stringify(requests[3]), /公开回答/)
  await model.complete([], true)
  assert.ok(requests[4].tools.length)
  assert.deepEqual(
    requests.map((r) => !!r.enable_search),
    [false, false, true, false, false],
  )
})

test('missing or zero receipt, provider failure and unexpected tool calls never surface as verified answers', async (t) => {
  const { chat, requests, replies, store } = setup(t, { streaming: false })
  for (const next of [
    ['错误的答案'],
    ['错误的答案', { x_tools: { search: { count: 0 } } }],
    [new Response('not public', { status: 502 })],
    ['错误的答案', receipt, [{ id: '1', type: 'function', function: { name: 'read_app', arguments: '{}' } }]],
  ]) {
    replies.push([ask], next)
    const { result } = await chat(query)
    assert.equal(result.kind, 'error')
    assert.doesNotMatch(JSON.stringify(result), /错误的答案|not public/)
    assert.equal(result.trace.events.at(-1).ok, false)
  }
  assert.equal(requests.length, 8)
  assert.deepEqual(store.list(), [])
})

test('search shares the model budget, and cannot be injected into explicit operations or private queries', async (t) => {
  for (const [options, request, intent] of [
    [{ limit: 1 }, ask],
    [{ enabled: false }, ask],
    [{}, ask, 'create'],
    [{}, { ...ask, query: '查找私有邮箱 example@example.com' }],
    [{}, { ...ask, operation: 'create' }],
  ]) {
    const { chat, requests, replies, store } = setup(t, options)
    replies.push([request], [answer])
    const { stages } = await chat(query, intent)
    assert.ok(requests.length > 0)
    assert.equal(
      requests.some((r) => r.enable_search),
      false,
    )
    assert.equal(stages.includes('search'), false)
    assert.deepEqual(store.list(), [])
  }
})

test('a search answer resembling an operation stays plain text and cannot execute', async (t) => {
  const { chat, replies, store, requests } = setup(t, { streaming: false })
  const text = JSON.stringify({ kind: 'action', operation: 'timer.start', duration_sec: 30 })
  replies.push([ask], [text, receipt])
  const { result } = await chat(query)
  assert.equal(result.kind, 'answer')
  assert.equal(result.message, text)
  assert.deepEqual(store.tools(), [])
  assert.equal(requests.length, 2)
})

function streamed(parts, usage, done = true) {
  const frames = parts.map((content) => ({ choices: [{ index: 0, delta: { content } }] }))
  frames.push({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, { choices: [], usage })
  return new Response(
    frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join('') +
      (done ? 'data: [DONE]\n\n' : ''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

test('chat decodes only incremental answer text, including split escapes, quotes and Unicode', async (t) => {
  const { chat, replies, store } = setup(t)
  const text = '抬头看「天气」\n"晴天" ☀️ 👓'
  const json = JSON.stringify({ kind: 'answer', follow_up: 'discussion', message: text })
  replies.push([streamed(json.replace('👓', '\\ud83d\\udc53').split(''))])
  const { drafts, result } = await chat('举个例子')
  assert.ok(drafts.length > 4)
  assert.ok(drafts.every((s, i) => text.startsWith(s) && s.length > (drafts[i - 1]?.length ?? 0)))
  assert.equal(drafts.at(-1), text)
  assert.equal(result.message, text)
  assert.equal(store.history().length, 1)
})

test('a detailed discussion can stream past 800 characters and persist as one complete reply', async (t) => {
  const { chat, replies, store } = setup(t)
  const text = '对比显示方案时，要同时看亮度和续航。'.repeat(80)
  replies.push([
    streamed([
      '{"kind":"answer","follow_up":"discussion","message":"',
      text.slice(0, 850),
      text.slice(850) + '"}',
    ]),
  ])
  const { drafts, result } = await chat('详细说说眼镜显示方案')
  assert.deepEqual(drafts, [text.slice(0, 850), text])
  assert.equal(result.message, text)
  assert.deepEqual(
    store.history().map((turn) => turn.message),
    [text],
  )
})

test('non-thinking search streams separately from the query, and a truncated stream commits no partial answer', async (t) => {
  const { chat, replies, store, requests } = setup(t, { streaming: false })
  replies.push([ask], [streamed(['前半段', '后半段'], receipt)])
  const { drafts, result } = await chat(query)
  assert.deepEqual(drafts, ['前半段', '前半段后半段'])
  assert.equal(result.message, drafts.at(-1))
  assert.ok(requests.every((r) => r.stream && r.thinking_display === undefined))
  replies.push([ask], [streamed(['未完成预览'], receipt, false)])
  const broken = await chat('再查一下')
  assert.deepEqual(broken.drafts, ['未完成预览'])
  assert.equal(broken.result.kind, 'error')
  assert.doesNotMatch(JSON.stringify(store.history()), /未完成预览/)
})

test('search decisions, tools, repairs, side effect claims and private reasoning stay out of body previews', async (t) => {
  const { chat, replies } = setup(t)
  replies.push([streamed(['{"kind":"action","operation":"counter.start",', '"value":0}'])], [answer])
  const action = await chat('开始计数')
  assert.deepEqual(action.drafts, [])
  assert.equal(action.result.tools[0].kind, 'counter')
  replies.length = 0
  replies.push([streamed(['not-json'])], [answer])
  assert.deepEqual((await chat('解释一下')).drafts, [])
  replies.push([streamed(['{"kind":"answer","effect":"save","message":"不能展示', '"}'])], [answer])
  assert.deepEqual((await chat('继续')).drafts, [])
  replies.length = 0
  replies.push([ask], [streamed(['<', 'thi', 'nk>不要展示</think>', '不可信正文'], receipt)])
  const invalid = await chat(query)
  assert.deepEqual(invalid.drafts, [])
  assert.equal(invalid.result.kind, 'error')
})
