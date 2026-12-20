import { createHash } from 'node:crypto'
import { resolve, type AppVersion, type Review, type Variable } from '@lensforge/core'

// A proposal is immutable. Recheck both snapshots, including the actual patch,
// even when the next revision number has not changed.
export function reviewKey(base: AppVersion, review: Review) {
  return createHash('sha256')
    .update(JSON.stringify([base, review]))
    .digest('hex')
}
function entries(def?: Variable) {
  if (!def || def.type === 'integer') return []
  return def.initial.map((row) => ({ id: row.id, text: 'title' in row ? row.title : row.text }))
}

// Only material actually bound to visible components, in display order.
// This is configuration content, not an assertion about local HUD progress.
export function visibleContent(version: AppVersion) {
  const { components, state } = version.config
  const groups = []
  for (const c of Object.values(components)) {
    if (c.type !== 'List' && c.type !== 'Step' && c.type !== 'Text') continue
    const rows = entries(state[c.type === 'Step' ? c.steps_key : c.key])
    groups.push({ kind: c.type, count: rows.length, items: rows.map((row) => row.text) })
  }
  return groups.length ? groups : undefined
}

// A deleted ID may disappear, but unchanged content must not inherit a
// different item's focus or checked state through positional renumbering.
export function movedIdentity(before: Variable, after?: Variable) {
  if (before.type !== after?.type) return false
  const rows = entries(after)
  const prior = entries(before)
  return rows.some(
    (row) =>
      prior.some(
        (old) => old.text === row.text && !rows.some((x) => x.id === old.id && x.text === old.text),
      ) && !prior.some((old) => old.id === row.id && old.text === row.text),
  )
}
function bindings(v: AppVersion) {
  const c = v.config
  return Object.entries({ ...c.input_bindings, ...c.events }).flatMap(([input, id]) => {
    const a = c.actions[id]
    if (!a) return []
    return a.steps.map((step, i) => {
      // An order change matters when a read now observes different writes.
      const reads = new Set(step.op === 'log.append' ? step.payload_keys : [])
      if (step.when) reads.add(step.when.key)
      const precedingWrites = a.steps
        .slice(0, i)
        .filter(
          (s) =>
            ('key' in s && reads.has(s.key)) ||
            ('steps_key' in s && reads.has(s.steps_key)) ||
            ('timer_id' in s && 'timer_id' in step && s.timer_id === step.timer_id),
        )
      return { input, label: a.label, when: a.when, step, precedingWrites }
    })
  })
}

// Only compare versioned configuration. No request text or client snapshot
// is needed, and a missing future emission never deletes stored user data.
export function impact(base: AppVersion, next: AppVersion) {
  const a = base.config,
    b = next.config
  const collections = []
  const resets: string[] = []
  const limits = []
  for (const [key, prev] of Object.entries(a.state)) {
    const cur = b.state[key]
    if (cur?.type !== prev.type) resets.push(key)
    if (prev.type === 'integer') {
      if (cur?.type === 'integer' && (cur.min > prev.min || resolve(b, cur.max) < resolve(a, prev.max)))
        limits.push({ key, min: cur.min, max: resolve(b, cur.max) })
      continue
    }
    const was = entries(prev),
      now = entries(cur?.type === prev.type ? cur : undefined)
    if (JSON.stringify(was) === JSON.stringify(now)) continue
    collections.push({
      key,
      type: prev.type,
      removed: was.filter((x) => !now.some((y) => x.id === y.id)),
      retained: now.filter((x) => was.some((y) => x.id === y.id && x.text === y.text)),
      added: now.filter((x) => !was.some((y) => x.id === y.id)),
      changed: now.flatMap((x) => {
        const prior = was.find((y) => y.id === x.id)
        return prior && prior.text !== x.text ? [{ ...x, before: prior.text }] : []
      }),
    })
  }
  const old = bindings(base),
    remaining = bindings(next)
  const removedEffects = old.filter(({ input, when, step, precedingWrites }) => {
    const i = remaining.findIndex(
      (x) =>
        x.input === input &&
        JSON.stringify([when, step, precedingWrites]) === JSON.stringify([x.when, x.step, x.precedingWrites]),
    )
    if (i < 0) return true
    remaining.splice(i, 1)
    return false
  })
  const logs = (v: AppVersion) => bindings(v).filter((x) => x.step.op === 'log.append')
  const changedTimers = Object.keys(a.timers).filter(
    (k) => b.timers[k] && JSON.stringify(a.timers[k]) !== JSON.stringify(b.timers[k]),
  )
  const components = Object.entries(a.components).flatMap(([id, before]) => {
    const after = b.components[id]
    return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ id, before, after: after ?? null }]
  })
  return {
    collections,
    resets,
    limits,
    components,
    changedTimers,
    removedTimers: Object.keys(a.timers).filter((k) => !b.timers[k]),
    removedEffects,
    addedEffects: remaining,
    logsAfter: logs(next),
    historicalRecords: 'unchanged',
  }
}

// Reject identity-only migrations. Genuinely removed variables are reported,
// not treated as new variables with a replacement key.
export function rekeyed(before: Record<string, unknown>, after: Record<string, unknown>) {
  return Object.keys(before).find(
    (key) =>
      !Object.hasOwn(after, key) &&
      Object.keys(after).some(
        (id) => !Object.hasOwn(before, id) && JSON.stringify(before[key]) === JSON.stringify(after[id]),
      ),
  )
}

// Unsigned UI metadata only. Never feed it back into the editable request.
export function changeNotice(change: ReturnType<typeof impact>) {
  const notices: string[] = []
  for (const group of change.collections) {
    if (group.removed.length)
      notices.push('移除 ' + group.removed.map((x) => '「' + x.text + '」').join('、'))
    for (const item of group.changed) notices.push('「' + item.before + '」改为「' + item.text + '」')
  }
  for (const { input, label, step } of change.removedEffects) {
    if (step.op !== 'log.append') continue
    const retained = change.logsAfter.some(
      (x) => x.input === input && x.step.op === 'log.append' && x.step.event === step.event,
    )
    const trigger = label || (input.endsWith('.finished') ? '计时到期' : '按键操作')
    notices.push('「' + trigger + '」' + (retained ? '记录方式变化' : '停止原记录') + '，历史记录不删除')
  }
  if (change.resets.length || change.removedTimers.length || change.changedTimers.length)
    notices.push('部分进度或计时状态可能无法迁移')
  for (const limit of change.limits)
    notices.push('超出新范围的数值将限制在 ' + limit.min + ' 至 ' + limit.max)
  return notices.join('；')
}
