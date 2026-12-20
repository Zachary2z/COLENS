import assert from 'node:assert/strict'
import test from 'node:test'
import { syncBadgeInfo } from '../src/format.ts'

test('simulation overrides preview, saved and delivery hints; normal trial retains its save gate', () => {
  const trial = { status: 'preview', app_id: 'demo' }
  for (const sync of [trial, undefined, { status: 'saved' }]) {
    for (const isolated of [true, false]) {
      const badge = syncBadgeInfo(sync, true, isolated, {
        simulationMode: true,
        dataKind: 'dynamic',
      })
      assert.equal(badge.canSync, false)
      assert.equal(badge.buttonText, '模拟区不可同步')
      assert.doesNotMatch(badge.syncLabel, /后可同步/)
      if (isolated || sync === trial) assert.equal(badge.savedLabel, '预览中')
    }
  }
  const normal = syncBadgeInfo(trial, true, true)
  assert.equal(normal.canSync, false)
  assert.match(normal.syncLabel, /确认保存后可同步/)
})

test('version-bound web restrictions precede preview hints and retire with the incompatible version', async () => {
  const { resolveDataSyncMode } = await import('../src/format.ts')
  const { fitness } = await import('@lensforge/core/fixtures')
  const web = structuredClone(fitness)
  web.config.actions.reset = { steps: [{ op: 'state.reset', key: 'sets' }] }
  const summary = { app_id: web.app_id, revision: 1, delivery: 'web' }
  assert.equal(resolveDataSyncMode(web, null), 'web')
  assert.equal(resolveDataSyncMode(undefined, null, false, summary), 'web')
  assert.equal(resolveDataSyncMode({ ...fitness, revision: 2 }, null, false, summary), 'normal')
  for (const preview of [true, false]) {
    const badge = syncBadgeInfo(undefined, true, preview, { dataKind: 'web' })
    assert.equal(badge.canSync, false)
    assert.match(badge.syncLabel, /仅网页可用/)
    assert.doesNotMatch(badge.syncLabel, /可同步/)
  }
})

test('an idle connection does not revoke an applied revision', async () => {
  const { deviceConnectionInfo } = await import('../src/format.ts')
  const sync = {
    status: 'applied',
    target: { app_id: 'example', revision: 4 },
    proof: 'readback',
  }
  assert.match(syncBadgeInfo(sync, false, false, { dataKind: 'snapshot' }).syncLabel, /v4 已读回.*重发/)
  assert.equal(deviceConnectionInfo(false, sync).shortLabel, '连接未确认')
})

test('saved version and readback are distinct from live connection and web refresh', () => {
  const target = { app_id: 'scene', revision: 7 }
  const saved = syncBadgeInfo({ status: 'saved', target }, false, false, { dataKind: 'snapshot' })
  assert.match(saved.syncLabel, /v7 已保存.*重新同步/)
  assert.doesNotMatch(saved.syncLabel, /已同步|已读回/)
  const applied = { status: 'applied', target, proof: 'readback' }
  assert.deepEqual(syncBadgeInfo(applied, false, false), syncBadgeInfo(applied, true, false))
})
