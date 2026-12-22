import assert from 'node:assert/strict'
import test from 'node:test'
import type { AppVersion } from '@lensforge/core'
import { buildDataProjectionKey } from '../src/dataProjectionKey.ts'

const routeVersion = (
  overrides: Partial<{ app_id: string; revision: number; destination: string; withData: boolean }> = {},
): AppVersion => ({
  app_id: overrides.app_id ?? 'offline_route',
  revision: overrides.revision ?? 1,
  config: {
    schema_version: '1.0',
    app_id: overrides.app_id ?? 'offline_route',
    name: '路线预览',
    required_capabilities: ['data', 'display', 'input', 'state'],
    layout: { preset: 'dual_metric' },
    ...(overrides.withData === false
      ? {}
      : {
          data: {
            source: 'amap_driving_route',
            params: {
              city: '深圳',
              origin: '深圳北站',
              destination: overrides.destination ?? '深圳湾公园南门',
              origin_coord: '114.025796,22.608443',
              destination_coord: '113.958181,22.519981',
            },
          },
        }),
    params: {},
    state: {},
    timers: {},
    components: {
      left: { type: 'Data', slot: 'left', field: 'duration' },
      right: { type: 'Data', slot: 'right', field: 'distance' },
    },
    actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
    events: {},
    input_bindings: { primary: 'refresh', back: 'system.back' },
  },
})

test('data projection key stays stable across frame ticks in the same isolated preview session', () => {
  const ver = routeVersion()
  const keyAtTick1 = buildDataProjectionKey('prod', ver, 7)
  const keyAtTick2 = buildDataProjectionKey('prod', ver, 7)
  assert.ok(keyAtTick1)
  assert.equal(keyAtTick1, keyAtTick2)
})

test('data projection key changes on new preview session, save to active, space switch, revision, app, or query change', () => {
  const v1 = routeVersion({ destination: '深圳湾公园南门' })
  const v1Iso1 = buildDataProjectionKey('prod', v1, 1)
  const v1Iso2 = buildDataProjectionKey('prod', v1, 2)
  const v1Act = buildDataProjectionKey('prod', v1, null)
  const v1Sim = buildDataProjectionKey('sim', v1, 1)
  const v1Replay = buildDataProjectionKey('replay', v1, 1)
  const v2 = buildDataProjectionKey('prod', routeVersion({ revision: 2 }), 1)
  const otherApp = buildDataProjectionKey('prod', routeVersion({ app_id: 'other_route' }), 1)
  const otherQuery = buildDataProjectionKey('prod', routeVersion({ destination: '市民中心' }), 1)

  const uniqueKeys = new Set([v1Iso1, v1Iso2, v1Act, v1Sim, v1Replay, v2, otherApp, otherQuery])
  assert.equal(uniqueKeys.size, 8)
  assert.equal(buildDataProjectionKey('prod', routeVersion({ withData: false }), 1), null)
  assert.equal(buildDataProjectionKey('prod', null, 1), null)
})
