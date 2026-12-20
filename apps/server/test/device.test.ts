import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, request } from 'node:https'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { Store, trace } from '../src/store.ts'
import { deviceServer } from '../src/device.ts'
import { Library } from '../../rayneo-rapp/product/store.ts'
import { fitness, coffee } from '@lensforge/core/fixtures'

test('isolated HTTPS, two versions, exact receipts, migration and recovery', async (t) => {
  const db = new Store(':memory:')
  const token = randomBytes(32).toString('hex')
  const app = deviceServer(db, token)
  await app.ready()
  // Test-only certificate and private key in memory. Use a trusted CA only on this client.
  const pem = execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      '-',
      '-out',
      '-',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const cert = pem.slice(pem.indexOf('-----BEGIN CERTIFICATE'))
  const server = createServer({ key: pem, cert }, (req, res) => app.routing(req, res))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  t.after(async () => {
    server.close()
    await app.close()
    db.db.close()
  })
  const call = (path, body?, auth = token) =>
    new Promise((resolve, reject) => {
      const r = request(
        {
          host: '127.0.0.1',
          port,
          path,
          ca: cert,
          method: body ? 'POST' : 'GET',
          headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json' },
        },
        (res) => {
          let text = ''
          res.on('data', (data) => (text += data))
          res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(text) }))
        },
      )
      r.on('error', reject)
      r.end(body ? JSON.stringify(body) : undefined)
    })
  assert.equal((await call('/current', null, 'bad')).status, 401)
  assert.equal((await call('/api/apps')).status, 404)
  let saved = ''
  const lib = new Library(async (data) => {
    saved = data
  })
  const target = { app_id: fitness.app_id, revision: 1 }
  db.save(fitness, trace())
  db.sync(target, true)
  const first = (await call('/current')).delivery
  const ack = await lib.install(first, 0)
  assert.equal((await call('/ack', { ...ack, revision: 2 })).status, 409)
  assert.equal((await call('/ack', ack)).proof, 'ack')
  assert.equal((await call('/ack', ack)).proof, 'ack')
  for (let i = 0; i < 3; i++) await lib.dispatch('primary', i)
  const before = saved
  const v = {
    ...fitness,
    revision: 2,
    config: { ...fitness.config, params: { target: 8, rest_seconds: 60 } },
  }
  db.save(v, trace())
  db.sync({ ...target, revision: 2 }, true)
  assert.equal((await call('/ack', ack)).status, 409)
  const second = (await call('/current')).delivery
  await assert.rejects(lib.install({ ...second, version: { ...v, config: {} } }, 100))
  assert.equal(before, saved)
  assert.equal(lib.current.version.revision, 1)
  const failed = await call('/ack', { ...target, delivery_id: second.delivery_id, revision: 2, ok: false })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.lastApplied.revision, 1)
  db.sync({ ...target, revision: 2 }, true)
  const retry = (await call('/current')).delivery
  const restarted = new Library(async (data) => {
    saved = data
  })
  restarted.restore(saved)
  const ack2 = await restarted.install(retry, 1000)
  assert.equal(restarted.frame.state.values.sets, 3)
  assert.equal(restarted.frame.view.slots.left.max, 8)
  assert.equal(restarted.frame.state.timers.rest.deadline_ms, 90002)
  assert.equal((await call('/ack', ack2)).proof, 'ack')
  await restarted.dispatch('primary', 1100)
  assert.equal(restarted.frame.view.slots.right.seconds, 60)
  assert.equal(restarted.data.records.length, 4)
  assert.equal((await call('/current')).delivery, null)
  assert.equal(db.list()[0].sync.status, 'applied')
})
test('failed storage and offline mode retain last local state', async () => {
  let fail = false
  const lib = new Library(async () => {
    if (fail) throw Error('full')
  })
  await lib.install({ delivery_id: 'one', version: coffee }, 0)
  await lib.dispatch('primary', 0)
  fail = true
  await assert.rejects(lib.install({ delivery_id: 'two', version: fitness }, 1))
  assert.equal(lib.current.version.app_id, coffee.app_id)
  await lib.dispatch('tick', 251)
  assert.equal(lib.frame.view.slots.timer.remaining_ms, 29749)
})
test('ack timeout keeps the previous version and a retry uses another delivery ID', (t) => {
  const store = new Store(':memory:')
  t.after(() => store.db.close())
  store.save(fitness, trace())
  const first = { app_id: fitness.app_id, revision: 1 }
  store.sync(first, true)
  store.ack(store.current().delivery_id, first, true)
  const second = { ...first, revision: 2 }
  store.save({ ...fitness, ...second }, trace())
  store.sync(second, true)
  const old = store.delivery(first.app_id).ticket
  store.db
    .prepare('UPDATE deliveries SET data=? WHERE app=?')
    .run(JSON.stringify({ ...old, expires: Date.now() - 1 }), first.app_id)
  const failure = store.list()[0].sync
  assert.equal(failure.status, 'failed')
  assert.deepEqual(failure.lastApplied, first)
  assert.throws(() => store.ack(old.delivery_id, second, true))
  store.sync(second, true)
  assert.notEqual(store.current().delivery_id, old.delivery_id)
})

test('Library cancels a completed interval on install or final input, including after exit and restore', async () => {
  const version = structuredClone(fitness)
  const a = version.config.actions.complete_set
  a.steps[2].when = a.when
  for (const lower of [false, true]) {
    let saved = ''
    const save = async (json) => {
      saved = json
    }
    const lib = new Library(save)
    await lib.install({ version, delivery_id: 'first' }, 0)
    for (let i = 0; i < 4; i++) await lib.dispatch('primary', i)
    const running = saved
    if (lower) {
      const next = structuredClone(version)
      next.revision++
      next.config.params.target = 4
      await lib.install({ version: next, delivery_id: 'lower' }, 90004)
    } else await lib.dispatch('primary', 10)
    assert.equal(lib.current.state.timers.rest.status, 'Idle')
    assert.equal(
      lib.frame.records.some((x) => x.event === 'rest_done'),
      false,
    )
    await lib.dispatch('back', 90005)
    const reopened = new Library(save)
    reopened.restore(saved)
    await reopened.dispatch('tick', 100000, version.app_id)
    assert.equal(reopened.frame.view.alert, undefined)
    await reopened.dispatch('primary', 100001)
    assert.equal(reopened.data.records.length, lower ? 4 : 5)
    const legacy = JSON.parse(running)
    legacy.apps[0].state.values.sets = 5
    reopened.restore(JSON.stringify(legacy))
    await reopened.dispatch('tick', 100002)
    assert.equal(reopened.frame.view.alert, undefined)
    assert.equal(reopened.frame.state.timers.rest.status, 'Idle')
    assert.equal(reopened.frame.records.length, 0)
  }
})
