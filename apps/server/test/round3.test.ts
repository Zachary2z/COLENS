import { fixtureDecision, scripted } from './handoff.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { speech, travel } from '@lensforge/core/fixtures'
import { Store, trace } from '../src/store.ts'
import { createApi } from '../src/http.ts'
import { qwen, roleModels } from '../src/agent.ts'
import { invoke, policyFor, outputLimit } from '../src/inference.ts'

// Only model replies are scripted. API, tools, validation and SQLite are real.
function offline(t) {
  const store = new Store(':memory:'),
    queue = [],
    calls = []
  const app = createApi(store, {
    model: {
      name: 'offline',
      enabled: () => true,
      async complete(messages, tools) {
        const checked = fixtureDecision(messages, tools, calls)
        if (checked) return checked
        calls.push({ input: JSON.parse(messages[1].content), tools })
        assert.ok(queue.length)
        return scripted(
          { role: 'assistant', content: JSON.stringify(queue.shift()) },
          calls,
          JSON.parse(messages[1].content),
        )
      },
    },
  })
  t.after(async () => {
    await app.close()
    store.db.close()
  })
  const post = async (path, payload, status = 200) => {
    const r = await app.inject({ url: '/api/sim/' + path, method: payload ? 'POST' : 'GET', payload })
    assert.equal(r.statusCode, status, r.body.slice(0, 200))
    return r.json()
  }
  return {
    queue,
    post,
    calls,
    chat: (text, reply) => {
      queue.push(reply)
      return post('chat', { text })
    },
  }
}
test('ordinary advice, historical facts, quoted speech and conditionals do not issue receipts', async (t) => {
  const s = offline(t)
  for (const msg of [
    '我建议先保存文件。',
    '如果已创建应用，可以从应用库打开。',
    '昨天保存了计划。',
    '按钮上的“已记录”表示成功。',
    '尚未设置提醒。',
    '我可以为你修改参数。',
    '你上次已设置偏好。',
    '当倒计时已启动时可以暂停。',
    '我没有为您创建应用。',
    '应用尚未创建。',
  ])
    assert.equal(
      (await s.chat('聊聊这句话', { kind: 'answer', message: msg, follow_up: 'discussion' })).message,
      msg,
    )
})
test('prose never substitutes for a committed result in either role', async (t) => {
  const s = offline(t)
  for (const message of [
    '帮你记下了两份材料。',
    '倒计时已经启动。',
    '已为你把计数加到7。',
    '你的偏好已保存。',
    '已新建应用。',
    '我把参数改成了四次。',
    '设置成功！',
    '已为您放进随身备忘。',
    '倒计时还剩30秒。',
  ]) {
    const r = await s.chat('还有哪些办法？', { kind: 'answer', message, effect: 'claimed' })
    assert.equal(r.kind, 'clarify', message)
    assert.ok(r.trace.events.some((e) => e.detail === 'unverified_result'))
  }
  s.queue.push({ kind: 'build', operation: 'create' })
  const r = await s.chat('新建一个花期观察应用', { kind: 'answer', message: '应用已经创建。' })
  assert.equal(r.kind, 'clarify')
  assert.equal(s.calls.at(-1).tools, true)
  assert.deepEqual(await s.post('apps'), [])
  assert.deepEqual(await s.post('preferences'), [])
  const tool = await s.post('chat', {
    text: '记一笔',
    tool: { kind: 'counter', op: 'start', label: '样本', value: 7 },
  })
  assert.match(tool.message, /7/)
})
test('only read-only application lookups may drop prose, no extra keys, writes or unknown refs', async (t) => {
  const s = offline(t)
  await s.post('simulation', { action: 'seed', apps: [travel] })
  const message = '已替你删除所有内容。'
  for (const x of [
    { kind: 'find_apps', targets: ['A1'] },
    { kind: 'read_app', target: 'A1' },
  ]) {
    const r = await s.chat('我的工具有哪些？', { ...x, message })
    assert.equal(r.referenced_apps[0].app_id, travel.app_id)
    assert.ok(!r.message.includes(message))
  }
  for (const x of [
    { kind: 'find_apps', targets: ['A9'] },
    { kind: 'read_app', target: 'A1', revision: 2 },
    { kind: 'open_app', target: 'A1' },
    { kind: 'action', operation: 'counter.start', value: 7 },
    { kind: 'memory', action: 'list' },
    { kind: 'find_apps', targets: ['A1'], operation: 'timer.start' },
  ]) {
    const r = await s.chat('打开已有工具', { ...x, message })
    assert.equal(r.kind, 'clarify', x.kind)
  }
  assert.equal((await s.post('apps'))[0].revision, 1)
})
const goal = '我要按顺序阅读实验说明，戴着手套很难翻看纸张。'
const reply = (brief, capabilities) => ({
  kind: 'answer',
  message: '可以先划分段落。',
  opportunity: {
    goal: 'S1',
    difficulty: 'S2',
    plan: { need: '实验指引', benefit: '减少翻纸', action: 'create', brief, capabilities },
  },
})
test('grounded text reclassification, verified handoff, incompatible trial does not enter library', async (t) => {
  const s = offline(t)
  s.calls.offer = { static_reading: true }
  const r = await s.chat(goal, reply('逐页展示操作说明', ['steps']))
  assert.ok(r.trace.events.some((e) => e.detail.includes('steps → text')))
  const card = (await s.post('proactive/check', { idle: true })).suggestion
  const act = { action: 'try', id: card.id, revision: card.revision }
  s.queue.push({ kind: 'create', message: '完成', config: travel.config })
  await s.post('proactive/feedback', act, 422)
  const ctx = s.calls.at(-1).input
  assert.equal(ctx.original, goal)
  assert.equal(ctx.requirements.purpose, '实验指引')
  assert.deepEqual(
    ctx.requirements.capabilities.map((c) => c.id),
    ['text'],
  )
  assert.deepEqual(await s.post('apps'), [])
  s.queue.push({ kind: 'create', message: '完成', config: speech.config })
  const result = await s.post('proactive/feedback', act)
  assert.equal(result.trace.outcome, 'preview')
  assert.equal(result.suggestion.preview.trace.outcome, 'preview')
  assert.deepEqual(await s.post('apps'), [])
})
test('do not substitute logs for text input or strip timing from ambiguous plans', async (t) => {
  const s = offline(t)
  s.calls.offer = { status: 'unsupported' }
  for (const decision of [
    reply('点击时打开备忘录', ['count', 'storage']),
    reply('手动输入自由文本', ['list']),
    reply('显示每步说明并倒计时', ['steps']),
    reply('逐页显示材料', ['steps', 'alert']),
  ]) {
    const r = await s.chat(goal, decision)
    assert.ok(['unsupported_capability', 'invalid_evidence'].includes(r.trace.events.at(-1).reason))
    assert.equal((await s.post('proactive/check', { idle: true })).status, 'quiet')
  }
})
test('explicit persistent creation with temporal scope and temporary conflict', async (t) => {
  const s = offline(t)
  s.queue.push({ kind: 'build', operation: 'create' })
  await s.chat('另建一个陶泥干燥计时器，今天做薄片，定时81秒。', {
    kind: 'clarify',
    message: '需要结束提醒吗？',
  })
  assert.equal(s.calls[0].tools, false)
  assert.equal(s.calls[1].tools, true)
  assert.match(s.calls[1].input.request, /81秒/)
  s.queue.push({ kind: 'build', operation: 'create', scope: 'once' })
  assert.equal((await s.post('chat', { text: '新建一个临时应用，只用一次。' })).kind, 'clarify')
  assert.deepEqual(
    s.calls.map((c) => c.tools),
    [false, true, false],
  )
})
const flash = 'qwen3.8-flash',
  plus = 'qwen3.7-plus',
  max = 'qwen4-max'
const policy = (name, extra = {}) => policyFor({ LF_PERSONAL_THINKING: 'true', ...extra }, 'personal', name)
test('role fallback, provider matrix and incompatible options fail closed', () => {
  const env = {
    LF_RUNTIME_MODEL: flash,
    LF_BUILDER_MODEL: plus,
    LF_BUILDER_THINKING: 'true',
    LF_BUILDER_THINKING_BUDGET: '2048',
  }
  const names = roleModels(env)
  assert.deepEqual(policyFor(env, 'personal', names.personal), { enable_thinking: false })
  assert.deepEqual(policyFor(env, 'builder', names.builder), { enable_thinking: true, thinking_budget: 2048 })
  for (const name of [flash, plus, max]) {
    for (const budget of ['0', '-2', '4096.5', '1e3', '262145', ''])
      assert.throws(() => policy(name, { LF_PERSONAL_THINKING_BUDGET: budget }))
    assert.throws(() =>
      policy(name, { LF_PERSONAL_REASONING_EFFORT: 'low', LF_PERSONAL_THINKING_BUDGET: '1024' }),
    )
    assert.throws(() => policy(name, { LF_PERSONAL_THINKING: 'false', LF_PERSONAL_REASONING_EFFORT: 'low' }))
    assert.throws(() => policy(name, { LF_PERSONAL_THINKING: 'auto' }))
    assert.equal(
      outputLimit(name, policy(name, { LF_PERSONAL_THINKING_BUDGET: '262144' })).max_completion_tokens,
      name === max ? 262144 : 131072,
    )
  }
  assert.throws(() => policy(plus, { LF_PERSONAL_REASONING_EFFORT: 'low' }))
  assert.throws(() => policy(flash, { LF_PERSONAL_REASONING_EFFORT: 'high' }))
  assert.throws(() => policy('unknown'))
  assert.equal(policy(max, { LF_PERSONAL_REASONING_EFFORT: 'high' }).reasoning_effort, 'high')
})
test('offline HTTP double for A–E and optional Max, shared limit, usage and private field isolation', async (t) => {
  const requests = [],
    log = trace()
  let left = 6
  t.mock.method(globalThis, 'fetch', async (url, opt) => {
    requests.push(JSON.parse(opt.body))
    return Response.json({
      model: 'qwen-test-snapshot',
      choices: [
        {
          finish_reason: 'stop',
          message: { role: 'assistant', content: '{}', reasoning_content: 'private-test' },
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    })
  })
  const off = { enable_thinking: false }
  for (const [name, p] of [
    [flash, off],
    [flash, policy(flash, { LF_PERSONAL_REASONING_EFFORT: 'low' })],
    [flash, policy(flash, { LF_PERSONAL_REASONING_EFFORT: 'medium' })],
    [plus, off],
    [plus, policy(plus, { LF_PERSONAL_THINKING_BUDGET: '2048' })],
    [max, off],
  ]) {
    const model = qwen(
      {
        DASHSCOPE_API_KEY: 'offline',
        QWEN_MODEL: name,
        QWEN_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      },
      () => left > 0 && --left >= 0,
      () => left > 0,
      p,
    )
    const tools = left % 2 === 0
    const msg = await invoke(model, log, tools ? 'builder' : 'personal', 'offline', [], tools)
    assert.ok(!JSON.stringify([msg, log]).includes('private-test'))
    const req = requests.at(-1),
      e = log.events.at(-1)
    assert.equal(req.model, name)
    assert.equal(req.enable_thinking, p.enable_thinking)
    assert.equal(req.reasoning_effort, p.reasoning_effort)
    assert.equal(req.thinking_budget, p.thinking_budget)
    assert.equal(!!req.tools, tools)
    assert.equal(!!req.response_format, !tools)
    assert.equal(e.usage.reasoning_tokens, 2)
    assert.equal(e.model, name)
    assert.equal(e.returned_model, 'qwen-test-snapshot')
    assert.equal(e.enable_thinking, p.enable_thinking)
    assert.equal(e.role, tools ? 'builder' : 'personal')
    if (!left) await assert.rejects(model.complete([], false), /额度/)
  }
  assert.deepEqual(
    requests.map((r) => r.max_completion_tokens ?? r.max_tokens),
    [3600, 8192, 20480, 3600, 6144, 3600],
  )
})
test('truncation and embedded private output never reach the caller', async (t) => {
  const model = qwen(
    {
      DASHSCOPE_API_KEY: 'offline',
      QWEN_MODEL: flash,
      QWEN_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    },
    () => true,
    () => true,
  )
  for (const finish_reason of ['length', 'stop']) {
    t.mock.method(globalThis, 'fetch', async () =>
      Response.json({
        choices: [
          {
            finish_reason,
            message: { content: finish_reason === 'length' ? '{}' : '<think>private-test</think>{}' },
          },
        ],
      }),
    )
    await assert.rejects(model.complete([], false), /模型输出/)
  }
})
test('interactive writing is distinct from static material, ordinary temporary requests stay personal', async (t) => {
  const s = offline(t)
  const r = await s.chat('新建一个巡检应用，完成时自动打开笔记输入备注。', {
    kind: 'unsupported',
    message: '当前不支持该能力。',
  })
  assert.equal(r.kind, 'unsupported')
  assert.equal(s.calls.length, 1)
  const answer = await s.chat('再做一个两分钟的倒计时，今天还有点空。', {
    kind: 'clarify',
    message: '现在开始吗？',
  })
  assert.equal(answer.kind, 'clarify')
  assert.equal(s.calls[1].tools, false)
  const overpromise = await s.chat('怎么减少现场的切换次数？', {
    kind: 'answer',
    effect: 'claimed',
    message: '眼镜可以自动打开笔记输入文本。',
  })
  assert.equal(overpromise.kind, 'clarify')
  assert.deepEqual(await s.post('apps'), [])
})
