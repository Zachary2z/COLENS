import { test } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import {
  dataQueryKey,
  projectData,
  createRuntime,
  prepareVersion,
  makeQuery,
  validProjection,
  dataFace,
} from '@lensforge/core'
import { createApi } from '../src/http.ts'
import { Store, trace } from '../src/store.ts'
import { Directory, LookupDetailError, type DataAdapter } from '../src/directory.ts'
import type { DataSpec } from '@lensforge/core'

// This entire provider lives in the test. No sample records or code in production.
const source = 'acoustics'
const spec = {
  name: '声学探头',
  description: '指定区域的环境测量',
  input: {
    spot: {
      type: 'object',
      properties: {
        zone: { type: 'string', maxLength: 18 },
        level: { type: 'number', integer: true, min: 1, max: 90 },
      },
    },
    band: { type: 'string', enum: ['a', 'b'] },
    seconds: { type: 'number', min: 1, max: 60, default: 15 },
    note: { type: 'string', optional: true },
  },
  fields: {
    score: { label: '声压', type: 'number', unit: 'dB', precision: 1, kind: 'observation', min: 0, max: 200 },
    signal: { label: '信号', type: 'text', unit: '', precision: 0, kind: 'observation' },
    power: { label: '功率', type: 'number', unit: 'W', precision: 2, kind: 'observation' },
  },
  modes: {
    detail: { meaning: '测量', fields: ['score', 'signal', 'power'] },
    summary: { meaning: '概况', fields: ['signal'] },
  },
  defaultMode: 'detail',
  refresh: {
    mode: 'poll',
    interval_ms: 10000,
    cooldown_ms: 50,
    valid_ms: 20000,
    model_ms: 0,
    retain_ms: 60000,
    retry_ms: 1500,
  },
}
const spot = { level: 3, zone: '新馆' },
  params = { band: 'a', spot }
const grant = { lookup: true, bind: true, refresh: true }
const adapter = (load, id = source, definition = spec) => ({ id, origin: 'api', spec: definition, load })
function widget(query, fields, app_id) {
  return {
    schema_version: '1.0',
    app_id,
    name: '随身读数',
    data: query,
    state: {},
    layout: { preset: fields.length === 1 ? 'single_focus' : 'dual_metric' },
    components: Object.fromEntries(
      fields.map((field, i) => [
        'item' + i,
        { type: 'Data', field, slot: fields.length === 1 ? 'content' : ['left', 'right'][i] },
      ]),
    ),
    actions: { refresh: { steps: [{ op: 'data.refresh' }] } },
    input_bindings: { primary: 'refresh' },
  }
}
function sample(n, t = Date.now()) {
  return {
    fetched_ms: t,
    values: {
      score: { time_ms: t, value: n },
      signal: { time_ms: t, value: '稳定' },
      power: { time_ms: t, value: 1.03 },
    },
  }
}
const start = { kind: 'build', operation: 'create', source, destination: 'web', scope: 'save' }
function session(t, rights = grant) {
  const store = new Store(':memory:'),
    decisions = [],
    contexts = [],
    reads = [],
    calls = []
  let directory,
    fail = false
  const service = adapter(async (args) => {
    reads.push(args)
    if (fail) throw Error('offline')
    return sample(reads.length + 60)
  })
  const model = {
    name: 'offline',
    enabled: () => true,
    resultReplies: true,
    async complete(m) {
      const ctx = JSON.parse(m[1].content)
      contexts.push(ctx)
      let payload
      if (ctx.review === 'comparison') {
        if (ctx.candidate) {
          const { query, required_fields, simulation } = ctx.data_binding
          assert.equal(simulation.network, 'not_requested')
          assert.deepEqual(ctx.candidate.data, query)
          assert.deepEqual(
            Object.values(ctx.candidate.components).map((x) => x.field),
            required_fields,
          )
          payload = {
            consistent: prepareVersion({ app_id: ctx.candidate.app_id, revision: 1, config: ctx.candidate })
              .ok,
          }
        } else payload = { consistent: ctx.message === ctx.result.status }
      } else if (ctx.result)
        payload = { status: ctx.result.status, effect: ctx.result.effect, message: ctx.result.status }
      else if (ctx.data_request) {
        const d = ctx.data_request
        const config = widget(
          { source: d.source, params: d.params, mode: d.mode },
          d.required_fields,
          ctx.new_id ?? ctx.selected,
        )
        payload = { kind: ctx.new_id ? 'create' : 'modify', message: '候选', config }
      } else payload = decisions.shift()
      assert(payload)
      calls.push(payload)
      return { role: 'assistant', content: JSON.stringify(payload) }
    },
  }
  const api = createApi(store, {
    model,
    focusTargets: { web: true, rapp: true, data: true },
    register: (d) => {
      directory = d
      d.register(service, rights)
    },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const post = async (path, payload, status = 200) => {
    const r = await api.inject({ url: '/api/' + path, method: 'POST', payload })
    assert.equal(r.statusCode, status, r.body)
    return r.json()
  }
  const chat = async (text, decision, app_id = undefined) => {
    decisions.push(decision)
    const r = await post('chat', { text, intent: 'auto', app_id })
    assert.equal(decisions.length, 0)
    return r
  }
  return {
    api,
    store,
    chat,
    decisions,
    contexts,
    reads,
    calls,
    post,
    fail: () => {
      fail = true
    },
    recover: () => {
      fail = false
    },
    directory: () => directory,
    service,
  }
}
test('isolated HTTP: lookup → retained parameters → app → refresh → confirmed edit → revoked service', async (t) => {
  const s = session(t)
  const r = await s.chat('新馆三层 A 档声压是多少？', { kind: 'lookup', source, params, fields: ['score'] })
  assert.equal(r.message_source, 'personal', JSON.stringify(r))
  assert.equal(r.message, 'completed')
  const first = s.contexts[0]
  assert(first.actions.some((a) => a.origin === 'local' && a.operation === 'counter.start'))
  assert.equal(first.environment.direct_lookup, true)
  assert.equal(first.environment.lookups[source].input.seconds.default, 15)
  assert.equal(first.environment.sources[source].delivery, 'web')
  assert.equal(first.environment.sources[source].metadata.score.unit, 'dB')
  assert.equal(s.contexts[1].result.lookup.values.score.value, 61)
  assert.equal(s.contexts[1].result.effect, 'none')
  assert.equal(s.contexts[1].result.lookup.values.signal, undefined)
  assert.equal(s.store.list().length, 0)
  const created = await s.chat('把这个读数做成小组件，放网页上。', { ...start, query_ref: r.id })
  assert.equal(created.kind, 'created', JSON.stringify(created))
  const v = created.version,
    q = v.config.data
  assert.deepEqual(q, { source, params: { ...params, seconds: 15 }, mode: 'detail' })
  assert.equal(s.reads.length, 1)
  const build = s.contexts.find((x) => x.data_request)
  assert.deepEqual(build.data_request.params, q.params)
  assert.deepEqual(build.data_request.required_fields, ['score'])
  const runtime = createRuntime(v, Date.now),
    calls = s.calls.length
  const refresh = async () => {
    await new Promise((done) => setTimeout(done, 65))
    const frame = runtime.dispatch('primary')
    assert(frame.refresh)
    const result = await s.post('data', { query: q, refresh: frame.refresh })
    return projectData(frame.view, v.config, result, Date.now())
  }
  const fresh = await refresh()
  assert.equal(fresh.slots.content.display, '62.0dB')
  assert.equal(dataFace(fresh, 'dynamic', 'none').readings[0].unit, 'dB')
  s.fail()
  const stale = await refresh()
  assert.equal(stale.data.status, 'stale')
  assert.equal(stale.slots.content.display, '62.0dB')
  s.recover()
  assert.equal((await refresh()).slots.content.display, '64.0dB')
  assert.equal(s.calls.length, calls)
  assert.equal(s.store.entries(v.app_id).length, 1)
  const edit = await s.chat(
    '保留声压，再加信号，换成五层。',
    {
      ...start,
      operation: 'modify',
      target: 'A1',
      params: { spot: { ...spot, level: 5 } },
      fields: ['score', 'signal'],
    },
    v.app_id,
  )
  assert.equal(edit.kind, 'confirm', JSON.stringify(edit))
  assert.equal(s.store.read(v.app_id).revision, 1)
  const saved = await s.post('confirm', { proposal_id: edit.proposal.id, accept: true })
  const reopened = s.store.read(v.app_id)
  assert.equal(saved.kind, 'modified')
  assert.equal(reopened.revision, 2)
  assert.equal(reopened.config.data.params.spot.level, 5)
  assert.equal(reopened.config.data.params.band, 'a')
  const result = await s.post('data', { query: reopened.config.data })
  const frame = createRuntime(reopened, Date.now).dispatch()
  const view = projectData(frame.view, reopened.config, result, Date.now())
  assert.equal(view.slots.right.display, '稳定')
  assert.equal(projectData(fresh, v.config, result, Date.now()).data.status, 'unavailable')
  assert((await s.api.inject('/api/health')).json().data_contracts[source])
  s.directory().disable(source)
  await s.post('data', { query: q }, 403)
  await s.post('sync', { app_id: v.app_id, revision: 2 }, 409)
  assert.deepEqual(s.store.read(v.app_id), reopened)
  assert.equal(s.reads.length, 5)
  assert.equal((await s.api.inject('/api/sim/health')).json().data_contracts, undefined)
  assert.equal((await s.api.inject('/api/sim/apps')).json().length, 0)
})
test('multi-turn structured inputs preserve partial parameters and respect mode projections', async (t) => {
  const s = session(t)
  const first = await s.chat('做个新馆三层的信号看板', { ...start, params: { spot }, fields: ['signal'] })
  assert.equal(first.kind, 'clarify', JSON.stringify(first))
  assert.equal(s.store.meta('pending_build').work.partial.spot.zone, spot.zone)
  const second = await s.chat('A 档', {
    kind: 'resume_builder',
    relation: 'supply',
    scope: 'save',
    params: { band: 'a' },
  })
  assert.equal(second.kind, 'created', JSON.stringify(second))
  assert.deepEqual(second.version.config.data, makeQuery(source, params))
  assert.equal(s.reads.length, 0)
  for (const [mode, { fields }] of Object.entries(spec.modes)) {
    const q = makeQuery(source, params, mode)
    for (const k of Object.keys(spec.fields))
      for (const list of [[k], ...Object.keys(spec.fields).map((b) => [k, b])]) {
        const valid = new Set(list).size === list.length && list.every((f) => fields.includes(f))
        assert.equal(validProjection(source, mode, list), valid)
        assert.equal(
          prepareVersion({ app_id: 'test', revision: 1, config: widget(q, list, 'test') }).ok,
          valid,
        )
      }
  }
})
test('invalid args and denied grants never call adapters or write apps', async (t) => {
  const s = session(t, { lookup: true, bind: true, refresh: false })
  for (const args of [
    { ...params, seconds: -1 },
    { spot },
    { ...params, band: 'c' },
    { ...params, url: 'https://invalid' },
    { ...params, spot: { level: 1, zone: 'x', other: true } },
  ]) {
    assert.equal((await s.chat('查一下', { kind: 'lookup', source, params: args })).kind, 'error')
  }
  assert.equal((await s.chat('保存一个', { ...start, params, fields: ['score'] })).kind, 'clarify')
  await s.post('data', { query: { source, params } }, 403)
  await s.post('data', { query: { source, params: { ...params, seconds: 1000 } } }, 400)
  assert.equal(s.store.list().length, 0)
  assert.equal(s.reads.length, 0)
  s.directory().register(s.service, { bind: true, refresh: true })
  assert.equal((await s.chat('查一次', { kind: 'lookup', source, params })).kind, 'clarify')
  assert.equal(s.reads.length, 0)
  assert(!s.contexts.some((c) => c.data_request))
})
test('canonical identity includes every default and nested input; same field IDs are provider scoped', async () => {
  let n = 0,
    now = 1000000
  const d = new Directory(() => now),
    load = async () => sample(++n, now)
  d.register(adapter(load), grant)
  const other = 'second'
  d.register(
    adapter(load, other, {
      ...spec,
      fields: { ...spec.fields, score: { ...spec.fields.score, unit: 'm', precision: 2 } },
    }),
    grant,
  )
  const q = makeQuery(source, params),
    eq = makeQuery(source, { spot: { zone: spot.zone, level: spot.level }, seconds: 15, band: 'a' })
  assert.equal(dataQueryKey(q), dataQueryKey(eq))
  const [a, b] = await Promise.all([d.read(q), d.read(eq)])
  assert.deepEqual(a, b)
  assert.equal(n, 1)
  for (const x of [
    makeQuery(source, { ...params, seconds: 9 }),
    makeQuery(source, params, 'summary'),
    makeQuery(other, params),
  ]) {
    assert.notEqual(dataQueryKey(q), dataQueryKey(x))
    const res = await d.read(x)
    const v = prepareVersion({ app_id: 'test', revision: 1, config: widget(x, ['signal'], 'test') }).value
    assert.equal(
      projectData(createRuntime(v, () => now).dispatch().view, v.config, a, now).data.status,
      'unavailable',
    )
    assert.equal(res.status, 'fresh')
  }
  assert.equal(n, 4)
  assert.equal((await d.lookup(other, params, ['score'])).values.score.unit, 'm')
  assert.equal((await d.lookup(source, params, ['score'])).values.score.unit, 'dB')
  now += 70000
  d.register(
    adapter(async () => sample(999, now)),
    grant,
  )
  assert.equal((await d.read(q)).status, 'unavailable')
})
test('discovered read-only text tool: discovery, authorization, strict inputs, update, disable and removal', async () => {
  const d = new Directory()
  const tool = {
    id: 'summary',
    name: '摘要',
    origin: 'mcp',
    description: '离线接口',
    input: z.object({ id: z.string() }),
    execute: async ({ id }) => id,
  }
  d.registerTool(tool)
  assert.deepEqual(d.lookups(), {})
  assert.equal((await d.lookup(tool.id, { id: 'hi' })).status, 'permission_denied')
  d.registerTool(tool, true)
  assert.equal(d.lookups().summary.bind, false)
  assert.equal((await d.lookup(tool.id, { id: 'hi', extra: true })).status, 'invalid_parameters')
  assert.equal((await d.lookup(tool.id, { id: 'hi' })).output, 'hi')
  assert.equal(makeQuery(tool.id, { id: 'hi' }), undefined)
  d.registerTool(
    { ...tool, output: z.strictObject({ ok: z.boolean() }), execute: async () => ({ ok: true }) },
    true,
  )
  assert.deepEqual((await d.lookup(tool.id, { id: 'hi' })).output, { ok: true })
  d.disable(tool.id)
  assert.deepEqual(d.lookups(), {})
  d.remove(tool.id)
  assert.equal((await d.lookup(tool.id, { id: 'hi' })).status, 'permission_denied')
})
test('grants include full identity before and after async read; replacement retires in-flight and cached values', async () => {
  const d = new Directory()
  let resolve
  const hold = new Promise((r) => {
    resolve = r
  })
  const allow = (q) => q.params.spot.level === 3
  const service = adapter(async () => {
    await hold
    return sample(44)
  })
  d.register(service, { ...grant, allow })
  const query = makeQuery(source, params)
  const other = makeQuery(source, { ...params, spot: { ...spot, level: 4 } })
  await assert.rejects(d.read(other), /permission_denied/)
  assert.equal((await d.lookup(source, other.params)).status, 'permission_denied')
  const pending = d.read(query)
  d.disable(source)
  d.register(
    adapter(async () => sample(90)),
    grant,
  )
  resolve()
  await assert.rejects(pending, /binding_changed/)
  assert.equal((await d.read(query)).snapshot.values.score.value, 90)
  d.remove(source)
  await assert.rejects(d.read(query), /permission_denied/)
  assert.equal(
    prepareVersion({ app_id: 'old', revision: 1, config: widget(query, ['signal'], 'old') }).ok,
    true,
  )
})
test('field dependencies and mutual exclusions are enforced by the same Validator', () => {
  const d = new Directory(),
    id = 'dependent'
  d.register(
    adapter(async () => sample(80), id, {
      ...spec,
      fields: {
        ...spec.fields,
        score: { ...spec.fields.score, requires: ['signal'] },
        power: { ...spec.fields.power, excludes: ['signal'] },
      },
    }),
    grant,
  )
  const query = makeQuery(id, params)
  for (const [fields, ok] of [
    [['score'], false],
    [['signal', 'score'], true],
    [['power', 'signal'], false],
    [['power'], true],
  ]) {
    assert.equal(prepareVersion({ app_id: 'old', revision: 1, config: widget(query, fields, 'old') }).ok, ok)
  }
})
test('deployment defaults are closed and trial space does not inherit production tools or lookup references', async (t) => {
  const s = session(t)
  const read = await s.chat('查读数', { kind: 'lookup', source, params, fields: ['signal'] })
  s.decisions.push({ ...start, query_ref: read.id })
  assert.equal((await s.post('sim/chat', { text: '用刚才的', intent: 'auto' })).kind, 'clarify')
  const isolated = s.contexts.find((c) => c.environment?.space === 'simulation')
  assert(!isolated.last_lookup)
  assert(!isolated.environment.direct_lookup)
  assert(!isolated.environment.sources[source])
  const invalid = await s.chat('应用', { ...start, query_ref: '97dedff2-016d-4c83-8f45-2e57f90d2e70' })
  assert.equal(invalid.kind, 'clarify')
  assert.equal(s.store.list().length, 0)
  assert.equal(s.contexts[0].environment.sources['open-meteo'].lookup, false)
  assert(!s.contexts[0].environment.lookups['open-meteo'])
  assert.equal(read.kind, 'answer')
})
test('partial nested arguments survive successive questions and service removal preserves display only', async (t) => {
  const s = session(t)
  const a = await s.chat('给新馆做个声压小组件', {
    ...start,
    params: { spot: { zone: '新馆' } },
    fields: ['score'],
  })
  assert.equal(a.kind, 'clarify')
  const resume = { kind: 'resume_builder', relation: 'supply', scope: 'save' }
  const b = await s.chat('选三层', { ...resume, params: { spot: { level: 3 } } })
  assert.equal(b.kind, 'clarify')
  assert.deepEqual(s.store.meta('pending_build').work.partial.spot, spot)
  const c = await s.chat('用 A 档', { ...resume, params: { band: 'a' } })
  assert.equal(c.kind, 'created', JSON.stringify(c))
  const { config, app_id } = c.version
  assert.deepEqual(config.data, makeQuery(source, params))
  s.directory().remove(source)
  const health = (await s.api.inject('/api/health')).json()
  assert.equal(health.data_delivery[source], undefined)
  assert.equal(health.data_contracts[source].fields.score.unit, 'dB')
  assert(!s.directory().lookups()[source])
  await s.post('data', { query: config.data }, 403)
  assert.deepEqual(s.store.read(app_id).config, config)
  assert.equal(s.reads.length, 0)
})
test('a revoked in-flight HTTP result cannot populate the Web cache', async (t) => {
  const s = session(t)
  await s.api.ready()
  const d = s.directory()
  let pending, ready
  const started = new Promise((resolve) => (ready = resolve))
  d.register(
    adapter(
      () =>
        new Promise((resolve) => {
          pending = resolve
          ready()
        }),
    ),
    grant,
  )
  const request = s.post('data', { query: makeQuery(source, params) }, 409)
  await started
  d.disable(source)
  pending(sample(22))
  assert.equal((await request).error, 'request_409')
})
test('bundled providers share the lookup gate, canonical identity and adapter cache with widgets', async () => {
  const d = new Directory()
  let loads = 0
  const { gamesClient, parseGames } = await import('../src/nba.ts')
  const read = gamesClient(async (q) => {
    loads++
    return parseGames(q, JSON.stringify({ data: [], meta: {} }), Date.now())
  })
  d.builtin('bdl-nba', read, 'snapshot')
  const input = { team: 'BOS' }
  assert.equal((await d.lookup('bdl-nba', input)).status, 'permission_denied')
  assert.equal(loads, 0)
  d.builtin('bdl-nba', read, 'snapshot', true)
  assert.equal((await d.lookup('bdl-nba', input, ['score'], 'next')).status, 'invalid_parameters')
  const result = await d.lookup('bdl-nba', input, ['matchup'], 'next')
  assert.equal(result.status, 'fresh')
  assert.equal(result.game.state, 'empty')
  const widgetResult = await d.read({ source: 'bdl-nba', team: 'BOS', mode: 'next' })
  assert.deepEqual(widgetResult.snapshot.query, result.query)
  assert.equal(loads, 1)
  assert.deepEqual(makeQuery('open-meteo', { city: '广州' }), { source: 'open-meteo', city: '广州' })
})

for (const kind of ['build', 'resume_builder'])
  test('pending candidate is the base of nested edits, modes and fields via ' + kind, async (t) => {
    const s = session(t)
    const { version: v } = await s.chat('三层测量', { ...start, params, fields: ['score'] })
    const change = { kind: 'build', operation: 'modify', target: 'A1', scope: 'save' }
    const a = await s.chat(
      '换到五层',
      { ...change, destination: 'web', params: { spot: { level: 5 } } },
      v.app_id,
    )
    assert.equal(a.kind, 'confirm')
    const b = await s.chat(
      '档位改为B',
      {
        ...(kind === 'build' ? { ...change, destination: 'web' } : { kind, relation: 'correct' }),
        params: { band: 'b' },
      },
      v.app_id,
    )
    assert.equal(b.kind, 'confirm', JSON.stringify(b))
    const next = { spot: { ...spot, level: 5 }, band: 'b', seconds: 15 }
    assert.deepEqual(b.proposal.review.candidate.config.data.params, next)
    await s.post('confirm', { proposal_id: a.proposal.id, accept: true }, 409)
    const c = await s.chat(
      '用概况模式只看信号',
      { ...change, range: 'summary', fields: ['signal'] },
      v.app_id,
    )
    assert.equal(c.kind, 'confirm', JSON.stringify(c))
    const d = await s.chat('区域再改成南馆', { ...change, params: { spot: { zone: '南馆' } } }, v.app_id)
    assert.equal(d.kind, 'confirm', JSON.stringify(d))
    assert.equal(s.store.read(v.app_id).revision, 1)
    const saved = await s.post('confirm', { proposal_id: d.proposal.id, accept: true })
    assert.equal(saved.kind, 'modified')
    assert.equal(saved.version.revision, 2)
    assert.deepEqual(saved.version.config.data, {
      mode: 'summary',
      source,
      params: { ...next, spot: { zone: '南馆', level: 5 } },
    })
    assert.deepEqual(
      Object.values(saved.version.config.components).map((x) => x.field),
      ['signal'],
    )
  })
for (const stop of ['cancel', 'expire'])
  test('pending parameters are discarded on ' + stop, async (t) => {
    const s = session(t)
    const { version: v } = await s.chat('读数', { ...start, params, fields: ['score'] })
    const change = { kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web' }
    const a = await s.chat('换到五层', { ...change, params: { spot: { level: 5 } } }, v.app_id)
    const key = 'review:' + a.proposal.id
    if (stop === 'cancel') await s.post('confirm', { proposal_id: a.proposal.id, accept: false })
    else s.store.putMeta(key, { ...s.store.meta(key), expires: 1 })
    const b = await s.chat('切换档位', { ...change, params: { band: 'b' } }, v.app_id)
    assert.equal(b.kind, 'confirm', JSON.stringify(b))
    assert.deepEqual(b.proposal.review.candidate.config.data.params, { ...params, band: 'b', seconds: 15 })
    assert.equal(s.store.read(v.app_id).revision, 1)
  })
test('partial responses, dependency closure, per-field watermarks, expiry, concurrency and recovery', async () => {
  let now = 100000,
    calls = 0
  const d = new Directory(() => now),
    id = 'partial'
  let response = sample(51, now)
  d.register(
    adapter(
      async () => {
        calls++
        if (!response) throw Error('offline')
        return response
      },
      id,
      { ...spec, fields: { ...spec.fields, power: { ...spec.fields.power, requires: ['signal'] } } },
    ),
    grant,
  )
  const q = makeQuery(id, params)
  const read = (...fields) => d.lookup(id, params, fields)
  assert.equal((await read('power')).status, 'fresh')
  now += 1000
  response = sample(52, now)
  delete response.values.signal
  const [a, b] = await Promise.all([d.read(q, true), d.read(q, true)])
  assert.deepEqual(a, b)
  assert.equal(calls, 2)
  assert.equal((await read('score')).values.score.value, 52)
  assert.equal((await read('power')).status, 'unavailable')
  const both = await read('score', 'signal')
  assert.deepEqual(both.missing, ['signal'])
  assert.deepEqual(Object.keys(both.values), ['score'])
  const config = widget(q, ['score', 'signal'], 'partial')
  const view = createRuntime(
    prepareVersion({ config, app_id: 'partial', revision: 1 }).value,
    () => now,
  ).dispatch().view
  const hud = projectData(view, config, a, now)
  assert.equal(hud.slots.left.display, '52.0dB')
  assert.equal(hud.slots.right.display, '—')
  now += 1000
  response = sample(53, now)
  response.values.signal.time_ms = 99000
  await d.read(q, true)
  assert.equal((await read('power')).status, 'unavailable')
  assert.equal((await read('score')).values.score.value, 53)
  now += 1000
  response = sample(54, now)
  await d.read(q, true)
  assert.equal((await read('power')).status, 'fresh')
  now += 1000
  response = sample(50, now - 2000)
  const stale = await d.read(q, true)
  assert.equal(stale.status, 'stale')
  assert.equal(stale.snapshot.values.score.value, 54)
  assert.equal(stale.snapshot.fetched_ms, 103000)
  response = undefined
  now += 60000
  assert.equal((await read('score')).status, 'unavailable')
})
test('an edit cannot inherit another application candidate or revive an obsolete base', async (t) => {
  const s = session(t)
  const { version: v } = await s.chat('读数', { ...start, params, fields: ['score'] })
  const other = prepareVersion({
    app_id: 'second_monitor',
    revision: 1,
    config: widget(
      makeQuery(source, { ...params, spot: { ...spot, level: 7 } }),
      ['score'],
      'second_monitor',
    ),
  }).value
  s.store.save(other, trace())
  const change = { kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web' }
  const a = await s.chat('换到五层', { ...change, params: { spot: { level: 5 } } }, v.app_id)
  assert.equal(a.kind, 'confirm')
  const b = await s.chat('另一块改档位', { ...change, params: { band: 'b' } }, other.app_id)
  assert.equal(b.kind, 'confirm')
  assert.equal(b.proposal.review.candidate.config.data.params.spot.level, 7)
  s.store.save({ ...other, revision: 2 }, trace())
  const stale = await s.chat('调整采样', { ...change, params: { seconds: 32 } }, other.app_id)
  assert.equal(stale.kind, 'clarify')
  await s.post('confirm', { proposal_id: b.proposal.id, accept: true }, 409)
  assert.deepEqual(s.store.read(other.app_id).config.data, other.config.data)
  assert.equal(s.store.read(v.app_id).revision, 1)
})

test('HTTP + SDK: bind the last lookup, revise mode and nested target before approval, then refresh only the saved mode', async (t) => {
  const { serve } = await import('./mcp-fixture.ts')
  const { McpService } = await import('../src/mcp.ts')
  const s = session(t)
  await s.api.ready()
  const f = await serve('flow')
  const client = new McpService(s.directory(), f.config)
  t.after(async () => {
    await client.remove()
    await f.close()
  })
  await client.start()
  const id = client.status.tools.find((x) => x.name === 'observe').id
  const r = await s.chat('查两个读数', { kind: 'lookup', source: id, params, fields: ['signal', 'score'] })
  assert.equal(s.store.list().length, 0)
  assert.equal(s.contexts[0].environment.lookups[id].bind, true)
  assert.equal(s.contexts[0].environment.sources[id].delivery, 'web')
  assert.equal(s.contexts[1].result.lookup.values.score.value, 61)
  const created = await s.chat('做成网页应用', { ...start, source: id, query_ref: r.id })
  assert.equal(created.kind, 'created')
  const v = created.version
  assert.deepEqual(v.config.data, makeQuery(id, params))
  const edit = { kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web' }
  const first = await s.chat(
    '只看概况里的信号，楼层改六层',
    { ...edit, params: { spot: { level: 6 } }, range: 'compact', fields: ['signal'] },
    v.app_id,
  )
  assert.equal(first.kind, 'confirm')
  const next = await s.chat('再改到B档', { ...edit, params: { band: 'b' } }, v.app_id)
  assert.equal(next.kind, 'confirm')
  assert.equal(s.store.read(v.app_id).revision, 1)
  assert.equal(f.calls.length, 1)
  const final = await s.post('confirm', { proposal_id: next.proposal.id, accept: true })
  assert.equal(final.version.revision, 2)
  const query = final.version.config.data
  assert.deepEqual(query, makeQuery(id, { spot: { ...spot, level: 6 }, band: 'b' }, 'compact'))
  assert.deepEqual(
    Object.values(final.version.config.components).map((x) => x.field),
    ['signal'],
  )
  const count = s.calls.length
  const result = await s.post('data', { query, refresh: true })
  assert.deepEqual(f.calls[1].arguments, { ...query.params, mode: 'compact' })
  assert.deepEqual(Object.keys(result.snapshot.values), ['signal'])
  assert.equal(s.calls.length, count)
  assert.equal(s.store.read(v.app_id).revision, 2)
  assert(!JSON.stringify(s.contexts).includes(f.config.url))
  await s.post('sync', { app_id: v.app_id, revision: 2 }, 409)
})

test('generic non-map adapter reuses declarative derivedFrom invalidation, atomic resolved_params cache and lookup choice_ref', async (t) => {
  const { LookupDetailError } = await import('../src/directory.ts')
  const { mergeParams } = await import('../src/dataGuard.ts')
  const meterSpec = {
    name: '车间电表',
    description: '非地图合成服务，验证参数依赖与候选澄清通用机制',
    input: {
      site: { type: 'string' as const, maxLength: 40 },
      zone: { type: 'string' as const, maxLength: 40, optional: true },
      meter_id: { type: 'string' as const, maxLength: 40, optional: true, derivedFrom: ['site', 'zone'] as const },
    },
    fields: {
      kw: { label: '功率', unit: 'kW', precision: 1, type: 'number' as const, kind: 'observation' as const, min: 0, max: 10000 },
    },
    refresh: { mode: 'poll' as const, interval_ms: 60000, valid_ms: 90000, cooldown_ms: 10, retry_ms: 5000, retain_ms: 180000, model_ms: 0 },
  }

  const base = { site: '一号厂房', zone: '东区', meter_id: 'M-101' }
  assert.equal(mergeParams(base, { site: '二号厂房' }, meterSpec.input).meter_id, undefined)
  assert.equal(mergeParams(base, { zone: '西区' }, meterSpec.input).meter_id, undefined)
  assert.equal(mergeParams(base, {}, meterSpec.input).meter_id, 'M-101')
  assert.equal(mergeParams(base, { site: '二号厂房', meter_id: 'M-202' }, meterSpec.input).meter_id, 'M-202')

  const loads: Record<string, unknown>[] = []
  const store = new Store(':memory:')
  const decisions: any[] = []
  const model = {
    name: 'offline',
    enabled: () => true,
    resultReplies: true,
    async complete(m: { content: string | null }[]) {
      const ctx = JSON.parse(m[1].content!)
      if (ctx.review || ctx.candidate) return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
      if (ctx.result) return { role: 'assistant' as const, content: JSON.stringify({ effect: ctx.result.effect, status: ctx.result.status, message: 'ok' }) }
      return { role: 'assistant' as const, content: JSON.stringify(decisions.shift()) }
    },
  }
  const api = createApi(store, {
    model,
    focusTargets: { web: true, rapp: true, data: true },
    register(d) {
      d.register(
        {
          id: 'factory_meter',
          origin: 'api',
          spec: meterSpec,
          async load(args) {
            loads.push(args)
            if (!args.meter_id && args.site === '综合楼') {
              throw new LookupDetailError(
                'ambiguous_meter',
                '综合楼有多台电表，请选择。',
                ['综合楼 · 1层主表', '综合楼 · 2层副表'],
                [
                  { label: '综合楼 · 1层主表', patch: { meter_id: 'M-1F' } },
                  { label: '综合楼 · 2层副表', patch: { meter_id: 'M-2F' } },
                ],
              )
            }
            const mid = String(args.meter_id ?? (args.site === '二号厂房' ? 'M-202' : 'M-101'))
            const kw = mid === 'M-2F' ? 42.5 : mid === 'M-202' ? 88.0 : 15.2
            return {
              fetched_ms: Date.now(),
              resolved_params: { ...args, meter_id: mid },
              values: { kw: { value: kw, time_ms: Date.now() } },
            }
          },
        },
        { lookup: true, bind: true, refresh: true },
      )
    },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })

  decisions.push({ kind: 'lookup', source: 'factory_meter', params: { site: '综合楼' } })
  const r1 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '查综合楼功率', intent: 'auto' } })).json()
  assert.equal(r1.kind, 'clarify')
  decisions.push({ kind: 'lookup', source: 'factory_meter', query_ref: r1.id, choice_ref: 'C2' })
  const r2 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '选2层副表', intent: 'auto' } })).json()
  assert.equal(r2.kind, 'answer')
  assert.equal(loads.at(-1)?.meter_id, 'M-2F')

  decisions.push({ kind: 'lookup', source: 'factory_meter', query_ref: r2.id, params: { site: '二号厂房' } })
  const r3 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '换成二号厂房', intent: 'auto' } })).json()
  assert.equal(r3.kind, 'answer')
  assert.equal(loads.at(-1)?.meter_id, undefined)
})

test('generic non-map adapter reuses optional prepare() for resumable direct create and modify disambiguation', async (t) => {
  const meterSpec = {
    name: '车间电表',
    description: '非地图离线来源，验证统一绑定准备步骤对创建和修改的复用',
    input: {
      site: { type: 'string' as const, maxLength: 40 },
      meter_id: { type: 'string' as const, maxLength: 40, optional: true, derivedFrom: ['site'] as const },
    },
    fields: {
      kw: { label: '功率', unit: 'kW', precision: 1, type: 'number' as const, kind: 'observation' as const, min: 0, max: 10000 },
    },
    refresh: { mode: 'poll' as const, interval_ms: 60000, valid_ms: 90000, cooldown_ms: 10, retry_ms: 5000, retain_ms: 180000, model_ms: 0 },
  }
  const loads: Record<string, unknown>[] = []
  let prepares = 0
  let savedId = ''
  const store = new Store(':memory:')
  const decisions: any[] = []
  const model = {
    name: 'offline',
    enabled: () => true,
    resultReplies: true,
    async complete(m: { content: string | null }[], tools?: boolean | 'web_search') {
      if (tools && m.length === 2 && savedId) {
        return {
          role: 'assistant' as const,
          content: null,
          tool_calls: [{ id: 'r1', type: 'function' as const, function: { name: 'read_app', arguments: JSON.stringify({ app_id: savedId }) } }],
        }
      }
      const ctx = JSON.parse(m[1].content!)
      if (ctx.review || ctx.candidate) return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
      if (ctx.result) return { role: 'assistant' as const, content: JSON.stringify({ effect: ctx.result.effect, status: ctx.result.status, message: 'ok' }) }
      if (ctx.data_request) {
        const dr = ctx.data_request
        return {
          role: 'assistant' as const,
          content: JSON.stringify({
            kind: ctx.new_id ? 'create' : 'modify',
            message: 'ok',
            config: {
              schema_version: '1.0',
              app_id: ctx.new_id ?? ctx.selected,
              name: '电表功率',
              layout: { preset: 'single_focus' },
              data: { source: dr.source, params: dr.params },
              params: {},
              state: {},
              timers: {},
              components: { kw: { type: 'Data', slot: 'content', field: 'kw' } },
              actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
              events: {},
              input_bindings: { primary: 'refresh' },
            },
          }),
        }
      }
      return { role: 'assistant' as const, content: JSON.stringify(decisions.shift()) }
    },
  }
  const api = createApi(store, {
    model,
    focusTargets: { web: true, rapp: true, data: true },
    register(d) {
      d.register(
        {
          id: 'lab_meter',
          origin: 'api',
          spec: meterSpec,
          async prepare(args) {
            prepares++
            if (args.meter_id) return { status: 'resolved', params: args }
            if (args.site === '综合楼' || args.site === '实验楼') {
              const prefix = args.site === '综合楼' ? 'Z' : 'E'
              return {
                status: 'ambiguous',
                code: 'ambiguous_meter',
                slot: 'meter_id',
                message: `${args.site}有多台电表，请选择。`,
                candidates: [`${args.site} · 主表`, `${args.site} · 副表`],
                choices: [
                  { label: `${args.site} · 主表`, patch: { meter_id: `${prefix}-1` }, slot: 'meter_id' },
                  { label: `${args.site} · 副表`, patch: { meter_id: `${prefix}-2` }, slot: 'meter_id' },
                ],
              }
            }
            return { status: 'resolved', params: { ...args, meter_id: 'SINGLE-1' } }
          },
          async load(args) {
            loads.push(args)
            return {
              fetched_ms: Date.now(),
              resolved_params: args,
              values: { kw: { value: args.meter_id === 'E-1' ? 61.2 : 33.4, time_ms: Date.now() } },
            }
          },
        },
        { lookup: true, bind: true, refresh: true },
      )
    },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })

  // 1. Direct create on ambiguous non-map source -> clarifies with zero saves and zero load() calls.
  decisions.push({ kind: 'build', operation: 'create', scope: 'save', destination: 'web', source: 'lab_meter', params: { site: '综合楼' }, fields: ['kw'] })
  const c1 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '建个综合楼电表组件', intent: 'auto' } })).json()
  assert.equal(c1.kind, 'clarify')
  assert.equal(store.list().length, 0)
  assert.equal(loads.length, 0)

  // Pick C2 via resume_builder -> creates v1 with meter_id='Z-2' pinned!
  decisions.push({ kind: 'resume_builder', relation: 'supply', query_ref: c1.id, choice_ref: 'C2' })
  const c2 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '选副表', intent: 'auto' } })).json()
  assert.equal(c2.kind, 'created')
  savedId = c2.version.app_id
  assert.equal((store.read(savedId).config.data as any).params.meter_id, 'Z-2')

  // 2. Direct modify to another ambiguous site -> clarifies, keeps v1 untouched!
  decisions.push({ kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web', params: { site: '实验楼' } })
  const m1 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '改成实验楼电表', app_id: savedId, intent: 'auto' } })).json()
  assert.equal(m1.kind, 'clarify')
  assert.equal(store.read(savedId).revision, 1)

  // Pick C1 -> produces confirm proposal (still v1 until confirmed!), then confirm -> v2 with meter_id='E-1'.
  decisions.push({ kind: 'resume_builder', relation: 'supply', query_ref: m1.id, choice_ref: 'C1' })
  const m2 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '选主表', app_id: savedId, intent: 'auto' } })).json()
  assert.equal(m2.kind, 'confirm')
  assert.equal(store.read(savedId).revision, 1)
  const conf = (await api.inject({ method: 'POST', url: '/api/confirm', payload: { proposal_id: m2.proposal.id, accept: true } })).json()
  assert.equal(conf.kind, 'modified')
  assert.equal(store.read(savedId).revision, 2)
  assert.equal((store.read(savedId).config.data as any).params.meter_id, 'E-1')
  assert(prepares >= 4)

  // 3. Generic non-map verification of structured selection, stale-click rejection, and aside continuity on modify!
  decisions.push({ kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web', params: { site: '综合楼' } })
  const mAside1 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '改回综合楼电表', app_id: savedId, intent: 'auto' } })).json()
  assert.equal(mAside1.kind, 'clarify')
  assert.equal(mAside1.option_items?.length, 3)

  // Stale selection from earlier m1 MUST be rejected without mutating v2 or invoking model.
  const staleNonMap = (
    await api.inject({
      method: 'POST',
      url: '/api/chat',
      payload: {
        text: mAside1.option_items[0].label,
        app_id: savedId,
        intent: 'auto',
        selection: { query_ref: m1.id, choice_ref: 'C1', turn_id: m1.id },
      },
    })
  ).json()
  assert.equal(staleNonMap.kind, 'clarify')
  assert.equal(store.read(savedId).revision, 2)

  // Casual aside preserves lab_meter modify candidates (permission='none', continuable=true) -> picking C1 directly creates confirm proposal!
  decisions.push({ kind: 'answer', relation: 'aside', follow_up: 'discussion', message: '电表功率单位是千瓦。' })
  const asideTurn = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '顺便问下功率单位是什么', app_id: savedId, intent: 'auto' } })).json()
  assert.equal(asideTurn.kind, 'answer')

  const validNonMap = (
    await api.inject({
      method: 'POST',
      url: '/api/chat',
      payload: {
        text: mAside1.option_items[0].label,
        app_id: savedId,
        intent: 'auto',
        selection: { query_ref: mAside1.id, choice_ref: 'C1', turn_id: mAside1.id },
      },
    })
  ).json()
  assert.equal(validNonMap.kind, 'confirm')
  assert.equal(store.read(savedId).revision, 2)
  const conf3 = (await api.inject({ method: 'POST', url: '/api/confirm', payload: { proposal_id: validNonMap.proposal.id, accept: true } })).json()
  assert.equal(conf3.kind, 'modified')
  assert.equal(store.read(savedId).revision, 3)
  assert.equal((store.read(savedId).config.data as any).params.meter_id, 'Z-1')
})


test('non-map lab_meter & Demo Lab state invariants: cross-tab approval, aside+stale-click invariance and lookup re-display recovery', async (t) => {
  const toSel = (opt: any) => {
    const { label: _l, ...sel } = opt
    return sel
  }
  const meterSpec: DataSpec = {
    name: '实验电表V6',
    description: '非地图离线来源，验证结构化动作与状态不变量',
    input: {
      room: { type: 'string', maxLength: 32 },
      meter_id: { type: 'string', optional: true, maxLength: 32, derivedFrom: ['room'] },
    },
    fields: {
      power: { label: '功率', type: 'number', unit: 'kW', precision: 1, kind: 'observation', min: 0, max: 10000 },
    },
    refresh: { mode: 'poll', interval_ms: 60000, cooldown_ms: 1000, retry_ms: 5000, model_ms: 0, valid_ms: 60000, retain_ms: 300000 },
  }
  const adapter: DataAdapter = {
    id: 'lab_meter_v6',
    origin: 'api',
    spec: meterSpec,
    async prepare(params) {
      if (params.meter_id) return { status: 'resolved', params }
      const room = String(params.room ?? '')
      return {
        status: 'ambiguous',
        code: 'ambiguous_meter',
        message: `房间「${room}」有多块电表`,
        slot: 'meter_id',
        candidates: ['1号电表', '2号电表'],
        choices: [
          { label: '1号电表', patch: { meter_id: room + '-1' }, slot: 'meter_id' },
          { label: '2号电表', patch: { meter_id: room + '-2' }, slot: 'meter_id' },
        ],
      }
    },
    async load(params) {
      if (!params.meter_id) {
        const room = String(params.room ?? '')
        throw new LookupDetailError(
          'ambiguous_meter',
          `房间「${room}」有多块电表`,
          ['1号电表', '2号电表'],
          [
            { label: '1号电表', patch: { meter_id: room + '-1' }, slot: 'meter_id' },
            { label: '2号电表', patch: { meter_id: room + '-2' }, slot: 'meter_id' },
          ],
          undefined,
          'meter_id',
        )
      }
      return { fetched_ms: Date.now(), values: { power: { value: String(params.meter_id).endsWith('-2') ? 9.5 : 4.2, time_ms: Date.now() } }, resolved_params: params }
    },
  }

  const decisions: any[] = []
  const stages: string[] = []
  const store = new Store(':memory:')
  const personal = {
    name: 'v6-nonmap-personal',
    enabled: () => true,
    async complete(messages: any[]) {
      const parsed = JSON.parse(messages.at(-1).content)
      if (parsed.review === 'comparison') { stages.push('verify'); return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) } }
      if (parsed.result) { stages.push('reply'); return { role: 'assistant' as const, content: JSON.stringify({ status: parsed.result.status, effect: parsed.result.effect, message: parsed.result.detail ?? 'ok' }) } }
      stages.push('decision:' + (parsed.draft?.permission ?? 'none'))
      const next = decisions.shift()
      assert(next, 'unexpected personal call')
      return { role: 'assistant' as const, content: JSON.stringify(typeof next === 'function' ? next(parsed) : next) }
    },
  }
  const builder = {
    name: 'v6-nonmap-builder',
    enabled: () => true,
    async complete(messages: any[]) {
      stages.push('builder')
      const parsed = JSON.parse(messages.at(-1).content)
      const dr = parsed.data_request
      return {
        role: 'assistant' as const,
        content: JSON.stringify({
          kind: 'create',
          message: 'ok',
          config: {
            schema_version: '1.0',
            app_id: parsed.new_id ?? 'app_meter_v6',
            name: '房间电表',
            layout: { preset: 'single_focus' },
            data: { source: dr.source, params: dr.params },
            params: {},
            state: {},
            timers: {},
            components: { content: { type: 'Data', slot: 'content', field: 'power' } },
            actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
            events: {},
            input_bindings: { primary: 'refresh' },
          },
        }),
      }
    },
  }
  const api = createApi(store, {
    personalModel: personal,
    builderModel: builder,
    focusTargets: { web: true, rapp: true, data: true },
    register: (dir) => dir.register(adapter, { lookup: true, bind: true, refresh: true }),
  })
  t.after(async () => { await api.close(); store.db.close() })
  const post = async (payload: any, sim = false) =>
    (await api.inject({ method: 'POST', url: sim ? '/api/sim/chat' : '/api/chat', payload })).json()

  // 1. Lookup re-display recovery on non-map source
  decisions.push({ kind: 'lookup', source: 'lab_meter_v6', params: { room: 'A' }, fields: ['power'] })
  const lA = await post({ text: '查A房功率', intent: 'auto' })
  assert(lA.option_items, JSON.stringify(lA))
  decisions.push({ kind: 'lookup', source: 'lab_meter_v6', params: { room: 'B' }, fields: ['power'] })
  const lB = await post({ text: '查B房功率', intent: 'auto' })
  const stagesBefore = stages.length
  const rejL = await post({ text: lA.option_items[1].label, intent: 'auto', selection: toSel(lA.option_items[1]) })
  assert.equal(rejL.kind, 'clarify')
  assert.equal(stages.length, stagesBefore)
  const ansB = await post({ text: rejL.option_items[1].label, intent: 'auto', selection: toSel(rejL.option_items[1]) })
  assert.equal(ansB.kind, 'answer')

  // 2. Aside + stale click does NOT escalate permission on non-map create; cross-space Demo Lab cannot use library approval!
  decisions.push({ kind: 'build', operation: 'create', scope: 'save', destination: 'web', source: 'lab_meter_v6', params: { room: 'C' }, fields: ['power'] })
  await post({ text: '建C房功率组件', intent: 'auto' })
  decisions.push({ kind: 'answer', link: { mode: 'aside', ref: 'H1' }, message: '单位是千瓦' })
  await post({ text: '顺便问下功率单位', intent: 'auto' })
  const rejStale = await post({ text: lA.option_items[0].label, intent: 'auto', selection: toSel(lA.option_items[0]) })
  assert.equal(rejStale.kind, 'clarify')
  decisions.push((ctx: any) => {
    assert.equal(ctx.draft.permission, 'none')
    return { kind: 'resume_builder', relation: 'resume', query_ref: ctx.draft.ref, choice_ref: 'C2', revision: ctx.draft.revision, destination: 'web', scope: 'save' }
  })
  const approval = await post({ text: '刚才那个选第二个', intent: 'auto' })
  assert.equal(approval.kind, 'clarify')
  const appOpt = approval.option_items.find((o: any) => o.action === 'approve')
  assert(appOpt?.action_id)

  // Trying to execute library approval inside Demo Lab (/api/sim/chat) MUST be rejected!
  const simRej = await post({ text: appOpt.label, intent: 'auto', selection: toSel(appOpt) }, true)
  assert.equal(simRej.kind, 'clarify')
  assert.equal(store.list().length, 0)

  // Executing in library succeeds once!
  const done = await post({ text: appOpt.label, intent: 'auto', selection: toSel(appOpt) })
  assert.equal(done.kind, 'created')
  assert.equal((store.read(done.version.app_id).config.data as any).params.meter_id, 'C-2')
})


test('non-map lab_meter context binding: blank-home null, stale-page typed pick/cancel, stale-page chat preserves grant, mismatched action_id and tool start', async (t) => {
  const toSel = (opt: any) => { const { label: _l, ...sel } = opt; return sel }
  const meterSpec: DataSpec = {
    name: '实验电表CTX',
    description: '非地图上下文锚点回归',
    input: {
      room: { type: 'string', maxLength: 32 },
      meter_id: { type: 'string', optional: true, maxLength: 32, derivedFrom: ['room'] },
    },
    fields: { power: { label: '功率', type: 'number', unit: 'kW', precision: 1, kind: 'observation', min: 0, max: 10000 } },
    refresh: { mode: 'poll', interval_ms: 60000, cooldown_ms: 1000, retry_ms: 5000, model_ms: 0, valid_ms: 60000, retain_ms: 300000 },
  }
  const adapter: DataAdapter = {
    id: 'lab_meter_ctx',
    origin: 'api',
    spec: meterSpec,
    async prepare(params) {
      if (params.meter_id) return { status: 'resolved', params }
      const room = String(params.room ?? '')
      return {
        status: 'ambiguous',
        code: 'ambiguous_meter',
        message: `房间「${room}」有多块电表`,
        slot: 'meter_id',
        candidates: ['1号电表', '2号电表'],
        choices: [
          { label: '1号电表', patch: { meter_id: room + '-1' }, slot: 'meter_id' },
          { label: '2号电表', patch: { meter_id: room + '-2' }, slot: 'meter_id' },
        ],
      }
    },
    async load(params) {
      return { fetched_ms: Date.now(), values: { power: { value: 7.5, time_ms: Date.now() } }, resolved_params: params }
    },
  }
  const decisions: any[] = []
  const store = new Store(':memory:')
  const personal = {
    name: 'ctx-nonmap-personal',
    enabled: () => true,
    async complete(messages: any[]) {
      const parsed = JSON.parse(messages.at(-1).content)
      if (parsed.review === 'comparison') return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
      if (parsed.result) return { role: 'assistant' as const, content: JSON.stringify({ status: parsed.result.status, effect: parsed.result.effect, message: parsed.result.detail ?? 'ok' }) }
      const next = decisions.shift()
      assert(next, 'unexpected personal call')
      return { role: 'assistant' as const, content: JSON.stringify(typeof next === 'function' ? next(parsed) : next) }
    },
  }
  const builder = {
    name: 'ctx-nonmap-builder',
    enabled: () => true,
    async complete(messages: any[]) {
      const parsed = JSON.parse(messages.at(-1).content)
      const dr = parsed.data_request
      return {
        role: 'assistant' as const,
        content: JSON.stringify({
          kind: 'create',
          message: 'ok',
          config: {
            schema_version: '1.0',
            app_id: parsed.new_id ?? 'app_meter_ctx',
            name: '电表' + String(dr.params.room),
            layout: { preset: 'single_focus' },
            data: { source: dr.source, params: dr.params },
            params: {},
            state: {},
            timers: {},
            components: { content: { type: 'Data', slot: 'content', field: 'power' } },
            actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
            events: {},
            input_bindings: { primary: 'refresh' },
          },
        }),
      }
    },
  }
  const api = createApi(store, {
    personalModel: personal,
    builderModel: builder,
    focusTargets: { web: true, rapp: true, data: true },
    register: (dir) => dir.register(adapter, { lookup: true, bind: true, refresh: true }),
  })
  t.after(async () => { await api.close(); store.db.close() })
  const post = async (payload: any) => (await api.inject({ method: 'POST', url: '/api/chat', payload })).json()

  decisions.push({ kind: 'build', operation: 'create', scope: 'save', destination: 'web', source: 'lab_meter_ctx', params: { room: 'A' }, fields: ['power'] })
  const tA = await post({ text: '建A房电表组件', intent: 'auto', seen_turn_id: null })
  decisions.push({ kind: 'build', operation: 'create', scope: 'save', destination: 'web', source: 'lab_meter_ctx', params: { room: 'B' }, fields: ['power'] })
  const tB = await post({ text: '建B房电表组件', intent: 'auto', seen_turn_id: tA.id })

  // Stale-page typed pick & blank-home pick rejected; stale-page chat keeps B's grant active
  decisions.push((ctx: any) => ({ kind: 'resume_builder', relation: 'supply', query_ref: ctx.draft.ref, choice_ref: 'C2', revision: ctx.draft.revision, destination: 'web', scope: 'save' }))
  const rejA = await post({ text: '选第二个', intent: 'auto', seen_turn_id: tA.id })
  assert.equal(rejA.kind, 'clarify')
  assert(rejA.trace.events.some((e: any) => e.detail === 'stale_context'))
  assert.equal(store.list().length, 0)

  decisions.push({ kind: 'answer', message: '单位是千瓦' })
  const staleChat = await post({ text: '功率单位是什么', intent: 'auto', seen_turn_id: tA.id })
  assert.equal(staleChat.kind, 'answer')
  assert.equal((store.meta('pending_build') as any)?.grantStatus, 'active')

  // Mismatched action_id rejected
  const rejMismatch = await post({ text: tB.option_items[1].label, intent: 'auto', selection: { ...toSel(tB.option_items[1]), action_id: tA.option_items[1].action_id } })
  assert.equal(rejMismatch.kind, 'clarify')
  assert(rejMismatch.trace.events.some((e: any) => e.detail === 'stale_selection'))

  // Valid B pick succeeds!
  decisions.push((ctx: any) => ({ kind: 'resume_builder', relation: 'supply', query_ref: ctx.draft.ref, choice_ref: 'C2', revision: ctx.draft.revision, destination: 'web', scope: 'save' }))
  const okB = await post({ text: '选第二个', intent: 'auto', seen_turn_id: tB.id })
  assert.equal(okB.kind, 'created')
  assert.equal((store.read(okB.version.app_id).config.data as any).params.meter_id, 'B-2')
})
