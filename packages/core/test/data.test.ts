import { it, expect } from 'vitest'
import {
  prepareVersion,
  createRuntime,
  projectData,
  sources,
  reviewUpdate,
  applyUpdate,
  type DataSnapshot,
} from '../src/index.js'
import { unwrap } from './helpers.js'
const query = { source: 'open-meteo', city: '北京' } as const
const input = {
  app_id: 'sky',
  revision: 1,
  config: {
    app_id: 'sky',
    schema_version: '1.0',
    name: '读数',
    data: query,
    state: {},
    layout: { preset: 'single_focus' },
    components: {
      a: { type: 'Data', field: 'temperature_2m', slot: 'content' },
    },
    actions: { load: { steps: [{ op: 'data.refresh' }] } },
    input_bindings: { primary: 'load' },
  },
}
const v = unwrap(prepareVersion(input))
it('derives the data capability and emits a refresh only on demand', () => {
  expect(v.config.required_capabilities).toContain('data')
  const r = createRuntime(v, () => 0)
  const snap = r.snapshot()
  expect(r.dispatch().refresh).toBeUndefined()
  expect(r.dispatch('primary').refresh).toBe(true)
  expect(r.dispatch().refresh).toBeUndefined()
  expect(r.snapshot()).toEqual(snap)
  expect(r.dispatch('back').back).toBe(true)
})
it('formats signed values, rejects duplicate fields and preserves unknowns', () => {
  const view = createRuntime(v, () => 0).dispatch().view
  const snapshot: DataSnapshot = {
    query,
    fetched_ms: 0,
    values: { temperature_2m: { value: -1.5, time_ms: 0 } },
  }
  expect(projectData(view, v.config, { status: 'fresh', snapshot }, 1).slots.content).toMatchObject({
    display: '-1.5°C',
    time: '模型 08:00',
  })
  expect(view.slots.content).toMatchObject({ display: '—' })
  expect(
    prepareVersion({
      ...input,
      config: {
        ...input.config,
        layout: { preset: 'dual_metric' },
        components: {
          a: { ...input.config.components.a, slot: 'left' },
          b: { ...input.config.components.a, slot: 'right' },
        },
      },
    }).ok,
  ).toBe(false)
  for (const field of Object.keys(sources[query.source].fields))
    expect(
      prepareVersion({
        ...input,
        config: {
          ...input.config,
          components: { a: { ...input.config.components.a, field } },
        },
      }).ok,
    ).toBe(true)
})
it('changing source parameters remains a reviewed revision with separate snapshots', () => {
  const edited = {
    ...input,
    revision: 2,
    config: { ...input.config, data: { ...query, city: '广州' } },
  }
  const old = createRuntime(v, () => 0).snapshot()
  const review = unwrap(reviewUpdate(v, edited))
  expect(review.needs_confirmation).toBe(true)
  expect(applyUpdate(old, edited).ok).toBe(false)
  expect(unwrap(applyUpdate(old, edited, {}, review)).version.config.data?.city).toBe('广州')
  expect(old.version.config.data?.city).toBe('北京')
})

import { nextDataRefreshMs } from '../src/index.js'
it('schedules at model and forecast boundaries with cooldown and bounded retries', () => {
  const fresh = {
    status: 'fresh',
    snapshot: { query, fetched_ms: 890000, values: {} },
  } as const
  expect(nextDataRefreshMs(query, fresh, 890000)).toBe(10000)
  expect(nextDataRefreshMs(query, fresh, 899000)).toBe(5000)
  expect(nextDataRefreshMs(query, { ...fresh, snapshot: { query, fetched_ms: 0, values: {} } }, 0)).toBe(
    300000,
  )
  expect(
    nextDataRefreshMs(
      query,
      {
        ...fresh,
        snapshot: {
          query,
          fetched_ms: 0,
          values: {
            precipitation_probability: { time_ms: 0, end_ms: 70000, value: 0 },
          },
        },
      },
      0,
    ),
  ).toBe(70000)
  expect(nextDataRefreshMs(query, undefined, 0, 1)).toBe(30000)
  expect(nextDataRefreshMs(query, { ...fresh, status: 'stale' }, 0, 2)).toBe(60000)
  expect(nextDataRefreshMs(query, undefined, 0, 12)).toBe(300000)
  expect(nextDataRefreshMs({ ...query, city: '广州' }, fresh, 890000)).toBe(30000)
})

import { dataFace } from '../src/index.js'
it('keeps name, separates units and coalesces equal observation times, including passive refresh', () => {
  const raw = createRuntime(v, () => 0).dispatch().view
  const snapshot: DataSnapshot = {
    query,
    fetched_ms: 60000,
    values: {
      temperature_2m: { value: -5.2, time_ms: 0 },
      wind_speed_10m: { value: 102, time_ms: 0 },
    },
  }
  const config = {
    ...v.config,
    components: {
      a: { ...input.config.components.a, slot: 'left' },
      b: { type: 'Data', slot: 'right', field: 'wind_speed_10m' },
    },
  } as typeof v.config
  const view = projectData({ ...raw, slots: {} }, config, { status: 'fresh', snapshot }, 60000)
  const face = dataFace(view, 'dynamic', 'none')!
  expect(face.readings.map((x) => [x.value, x.unit])).toEqual([
    ['-5.2', '°C'],
    ['102.0', 'km/h'],
  ])
  expect(face.context).toBe('估算 08:00')
  expect(face.caption).toContain('更新 08:01')
  expect(dataFace(view, 'dynamic', 'auto')).toEqual(face)
  expect(dataFace(view, 'dynamic', 'manual')?.context).toContain('刷新中')
  expect(dataFace(raw, 'dynamic', 'initial')?.context).toBe('正在获取')
  expect(dataFace(raw, 'snapshot', 'none')?.context).toBe('请重新同步')
  expect(
    dataFace(projectData(raw, v.config, { status: 'stale', snapshot }, 70000), 'dynamic', 'none')?.context,
  ).toContain('旧数据')
  expect(dataFace(view, 'simulation', 'none')?.caption).toContain('模拟回放')
})

it('keeps a forecast window with its value and renders simultaneous fetch/model minutes once', () => {
  const cfg = unwrap(
    prepareVersion({
      ...input,
      config: {
        ...input.config,
        name: '早间速览',
        layout: { preset: 'dual_metric' },
        components: {
          a: { type: 'Data', field: 'precipitation_probability', slot: 'left' },
          b: { type: 'Data', field: 'temperature_2m', slot: 'right' },
        },
      },
    }),
  )
  const raw = createRuntime(cfg, () => 0).dispatch().view
  const snapshot: DataSnapshot = {
    query,
    fetched_ms: 0,
    values: {
      precipitation_probability: { value: 30, time_ms: 0, end_ms: 3600000 },
      temperature_2m: { value: 24, time_ms: 0 },
    },
  }
  const face = dataFace(projectData(raw, cfg.config, { status: 'fresh', snapshot }, 1), 'dynamic', 'none')!
  expect(face.readings[0].label).toContain('预报 08:00–09:00')
  expect(face.readings[1].label).toContain('估算 08:00')
  expect(face.caption).toContain('北京')
  const same = dataFace(
    projectData(createRuntime(v, () => 0).dispatch().view, v.config, { status: 'fresh', snapshot }, 1),
    'dynamic',
    'none',
  )!
  expect(same.context).toBe('')
  expect(same.caption).toContain('估算与更新 08:00')
})
