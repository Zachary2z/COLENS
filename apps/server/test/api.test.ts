import { fixtureDecision } from './handoff.ts'
import { paramModel, paramConsent, paramDecision } from './handoff.ts'
import { handoff } from './handoff.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { fitness, coffee } from '@lensforge/core/fixtures'
import { createApi } from '../src/http.ts'
import { Store, trace } from '../src/store.ts'
import { validateCandidate } from '../src/agent.ts'
import { createRuntime, receiveVersion } from '@lensforge/core'

const json = (kind, config?) => ({
  role: 'assistant',
  content: JSON.stringify({ kind, message: 'test', config }),
})
const tool = (name, args) => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id: 'one', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
})
function setup(t, responses = [], personalModel = handoff('selected')) {
  const store = new Store(':memory:')
  const calls = []
  const api = createApi(store, {
    personalModel,
    model: {
      name: 'test-double',
      enabled: () => true,
      async complete(messages, tools) {
        const checked = fixtureDecision(messages, tools, calls)
        if (checked) return checked
        if (JSON.parse(messages[1].content).result?.kind === 'discussion') {
          assert.equal(tools, false)
          return { role: 'assistant', content: JSON.stringify({ consistent: calls.consistent ?? true }) }
        }
        calls.push({ messages: structuredClone(messages), tools })
        if (!responses.length) throw Error('no response')
        return responses.shift()
      },
    },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const post = async (path, payload) => {
    const res = await api.inject({ method: 'POST', url: '/api/' + path, payload })
    return { code: res.statusCode, ...res.json() }
  }
  return { store, api, post, calls }
}
test('revalidated tool candidate, SQLite save, explicit open, update and keep progress', async (t) => {
  const replies = [tool('validate_and_simulate_app', { schema: fitness.config })]
  const actor = handoff('selected')
  const { store, api, post, calls } = setup(t, replies, actor)
  const result = await post('chat', { intent: 'auto', text: '创建' })
  assert.equal(result.kind, 'created')
  assert.deepEqual(
    calls.map((r) => r.tools),
    [true],
  )
  assert.deepEqual(
    result.trace.events.filter((e) => e.step === 'model').map((e) => e.role),
    ['personal', 'builder', 'personal'],
  )
  assert.equal(result.trace.events.filter((e) => e.step === 'validate_and_simulate_app').length, 2)
  const { app_id } = result.version
  assert.notEqual(app_id, fitness.app_id)
  const opened = await post('chat', { text: '打开', intent: 'open', app_id })
  assert.equal(opened.kind, 'opened')
  assert.equal(calls.length, 1)
  const runtime = createRuntime(result.version, () => 100)
  for (let i = 0; i < 3; i++) runtime.dispatch('primary')
  Object.assign(actor, paramModel([8, 60]))
  const update = await post('chat', { app_id, text: '目标改成8组，下轮休息60秒，其他不变' })
  assert.equal(update.kind, 'modified')
  assert.equal(calls.length, 1)
  assert.ok(update.trace.model)
  const migrated = receiveVersion(app_id, update.version, runtime.snapshot())
  assert.equal(migrated.value.state.values.sets, 3)
  assert.equal(migrated.value.state.timers.rest.deadline_ms, 90100)
  assert.equal(store.entries(app_id)[0].diff.length, 2)
  assert.equal((await api.inject('/api/traces')).json()[0].events.at(-1).step, 'save')
  assert.equal((await api.inject('/api/chat')).json().length, 3)
  assert.equal((await api.inject('/api/apps/' + app_id + '/versions')).json().length, 2)
  assert.equal((await post('sync', { app_id, revision: 1 })).code, 409)
  assert.equal((await post('sync', { app_id, revision: 2 })).status, 'failed')
})
test('bounded corrections with failure and preservation of previous stable version', async (t) => {
  const bad = json('modify', {})
  const { store, post, calls } = setup(t, [
    tool('read_app', { app_id: fitness.app_id }),
    bad,
    json('modify', { name: '尚未完成' }),
    bad,
  ])
  store.save(fitness, trace())
  const result = await post('chat', { app_id: fitness.app_id, text: '修改一下' })
  assert.equal(result.kind, 'error')
  assert.equal(result.trace.events.filter((e) => e.step === 'repair').length, 2)
  assert.equal(calls.length, 4)
  assert.deepEqual(store.read(fitness.app_id), fitness)
})
test('invalid model result can be repaired and saved once', async (t) => {
  const { post } = setup(t, [json('create', {}), json('create', coffee.config)])
  const r = await post('chat', { text: '创建分段计时' })
  assert.equal(r.kind, 'created')
  assert.equal(r.trace.events.filter((e) => e.step === 'repair').length, 1)
})
test('intent checks flag orphan actions, missing logs and missing completion events', () => {
  const bad = structuredClone(fitness)
  bad.config.events = {}
  bad.config.actions.complete_set.steps = bad.config.actions.complete_set.steps.filter(
    (s) => s.op !== 'log.append',
  )
  assert.deepEqual(
    validateCandidate(bad, { history: true }).issues.map((i) => i.code),
    ['unreachable', 'missing_record'],
  )
})

for (const mode of ['accept', 'cancel', 'stale'])
  test('server-held proposal ' + mode, async (t) => {
    const { app_id, config } = fitness
    const { store, post, calls } = setup(t, [
      tool('read_app', { app_id }),
      json('modify', { ...config, name: '新的名字', params: { ...config.params, target: 8 } }),
    ])
    store.save(fitness, trace())
    const result = await post('chat', { app_id, text: '把目标改成8组，同时调整说明文字' })
    assert.equal(result.kind, 'confirm')
    assert.deepEqual(
      calls.map((c) => c.tools),
      [true, false],
    )
    assert.equal(calls[1].messages.at(-2).role, 'tool')
    assert.equal(store.read(app_id).revision, 1)
    const decision = { proposal_id: result.proposal.id, accept: mode !== 'cancel' }
    assert.equal((await post('confirm', { ...decision, config })).code, 400)
    if (mode === 'stale') store.save({ ...fitness, revision: 2 }, trace())
    const r = await post('confirm', decision)
    if (mode === 'stale') assert.equal(r.code, 409)
    else {
      assert.equal(r.kind, mode === 'accept' ? 'modified' : 'cancelled')
      assert.equal(r.decision_id, result.proposal.id)
      assert.equal((await post('confirm', decision)).code, 409)
    }
    assert.equal(store.read(app_id).config.name, mode === 'accept' ? '新的名字' : config.name)
  })
test('ambiguity, temporary scope and hardware limits do not mutate data', async (t) => {
  const decisions = ['clarify', 'clarify', 'unsupported']
  const { store, calls, post, api } = setup(t, [], {
    name: 'offline',
    enabled: () => true,
    async complete(m) {
      return {
        role: 'assistant',
        content: JSON.stringify(
          JSON.parse(m[1].content).review
            ? { consistent: true }
            : { kind: decisions.shift(), message: '当前没有可执行的操作。' },
        ),
      }
    },
  })
  for (const v of [fitness, coffee]) store.save(v, trace())
  assert.equal((await post('chat', { text: '修改这个' })).kind, 'clarify')
  assert.equal((await post('chat', { text: '今天改成8组', app_id: fitness.app_id })).kind, 'clarify')
  assert.equal((await post('chat', { text: '拍照识别' })).kind, 'unsupported')
  assert.equal(calls.length, 0)
  assert.equal(
    (
      await api.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { origin: 'https://unknown.test' },
        payload: { text: 'x' },
      })
    ).statusCode,
    403,
  )
  assert.equal((await api.inject('/current')).statusCode, 404)
})
test('explicit creation revalidates the tool artifact without requesting duplicate output', async (t) => {
  const { post, calls } = setup(t, [tool('validate_and_simulate_app', { schema: coffee.config })])
  const r = await post('chat', { text: '新建有上一步和下一步的工具', intent: 'create' })
  assert.equal(r.kind, 'created')
  assert.equal(calls.length, 1)
  assert.equal(r.trace.events.filter((e) => e.step === 'validate_and_simulate_app').length, 2)
})
test('deterministic repairs are traced and cannot produce duplicate records at the limit', async (t) => {
  const config = structuredClone(fitness.config)
  config.components.rest_timer = { ...config.components.progress, slot: 'right' }
  delete config.actions.complete_set.when
  const { post } = setup(
    t,
    [json('create', config), json('create', fitness.config)],
    handoff('create', 'unspecified', undefined, {
      verdicts: [{ consistent: false, reason: '缺少已要求显示的倒计时' }],
    }),
  )
  const r = await post('chat', { text: '新建一个显示倒计时的计数工具，要记录' })
  assert.equal(r.kind, 'created')
  assert.ok(r.trace.events.some((e) => e.detail.includes('确定性修补')))
  const runtime = createRuntime(r.version, () => 0)
  assert.equal(runtime.dispatch().view.slots.right.type, 'Timer')
  const records = Array.from({ length: 7 }, () => runtime.dispatch('primary').records.length)
  assert.deepEqual(records, [1, 1, 1, 1, 1, 0, 0])
})
test('a depleted budget cannot be recorded as a repair attempt', async (t) => {
  const store = new Store(':memory:')
  let n = 0
  const api = createApi(store, {
    personalModel: handoff(),
    model: {
      name: 'metered-test',
      enabled: () => !n,
      complete: async () => {
        n++
        return json('create', {})
      },
    },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const r = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '创建一个应用' } })).json()
  assert.equal(n, 1)
  assert.equal(r.kind, 'error')
  assert.equal(
    r.trace.events.some((e) => e.step === 'repair'),
    false,
  )
  assert.deepEqual(store.list(), [])
})
test('B1 push only becomes applied on successful readback', async (t) => {
  const store = new Store(':memory:')
  store.save(fitness, trace())
  let failure = true
  const api = createApi(store, {
    push: async () => {
      if (failure) throw Error('no proof')
    },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const request = { method: 'POST', url: '/api/sync', payload: { app_id: fitness.app_id, revision: 1 } }
  assert.equal((await api.inject(request)).json().status, 'failed')
  assert.equal((await api.inject('/api/health')).json().device_online, false)
  failure = false
  assert.equal((await api.inject(request)).json().proof, 'readback')
  assert.equal(store.list()[0].sync.status, 'applied')
})
test('basic answer, hardware boundary and explicit open do not create a version', async (t) => {
  const { store, post, calls } = setup(t, [json('answer'), json('unsupported')], null)
  assert.equal((await post('chat', { text: '用一句话介绍你自己' })).kind, 'answer')
  assert.equal((await post('chat', { text: '摄像头拍照' })).kind, 'unsupported')
  store.save(coffee, trace())
  assert.equal((await post('chat', { intent: 'open', app_id: coffee.app_id, text: '打开' })).kind, 'opened')
  assert.equal(store.entries(coffee.app_id).length, 1)
  assert.equal(calls.length, 2)
  assert.equal(store.list().length, 1)
})

test('creation checks the final input during a live interval, including a non-strict start guard', () => {
  const candidate = structuredClone(fitness)
  const a = candidate.config.actions.complete_set
  a.steps[2].when = a.when
  assert.ok(validateCandidate(candidate).ok)
  a.steps[3].when.op = 'lte'
  assert.deepEqual(
    validateCandidate(candidate).issues.map((i) => [i.layer, i.code, i.path]),
    [['simulation', 'terminal_timer', '/actions/complete_set/steps/3']],
  )
})

test('integer predecessor is equivalent for fixed limits, not a durable replacement for a parameter', () => {
  const v = structuredClone(fitness)
  const a = v.config.actions.complete_set
  a.steps[2].when = a.when
  a.steps[3].when = { key: 'sets', op: 'lte', value: 4 }
  assert.equal(validateCandidate(v).issues[0].code, 'duplicate_bound')
  v.config.state.sets.max = 5
  assert.ok(validateCandidate(v).ok)
  a.steps[3].when.value = 5
  assert.equal(validateCandidate(v).issues[0].code, 'terminal_timer')
})

test('generation rejects shared automatic and manual starts, returns repair guidance and saves only the split timers', async (t) => {
  const c = structuredClone(fitness.config)
  c.actions.manual = { steps: [{ op: 'timer.toggle', timer_id: 'rest' }] }
  c.input_bindings.next = 'manual'
  const split = structuredClone(c)
  split.timers.extra = split.timers.rest
  split.actions.manual.steps[0].timer_id = 'extra'
  const { post, store, calls } = setup(t, [
    tool('validate_and_simulate_app', { schema: c }),
    json('create', split),
  ])
  const turn = await post('chat', { text: '新建一个带手动计时的计数工具' })
  assert.equal(turn.kind, 'created')
  const problem = turn.trace.events.find((e) => !e.ok).issues[0]
  assert.equal(problem.code, 'ambiguous_timer')
  assert.match(problem.message, /拆分计时器/)
  assert.match(calls[1].messages.find((m) => m.role === 'tool').content, /ambiguous_timer/)
  assert.equal(turn.trace.events.filter((e) => e.step === 'repair').length, 1)
  assert.equal(store.entries(turn.version.app_id).length, 1)
  assert.equal(turn.version.config.actions.manual.steps[0].timer_id, 'extra')
})

test('manual and automatic lifecycle, explicit web capability and independent bounds', async () => {
  const {prepareTarget,supported}=await import('../src/capabilities.ts')
  const {lifecycleEvidence}=await import('../src/effects.ts')
  const v=structuredClone(fitness), c=v.config
  c.actions.manual = {when:c.actions.complete_set.when, steps:[{op:'timer.toggle',timer_id:'rest'}]}
  c.actions.again = {steps:[{op:'state.reset',key:'sets'}]}
  Object.assign(c.input_bindings,{next:'manual',previous:'again'})
  assert.equal(prepareTarget(v).ok,false)
  assert.equal(prepareTarget(v,Object.assign([...supported],{webReset:true})).ok,true)
  assert.deepEqual(validateCandidate(v),{ok:true,value:v})
  const {controls,boundaries}=lifecycleEvidence(v).paths[0]
  assert.equal(controls[0].reopened.timers.rest.status,'Paused')
  assert.equal(controls[0].resume.state.timers.rest.status,'Running')
  const last=boundaries[0]
  assert.equal(last.edge.state.values.sets,5)
  assert.equal(last.controls_after_edge[2].state.values.sets,0)
  assert.deepEqual(last.after_deadline.events,[])
  c.params.alternate=c.params.target
  c.actions.manual.when={key:'sets',op:'lt',value:{param:'alternate'}}
  assert.ok(validateCandidate(v).issues.some(i=>i.code==='ambiguous_timer'))
})

test('Web-only reset never starts delivery even when reopening a saved version with a device backend', async t=>{
  const v=structuredClone(fitness)
  v.config.actions.restart={steps:[{op:'state.reset',key:'sets'}]}
  v.config.input_bindings.previous='restart'
  const store=new Store(':memory:')
  store.save(v,trace())
  let sent=0
  for(const push of [undefined,async()=>{sent++}]){
    const api=createApi(store,{webReset:true,push})
    const res=await api.inject({method:'POST',url:'/api/sync',payload:{app_id:v.app_id,revision:1}})
    assert.equal(res.statusCode,409)
    assert.equal(sent,0)
    assert.equal(store.entries(v.app_id).length,1)
    await api.close()
  }
  store.db.close()
})

test('only user bindings are controls and the server does not infer current HUD availability', async t=>{
  const {interactionFacts}=await import('../src/interactions.ts')
  const {inputProjection,migrate,advance}=await import('@lensforge/core')
  const v=structuredClone(fitness),c=v.config
  c.actions.rest_done.label='到时提示'
  c.input_bindings.previous='again'
  c.actions.again={label:'重新开始',steps:[{op:'state.reset',key:'sets'}]}
  const facts=interactionFacts(v)
  assert.deepEqual(facts.bindings.map(x=>x.label),['完成一组','重新开始'])
  assert.deepEqual(facts.bindings.map(x=>x.enabled_at_initial),[true,false])
  assert.equal(facts.current_availability,'unknown')
  assert.deepEqual(facts.automatic.map(x=>x.event),['timer.rest.finished'])
  assert.deepEqual(facts.system,['返回'])
  const state=advance(v,migrate(v),'primary',0).state
  assert.deepEqual(inputProjection(v,state,1).map(x=>x.enabled),[true,true])
  const store=new Store(':memory:')
  const api=createApi(store,{webReset:true})
  t.after(async()=>{await api.close();store.db.close()})
  store.save(v,trace())
  const read=async()=> (await api.inject('/api/apps')).json()[0]
  assert.equal((await read()).delivery,'web')
  assert.equal((await api.inject({method:'POST',url:'/api/sync',payload:{app_id:v.app_id,revision:1}})).statusCode,409)
  store.save({...fitness,revision:2},trace())
  assert.equal((await read()).revision,2)
  assert.notEqual((await read()).delivery,'web')
})
