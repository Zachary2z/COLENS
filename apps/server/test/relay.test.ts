import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime, prepareVersion, projectData, sources } from '@lensforge/core'
import { createApi } from '../src/http.ts'
import { dataRelay, relaySession } from '../src/dataRelay.ts'
import { gameReplay } from '../src/gameReplay.ts'
import { Store, trace } from '../src/store.ts'
const q = { source: 'bdl-nba', mode: 'latest', team: 'DEN' }
const target = { web: true, rapp: true, data: true }
function setup(t, options = {}) {
  let time = Date.parse('2026-12-17T09:00:00Z')
  const store = new Store(':memory:', () => time)
  const api = createApi(store, { focusTargets: target, ...options })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  async function request(url, payload, code = 200) {
    const r = await api.inject({
      method: payload ? 'POST' : 'GET',
      url: '/api/' + url,
      payload,
    })
    assert.equal(r.statusCode, code, r.body)
    return r.json()
  }
  return {
    request,
    advance: (ms = 60000) => (time += ms),
    now: () => time,
    store,
  }
}
test('capability discovery is computed per environment, not granted by the client', async (t) => {
  for (const [options, expected] of [
    [{}, undefined],
    [
      {
        nba: true,
        nbaSnapshot: true,
        push: async () => {},
        relay: relaySession('https://relay.invalid', 0),
      },
      'dynamic',
    ],
    [{ nba: true }, 'web'],
    [{ nba: true, nbaSnapshot: true }, 'web'],
    [{ nba: true, nbaSnapshot: true, push: async () => {} }, 'snapshot'],
  ]) {
    const { request } = setup(t, options)
    assert.equal((await request('health')).data_delivery['bdl-nba'], expected)
    assert.equal((await request('sim/health')).data_delivery['bdl-nba'], options.nba ? 'web' : undefined)
    assert.equal((await request('health')).data_delivery['open-meteo'], options.push ? 'dynamic' : 'web')
  }
})
test('simulation runs through the transport, cache and Core, does not grant actual data or write to production', async (t) => {
  const { request, advance, now, store } = setup(t)
  const app = version(),
    cfg = app.config
  const rt = createRuntime(prepareVersion(app).value, now)
  const run = (action) => request('sim/replay', { action })
  const get = async (query = q, refresh = false) => request('sim/data', { query, refresh })
  await request('replay', { action: 'start' }, 404)
  await request('sim/replay', { action: 'start', url: 'https://invalid.example' }, 400)
  await request('sim/replay', { action: 'load', app })
  await run('reset')
  await request('data', { query: q }, 403)
  await request('sim/sync', { app_id: cfg.app_id, revision: 1 }, 403)
  assert.equal(store.list().length, 0)
  assert.equal((await request('sim/apps')).length, 1)
  const first = await get()
  assert.equal(first.snapshot.game.state, 'scheduled')
  assert.deepEqual(await get(q, true), first)
  assert.equal((await run('start')).step, 0)
  const frames = []
  for (let i = 1; i <= 6; i++) {
    advance()
    const result = await get()
    const view = projectData(rt.dispatch('primary').view, cfg, result, now())
    const slot = view.slots.content
    assert.match(slot.time, /模拟/)
    frames.push([view.data.status, slot.display, slot.time])
    if (i === 4) assert.equal(result.snapshot.fetched_ms, now() - 60000)
  }
  assert.deepEqual(
    frames.map((x) => x[1]),
    ['15:12', '18:14', '40:36', '40:36', '94:98', '100:102'],
  )
  assert.match(frames[2][2], /Q2/)
  assert.equal(frames[3][0], 'stale')
  assert.equal(frames[4][0], 'fresh')
  assert.match(frames[5][2], /已结束/)
  const other = await get({ ...q, team: 'BOS' })
  assert.equal(other.snapshot.query.team, 'BOS')
  assert.notEqual(other.snapshot.game.id, first.snapshot.game.id)
  assert.equal(projectData(rt.dispatch('tick').view, cfg, other, now()).slots.content.display, '—')
  await run('reset')
  await run('start')
  advance()
  await run('pause')
  advance()
  assert.equal((await request('sim/health')).nba_replay.step, 1)
  await request('sim/simulation', { action: 'reset' })
  await request('sim/data', { query: q }, 403)
  assert.equal(sources['bdl-nba'].refresh.interval_ms, 60000)
})
test('fixed read grant rejects extra parameters, writes, wrong subject, expired token and fast repeats', async (t) => {
  let now = Date.now(),
    calls = 0
  const clock = () => now,
    secret = 'f'.repeat(64),
    replay = gameReplay(clock)
  replay.control('start')
  const api = dataRelay(
    q,
    secret,
    now + 500000,
    async (query) => {
      calls++
      return replay.read(calls === 3 ? { ...q, team: 'BOS' } : query)
    },
    clock,
  )
  t.after(() => api.close())
  const call = (url = '/data', token = secret, method = 'GET') =>
    api.inject({ url, method, headers: { authorization: 'Bearer ' + token } })
  assert.equal((await call('/data', 'bad')).statusCode, 401)
  assert.equal((await call('/data?team=BOS')).statusCode, 400)
  assert.equal((await call('/data', secret, 'POST')).statusCode, 404)
  assert.equal((await call('/api/chat')).statusCode, 404)
  assert.equal(calls, 0)
  assert.equal((await call()).json().snapshot.game.state, 'scheduled')
  assert.equal((await call()).statusCode, 429)
  now += 60000
  assert.equal((await call()).json().snapshot.game.state, 'in_progress')
  now += 60000
  assert.equal((await call()).statusCode, 503)
  now += 500000
  assert.equal((await call()).statusCode, 401)
  assert.equal(calls, 3)
})

function version() {
  const cfg = {
    schema_version: '1.0',
    app_id: 'sim_score',
    name: '模拟赛况',
    data: q,
    layout: { preset: 'single_focus' },
    components: { a: { type: 'Data', slot: 'content', field: 'score' } },
    state: {},
    actions: { load: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
    input_bindings: { primary: 'load' },
  }
  const app = { app_id: cfg.app_id, revision: 1, config: cfg }
  return app
}
test('B1 only gives the push process a scoped temporary grant plus matching fallback', async (t) => {
  assert.throws(() => relaySession('https://relay.invalid/api'))
  assert.throws(() => relaySession('http://relay.invalid'))
  const relay = relaySession('https://relay.invalid', 0)
  const sent = []
  const { request, store } = setup(t, {
    nba: gameReplay().transport,
    nbaSnapshot: true,
    relay,
    push: async (target, id, snapshot, grant) => {
      sent.push({ target, snapshot, grant })
    },
  })
  const v = prepareVersion(version()).value
  store.save(v, trace())
  const target = { app_id: v.app_id, revision: v.revision }
  for (let i = 0; i < 2; i++) {
    const res = await request('sync', target)
    assert.equal(sent.length, i + 1)
    const { grant, snapshot } = sent[i]
    assert.deepEqual(snapshot.query, q)
    assert.equal(grant.app_id, v.app_id)
    assert.equal(grant.revision, v.revision)
    assert.equal(grant.key, 'bdl-nba:DEN:latest')
    assert.ok(grant.expires > Date.now() && grant.expires <= Date.now() + 900000)
    assert.ok(!JSON.stringify([res, await request('health')]).includes(grant.token))
  }
  assert.ok(sent[0].grant.token !== sent[1].grant.token)
})

import { networkHosts, requireSameHosts } from '../../../scripts/rapp-hosts.mjs'
test('B1 declares one exact relay origin only when enabled; mismatches require re-pairing', () => {
  const hosts = networkHosts('https://relay.example.invalid')
  assert.deepEqual(networkHosts(), ['api.open-meteo.com'])
  assert.deepEqual(hosts, ['api.open-meteo.com', 'relay.example.invalid'])
  for (const bad of [
    'http://foo.invalid',
    'https://*.invalid',
    'https://x.invalid:443',
    'https://x.invalid/q',
    'https://x.invalid?x=1',
    'https://u@x.invalid',
    'https://a..invalid',
    'https://127.0.0.1',
    'https://x.invalid.',
  ])
    assert.throws(() => networkHosts(bad))
  requireSameHosts([...hosts].reverse(), hosts)
  for (const list of [
    networkHosts(),
    networkHosts('https://elsewhere.invalid'),
    [...hosts, 'unused.invalid'],
  ]) {
    assert.throws(() => requireSameHosts(list, hosts), /重连/)
  }
})

test('only a committed replay load enables simulation; replacement, exit and stale controls cannot revive it', async (t) => {
  const { request, advance } = setup(t)
  const load = { action: 'load', app: version() }
  const seed = { action: 'seed' }
  const control = (action, code = 200) => request('sim/replay', { action }, code)
  const disabled = async () => {
    const health = await request('sim/health')
    assert.equal(health.nba_replay, undefined)
    assert.equal(health.data_delivery['bdl-nba'], undefined)
    await request('sim/data', { query: q }, 403)
    await request('sim/data', { query: q, expectedReplay: true }, 409)
    for (const action of ['pause', 'start', 'reset']) await control(action, 409)
  }
  await disabled()
  await request('sim/replay', { ...load, app: { ...version(), revision: 2 } }, 400)
  await disabled()
  await request('sim/replay', load)
  advance()
  await request('sim/data', { query: q, expectedReplay: false }, 409)
  await request('sim/simulation', { ...seed, apps: [version()] }, 422)
  assert.equal((await request('sim/health')).nba_replay.step, 1)
  assert.equal((await request('sim/apps')).length, 1)
  await request('sim/simulation', seed)
  await disabled()
  await request('sim/replay', load)
  assert.equal(
    (await request('sim/data', { query: q, expectedReplay: true })).snapshot.game.state,
    'scheduled',
  )
  await control('exit')
  await control('exit')
  await disabled()
  assert.equal((await request('sim/apps')).length, 1)
})

test('failed normal provider never falls back to replay, even with a request spanning a source switch', async (t) => {
  let calls = 0
  let unblock, started
  const blocked = new Promise((resolve) => {
    unblock = resolve
  })
  const waiting = new Promise((resolve) => {
    started = resolve
  })
  const { request } = setup(t, {
    nba: async () => {
      calls++
      started()
      await blocked
      throw Error('offline provider')
    },
  })
  const stale = request('sim/data', { query: q }, 409)
  await waiting
  await request('sim/replay', { action: 'load', app: version() })
  unblock()
  await stale
  assert.equal((await request('data', { query: q })).status, 'unavailable')
  assert.equal((await request('sim/data', { query: q })).status, 'fresh')
  await request('sim/simulation', { action: 'seed' })
  assert.equal((await request('sim/health')).data_delivery['bdl-nba'], 'web')
  assert.deepEqual(await request('sim/data', { query: q }), { status: 'unavailable' })
  assert.equal(calls, 3)
})
