import { describe, it, expect } from 'vitest'
import {
  createRuntime,
  prepareVersion,
  validate,
  registry,
  restoreSnapshot,
  receiveVersion,
  reviewUpdate,
  limits,
  generationSchema,
  type AppVersion,
} from '../src/index.js'
import { speech, travel, coffee, fitness } from '../src/fixtures.js'
import { copy, unwrap } from './helpers.js'

function collection(v: AppVersion, key: string) {
  const def = v.config.state[key]
  if (def.type !== 'list' && def.type !== 'pages') throw Error()
  return def.initial
}

describe('content on Schema 1.0', () => {
  it('reads both directions, stops at edges and restores the same page after edits', () => {
    const v = copy(speech)
    v.config.actions.forward.steps.push({ op: 'log.append', event: 'read', payload_keys: ['cards'] })
    const r = createRuntime(unwrap(prepareVersion(v)), () => 0)
    expect(r.dispatch('previous').view.slots.content).toMatchObject({ position: 1 })
    expect(r.dispatch('primary').records[0].payload).toEqual({ cards: 1 })
    const saved = r.snapshot()
    expect(r.dispatch('primary').view.slots.content).toMatchObject({ position: 3 })
    expect(r.dispatch('primary').records).toEqual([])
    const items = collection(v, 'cards')
    ;[items[0], items[1]] = [items[1], items[0]]
    items[0].text = '编辑后'
    const migrated = unwrap(receiveVersion(v.app_id, { ...v, revision: 2 }, saved))
    expect(createRuntime(migrated.version, () => 0, migrated).dispatch().view.slots.content).toMatchObject({
      position: 1,
      id: 'example',
      title: '编辑后',
    })
    expect(saved.state.values.cards).toBe(1)
  })
  it('uses a moving window and a single source for progress, including undo', () => {
    const r = createRuntime(travel, () => 0)
    for (let i = 0; i < 5; i++) {
      const view = r.dispatch('primary').view
      expect(view.slots.left).toMatchObject({ value: i + 1, max: 5 })
      const slot = view.slots.right
      if (slot?.type !== 'List') throw Error()
      expect(slot.rows).toHaveLength(limits.visibleRows)
      expect(slot.rows.find((x) => x.id === slot.id)?.checked).toBe(true)
      r.dispatch('next')
    }
    expect(r.dispatch('primary').view.slots.left).toMatchObject({ value: 4 })
    expect(r.dispatch('previous').view.slots.right).toMatchObject({ position: 4 })
    expect(r.dispatch('back').back).toBe(true)
    expect(r.snapshot().state.timers).toEqual({})
  })
  it('preserves both checked and unchecked overrides by id, prunes deleted ids, seeds new ids', () => {
    const v = copy(travel)
    const def = v.config.state.bag
    if (def.type !== 'list') throw Error()
    def.initial[0].checked = true
    const r = createRuntime(v, () => 0)
    r.dispatch('primary')
    r.dispatch('next')
    r.dispatch('primary')
    const old = unwrap(restoreSnapshot(v.app_id, JSON.parse(JSON.stringify(r.snapshot()))))
    const [a, b] = def.initial
    def.initial = [{ id: 'fresh', text: a.text, checked: true }, a, { ...b, text: a.text }]
    const next = unwrap(receiveVersion(v.app_id, { ...v, revision: 2 }, old))
    expect(next.state.values.bag).toBe(2)
    expect(next.state.checked?.bag).toEqual(['fresh', 'ticket'])
    def.initial.pop()
    const last = unwrap(receiveVersion(v.app_id, { ...v, revision: 3 }, next))
    expect(last.state.values.bag).toBe(1)
    expect(last.state.checked?.bag).toEqual(['fresh'])
    expect(receiveVersion(v.app_id, { ...v, revision: 2 }, next).ok).toBe(false)
    expect(receiveVersion('another', v, old).ok).toBe(false)
  })
  it('does not transfer list selection to a different collection type', () => {
    const r = createRuntime(travel, () => 0)
    r.dispatch('next')
    r.dispatch('primary')
    const v = copy(speech)
    v.app_id = v.config.app_id = travel.app_id
    const cfg = JSON.parse(JSON.stringify(v.config).replaceAll('"cards"', '"bag"'))
    const next = unwrap(receiveVersion(v.app_id, { ...v, config: cfg, revision: 2 }, r.snapshot()))
    expect(next.state.values.bag).toBe(0)
    expect(next.state.checked).toBeUndefined()
  })
  it('rejects corrupted selections against their own saved revision', () => {
    const snap = createRuntime(travel, () => 0).snapshot()
    for (const checked of [undefined, { bag: ['unknown'] }, { bag: ['keys', 'keys'] }]) {
      expect(restoreSnapshot(travel.app_id, { ...snap, state: { ...snap.state, checked } }).ok).toBe(false)
    }
  })
  it('runs a renamed collection with different inputs at maximum capacity', () => {
    const v: AppVersion = JSON.parse(JSON.stringify(travel).replaceAll('"bag"', '"bins"'))
    v.app_id = v.config.app_id = 'inventory'
    v.config.name = '分区巡检'
    v.config.input_bindings = { primary: 'forward', next: 'mark', previous: 'rewind', back: 'system.back' }
    const def = v.config.state.bins
    if (def.type !== 'list') throw Error()
    def.initial = Array.from({ length: limits.entries }, (_, i) => ({
      id: 'bin_' + i,
      text: '分区' + i,
      checked: false,
    }))
    const runtime = createRuntime(unwrap(prepareVersion(v)), () => 0)
    for (let i = 0; i < limits.entries; i++) runtime.dispatch('primary')
    const result = runtime.dispatch('next')
    expect(result.state.checked?.bins).toEqual(['bin_31'])
    expect(result.view.slots.right).toMatchObject({ position: 32, total: 32 })
    expect(result.view.slots.left).toMatchObject({ value: 1, max: 32 })
    def.initial.push({ id: 'extra', text: '越界', checked: false })
    expect(prepareVersion(v).ok).toBe(false)
  })
  it('does not change legacy configs or create list data in old snapshots', () => {
    for (const v of [coffee, fitness]) {
      const old = createRuntime(v, () => 0).snapshot()
      expect(old.state).not.toHaveProperty('checked')
      expect(unwrap(restoreSnapshot(v.app_id, old))).toEqual(old)
    }
  })
  it('protects edits with review and rejects bad content before replacement', () => {
    const v = copy(travel)
    v.revision++
    const items = collection(v, 'bag')
    items.reverse()
    expect(unwrap(reviewUpdate(travel, v)).needs_confirmation).toBe(true)
    items[0].id = items[1].id
    expect(reviewUpdate(travel, v).ok).toBe(false)
  })
  it.each([
    [speech, 'cards', limits.page],
    [travel, 'bag', limits.item],
  ] as const)('enforces code point capacity %#', (source, key, limit) => {
    const v = copy(source)
    const items = collection(v, key)
    items[0].text = '𠮷'.repeat(limit)
    expect(prepareVersion(v).ok).toBe(true)
    items[0].text += '字'
    expect(prepareVersion(v).ok).toBe(false)
    items.length = 0
    expect(prepareVersion(v).ok).toBe(false)
  })
  it('blocks hidden, mistyped or inaccessible content and invalid operations', () => {
    const c = copy(travel.config)
    expect(validate({ ...c, state: { ...c.state, orphan: c.state.bag } }).ok).toBe(false)
    expect(validate({ ...c, state: { bag: speech.config.state.cards } }).ok).toBe(false)
    c.actions.mark.steps = [{ op: 'list.toggle', key: 'missing' }]
    expect(validate(c).ok).toBe(false)
    const d = copy(speech.config)
    d.actions.forward.steps = [{ op: 'list.toggle', key: 'cards' }]
    expect(validate(d).ok).toBe(false)
  })
  it('rejects superficially active apps without reversible checks or return navigation', () => {
    const v = copy(travel)
    delete v.config.input_bindings.previous
    expect(prepareVersion(v)).toMatchObject({ ok: false, issues: [{ layer: 'simulation' }] })
    const broken = copy(travel)
    broken.config.actions.mark.steps.push({ op: 'list.toggle', key: 'bag' })
    expect(prepareVersion(broken)).toMatchObject({ ok: false, issues: [{ layer: 'simulation' }] })
  })
  it('derives capabilities even with false declarations and protects old targets', () => {
    for (const [v, cap] of [
      [travel, 'list'],
      [speech, 'text'],
    ] as const) {
      const available = registry.capabilities.filter((x) => x !== cap)
      expect(validate({ ...v.config, required_capabilities: [] }, available)).toMatchObject({
        ok: false,
        issues: [{ code: 'unavailable' }],
      })
      expect(receiveVersion(v.app_id, v, undefined, available).ok).toBe(false)
    }
  })
  it('publishes registered operations, layouts and components in generation schema', () => {
    const schema = JSON.stringify(generationSchema())
    for (const item of [
      ...registry.operations,
      ...Object.keys(registry.components),
      ...Object.keys(registry.layouts),
    ])
      expect(schema).toContain('"' + item + '"')
  })
})
