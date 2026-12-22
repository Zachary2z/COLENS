import { fixtureDecision } from './handoff.ts'
import { handoff } from './handoff.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareVersion, createRuntime, projectData, receiveVersion } from '@lensforge/core'
import { Store, trace } from '../src/store.ts'
import { createApi } from '../src/http.ts'
import { deploymentTargets } from '../src/capabilities.ts'
import { dataClient, parseWeather, endpoint } from '../src/publicData.ts'
import { Library } from '../../rayneo-rapp/product/store.ts'
import { appButtons, focusRows, present } from '../../rayneo-rapp/product/presentation.ts'
const query = { source: 'open-meteo', city: '深圳' }
const config = {
  schema_version: '1.0',
  app_id: 'outlook',
  name: '室外读数',
  data: query,
  layout: { preset: 'single_focus' },
  components: { main: { type: 'Data', slot: 'content', field: 'temperature_2m' } },
  state: {},
  actions: { reload: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
  input_bindings: { primary: 'reload' },
}
const pair = {
  ...config,
  layout: { preset: 'dual_metric' },
  components: {
    a: { type: 'Data', slot: 'left', field: 'wind_speed_10m' },
    b: { type: 'Data', slot: 'right', field: 'precipitation_probability' },
  },
}
const version = (c = config) => ({ app_id: c.app_id, revision: 1, config: c })
const at = Date.parse('2026-12-17T14:25+08:00')
// Fixed public response fixture, not a live network call.
const raw = {
  latitude: 22.530754,
  longitude: 114.08714,
  generationtime_ms: 0.17070770263671875,
  utc_offset_seconds: 28800,
  timezone: 'Asia/Shanghai',
  timezone_abbreviation: 'GMT+8',
  elevation: 13.0,
  current_units: {
    time: 'iso8601',
    interval: 'seconds',
    temperature_2m: '°C',
    wind_speed_10m: 'km/h',
    apparent_temperature: '°C',
    relative_humidity_2m: '%',
    weather_code: 'wmo code',
    uv_index: '',
  },
  current: {
    time: '2026-12-17T14:15',
    interval: 900,
    temperature_2m: 20.0,
    wind_speed_10m: 10.7,
    apparent_temperature: 19.7,
    relative_humidity_2m: 68,
    weather_code: 3,
    uv_index: 1.5,
  },
  hourly_units: { time: 'iso8601', precipitation_probability: '%' },
  hourly: {
    time: ['2026-12-17T14:00', '2026-12-17T15:00', '2026-12-17T16:00', '2026-12-17T17:00'],
    precipitation_probability: [0, 0, 0, 0],
  },
}
const snapshot = parseWeather(query, JSON.stringify(raw), at)
const result = { status: 'fresh', snapshot }
test('closed sources, references, inputs and capability gate', () => {
  assert.ok(prepareVersion(version()).ok)
  for (const data of [
    { ...query, city: '定位' },
    { ...query, url: 'https://example.org' },
    { ...query, source: 'custom' },
    undefined,
  ])
    assert.equal(prepareVersion(version({ ...config, data })).ok, false)
  for (const field of ['wind', '__proto__', 'precipitation_probability'])
    assert.equal(
      prepareVersion(
        version({ ...pair, components: { ...pair.components, a: { ...pair.components.a, field } } }),
      ).ok,
      false,
    )
  for (const extra of [
    { actions: {} },
    { params: { seconds: 15 } },
    { actions: { reload: { steps: [{ op: 'timer.toggle', timer_id: 'a' }] } } },
    { input_bindings: { primary: 'reload', next: 'reload' } },
    { layout: { preset: 'dual_metric' } },
  ])
    assert.equal(prepareVersion(version({ ...config, ...extra })).ok, false)
  assert.equal(prepareVersion(version(), ['display', 'input', 'state']).ok, false)
  assert.throws(() => endpoint({ ...query, city: '__proto__' }))
})
test('pure projection, no progress or persistence, mixed time semantics and stale labels', async () => {
  const v = prepareVersion(version()).value,
    rt = createRuntime(v, () => at)
  const before = rt.snapshot(),
    f = rt.dispatch('primary')
  assert.equal(f.refresh, true)
  assert.deepEqual(rt.snapshot(), before)
  assert.equal(f.view.slots.content.display, '—')
  const hud = projectData(f.view, v.config, result, at)
  assert.deepEqual(focusRows(hud.slots.content), ['气温', '20.0°C', '模型 14:15'])
  assert.equal(projectData(f.view, v.config, result, at + 900000).data.status, 'stale')
  const v2 = prepareVersion({ ...version(pair), revision: 2 }).value
  const lib = new Library(async () => {})
  await lib.install({ delivery_id: 'x', version: v2 }, at)
  assert.ok(appButtons(lib.current, lib.frame, false, at).some((x) => x?.label === '刷新'))
  await lib.dispatch('primary', at)
  assert.ok(lib.frame.refresh)
  const both = projectData(lib.frame.view, v2.config, result, at)
  assert.deepEqual(present(both.slots.left), ['风速', '10.7km/h', '模型 14:15'])
  assert.deepEqual(present(both.slots.right), ['降水概率', '0%', '预报 14:00–15:00'])
  assert.equal(
    projectData(both, { ...pair, data: { ...query, city: '广州' } }, result, at).slots.left.display,
    '—',
  )
  assert.equal(projectData(both, pair, { ...result, status: 'stale' }, at).data.status, 'stale')
  await lib.dispatch('back', at)
  assert.equal(lib.current, undefined)
})
test('wire validation and unknowns', () => {
  assert.equal(Object.keys(snapshot.values).length, 7)
  assert.equal(snapshot.values.weather_code.value, '阴')
  for (const mutate of [
    (d) => (d.current_units.temperature_2m = '°F'),
    (d) => (d.current.wind_speed_10m = -1),
    (d) => (d.latitude = 12),
    (d) => d.hourly.time.reverse(),
    (d) => (d.hourly.precipitation_probability[1] = 105),
    (d) => (d.current.time = '2020-02-02T12:15'),
  ]) {
    const d = structuredClone(raw)
    mutate(d)
    assert.throws(() => parseWeather(query, JSON.stringify(d), at))
  }
  const d = structuredClone(raw)
  d.current.temperature_2m = null
  const s = parseWeather(query, JSON.stringify(d), at)
  const view = createRuntime(prepareVersion(version()).value, () => at).dispatch().view
  assert.equal(projectData(view, config, { status: 'fresh', snapshot: s }, at).slots.content.display, '—')
})
test('offline transport double, dedup, manual refresh, failure, isolation, retry', async () => {
  let now = at,
    calls = 0
  const read = dataClient(
    async (url, opt) => {
      assert.match(url, /^https:\/\/api\.open-meteo\.com:443\/v1\/forecast\?/)
      assert.equal(opt.redirect, 'error')
      calls++
      if (calls === 2) throw Error('network')
      if (calls === 3) return new Response(' '.repeat(16385))
      return Response.json(raw)
    },
    () => now,
  )
  const a = await Promise.all([read(query), read(query, true)])
  assert.deepEqual(a, [result, result])
  assert.equal(calls, 1)
  now += 6100
  await read(query)
  assert.equal(calls, 1)
  assert.deepEqual(await read(query, true), { ...result, status: 'stale' })
  assert.deepEqual(await read({ ...query, city: '上海' }), { status: 'unavailable' })
  now += 6100
  assert.equal((await read(query, true)).snapshot.fetched_ms, now)
})
const focusTargets = deploymentTargets('b1', 'studio-b1-data-v1')
function setup(t, model, targets = focusTargets, personalModel = handoff('selected')) {
  const store = new Store(':memory:'),
    api = createApi(store, { focusTargets: targets, model, personalModel })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  async function post(path, payload) {
    const r = await api.inject({ method: 'POST', url: '/api/' + path, payload })
    return { status: r.statusCode, ...r.json() }
  }
  return { store, post }
}
test('server rejects arbitrary requests and old targets before transport', async (t) => {
  const { post } = setup(t)
  for (const path of ['data', 'sim/data'])
    assert.equal((await post(path, { query, headers: {} })).status, 400)
  assert.equal((await setup(t, undefined, { web: true, rapp: true }).post('data', { query })).status, 403)
})
test('offline Builder double through auto, review, save, runtime and immutable v1', async (t) => {
  const replies = [],
    calls = []
  const { store, post } = setup(
    t,
    {
      name: 'offline',
      enabled: () => true,
      async complete(messages) {
        const checked = fixtureDecision(messages, false)
        if (checked) return checked
        calls.push(structuredClone(messages))
        const item = replies.shift()
        assert.ok(item)
        if (item.kind) return { role: 'assistant', content: JSON.stringify(item) }
        return {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              type: 'function',
              id: 'call' + calls.length,
              function: { name: item[0], arguments: JSON.stringify(item[1]) },
            },
          ],
        }
      },
    },
    focusTargets,
    handoff(
      'selected',
      'unspecified',
      [
        { part: 'subject', op: 'set', value: '北京' },
        { part: 'field', op: 'set', value: '风速' },
        { part: 'field', op: 'set', value: '降水概率' },
      ],
      { create: { source: 'open-meteo', subject: '深圳' } },
    ),
  )
  replies.push(['validate_and_simulate_app', { schema: config }])
  const r = await post('chat', { text: '帮我创建一个只显示深圳当前气温的应用', intent: 'auto' })
  assert.equal(r.kind, 'created', JSON.stringify(r))
  assert.match(calls[0][0].content, /temperature_2m/)
  const { app_id } = r.version
  replies.push(['read_app', { app_id }], {
    kind: 'modify',
    message: '切换城市和字段',
    config: { ...pair, app_id, data: { ...query, city: '北京' } },
  })
  const change = await post('chat', { text: '改成看北京风速和本小时降水概率', intent: 'modify', app_id })
  assert.equal(change.kind, 'confirm', JSON.stringify(change))
  assert.deepEqual(store.read(app_id), r.version)
  const saved = await post('confirm', { proposal_id: change.proposal.id, accept: true })
  assert.equal(saved.kind, 'modified', JSON.stringify(saved))
  const updated = store.read(app_id)
  assert.equal(updated.config.data.city, '北京')
  assert.equal(store.entries(app_id).length, 2)
  const next = receiveVersion(app_id, updated, createRuntime(r.version, () => at).snapshot())
  assert.ok(next.ok)
  assert.deepEqual(next.value.state.values, {})
  assert.equal(calls.length, 3)
  assert.equal(change.trace.events.filter((e) => e.role === 'personal').length, 2)
})
test('wrong registered city is rejected by Builder before save; no external call', async (t) => {
  let calls = 0
  const { post, store } = setup(t, {
    name: 'offline',
    enabled: () => true,
    async complete(messages) {
      const checked = fixtureDecision(messages, false)
      if (checked) return checked
      calls++
      return { role: 'assistant', content: JSON.stringify({ kind: 'create', message: '气温', config }) }
    },
  })
  const r = await post('chat', { intent: 'create', text: '建立北京气温应用' })
  assert.notEqual(r.kind, 'created')
  assert.equal(store.list().length, 0)
  assert.match(JSON.stringify(r.trace), /city_source/)
  assert.ok(calls <= 3)
})
test('cached data expires at the forecast boundary, no yesterday values', () => {
  const v = prepareVersion(version(pair)).value
  const view = createRuntime(v, () => at).dispatch().view
  assert.equal(projectData(view, pair, result, at + 86400000).data.status, 'unavailable')
  const near = snapshot.values.precipitation_probability.end_ms
  const recent = { status: 'fresh', snapshot: { ...snapshot, fetched_ms: near - 1000 } }
  const one = {
    ...config,
    components: { main: { ...config.components.main, field: 'precipitation_probability' } },
  }
  assert.equal(projectData(view, one, recent, near - 1).data.status, 'fresh')
  assert.equal(projectData(view, one, recent, near).data.status, 'stale')
})

import { dataIssue as compare } from '../src/dataGuard.ts'
import { editWork, verifyFields } from '../src/revisions.ts'
// Explicit semantic selections from the offline Personal fixture.
const windKey = 'wind_speed_10m',
  rainKey = 'precipitation_probability',
  humid = 'relative_humidity_2m',
  temp = 'temperature_2m'
function dataIssue([text, fields], c, old?) {
  assert(text)
  return compare(fields, c, old)
}

test('data changes validate exact selections, add/remove and query-only scope', () => {
  const other = { ...pair, data: { ...query, city: '上海' } }
  const wind = { ...config, components: { main: { ...config.components.main, field: 'wind_speed_10m' } } }
  assert.ok(dataIssue(['看风速', [windKey]], pair))
  assert.ok(dataIssue(['只要体感温度', ['apparent_temperature']], config))
  assert.ok(dataIssue(['只要气温', [temp]], wind))
  assert.equal(dataIssue(['风速和降水概率', [windKey, rainKey]], pair), undefined)
  assert.ok(dataIssue(['左侧降雨概率右侧风速', [rainKey, windKey]], pair))
  assert.equal(dataIssue(['左侧风速右侧降雨概率', [windKey, rainKey]], pair), undefined)
  assert(editWork(wind, '再添加降雨概率', [{ part: 'field', op: 'add', value: '降雨概率' }]))
  assert.ok(dataIssue(['再添加降雨概率', [windKey, rainKey]], wind, wind))
  assert.equal(dataIssue(['再添加降雨概率', [windKey, rainKey]], pair, wind), undefined)
  assert.ok(dataIssue(['移除降水概率', [windKey]], pair, pair))
  assert.equal(dataIssue(['移除降水概率', [windKey]], wind, pair), undefined)
  assert.ok(
    dataIssue(
      ['换到上海', undefined],
      {
        ...other,
        components: { a: { ...pair.components.a, slot: 'right' }, b: { ...pair.components.b, slot: 'left' } },
      },
      pair,
    ),
  )
  assert.equal(dataIssue(['换到上海', undefined], other, pair), undefined)
  assert.ok(dataIssue(['换到上海', undefined], { ...wind, data: other.data }, pair))
})
test('auto applies no invented city and no extra field through Builder', async (t) => {
  for (const [text, c, code] of [
    ['创建一个只看深圳风速的应用', pair, 'field_scope'],
    ['创建一个天气应用', config, 'city_source'],
  ]) {
    const { post, store } = setup(
      t,
      {
        name: 'offline',
        enabled: () => true,
        async complete(messages) {
          const checked = fixtureDecision(messages, false)
          if (checked) return checked
          return {
            role: 'assistant',
            content: JSON.stringify({ kind: 'create', message: '查看读数', config: c }),
          }
        },
      },
      undefined,
      handoff('create', 'unspecified', undefined, {
        audit: { source: 'open-meteo' },
        build: {
          source: 'open-meteo',
          ...(code === 'field_scope'
            ? { subject: '深圳', fields: [{ id: 'wind_speed_10m', quote: '风速' }] }
            : {}),
        },
      }),
    )
    const r = await post('chat', { intent: 'create', text })
    assert.equal(store.list().length, 0)
    if (code === 'city_source') assert.equal(r.kind, 'clarify')
    else assert.match(JSON.stringify(r.trace), /field_scope/)
  }
})

// Title choice belongs to Builder. Technical validation must not rewrite it.
test('update a literal city + field name only, with original unchanged', async (t) => {
  for (const [text, name, nextName] of [
    ['改到北京', '深圳风速', '北京风速'],
    ['改到北京，名称不动', '深圳风速', '深圳风速'],
    ['换到北京', '深圳风速日记', '深圳风速日记'],
  ]) {
    const original = { ...pair, name }
    const target = { ...original, name: nextName, data: { ...query, city: '北京' } }
    const calls = {}
    const outputs = [
      {
        tool_calls: [
          {
            id: 'read',
            type: 'function',
            function: { name: 'read_app', arguments: JSON.stringify({ app_id: original.app_id }) },
          },
        ],
      },
      { content: JSON.stringify({ kind: 'modify', message: '已调整', config: target }) },
    ]
    const { post, store } = setup(
      t,
      {
        name: 'offline',
        enabled: () => true,
        async complete() {
          return { role: 'assistant', ...outputs.shift() }
        },
      },
      focusTargets,
      handoff('modify', 'unspecified', [{ part: 'subject', op: 'set', value: '北京' }], calls),
    )
    const stable = prepareVersion(version(original)).value
    store.save(stable, trace())
    const r = await post('chat', { text, app_id: stable.app_id, intent: 'auto' })
    assert.equal(r.kind, 'confirm', JSON.stringify(r.trace))
    assert.deepEqual(store.read(stable.app_id), stable)
    assert.equal(calls.candidates[0].request, text)
    const saved = (await post('confirm', { proposal_id: r.proposal.id, accept: true })).version
    assert.equal(saved.config.name, nextName)
    assert.deepEqual(saved.config.components, stable.config.components)
    assert.equal(saved.config.data.city, '北京')
    assert.deepEqual(store.entries(stable.app_id)[1].version, stable)
  }
})

test('field references in replacements protect the other slot and reject conflicts', () => {
  const updated = structuredClone(pair)
  updated.components.a.field = 'relative_humidity_2m'
  const swapped = structuredClone(updated)
  swapped.components.a.slot = 'right'
  swapped.components.b.slot = 'left'
  for (const text of ['把风速换成湿度，降水概率不变', '用相对湿度替换风速', '保留降雨概率，风速改为湿度']) {
    const edit = editWork(pair, text, [{ part: 'field', op: 'replace', from: '风速', value: '湿度' }])
    assert(edit)
    assert.equal(verifyFields(updated, edit), undefined)
    for (const bad of [pair, swapped, config]) assert(verifyFields(bad, edit))
    assert.equal(dataIssue([text, [humid, rainKey]], updated, pair), undefined)
    for (const bad of [pair, swapped, config]) assert(dataIssue([text, [humid, rainKey]], bad, pair))
  }
  assert.equal(dataIssue(['左侧改成湿度', [humid, rainKey]], updated, pair), undefined)
  assert(dataIssue(['左侧改成湿度', [humid, rainKey]], swapped, pair))
  assert(editWork(pair, '只保留风速', [{ part: 'field', op: 'set', value: '风速' }]))
  assert(dataIssue(['移除气温', []], pair, config))
  assert.equal(
    dataIssue(
      ['删掉降雨概率，风速保留', [windKey]],
      { ...config, components: { main: { ...config.components.main, field: 'wind_speed_10m' } } },
      pair,
    ),
    undefined,
  )
  assert(dataIssue(['把气温换成湿度', undefined], updated, pair))
  assert(dataIssue(['把风速换成湿度，同时保留风速', undefined], updated, pair))
  assert(dataIssue(['再增加湿度', [windKey, rainKey, humid]], updated, pair))
  assert(dataIssue(['只改城市，风速照旧', undefined], updated, pair))
  assert(dataIssue(['不要把风速改成湿度', undefined], updated, pair))
  assert.equal(
    dataIssue(['只保留气温', [temp]], config, {
      ...pair,
      components: {
        ...pair.components,
        a: { ...pair.components.a, field: 'temperature_2m' },
      },
    }),
    undefined,
  )
})

test('auto accepts a Personal field handoff without silently saving, moving a retained field or changing city', async (t) => {
  const updated = structuredClone(pair)
  updated.components.a.field = 'uv_index'
  const replies = [
    {
      content: JSON.stringify({
        kind: 'build',
        operation: 'modify',
        target: 'A1',
        destination: 'unspecified',
        scope: 'save',
        changes: [{ part: 'field', op: 'replace', from: '风速', value: '紫外线指数' }],
        evidence: '用紫外线指数替换风速，其他不动',
      }),
    },
    {
      content: null,
      tool_calls: [
        {
          id: 'read',
          type: 'function',
          function: { name: 'read_app', arguments: JSON.stringify({ app_id: pair.app_id }) },
        },
      ],
    },
    { content: JSON.stringify({ kind: 'modify', message: '更新读数', config: updated }) },
  ]
  const { store, post } = setup(
    t,
    {
      name: 'offline',
      enabled: () => true,
      async complete(messages) {
        const checked = fixtureDecision(messages, false)
        if (checked) return checked
        const reply = replies.shift()
        assert(reply)
        return { role: 'assistant', ...reply }
      },
    },
    focusTargets,
    null,
  )
  const saved = prepareVersion(version(pair)).value
  store.save(saved, trace())
  const r = await post('chat', {
    intent: 'auto',
    text: '用紫外线指数替换风速，其他不动',
    app_id: pair.app_id,
  })
  assert.equal(r.kind, 'confirm', JSON.stringify(r.trace))
  assert.equal(replies.length, 0)
  assert.deepEqual(
    r.trace.events.filter((e) => e.step === 'model').map((e) => e.role),
    ['personal', 'builder', 'builder', 'personal'],
  )
  assert.equal(r.trace.repairs, 0)
  assert.deepEqual(store.read(pair.app_id), saved)
  await post('confirm', { proposal_id: r.proposal.id, accept: true })
  assert.deepEqual(store.read(pair.app_id).config.components, updated.components)
  assert.deepEqual(store.read(pair.app_id).config.data, query)
})

test('web-only data mode denies sync before creating a delivery ticket', async (t) => {
  const store = new Store(':memory:')
  const api = createApi(store, { focusTargets: { web: true, rapp: true, data: true } })
  t.after(async () => { await api.close(); store.db.close() })
  const v = prepareVersion(version()).value
  store.save(v, trace())
  assert.equal((await api.inject('/api/apps')).json()[0].delivery, 'web')
  const payload = { app_id: v.app_id, revision: v.revision }
  assert.equal((await api.inject({ method: 'POST', url: '/api/sync', payload })).statusCode, 409)
  assert.equal(store.delivery(v.app_id), undefined)
})

test('weather: fresh temperature despite missing wind',async t=>{
 let now=at,n=0
 const body=structuredClone(raw)
 const displays=[]
 const read=dataClient(async ()=>{n++;return Response.json(body)},()=>now)
 for(const [time,temp,wind] of [['14:15',20,10.7],['14:30',23,null],['14:45',24,12]]){
  Object.assign(body.current,{time:'2026-12-17T'+time,temperature_2m:temp,wind_speed_10m:wind})

  const result=await read(query,true)
  const frame=createRuntime(prepareVersion(version()).value,()=>now).dispatch()
  const out=projectData(frame.view,config,result,now)
  assert.equal(result.status,'fresh')
  assert.equal(result.snapshot.values.wind_speed_10m?.value,wind??undefined)
  displays.push(out.slots.content.display)
  now+=900000
 }
 assert.equal(n,3)
 assert.deepEqual(displays,["20.0°C","23.0°C","24.0°C"])
})
test('independent observation and forecast sections may be absent without losing the other',()=>{
 const noHourly={...raw,hourly:undefined,hourly_units:undefined}
 const noCurrent={...raw,current:undefined,current_units:undefined}
 const first=parseWeather(query,JSON.stringify(noHourly),at)
 const second=parseWeather(query,JSON.stringify(noCurrent),at)
 assert.equal(first.values.temperature_2m.value,20)
 assert.equal(first.values.precipitation_probability,undefined)
 assert.deepEqual(Object.keys(second.values),['precipitation_probability'])
 assert.throws(()=>parseWeather(query,JSON.stringify({...noCurrent,hourly:undefined}),at))
})
