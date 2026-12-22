import { preferences } from '../src/memory.ts'
import { handoff } from './handoff.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareVersion, projectData, createRuntime, dataQueryKey, nextDataRefreshMs } from '@lensforge/core'
import { createApi } from '../src/http.ts'
import { Store, trace } from '../src/store.ts'
import { gamesClient, nbaTransport, parseGames } from '../src/nba.ts'
import { propose, option, profile } from '../src/offer.ts'
import { reference } from '../src/personal.ts'
import { targetCapabilities, supported } from '../src/capabilities.ts'
// Reduced official example and synthetic lifecycle variants. No credentials or network.
const at = Date.parse('2025-01-06T08:00:00Z')
const q = { source: 'bdl-nba', team: 'CLE', mode: 'latest' }
const g = {
  id: 15907925,
  home_team: { id: 6, abbreviation: 'CLE' },
  visitor_team: { id: 4, abbreviation: 'CHA' },
  home_team_score: 115,
  visitor_team_score: 105,
  datetime: '2025-01-05T23:00:00.000Z',
  status: 'Final',
  status_state: 'final',
  time: 'Final',
  period: 4,
}
const future = {
  ...g,
  id: 2,
  period: 0,
  status: '7:00 pm ET',
  status_state: 'scheduled',
  time: null,
  datetime: '2025-01-07T00:30:00Z',
  home_team_score: 0,
  visitor_team_score: 0,
}
const page = (...data) => JSON.stringify({ data, meta: { per_page: 50 } })
const fixture = (data = q, field = 'score') => ({
  app_id: 'reader',
  name: '每日看板',
  schema_version: '1.0',
  data,
  layout: { preset: 'single_focus' },
  components: { a: { type: 'Data', slot: 'content', field } },
  state: {},
  actions: { load: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
  input_bindings: { primary: 'load' },
})
const version = (config) => ({ app_id: 'reader', revision: 1, config })
const weather = fixture({ source: 'open-meteo', city: '深圳' }, 'wind_speed_10m')
test('lifecycle, away first, date conversion, isolation and malformed data', () => {
  const next = { ...q, mode: 'next' }
  const snapshot = parseGames(q, page(future, g), at)
  assert.equal(snapshot.values.score.value, '105:115')
  assert.equal(snapshot.game.state, 'final')
  assert.equal(parseGames(next, page(future, g), at).values.tipoff.value, '01-07 08:30')
  assert.equal(parseGames(q, page(future), at).values.score.value, '01-07 08:30')
  assert.equal(parseGames(q, page(), at).game.state, 'empty')
  assert.equal(parseGames(next, page(g, { ...future, postponed: true }), at).game.state, 'empty')
  const play = parseGames(
    q,
    page({ ...g, status: '2nd Qtr', status_state: 'in_progress', period: 2, time: '3:24' }),
    at,
  )
  assert.match(play.values.score.detail, /Q2 3:24/)
  for (const patch of [
    { home_team_score: null },
    { status_state: 'unknown' },
    { home_team: { id: 6, abbreviation: 'LAL' } },
  ])
    assert.throws(() => parseGames(q, page({ ...g, ...patch }), at))
  assert.throws(() => parseGames(q, JSON.stringify({ data: [g], meta: { next_cursor: 23 } }), at))
  const v = prepareVersion(version(fixture())).value
  const f = createRuntime(v, () => at).dispatch('primary')
  assert(f.refresh)
  assert.equal(nextDataRefreshMs(q, { status: 'fresh', snapshot }, at), 60000)
  for (const query of [next, { ...q, team: 'CHA' }]) {
    assert.notEqual(dataQueryKey(q), dataQueryKey(query))
    assert.equal(
      projectData(f.view, v.config, { status: 'fresh', snapshot: { ...snapshot, query } }, at).slots.content
        .display,
      '—',
    )
  }
  for (const c of [
    fixture(q, 'temperature_2m'),
    fixture({ ...q, url: 'invalid' }),
    fixture({ ...q, team: 'XYZ' }),
    fixture(next),
    fixture(weather.data, 'score'),
  ])
    assert(!prepareVersion(version(c)).ok)
})
test('server-only transport deduplicates, rate limits across caches and keeps last good result', async () => {
  let calls = 0,
    t = at
  const load = nbaTransport(
    'offline',
    async (url, opt) => {
      calls++
      assert.match(url, /^https:\/\/api\.balldontlie\.io\/v1\/games\?team_ids\[\]=6&/)
      assert.equal(opt.redirect, 'error')
      return new Response(page(g), { status: calls === 2 ? 429 : 200 })
    },
    () => t,
  )
  const read = gamesClient(load, () => t)
  const [a, b] = await Promise.all([read(q), read(q, true)])
  assert.deepEqual(a, b)
  assert.equal(a.status, 'fresh')
  assert.equal(calls, 1)
  t += 16000
  const old = await read(q, true)
  assert.equal(old.status, 'stale')
  assert.equal(old.snapshot.fetched_ms, at)
  for (let i = 0; i < 4; i++) await gamesClient(load, () => t)(q)
  assert.equal(calls, 5)
  t += 61000
  assert.equal((await read(q)).status, 'fresh')
})
const proof = { web: true, rapp: true, data: true }
function setup(t, nba = true, personalModel = undefined) {
  const store = new Store(':memory:'),
    queue = [],
    messages = []
  const api = createApi(store, {
    personalModel,
    focusTargets: proof,
    nba: nba ? async () => parseGames(q, page(g), at) : undefined,
    push: async () => {
      throw Error('unexpected')
    },
    model: {
      name: 'offline',
      enabled: () => true,
      async complete(m) {
        if (JSON.parse(m[1].content).candidate)
          return { role: 'assistant', content: JSON.stringify({ consistent: true }) }
        const assessment = {
          status: 'supported',
          data_use: 'web',
          data: queue.data ?? { source: weather.data.source, fields: ['wind_speed_10m'], subject: '深圳' },
          mode: queue.mode,
        }
        messages.push(m)
        assert(queue.length)
        const reply = queue.shift()
        if (reply.tool_calls) return reply
        return {
          role: 'assistant',
          content: JSON.stringify(reply.opportunity ? { ...reply, assessment } : reply),
        }
      },
    },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const post = async (path, payload, status = 200) => {
    const r = await api.inject({ method: 'POST', url: '/api/' + path, payload })
    assert.equal(r.statusCode, status, r.body.slice(0, 300))
    return r.json()
  }
  const chat = (text) => post('chat', { text, intent: 'auto' })
  return { store, queue, messages, post, chat }
}
test('Builder selects permitted source, never pushes credential-bound data, asks for team', async (t) => {
  const { chat, post, queue, messages, store } = setup(
    t,
    true,
    handoff('create', 'unspecified', undefined, { build: { source: q.source, subject: '骑士' } }),
  )
  const draft = { kind: 'create', message: '看比分', config: fixture() }
  queue.push(draft)
  const r = await chat('帮我创建一个应用，看骑士最近的比分。')
  assert.equal(r.kind, 'created', JSON.stringify(r.trace))
  assert.match(messages[0][0].content, /bdl-nba/)
  assert.match(r.message, /仅支持 Web/)
  const device = setup(
    t,
    true,
    handoff('create', 'device', undefined, { build: { source: q.source, subject: '骑士' } }),
  )
  device.queue.push(draft)
  assert.equal((await device.chat('请创建一个在眼镜上看骑士比分的应用')).kind, 'unsupported')
  assert.equal(device.store.list().length, 0)
  assert.equal(profile(r.version)[0], 'data')
  await post('sync', { app_id: r.version.app_id, revision: 1 }, 409)
  assert.equal(store.list().length, 1)
  const x = setup(t, true, handoff('create', 'unspecified', undefined, { build: { source: q.source } }))
  x.queue.push(draft)
  assert.equal((await x.chat('帮我创建一个 NBA 比分应用')).kind, 'clarify')
  assert.equal(x.store.list().length, 0)
  const off = setup(t, false)
  await off.post('data', { query: q }, 403)
  off.queue.push(draft, draft, draft)
  assert.notEqual((await off.chat('创建一个骑士比分应用')).kind, 'created')
  assert.doesNotMatch(off.messages[0][0].content, /bdl-nba/)
})
const plan = {
  action: 'create',
  need: '风速查看',
  benefit: '减少反复解锁手机',
  brief: '显示深圳风速，按键刷新',
  capabilities: ['data'],
}
const answer = (p) => ({
  kind: 'answer',
  message: '可以在出门前核对一下。',
  opportunity: { goal: 'S1', difficulty: 'S2', plan: p },
})
test('goal through Personal → isolated data trial → save and open without duplicates', async (t) => {
  const { chat, post, store, queue } = setup(t, false)
  const text = '我每天出门前要看深圳风速，频繁解锁手机很麻烦。'
  queue.push(answer(plan))
  await chat(text)
  const check = () => post('proactive/check', { idle: true })
  const feedback = (c, action) => post('proactive/feedback', { id: c.id, revision: c.revision, action })
  const c = await check()
  assert.equal(c.suggestion?.action, 'create', JSON.stringify(c))
  queue.push({ kind: 'create', config: weather, message: '风速' })
  const preview = (await feedback(c.suggestion, 'try')).suggestion
  assert.equal(store.list().length, 0)
  assert.equal(preview.preview.candidate.config.data.city, '深圳')
  await feedback(preview, 'accept')
  assert.equal(store.list().length, 1)
  queue.push(answer({ ...plan, action: 'open', target: 'A1' }))
  await chat('我经常想查看深圳风速，来回拿手机不方便。')
  assert.equal((await check()).status, 'quiet')
  // Advance only this isolated store clock past the accepted proposal cooldown.
  const later = Date.now() + 8 * 86400000
  store.clock = () => later
  queue.push(answer({ ...plan, action: 'open', target: 'A1' }))
  await chat('我经常想查看深圳风速，来回拿手机不方便。')
  const second = await check()
  assert.equal(second.suggestion?.action, 'open', JSON.stringify(second))
  assert.equal(store.list().length, 1)
})
test('no unsolicited one-off, invented entity, unsupported linkage, wrong reuse or hidden NBA offers', async (t) => {
  const { store } = setup(t)
  const caps = targetCapabilities([...supported, 'data'], proof)
  const offer = (text, p = plan, apps = []) =>
    propose(store, p, apps, caps, text, trace(), { origin: 'x', text })
  assert(!offer('这次只查深圳风速'))
  assert(!offer('每天查看北京风速很麻烦'))
  assert(!offer('每天查看深圳风速很麻烦', { ...plan, benefit: '超标自动推送' }))
  assert(!offer('每天查看深圳风速很麻烦', { ...plan, capabilities: ['timer', 'data'] }))
  assert(!offer('每天查看骑士比分很麻烦', { ...plan, brief: '网页显示骑士比分' }))
  store.save(prepareVersion(version(weather)).value, trace())
  const v = store.read('reader'),
    a = option(store, v, 'A1', reference(v))
  assert(!offer('每天查看深圳气温很麻烦', { ...plan, brief: '深圳气温', action: 'open', target: 'A1' }, [a]))
})
test('preference is a scoped candidate, missing subject asks, and rejection cools repeated data offers', async (t) => {
  const { chat, post, queue, store } = setup(t, false)
  queue.data = { source: weather.data.source, fields: ['wind_speed_10m'] }
  queue.push(answer(plan))
  const result = await chat('每天出门都要看风速，反复开手机很麻烦。')
  assert.equal(result.kind, 'clarify')
  assert.match(result.message, /城市/)
  const b = setup(t, false)
  await b.post('preferences', {
    action: 'set',
    data: { scope: '出门', key: '默认城市', value: '深圳' },
    confirm: true,
  })
  b.queue.data = { source: weather.data.source, fields: ['wind_speed_10m'], subject: '深圳', default_ref: 0 }
  b.queue.push(answer(plan))
  await b.chat('每天出门都要看风速，反复开手机很麻烦。')
  const card = (await b.post('proactive/check', { idle: true })).suggestion
  assert(card)
  await b.post('proactive/feedback', { action: 'reject', id: card.id, revision: card.revision })
  b.queue.push(answer(plan))
  await b.chat('我出门前经常查看深圳风速，切换手机不方便。')
  assert.equal((await b.post('proactive/check', { idle: true })).status, 'quiet')
  assert.equal(store.list().length + b.store.list().length, 0)
})
test('NBA next offer needs explicit scope, and builder cannot switch teams in preview', async (t) => {
  const { chat, post, store, queue } = setup(t)
  const p = { ...plan, need: '比赛安排', brief: '在网页查看骑士下一场对阵和开赛时间', capabilities: ['data'] }
  queue.mode = 'next'
  queue.data = { source: q.source, fields: ['matchup', 'tipoff'], subject: q.team, quote: '骑士' }
  queue.push(answer(p))
  await chat('我经常看骑士下一场对阵和开赛时间，反复点开赛程很麻烦。')
  const card = (await post('proactive/check', { idle: true })).suggestion
  assert.equal(card?.action, 'create')
  const make = (team) => ({
    kind: 'create',
    message: '查看赛程',
    config: {
      ...fixture({ ...q, team, mode: 'next' }),
      layout: { preset: 'dual_metric' },
      components: {
        a: { type: 'Data', slot: 'left', field: 'matchup' },
        b: { type: 'Data', slot: 'right', field: 'tipoff' },
      },
    },
  })
  queue.push(make('CHA'), make('CHA'), make('CHA'))
  await post('proactive/feedback', { action: 'try', id: card.id, revision: card.revision }, 422)
  assert.equal(store.list().length, 0)
})
test('only a supported assessment can suggest; semantic false positives do not install', async (t) => {
  const caps = targetCapabilities([...supported, 'data'], proof)
  for (const [scope, status, expected] of [
    ['深圳风速', 'supported', true],
    ['器材整理', 'insufficient', false],
    ['器材整理', 'supported', true], // semantic false positive can offer but never install
  ]) {
    const { store } = setup(t, false)
    const c = propose(
      store,
      plan,
      [],
      caps,
      '重复行为 ' + scope,
      trace(),
      {
        key: 'check',
        ids: [1, 2, 3],
        scope,
        stable: [{ op: 'counter.start', params: { label: scope } }],
      },
      {
        status,
        data_use: 'web',
        data: { source: weather.data.source, subject: '深圳', fields: ['wind_speed_10m'] },
      },
    )
    assert.equal(!!c, expected)
    assert.equal(store.list().length, 0)
    if (c) assert.equal(c.status, 'offered')
  }
})
test('data suggestion modifying an existing query requires preview and retains prior version', async (t) => {
  const { chat, post, store, queue } = setup(t, false)
  store.save(prepareVersion(version(weather)).value, trace())
  const full = {
    ...weather,
    layout: { preset: 'dual_metric' },
    components: {
      a: { type: 'Data', slot: 'left', field: 'wind_speed_10m' },
      b: { type: 'Data', slot: 'right', field: 'relative_humidity_2m' },
    },
  }
  queue.data = {
    source: weather.data.source,
    fields: ['wind_speed_10m', 'relative_humidity_2m'],
    subject: '深圳',
  }
  queue.push(answer({ ...plan, action: 'modify', target: 'A1', brief: '同时显示深圳风速和湿度' }))
  await chat('每天都要核对深圳风速和湿度，反复解锁手机很麻烦。')
  const card = (await post('proactive/check', { idle: true })).suggestion
  assert.equal(card?.action, 'modify')
  queue.push({ kind: 'modify', config: full }, { kind: 'modify', config: full })
  const feedback = (c, action) => post('proactive/feedback', { id: c.id, revision: c.revision, action })
  const preview = (await feedback(card, 'try')).suggestion
  assert.equal(store.read('reader').revision, 1)
  await feedback(preview, 'accept')
  assert.equal(store.read('reader').revision, 2)
  assert.equal(store.entries('reader').length, 2)
})
test('NBA scheduled Web preview is actionable and isolated until accepted', async (t) => {
  const { chat, post, store, queue } = setup(t)
  const p = { ...plan, need: '赛程', brief: '网页展示骑士下一场开赛时间' }
  queue.data = { source: q.source, fields: ['tipoff'], subject: q.team, quote: '骑士' }
  queue.mode = 'next'
  queue.push(answer(p))
  await chat('我经常查看骑士下一场开赛时间，反复进赛程页太麻烦。')
  const c = (await post('proactive/check', { idle: true })).suggestion
  assert(c)
  queue.push({ kind: 'create', message: '看时间', config: fixture({ ...q, mode: 'next' }, 'tipoff') })
  const act = (card, action) => post('proactive/feedback', { action, id: card.id, revision: card.revision })
  const trial = (await act(c, 'try')).suggestion
  assert.equal(store.list().length, 0)
  const saved = (await act(trial, 'accept')).version
  assert.equal(saved.config.data.mode, 'next')
  const rt = createRuntime(saved, () => at)
  assert.equal(
    projectData(
      rt.dispatch().view,
      saved.config,
      { status: 'fresh', snapshot: parseGames(saved.config.data, page(future), at) },
      at,
    ).slots.content.display,
    '01-07 08:30',
  )
})

test('B1 snapshots require opt-in, exact subject, fresh data and current revision', async (t) => {
  const store = new Store(':memory:')
  const v = prepareVersion(version(fixture())).value
  store.save(v, trace())
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let loads = 0
  const sent = []
  const api = createApi(store, {
    focusTargets: proof,
    nbaSnapshot: true,
    nba: async (query) => {
      loads++
      if (loads === 2) throw Error('offline')
      return parseGames(loads === 3 ? { ...query, team: 'CHA' } : query, page(g), Date.now())
    },
    push: async (target, id, snapshot) => sent.push({ target, id, snapshot }),
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const sync = (revision = 1) =>
    api.inject({ method: 'POST', url: '/api/sync', payload: { app_id: v.app_id, revision } })
  assert.equal((await sync(2)).statusCode, 409)
  assert.equal(loads, 0)
  assert.equal((await sync()).json().status, 'applied')
  assert.equal(sent[0].snapshot.values.score.value, '105:115')
  assert.deepEqual(sent[0].snapshot.query, q)
  t.mock.timers.tick(20000)
  assert.equal((await sync()).json().status, 'failed')
  t.mock.timers.tick(20000)
  assert.equal((await sync()).json().status, 'failed')
  assert.equal(loads, 3)
  assert.equal(sent.length, 1)
})

import { dataIssue } from '../src/dataGuard.ts'
import { present } from '../../rayneo-rapp/product/presentation.ts'
const pairConfig = (left, right) => ({
  ...fixture(),
  layout: { preset: 'dual_metric' },
  components: {
    a: { type: 'Data', slot: 'left', field: left },
    b: { type: 'Data', slot: 'right', field: right },
  },
})
test('game clock only reflects a consistent provider reading, including half-time and overtime', () => {
  const live = { ...g, status_state: 'in_progress', status: '2nd Qtr', period: 2 }
  for (const [time, period, expected] of [
    ['Q2 7:38', 2, '进行中 Q2 7:38'],
    ['07:00', 2, '进行中 Q2 07:00'],
    ['Q3 2:34', 2, '进行中 Q2'],
    ['2:77', 2, '进行中 Q2'],
    ['13:00', 2, '进行中 Q2'],
    ['Halftime', 2, '中场'],
    ['OT 4:01', 5, '进行中 OT1 4:01'],
    [null, 1, '进行中 Q1'],
  ]) {
    const snap = parseGames(q, page({ ...live, time, period }), at)
    assert.equal(snap.values.score.detail, expected)
  }
  assert.equal(
    parseGames(q, page({ ...live, status: 'Halftime', time: null }), at).values.score.detail,
    '中场',
  )
})
test('single fields stand alone; paired HUD and rapp present identity, time and progress once', () => {
  const live = { ...g, status_state: 'in_progress', status: '2nd Qtr', period: 2, time: 'Q2 7:38' }
  for (const row of [live, g, future, undefined]) {
    const snapshot = parseGames(q, row ? page(row) : page(), at)
    const original = structuredClone(snapshot)
    for (const fields of [
      ['matchup', 'score'],
      ['score', 'matchup'],
      ['tipoff', 'matchup'],
      ['score', 'tipoff'],
      ['tipoff', 'score'],
      ['score'],
      ['tipoff'],
      ['matchup'],
    ]) {
      const c = fields.length === 2 ? pairConfig(...fields) : fixture(q, fields[0])
      const v = prepareVersion(version(c))
      assert(v.ok)
      const view = createRuntime(v.value, () => at).dispatch().view
      const render = (ms) =>
        Object.values(projectData(view, c, { status: 'fresh', snapshot }, ms).slots)
          .flatMap(present)
          .join(' ')
      const text = render(at)
      assert.equal(render(at + 30000), text)
      assert.deepEqual(snapshot, original)
      if (!row) {
        assert.equal(text.split('暂无比赛').length, 2)
        continue
      }
      assert.equal(text.split('CHA@CLE').length, 2, text)
      const status = row === live ? '进行中 Q2 7:38' : row === future ? '未开赛' : '已结束'
      assert.equal(text.split(status).length, 2, text)
      if (row === future) {
        assert(!text.includes('0:0'))
        if (fields.includes('tipoff') || fields.includes('score'))
          assert.equal(text.split('01-07 08:30').length, 2, text)
      } else if (fields.includes('score')) assert(text.includes('105:115'))
    }
  }
})
test('replace one field via auto, keep the existing game and require confirmation', async (t) => {
  const base = pairConfig('matchup', 'score'),
    next = pairConfig('tipoff', 'score')
  const { store, queue, post, messages } = setup(
    t,
    true,
    handoff('modify', 'unspecified', [
      { part: 'field', op: 'replace', from: '对阵', value: '开赛时间' },
      { part: 'field', op: 'keep', value: '比分' },
    ]),
  )
  store.save(prepareVersion(version(base)).value, trace())
  const text = '把对阵换成开赛时间，保留比分'
  assert(text.includes('对阵'))
  assert(dataIssue(['tipoff', 'score'], pairConfig('matchup', 'tipoff'), base))
  assert.equal(dataIssue(['tipoff', 'score'], next, base), undefined, '去掉对阵，增加开赛时间，保留比分')
  queue.push(
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'read',
          type: 'function',
          function: { name: 'read_app', arguments: JSON.stringify({ app_id: 'reader' }) },
        },
      ],
    },
    { kind: 'modify', message: '保留比分', config: next },
  )
  const r = await post('chat', { intent: 'auto', app_id: 'reader', text })
  assert.equal(r.kind, 'confirm', JSON.stringify(r.trace))
  assert.equal(store.read('reader').revision, 1)
  assert.equal(messages.length, 2)
  assert.equal((await post('confirm', { proposal_id: r.proposal.id, accept: true })).kind, 'modified')
  assert.deepEqual(store.read('reader').config.components, next.components)
  assert.deepEqual(store.read('reader').config.data, q)
})

test('registered defaults bind suggestion to a preference revision; changing it invalidates trial', async (t) => {
  const { post, chat, store, queue } = setup(t, false)
  const data = { scope: '出门', key: '默认城市', value: '深圳' }
  await post('preferences', { action: 'set', data, confirm: true })
  queue.data = { source: weather.data.source, default_ref: 0, fields: ['wind_speed_10m'] }
  queue.push(answer(plan))
  await chat('出门看风速，总得解锁手机很不方便。')
  const card = (await post('proactive/check', { idle: true })).suggestion
  assert(card)
  const pref = preferences(store)[0]
  await post('preferences', {
    action: 'set',
    data: { ...data, value: '北京' },
    id: pref.id,
    revision: pref.revision,
    confirm: true,
  })
  await post('proactive/feedback', { action: 'try', id: card.id, revision: card.revision }, 409)
  assert.equal(store.list().length, 0)
})

test('supplier partial game updates preserve matchup without fabricating scores',async()=>{
 const load=nbaTransport('fixture',async()=>new Response(page({...g,home_team_score:null})),()=>at)
 const result=await gamesClient(load,()=>at)(q)
 assert.equal(result.status,'fresh')
 assert.equal(result.snapshot.values.matchup.value,'CHA@CLE')
 assert.equal(result.snapshot.values.score,undefined)
 for(const field of ['score','matchup']){
   const v=prepareVersion(version(fixture(q,field))).value
   const view=createRuntime(v,()=>at).dispatch().view
   assert.equal(projectData(view,v.config,result,at).data.status,field==='score'?'unavailable':'fresh')
 }
})
