import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registry, createRuntime, prepareVersion } from '@lensforge/core'
import { environment } from '../src/commission.ts'
import { targetCapabilities, dataCatalog } from '../src/capabilities.ts'
import { dataEvidence } from '../src/dataGuard.ts'
import { createApi } from '../src/http.ts'
import { Store } from '../src/store.ts'

function widget(data, fields, app_id = 'viewer') {
  return {
    schema_version: '1.0',
    app_id,
    name: '看板',
    data,
    state: {},
    layout: { preset: fields.length === 1 ? 'single_focus' : 'dual_metric' },
    components: Object.fromEntries(
      fields
        .map((field, i) => [
          'field' + i,
          {
            type: 'Data',
            field,
            slot: fields.length === 1 ? 'content' : ['left', 'right'][i],
          },
        ])
        .reverse(),
    ),
    actions: { load: { steps: [{ op: 'data.refresh' }] } },
    input_bindings: { primary: 'load' },
  }
}
test('every advertised object, mode and ordered projection agrees with schema, offer, Builder and Runtime', () => {
  const store = new Store(':memory:')
  try {
    const caps = Object.assign(
      targetCapabilities(registry.capabilities, {
        data: true,
        web: true,
        rapp: true,
      }),
      { nbaWeb: true },
    )
    const { sources } = environment(caps, store)
    assert.deepEqual(Object.keys(sources), Object.keys(registry.sources))
    for (const [source, spec] of Object.entries(sources)) {
      const ids = Object.keys(spec.selection.ids)
      const all = Object.keys(spec.field_names)
      assert(ids.length && all.length)
      for (const mode of spec.modes ? Object.keys(spec.modes) : [undefined]) {
        const expected = mode ? spec.modes[mode].fields : all
        const restricted = dataCatalog(source, { source, mode })
        assert.deepEqual(Object.keys(restricted.field_names), [...expected])
        for (const subject of ids) {
          const query = {
            source,
            [spec.subject_key]: subject,
            ...(mode && { mode }),
          }
          for (const a of all)
            for (const fields of [[a], ...all.map((b) => [a, b])]) {
              const valid =
                new Set(fields).size === fields.length && fields.every((x) => expected.includes(x))
              const v = prepareVersion({
                app_id: 'viewer',
                revision: 1,
                config: widget(query, fields),
              })
              assert.equal(v.ok, valid, JSON.stringify({ query, fields }))
              assert.equal(!!dataEvidence({ source, fields, subject }, [], mode), valid)
              if (v.ok) assert.equal(createRuntime(v.value, () => 0).dispatch('primary').refresh, true)
            }
        }
      }
    }
  } finally {
    store.db.close()
  }
})

// Feed the wire protocol verbatim. Capture actual role boundaries; only
// candidate semantics are stubbed and are not a claim of model quality.
function session(t, decisions, configs) {
  const store = new Store(':memory:'),
    requests = [],
    checks = []
  const model = {
    name: 'contract',
    enabled: () => true,
    async complete(messages) {
      const ctx = JSON.parse(messages[1].content)
      let payload
      if (ctx.review === 'comparison' && ctx.candidate) {
        checks.push(ctx)
        payload = { consistent: true }
      } else if (ctx.data_request) {
        requests.push(ctx.data_request)
        const cfg = configs[0]
        if (!cfg) throw Error('unexpected Builder call')
        const app_id = ctx.new_id ?? ctx.selected
        const kind = ctx.new_id ? 'create' : 'modify'
        if (kind === 'create' || messages.length > 2) configs.shift()
        payload = { kind, message: '候选', config: { ...cfg, app_id } }
      } else payload = decisions.shift()
      assert(payload)
      return { role: 'assistant', content: JSON.stringify(payload) }
    },
  }
  const api = createApi(store, {
    model,
    focusTargets: { data: true, web: true, rapp: true },
    nba: async () => {
      throw Error('offline')
    },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  async function post(path, payload) {
    const res = await api.inject({
      method: 'POST',
      url: '/api/' + path,
      payload,
    })
    assert.equal(res.statusCode, 200, res.body)
    return res.json()
  }
  return {
    store,
    requests,
    checks,
    post,
    chat: (text, app_id?) => post('chat', { intent: 'auto', text, app_id }),
  }
}
const start = {
  kind: 'build',
  operation: 'create',
  scope: 'save',
  destination: 'web',
}
const assign = (value) => ({ part: 'field', op: 'set', value })
test('initial selection, correction and editing use the same outcome without granting consent', async (t) => {
  const data = { source: 'open-meteo', city: '广州' }
  const initial = ['temperature_2m', 'weather_code'],
    fields = ['temperature_2m', 'uv_index']
  const delta = [{ part: 'field', op: 'replace', from: initial[1], value: fields[1] }]
  for (const selection of [{ fields }, { changes: delta }, { fields, changes: delta }]) {
    const s = session(
      t,
      [
        {
          ...start,
          source: data.source,
          subject: data.city,
          fields: initial,
          changes: initial.map(assign),
        },
        { ...start, operation: 'modify', target: 'A1', ...selection },
      ],
      [widget(data, initial), widget(data, fields)],
    )
    const v = await s.chat('帮我做个广州气温和天气状况的看板')
    assert.equal(v.kind, 'created', JSON.stringify(v.trace))
    const id = v.version.app_id
    const review = await s.chat('把天气状况换成紫外线指数，温度不动', id)
    assert.equal(review.kind, 'confirm', JSON.stringify(review.trace))
    assert.equal(s.store.read(id).revision, 1)
    assert.deepEqual(s.requests.at(-1).required_fields, fields)
    const saved = await s.post('confirm', {
      proposal_id: review.proposal.id,
      accept: true,
    })
    assert.equal(saved.version.revision, 2)
    assert.deepEqual(saved.version.config.data, data)
    assert.equal(saved.version.config.components.field0.field, fields[0])
    assert.equal(saved.version.config.components.field1.field, fields[1])
    assert.equal(s.store.entries(id).length, 2)
  }
})
test('incompatible mode cannot reach approval or Builder; a later valid selection can recover', async (t) => {
  const q = { source: 'bdl-nba', team: 'UTA', mode: 'next' }
  for (const direct of [false, true]) {
    const s = session(
      t,
      [
        {
          ...start,
          source: q.source,
          fields: ['score'],
          ...(direct && { subject: q.team, range: q.mode }),
        },
        ...(!direct
          ? [
              {
                kind: 'resume_builder',
                relation: 'supply',
                subject: q.team,
                range: q.mode,
                scope: 'save',
              },
            ]
          : []),
        {
          kind: 'resume_builder',
          relation: 'correct',
          fields: ['matchup', 'tipoff'],
        },
      ],
      [widget(q, ['matchup', 'tipoff'])],
    )
    const a = await s.chat('做个看比分的网页组件')
    const b = direct ? a : await s.chat('爵士下一场')
    assert.equal(b.kind, 'clarify')
    const pending = s.store.meta('pending_build')
    assert.equal(pending.step, 'fields')
    assert.equal(pending.subject, q.team)
    assert.equal(pending.offered, undefined)
    assert.equal(s.requests.length, 0)
    assert.deepEqual(s.store.list(), [])
    const c = await s.chat('那就给我对手和开球时间')
    assert.equal(s.store.meta('pending_build').step, 'approval')
    assert.deepEqual(s.store.list(), [])
    const opt = c.option_items?.[0]
    assert(opt)
    const { label: _l, ...sel } = opt
    const d = await s.post('chat', { intent: 'auto', text: opt.label, selection: sel })
    assert.deepEqual(d.version.config.data, q)
    assert.deepEqual(s.requests[0].available_fields, ['matchup', 'tipoff'])
    assert.deepEqual(s.checks[0].data_binding.allowed.fields, s.requests[0].available_fields)
    assert.equal(s.checks[0].data_binding.simulation.network, 'not_requested')
    assert.equal(s.requests.length, 1)
  }
})
test('a contradictory projection or an attempt to replace a source cannot write over the selected object', async (t) => {
  const q = { source: 'bdl-nba', team: 'ATL', mode: 'latest' }
  for (const change of [
    { range: 'next' },
    { fields: ['matchup'], changes: [assign('tipoff')] },
    { source: 'open-meteo', subject: '广州', fields: ['uv_index'] },
    { subject: 'BOS', changes: [{ part: 'subject', op: 'set', value: 'CHI' }] },
    { range: 'next', fields: ['score'], scope: 'preview' },
  ]) {
    const s = session(
      t,
      [
        { ...start, source: q.source, subject: q.team, fields: ['score'] },
        { ...start, operation: 'modify', target: 'A1', ...change },
      ],
      [widget(q, ['score'])],
    )
    const v = (await s.chat('建个老鹰比分组件')).version
    const r = await s.chat('帮我调整看板', v.app_id)
    assert.equal(r.kind, 'clarify')
    assert(!r.proposal)
    assert(!s.store.meta('pending_build')?.offered)
    assert.equal(s.requests.length, 1)
    assert.deepEqual(s.store.read(v.app_id), v)
  }
})

test('switching the task drops incompatible selections; changing the saved query preserves identity until confirmation', async (t) => {
  const query = { source: 'bdl-nba', team: 'MIA', mode: 'latest' },
    next = { ...query, mode: 'next' }
  const s = session(
    t,
    [
      { ...start, source: 'open-meteo', fields: ['weather_code'] },
      { kind: 'answer', relation: 'aside', message: '这里是普通讨论。' },
      {
        ...start,
        source: query.source,
        subject: query.team,
        fields: ['score'],
      },
      {
        ...start,
        operation: 'modify',
        target: 'A1',
        range: 'next',
        fields: ['tipoff'],
      },
    ],
    [widget(query, ['score']), widget(next, ['tipoff'])],
  )
  const first = await s.chat('想做个看天气状况的页面')
  assert.equal(first.kind, 'clarify')
  await s.chat('先聊聊画画')
  assert.equal(s.requests.length, 0)
  const res = await s.chat('先做一个热火队的比分组件吧')
  assert.equal(res.kind, 'created', JSON.stringify(res.trace))
  const id = res.version.app_id
  assert.deepEqual(res.version.config.data, query)
  assert.deepEqual(s.requests[0].required_fields, ['score'])
  const pending = await s.chat('改成只看下一场的开球时间', id)
  assert.equal(pending.kind, 'confirm', JSON.stringify(pending.trace))
  assert.deepEqual(s.store.read(id).config.data, query)
  const last = s.requests.at(-1)
  assert.equal(last.subject, query.team)
  assert.equal(last.mode, next.mode)
  assert.deepEqual(last.required_fields, ['tipoff'])
  assert(!last.available_fields.includes('score'))
  const r = await s.post('confirm', {
    proposal_id: pending.proposal.id,
    accept: true,
  })
  assert.equal(r.version.app_id, id)
  assert.equal(r.version.revision, 2)
  assert.deepEqual(r.version.config.data, next)
  assert.deepEqual(s.store.entries(id)[1].version, res.version)
})

test('data access describes each host independently, including snapshot and simulation', () => {
  const store = new Store(':memory:')
  try {
    const caps = Object.assign(
      targetCapabilities(registry.capabilities, {
        data: true,
        web: true,
        rapp: true,
      }),
      { nbaWeb: true, nbaSnapshot: true, publicDataPush: true },
    )
    const sources = environment(caps, store).sources
    const game = sources['bdl-nba'].refresh
    assert.equal(game.web.manual, true)
    assert.equal(game.web.foreground_seconds, 60)
    assert.deepEqual(game.glasses, {
      mode: 'snapshot',
      manual: false,
      foreground_seconds: null,
      update: 'resync',
    })
    assert.equal(sources['open-meteo'].refresh.glasses.foreground_seconds, 300)
    assert.equal(
      environment(caps, { simulation: true }).sources['bdl-nba'].refresh.glasses.update,
      'unavailable',
    )
    assert.equal(
      environment(Object.assign(caps, { dataRelay: true }), store).sources['bdl-nba'].refresh.glasses.manual,
      true,
    )
  } finally {
    store.db.close()
  }
})
