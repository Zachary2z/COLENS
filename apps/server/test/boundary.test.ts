import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fitness, gallery, speech, travel, coffee } from '@lensforge/core/fixtures'
import { createRuntime, prepareVersion } from '@lensforge/core'
import { validateCandidate, normalizeCreation } from '../src/agent.ts'
import { trace } from '../src/store.ts'
import { needsOfferSummary } from '../src/feedback.ts'

function inspection(target = 7, limit = 31) {
  const c = structuredClone(fitness.config)
  c.name = '样片复核'
  c.params = { quota: target, pause: 13 }
  c.timers = { cool: { duration_source: { type: 'param', key: 'pause' } } }
  c.state = { pieces: { type: 'integer', initial: 0, min: 0, max: limit ?? { param: 'quota' } } }
  c.components = {
    a: { type: 'Metric', slot: 'left', key: 'pieces', label: '样片', show_max: true },
    b: { type: 'Timer', slot: 'right', label: '间隔', timer_id: 'cool' },
  }
  const upper = { key: 'pieces', op: 'lt', value: { param: 'quota' } }
  c.actions = {
    scan: {
      label: '确认',
      steps: [
        { op: 'state.increment', key: 'pieces', value: 1 },
        { op: 'timer.start', timer_id: 'cool', when: upper },
        { op: 'alert.show', message: '已完成', auto_dismiss_ms: 2000, when: { ...upper, op: 'gte' } },
      ],
    },
    end: { steps: [{ op: 'alert.show', message: '继续复核', auto_dismiss_ms: 2000 }] },
  }
  c.input_bindings = { primary: 'scan' }
  c.events = { 'timer.cool.finished': 'end' }
  delete c.required_capabilities
  const ret = prepareVersion({ ...fitness, config: c })
  assert.ok(ret.ok)
  return ret.value
}
test('linked completion target, denominator, late callback and resume across renamed parameters', () => {
  for (const n of [3, 7, 11]) {
    const v = inspection(n)
    const bad = validateCandidate(v)
    assert.ok(
      bad.issues.some(
        (i) => i.code === 'goal_conflict' && /分母/.test(i.message) && /旧周期/.test(i.message),
      ),
    )
    const rt = createRuntime(v, () => 0)
    for (let i = 0; i < n; i++) rt.dispatch('primary')
    assert.equal(createRuntime(v, () => 14000, rt.snapshot()).dispatch().view.alert, '继续复核')
    const ok = inspection(n, null)
    ok.config.actions.scan.when = { key: 'pieces', op: 'lt', value: { param: 'quota' } }
    assert.ok(validateCandidate(ok).ok)
    const fixed = createRuntime(ok, () => 0)
    for (let i = 0; i < n; i++) fixed.dispatch('primary')
    const restored = createRuntime(ok, () => 14000, fixed.snapshot())
    assert.equal(restored.dispatch().view.alert, undefined)
    assert.equal(restored.dispatch('primary').view.alert, undefined)
    assert.equal(restored.snapshot().state.values.pieces, n)
  }
})
test('independent milestone can be exceeded, reset is legal, duplicate reference is not a shared bound', () => {
  const v = inspection(6, 22),
    a = v.config.actions.scan
  v.config.components.a.show_max = false
  a.steps[2].when.op = 'eq'
  a.steps.splice(1, 0, { op: 'timer.reset', timer_id: 'cool' })
  // Reaching a milestone clears the prior interval explicitly.
  assert.ok(validateCandidate(v).ok)
  const run = createRuntime(v, () => 0)
  for (let i = 0; i < 7; i++) run.dispatch('primary')
  assert.equal(run.snapshot().state.values.pieces, 7)
  const conflict = inspection(6, null)
  conflict.config.params.other = 6
  conflict.config.actions.scan.steps[1].when.value = { param: 'other' }
  assert.ok(validateCandidate(conflict).issues.some((i) => i.code === 'goal_conflict'))
  assert.ok(validateCandidate(gallery).ok)
})
test('alert rendering rejects unresolved interpolation while literal math and static pages survive', () => {
  for (const token of ['{quota}', '${unknown}', '{{amount}}', '{数量}']) {
    const v = structuredClone(fitness)
    v.config.actions.rest_done.steps[0].message = '当前 ' + token
    assert.ok(validateCandidate(v).issues.some((i) => i.code === 'unresolved_placeholder'))
  }
  const v = structuredClone(fitness)
  v.config.actions.rest_done.steps[0].message = '集合 {1,2}'
  assert.ok(validateCandidate(v).ok)
  v.config.actions.rest_done.steps[0].message = '集合 {x}'
  assert.ok(validateCandidate(v, { literalTokens: ['{x}'] }).ok, '显示字面量 {x}')
  const page = structuredClone(speech)
  page.config.state.cards.initial[0].text = '语法示例 {x}'
  assert.ok(validateCandidate(page).ok)
})
test('unclosed multi-clause replies use the verified offer only when the explanation lacks grounding', () => {
  assert.ok(needsOfferSummary('你手里拿着材料，可以尝试', '按页阅读操作顺序', { cardOnly: true }))
  for (const s of [
    '好',
    '可以',
    '拿着材料，也能按页阅读',
    '先把材料分段，再大声练习。',
    '这里的“内容，示例”',
  ])
    assert.equal(needsOfferSummary(s, '按页阅读操作顺序', { cardOnly: false }), false)
})

// Product assertions use actual Core observations, independent of the wording.
function observes(v, expected) {
  if (!validateCandidate(v).ok) return false
  let now = 0
  const clock = createRuntime(v, () => now)
  clock.dispatch('primary')
  now += 13001
  const expiry = !!clock.dispatch().view.alert
  const rt = createRuntime(v, () => now)
  const alerts = Array.from(
    { length: Math.ceil(v.config.params.quota / v.config.actions.scan.steps[0].value) },
    () => {
      now += 1100
      return rt.dispatch('primary').view.alert
    },
  )
  const end = alerts.pop()
  const facts = {
    terminal: !!end && end === '已完成' && !alerts.includes(end),
    silent: !end,
    stage: alerts.some(Boolean),
    expiry,
    perInput: !!end && alerts.every(Boolean),
  }
  return Object.entries(expected).every(([k, value]) => facts[k] === value)
}
test('terminal effects are distinct from intermediate feedback at sampled and predicate boundaries', () => {
  for (const target of [8, 27, 113]) {
    const v = inspection(target, null)
    const a = v.config.actions.scan
    a.when = { key: 'pieces', op: 'lt', value: { param: 'quota' } }
    a.steps[0].value = 2
    const goal = '达到目标后提示'
    const final = a.steps.at(-1)
    const where = final.when
    for (const when of [
      undefined,
      { ...where, op: 'lt' },
      { ...where, op: 'gte', value: 4 },
      { ...where, op: 'eq', value: 4 },
    ]) {
      final.when = when
      const changed = prepareVersion(v)
      assert.ok(changed.ok)
      assert.ok(!observes(changed.value, { terminal: true }), goal)
    }
    final.when = where
    const progress = { op: 'alert.show', message: '已接收', auto_dismiss_ms: 1000 }
    const stage = { ...progress, when: { key: 'pieces', op: 'eq', value: 4 }, message: '首批已送检' }
    a.steps.splice(1, 0, progress, stage)
    assert.ok(observes(v, { terminal: true }), goal)
    const rt = createRuntime(v, () => 0)
    assert.equal(rt.dispatch('primary').view.alert, progress.message)
    assert.equal(rt.dispatch('primary').view.alert, stage.message)
    for (let i = 4; i < target; i += 2) rt.dispatch('primary')
    assert.equal(rt.snapshot().state.alert.message, final.message)
    stage.message = final.message
    assert.ok(!observes(v, { terminal: true }), goal)
    a.steps.splice(2, 1)
    a.steps.pop()
    assert.ok(observes(v, { perInput: true }), '每次操作都要反馈')
    assert.ok(!observes(v, { terminal: true }), goal)
  }
})
test('no goal and independent milestones can use ordinary feedback', () => {
  const v = structuredClone(gallery)
  v.config.actions.enter.steps.push({ op: 'alert.show', message: '已入场', auto_dismiss_ms: 1000 })
  assert.ok(validateCandidate(v).ok)
  const stage = inspection(12, null)
  stage.config.actions.scan.steps.at(-1).when = { key: 'pieces', op: 'eq', value: 3 }
  assert.ok(validateCandidate(stage).ok)
})

test('explicit event history, live totals and recovery are different requirements', () => {
  const v = inspection(11, null)
  v.config.actions.scan.when = { key: 'pieces', op: 'lt', value: { param: 'quota' } }
  for (const text of ['记录当前数量', '记录复核次数，重新进入恢复进度', '只看累计件数，不需要记录'])
    assert.ok(validateCandidate(v).ok, text)
  for (const text of ['逐次记录复核结果', '给每次按键留存日志', '记录当前数量，另外要完成记录'])
    assert.ok(
      validateCandidate(v, { history: true }).issues.some((i) => i.code === 'missing_record'),
      text,
    )
})

test('independent completion, expiry and milestone constraints on a bounded inspection', () => {
  for (const n of [7, 19]) {
    const v = inspection(n, null)
    const a = v.config.actions.scan
    a.when = { key: 'pieces', op: 'lt', value: { param: 'quota' } }
    const silent = structuredClone(v)
    silent.config.actions.scan.steps.pop()
    for (const request of [
      '到时提醒，达到目标不要提醒',
      '最后一件不用提示，计时结束仍需提醒',
      '静默结束',
      '不要在最后一件提醒',
      '达标时保持安静，不再提示',
      '到期需要提示但最后一件无需提示',
    ]) {
      assert.ok(observes(silent, { silent: true }), request)
      assert.ok(!observes(v, { silent: true }), request)
    }
    for (const c of [v, silent]) assert.ok(observes(c, { expiry: true }), '倒计时到期提醒')
    assert.ok(!observes(silent, { terminal: true }), '达标时提示')
    const stage = {
      op: 'alert.show',
      message: '中途检查',
      auto_dismiss_ms: 1000,
      when: { key: 'pieces', op: 'eq', value: 3 },
    }
    silent.config.actions.scan.steps.push(stage)
    assert.ok(observes(silent, { stage: true, silent: true }), '中途提醒，达标静默')
    assert.ok(!observes(silent, { stage: false, silent: true }), '中途不要提醒，达标静默')
    const noExpiry = structuredClone(v)
    noExpiry.config.events = {}
    delete noExpiry.config.actions.end
    assert.ok(observes(noExpiry, { expiry: false, terminal: true }), '倒计时结束不要提示，达到上限时提醒')
    assert.ok(!observes(v, { expiry: false, terminal: true }), '倒计时结束不要提示，达到上限时提醒')
    assert.ok(!observes(noExpiry, { expiry: true, terminal: true }), '到期提醒，最后一件完成也提示')
  }
})

test('per-operation retention checks emitted values at intermediate and terminal inputs, unrelated logs do not count', () => {
  const required = '每核验一件，记一笔，同时显示进度。'
  const record = { op: 'log.append', event: 'accepted', payload_keys: ['pieces'] }
  for (const goal of [4, 13, 49]) {
    const v = inspection(goal, null)
    const action = v.config.actions.scan
    action.when = { key: 'pieces', op: 'lt', value: { param: 'quota' } }
    action.steps[0].value = 2
    v.config.actions.end.steps.push(record)
    const test = (pass) => {
      const candidate = prepareVersion(v)
      assert.ok(candidate.ok)
      const result = validateCandidate(candidate.value, { history: true })
      if (pass) assert.ok(result.ok, JSON.stringify(result))
      else
        assert.ok(
          result.issues.some((i) => i.code === 'missing_record'),
          required,
        )
    }
    test(false)
    action.steps.unshift(record)
    test(false)
    action.steps.shift()
    action.steps.splice(1, 0, { ...record, when: { key: 'pieces', op: 'lt', value: { param: 'quota' } } })
    test(false)
    action.steps[1] = { ...record, when: { key: 'pieces', op: 'gt', value: 2 } }
    test(false)
    action.steps[1] = record
    test(true)
    action.steps.push(record)
    test(false)
  }
})
test('plain totals do not imply individual history, ordinary logging must be observable', () => {
  const plain = structuredClone(gallery)
  for (const text of [
    '显示当前总数，退出后恢复',
    '只记录当前数量，不用记一笔',
    '只显示累计数字，不用每次都记一笔',
    '只记录累计数量，不保留逐条记录',
    '持续记录累计件数',
    '只看总数，不需要逐次保存',
  ]) {
    assert.ok(validateCandidate(plain).ok, text)
  }
  for (const text of [
    '按一次就记一笔',
    '每次计数都保留一条明细',
    '每次核验都要留档',
    '逐笔登记',
    '保留每次入场的记录',
  ]) {
    assert.ok(!validateCandidate(plain, { history: true }).ok, text)
  }
})

test('verbatim validation follows visible checklist rows and step navigation, including the last item', () => {
  for (const base of [travel, coffee]) {
    const v = structuredClone(base)
    const items = Object.values(v.config.state).find((s) => s.type === 'list' || s.type === 'steps').initial
    const body = items.map((x) => x.text ?? x.title).join('\n')
    const text = '每行逐字显示。正文：' + body
    assert.ok(validateCandidate(v, { material: { mode: 'verbatim', body, separate: true } }).ok)
    const last = items.at(-1)
    if ('title' in last) last.title = '替换'
    else last.text = '替换'
    assert.ok(
      validateCandidate(v, { material: { mode: 'verbatim', body, separate: true } }).issues.some(
        (e) => e.code === 'material_mismatch',
      ),
    )
  }
})

test('local literal additions require an unchanged visible prefix and exact new material', async () => {
  const { materialIssue } = await import('../src/material.ts')
  const literal = { mode: 'verbatim', body: '核对索引', separate: false, retain_prefix: true }
  for (const base of [speech, travel]) {
    const v = structuredClone(base)
    const entries = Object.values(v.config.state).find((x) => ['list', 'pages'].includes(x.type)).initial
    entries.push({ id: 'more', text: literal.body })
    assert.equal(materialIssue(v, literal, base), undefined)
    assert.equal(materialIssue(v, { ...literal, retain_prefix: false }, base)?.code, 'material_mismatch')
    for (const [item, field] of [
      [entries[0], 'id'],
      [entries[0], 'text'],
      [entries.at(-1), 'text'],
    ]) {
      const old = item[field]
      item[field] = 'changed'
      assert.equal(materialIssue(v, literal, base)?.code, 'material_mismatch')
      item[field] = old
    }
  }
})

test('edit evidence compares new and changed visible material independently of retained row positions', async () => {
  const { materialIssue } = await import('../src/material.ts')
  for (const base of [travel, speech, coffee]) {
    const v = structuredClone(base)
    const entries = Object.values(v.config.state).find((s) =>
      ['list', 'pages', 'steps'].includes(s.type),
    ).initial
    const field = 'title' in entries[0] ? 'title' : 'text'
    const extra = ['登记归还', '清点份数']
    entries.unshift(entries.pop())
    entries.push(...extra.map((text, i) => ({ ...entries[0], id: 'added_' + i, [field]: text })))
    const material = { mode: 'enumeration', agreed: extra, fragment: extra.join('\n'), checklist: false }
    assert.equal(materialIssue(v, material, base), undefined)
    assert.equal(materialIssue(v, material)?.code, 'material_mismatch')
    assert.equal(materialIssue(v, { ...material, agreed: entries.map((x) => x[field]) }, base), undefined)
    assert.equal(
      materialIssue(v, { ...material, agreed: extra.toReversed() }, base)?.code,
      'material_mismatch',
    )
    entries[0][field] = '其他内容'
    assert.equal(materialIssue(v, material, base)?.code, 'material_mismatch')
  }
})
