import { repairedPages } from './handoff.ts'
import { fixtureDecision } from './handoff.ts'
import { paramModel, paramConsent, paramDecision } from './handoff.ts'
import { handoff } from './handoff.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime, prepareVersion, receiveVersion } from '@lensforge/core'
import { speech, travel, fitness } from '@lensforge/core/fixtures'
import { creationDefaults } from '../src/defaults.ts'
import { Store } from '../src/store.ts'
import { chat as route, decide, qwen } from '../src/agent.ts'
import { builderUpgrade } from '../src/inference.ts'
import { parameterEdit } from '../src/params.ts'

const chat = (store, req, model, caps) =>
  route(
    store,
    req,
    req.intent === 'auto' && model ? handoff('create', 'unspecified', undefined, model) : model,
    caps,
    model,
  )
const create = (config) => ({
  role: 'assistant',
  content: JSON.stringify({ kind: 'create', message: '完成', config }),
})
const mock = (...queue) => ({
  name: 'offline',
  enabled: () => !!queue.length,
  async complete(messages) {
    const checked = fixtureDecision(messages, false)
    if (checked) return checked
    return queue.shift()
  },
})
const setup = (t) => {
  const s = new Store(':memory:')
  t.after(() => s.db.close())
  return s
}
function count() {
  const quota = { param: 'quota' }
  return {
    schema_version: '1.0',
    name: '校样检查',
    app_id: 'proof',
    layout: { preset: 'dual_metric' },
    state: { copies: { type: 'integer', min: 0, initial: 0, max: quota } },
    params: { quota: 7 },
    components: {
      a: { type: 'Metric', key: 'copies', label: '进度', show_max: true, slot: 'left' },
      b: { type: 'Metric', key: 'copies', label: '完成', slot: 'right' },
    },
    input_bindings: { primary: 'scan' },
    actions: {
      scan: {
        steps: [
          { op: 'state.increment', key: 'copies', value: 1 },
          {
            op: 'alert.show',
            param: 'copies',
            message: '已完成{value}份',
            when: { key: 'copies', op: 'gte', value: quota },
          },
        ],
      },
    },
  }
}
test('creation provenance binds custom units across v2 and v3 without a UI unit, and verifies actual effects', async (t) => {
  const s = setup(t)
  const r = await chat(
    s,
    { intent: 'auto', text: '新建校样检查应用，目标7份，满了提醒。' },
    mock(create(count())),
  )
  assert.equal(r.kind, 'created', r.message)
  assert.equal(r.trace.repairs, 0)
  const v = r.version,
    app_id = v.app_id
  assert.equal(v.config.actions.scan.steps[1].param, 'quota')
  let at = 0,
    rt = createRuntime(v, () => at)
  for (let i = 0; i < 3; i++) rt.dispatch('primary')
  const snap = rt.snapshot()
  for (const [goal, text] of [
    [11, '目标改成十一份，其他不动。'],
    [9, '目标改为9份'],
  ]) {
    const proposal = await route(s, { intent: 'auto', app_id, text }, paramModel([goal]))
    assert.equal(proposal.kind, goal === 11 ? 'modified' : 'confirm')
    if (goal === 9) assert.equal(s.read(app_id).revision, 2)
    const b = goal === 9 ? decide(s, proposal.proposal.id, true) : proposal
    assert.equal(b.kind, 'modified')
    const m = receiveVersion(app_id, b.version, snap)
    assert(m.ok)
    rt = createRuntime(b.version, () => at, m.value)
    for (let i = 3; i <= goal; i++) {
      const f = rt.dispatch(i === 3 ? 'tick' : 'primary')
      assert.equal(f.view.slots.left.value, i)
      assert.equal(f.view.slots.left.max, goal)
      assert.equal(f.view.slots.right.value, i)
      assert.equal(f.view.alert, i === goal ? '已完成' + goal + '份' : undefined)
    }
    at += 10000
    rt.dispatch()
    assert(!rt.dispatch('primary').view.alert)
  }
  assert.deepEqual(s.entries(app_id).at(-1).version, v)
  for (const source of ['', '目标7箱', '目标7份，另一个目标9张'])
    assert.equal(
      parameterEdit(v, [{ role: 'target', quote: source }]),
      undefined,
      '目标改成九份 requires an actual final value',
    )
  assert.deepEqual(parameterEdit(v, [{ role: 'target', value: 9 }]), { quota: 9 })
})
test('no guessed references on another threshold, compound action, parameter collision or unknown key', () => {
  for (const change of [
    (c) => (c.params.copies = 2),
    (c) => (c.actions.scan.steps[1].param = 'ghost'),
    (c) => (c.actions.scan.steps[1].when.value = 3),
    (c) => c.actions.scan.steps.push({ op: 'log.append', event: 'audit', payload_keys: ['copies'] }),
    (c) => (c.actions.scan.steps[1].when.op = 'lt'),
  ]) {
    const c = count()
    change(c)
    assert.equal(creationDefaults(c), undefined)
  }
})
test('explicit replay and independent reset keep their original effects', async (t) => {
  const s = setup(t),
    c = count()
  c.actions.reset = { steps: [{ op: 'state.increment', key: 'copies', value: -7 }] }
  c.input_bindings.previous = 'reset'
  const replay = mock(create(c))
  replay.build = { replay: true }
  const r = await chat(s, { intent: 'auto', text: '新建计数应用，目标7份，达标后再按也要重复提醒。' }, replay)
  assert.equal(r.kind, 'created', r.message)
  const v = r.version
  assert.equal(v.config.actions.scan.when, undefined)
  let at = 0
  const rt = createRuntime(v, () => at)
  for (let i = 0; i < 7; i++) rt.dispatch('primary')
  at += 10000
  rt.dispatch()
  assert(rt.dispatch('primary').view.alert)
  assert.equal(rt.dispatch('previous').view.slots.left.value, 0)
  assert.equal(parameterEdit(v, [{ role: 'target', value: 9 }]), undefined)
})
test('collection defaults preserve occupied controls, explicit instructions and compound semantics', () => {
  const c = structuredClone(travel.config)
  const primary = c.input_bindings.primary
  c.actions = { [primary]: c.actions[primary] }
  c.input_bindings = { primary }
  assert.equal(creationDefaults(c, true), undefined)
  const result = creationDefaults(c)
  const v = prepareVersion({ ...travel, config: result.config })
  assert(v.ok)
  const rt = createRuntime(v.value, () => 0)
  assert.equal(rt.dispatch('next').view.slots.right.position, 2)
  assert.equal(rt.dispatch('primary').view.slots.left.value, 1)
  assert.equal(rt.dispatch('previous').view.slots.right.position, 1)
  c.input_bindings.next = primary
  assert.equal(creationDefaults(c).config.input_bindings.next, primary)
  c.actions[primary].steps.push({ op: 'alert.show', message: '完成' })
  assert.equal(creationDefaults(c), undefined)
})
test('an ordered outline constrains excessive expansion without reconstructing creative or literal requests', () => {
  const c = structuredClone(speech.config)
  c.state.cards.initial = ['查票', '入座'].map((text, i) => ({
    id: 'a' + i,
    text: text + '：必须同时提交书面证明。',
  }))
  const text = '先查票，再入座。'
  const out = repairedPages(c, text, ['查票', '入座'])
  assert.deepEqual(
    out.config.state.cards.initial.map((x) => x.text),
    ['查票', '入座'],
  )
  for (const prefix of ['授权扩写。', '请润色。', '逐字显示原文。'])
    assert.equal(creationDefaults(c), undefined, prefix + text)
  assert.equal(creationDefaults(c), undefined, '先签到，再合影。')
})
test('Low defaults off, rejects incompatible role configuration and shares a hard cap with base requests', async (t) => {
  const name = 'qwen3.8-flash',
    env = { LF_BUILDER_AUTO_LOW: 'true' }
  assert.equal(builderUpgrade({}, name), undefined)
  for (const [over, model] of [
    [{}, 'qwen3.7-plus'],
    [{ LF_BUILDER_THINKING: 'true' }, name],
    [{ LF_BUILDER_AUTO_LOW: 'yes' }, name],
  ])
    assert.throws(() => builderUpgrade({ ...env, ...over }, model))
  const sent = []
  t.mock.method(globalThis, 'fetch', async (_url, opt) => {
    const body = JSON.parse(opt.body)
    sent.push(body)
    const c = structuredClone(speech.config)
    delete c.input_bindings.previous
    if (sent.length === 2) c.input_bindings.primary = 'unknown_action'
    return Response.json({ choices: [{ message: create(c) }] })
  })
  for (const limit of [1, 3]) {
    sent.length = 0
    const s = setup(t)
    let used = 0
    const make = (p) =>
      qwen(
        {
          QWEN_MODEL: name,
          QWEN_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          DASHSCOPE_API_KEY: 'offline',
        },
        () => used < limit && ++used > 0,
        () => used < limit,
        p,
      )
    const base = make()
    base.low = make(builderUpgrade(env, name))
    const r = await chat(s, { intent: 'auto', text: '新建一个翻页应用。' }, base)
    assert.equal(r.kind, 'error')
    assert.equal(used, limit)
    assert.deepEqual(
      sent.map((x) => x.enable_thinking),
      [false, true, false].slice(0, limit),
    )
    if (limit === 3) {
      assert.equal(sent[1].reasoning_effort, 'low')
      assert.equal(sent[1].max_completion_tokens, 8192)
      assert.equal(
        r.trace.events.filter((x) => x.reasoning_effort === 'low' && x.role === 'builder').length,
        1,
      )
    }
    assert.deepEqual(s.list(), [])
  }
})
test('complex edits read the pinned version before one optional Low generation, without auto-saving', async (t) => {
  const s = setup(t)
  const baseline = await chat(
    s,
    { intent: 'auto', text: '新建训练助手，目标5组，休息90秒。' },
    mock(create(fitness.config)),
  )
  const v = baseline.version
  assert(v)
  const config = structuredClone(v.config)
  config.name = '间隔训练'
  const standard = mock({
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id: 'load',
        type: 'function',
        function: { name: 'read_app', arguments: JSON.stringify({ app_id: v.app_id }) },
      },
    ],
  })
  standard.enabled = () => true
  standard.low = {
    ...mock({ role: 'assistant', content: JSON.stringify({ kind: 'modify', message: '好', config }) }),
    policy: { enable_thinking: true, reasoning_effort: 'low' },
  }
  const r = await chat(s, { intent: 'modify', text: '将应用名字改为间隔训练', app_id: v.app_id }, standard)
  assert.equal(r.kind, 'confirm', r.message)
  assert.deepEqual(
    r.trace.events.filter((x) => x.step === 'model').map((x) => x.reasoning_effort),
    [undefined, undefined, 'low', undefined],
  )
  assert.deepEqual(s.read(v.app_id), v)
})
test('supplemental names and numbers are not reduced to bare headings', () => {
  const c = structuredClone(speech.config)
  c.state.cards.initial = [
    { id: 'desk', text: '签到：请到北楼服务台。' },
    { id: 'seats', text: '入场：请从27号门进入。' },
  ]
  assert.equal(creationDefaults(c), undefined, '先签到，再入场。地点是北楼，入口27号。')
})
test('no implicit duplicate-key rewrite on explicitly assigned controls, hidden side effects or edits', () => {
  const c = structuredClone(speech.config)
  c.input_bindings.next = c.input_bindings.primary
  assert.equal(creationDefaults(c, true), undefined)
  const normal = creationDefaults(c)
  assert.equal(normal.config.input_bindings.next, undefined)
  assert.equal(normal.config.input_bindings.primary, c.input_bindings.primary)
  c.actions[c.input_bindings.primary].steps.push({ op: 'alert.show', message: '翻页' })
  assert.equal(creationDefaults(c), undefined)
})

// Script the independent review and the Builder separately. Only an
// approved technical diff may ever be committed.
function reviewedChange(quote, repair) {
  const personal = paramModel(quote)
  const complete = personal.complete
  let first = true
  personal.complete = async (messages) => {
    if (first && JSON.parse(messages[1].content).candidate) {
      first = false
      return {
        role: 'assistant',
        content: JSON.stringify({ consistent: false, reason: '展示含义会随参数变更失效' }),
      }
    }
    return complete(messages)
  }
  const builder = repair
    ? mock(
        {
          role: 'assistant',
          tool_calls: [
            {
              id: 'read',
              type: 'function',
              function: { name: 'read_app', arguments: JSON.stringify({ app_id: repair.app_id }) },
            },
          ],
        },
        { role: 'assistant', content: JSON.stringify({ kind: 'modify', message: '完成', config: repair }) },
      )
    : mock()
  return [personal, undefined, builder]
}
test('target feedback follows the bound threshold, leaving identifiers, unrelated quantities and prior versions intact', async (t) => {
  for (const [message, expected] of [
    ['7号台已满7份，转到7号台', '7号台已满11份，转到7号台'],
    ['七份全部完成', '11份全部完成'],
    ['目标7份，等7秒', '目标11份，等7秒'],
    ['完成7号工位', '完成7号工位'],
    ['完成7.5公里', '完成7.5公里'],
  ]) {
    const s = setup(t),
      c = count()
    const notice = c.actions.scan.steps[1]
    delete notice.param
    notice.message = message
    const first = await chat(
      s,
      { intent: 'auto', text: '新建校样检查应用，目标7份，达标提醒。' },
      mock(create(c)),
    )
    assert.equal(first.kind, 'created', first.message)
    const v = first.version
    const fix = structuredClone(v.config)
    fix.params.quota = 11
    fix.actions.scan.steps[1].message = expected
    const input = { intent: 'auto', app_id: v.app_id, text: '目标改为11份' }
    let r =
      message === expected
        ? await route(s, input, paramModel([11]))
        : await route(s, input, ...reviewedChange([11], fix))
    if (message !== expected) {
      assert.equal(r.kind, 'confirm', r.message)
      assert.deepEqual(s.read(v.app_id), v)
      r = (await import('../src/agent.ts')).decide(s, r.proposal.id, true)
    }
    assert.equal(r.kind, 'modified')
    assert.deepEqual(s.entries(v.app_id)[1].version, v)
    const rt = createRuntime(r.version, () => 0)
    for (let i = 1; i <= 11; i++)
      assert.equal(rt.dispatch('primary').view.alert, i === 11 ? expected : undefined)
  }
})
test('legacy alert text changes need explicit review, stale or conflicting values cannot commit', async (t) => {
  const { decide } = await import('../src/agent.ts')
  const { trace } = await import('../src/store.ts')
  for (const msg of ['达到7份', '已满6份', '目标{value}份', '目标7份，完成6份']) {
    const s = setup(t),
      c = count()
    const a = c.actions.scan.steps[1]
    a.message = msg
    if (msg.includes('{value}')) {
      c.params.backup = 7
      a.param = 'backup'
    } else delete a.param
    c.actions.scan.when = { ...a.when, op: 'lt' }
    const v = prepareVersion({ app_id: c.app_id, revision: 1, config: c })
    assert(v.ok)
    s.save(v.value, trace())
    const fixed = structuredClone(c)
    fixed.params.quota = 11
    fixed.actions.scan.steps[1].message = '达到11份'
    const change = () =>
      route(
        s,
        { intent: 'auto', app_id: c.app_id, text: '目标改为11' },
        ...reviewedChange([11], msg === '达到7份' ? fixed : undefined),
      )
    const r = await change()
    assert.deepEqual(s.read(c.app_id), v.value)
    if (msg !== '达到7份') {
      assert.equal(r.kind, 'error', r.message)
      continue
    }
    assert.equal(r.kind, 'confirm')
    decide(s, r.proposal.id, false)
    assert.deepEqual(s.read(c.app_id), v.value)
    const next = decide(s, (await change()).proposal.id, true)
    const rt = createRuntime(next.version, () => 0)
    for (let i = 1; i <= 11; i++)
      assert.equal(rt.dispatch('primary').view.alert, i === 11 ? '达到11份' : undefined)
    assert.deepEqual(s.entries(c.app_id)[1].version, v.value)
  }
})
test('elapsed durations cannot be rebound to a different next-cycle default', async (t) => {
  const { trace } = await import('../src/store.ts')
  for (const title of ['90秒已到', '{value}秒结束', '到时，请到90号台']) {
    const s = setup(t),
      v = structuredClone(fitness)
    const op = v.config.actions.rest_done.steps[0]
    op.message = title
    if (title.includes('{value}')) op.param = 'rest_seconds'
    s.save(v, trace())
    const r = await route(
      s,
      { intent: 'auto', app_id: v.app_id, text: '休息改成45秒' },
      ...(title.startsWith('到时') ? [paramModel([null, 45])] : reviewedChange([null, 45])),
    )
    if (title.startsWith('到时')) assert.equal(r.kind, 'modified')
    else {
      assert.equal(r.kind, 'error')
      assert.deepEqual(s.read(v.app_id), v)
    }
  }
})

test('a delimited outline keeps the first heading independent of lead-in text and count', () => {
  const c = structuredClone(speech.config)
  const names = ['打开阀门', '观察压力', '关闭阀门']
  c.state.cards.initial = names.map((name, i) => ({
    id: 'p' + i,
    text: '第' + (i + 1) + '项：' + name + '，并登记读数。',
  }))
  const text = '我检查时想依次看这些内容：' + names.join('、')
  assert.deepEqual(
    repairedPages(c, text, names).config.state.cards.initial.map((x) => x.text),
    names,
  )
  assert.equal(creationDefaults(c), undefined, '允许扩写。' + text)
})
