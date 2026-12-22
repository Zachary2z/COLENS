import {
  fieldLabel,
  resolve,
  reviewUpdate,
  dataSubject,
  canonical,
  type Action,
  type AppConfig,
  type AppVersion,
  type Review,
  type Variable,
} from '@lensforge/core'

export type Change = Pick<Review, 'base' | 'candidate' | 'diff'>
export type Summary = { lines: string[]; retained: string[] }
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const quote = (name: string) => '「' + name + '」'
const keys = (a: object, b: object) => new Set([...Object.keys(a), ...Object.keys(b)])
function rows(v?: Variable) {
  return !v || v.type === 'integer'
    ? []
    : v.initial.map((x) => ({
        id: x.id,
        name: 'title' in x ? x.title + ' · ' + x.duration + ' 秒' : x.text,
        checked: 'checked' in x && x.checked,
      }))
}
function trigger(c: AppConfig, input: string, action?: Action) {
  const timer = Object.values(c.components).find(
    (x) => x.type === 'Timer' && input === 'timer.' + x.timer_id + '.finished',
  )
  if (timer?.type === 'Timer') return timer.label + '结束'
  if (action?.label) return quote(action.label)
  return input === 'primary'
    ? '按下表冠'
    : input === 'next'
      ? '向后切换'
      : input === 'previous'
        ? '向前切换'
        : '计时结束'
}
function query(c: AppConfig) {
  const d = c.data
  return !d
    ? ''
    : 'params' in d
      ? [d.source, canonical(d.params), d.mode].filter(Boolean).join(' · ')
      : dataSubject(d)
}
const logs = (a?: Action) => a?.steps.filter((x) => x.op === 'log.append') ?? []
const other = (a?: Action) => a?.steps.filter((x) => x.op !== 'log.append') ?? []
function actions(c: AppConfig) {
  return Object.fromEntries(
    Object.entries({ ...c.input_bindings, ...c.events }).map(([input, id]) => [input, c.actions[id]]),
  )
}

// Verify the exact server review before describing a proposal. Never reconstruct
// removed values from patch offsets or the assistant's explanation.
export function describeChange(stable: AppVersion, change: Change): Summary | null {
  const { base, candidate, diff } = change
  if (stable.app_id !== base.app_id || stable.revision !== base.revision) return null
  const verified = reviewUpdate(stable, candidate)
  if (!verified.ok || !equal(verified.value.diff, diff)) return null
  const a = stable.config,
    b = verified.value.candidate.config
  const lines = new Set<string>(),
    retained = new Set<string>()
  if (a.name !== b.name) lines.add('应用改名为' + quote(b.name))
  for (const k of keys(a.state, b.state)) {
    const old = a.state[k],
      next = b.state[k]
    if (equal(old, next)) continue
    if (old && old.type !== next?.type)
      lines.add(
        '原有' + { integer: '计数', list: '勾选', pages: '阅读', steps: '步骤' }[old.type] + '进度无法沿用',
      )
    if (next?.type === 'integer' && !equal(old, next))
      lines.add('计数范围 ' + next.min + ' 至 ' + resolve(b, next.max) + '，超出范围的进度将调整')
    const before = rows(old),
      after = rows(next)
    const prev = new Map(before.map((r) => [r.id, r])),
      now = new Map(after.map((r) => [r.id, r]))
    const removed = before.filter((x) => !now.has(x.id)),
      added = after.filter((x) => !prev.has(x.id))
    if (removed.length) lines.add('移除' + removed.map((x) => quote(x.name)).join('、'))
    if (added.length) lines.add('新增' + added.map((x) => quote(x.name)).join('、'))
    const kept = after.filter((x) => prev.has(x.id))
    for (const item of kept) {
      const was = prev.get(item.id)!
      if (was.name !== item.name) lines.add(quote(was.name) + '改为' + quote(item.name))
      if (was.checked !== item.checked)
        lines.add(quote(item.name) + (item.checked ? '默认勾选' : '默认不勾选'))
    }
    if (
      !equal(
        before.filter((x) => now.has(x.id)).map((x) => x.id),
        kept.map((x) => x.id),
      )
    )
      lines.add('重新排序 · ' + after.map((x) => x.name).join(' → '))
    if (kept.length && old?.type === next?.type)
      retained.add(
        old.type === 'list'
          ? kept.length + ' 项保留原有勾选状态'
          : '保留 ' + kept.length + ' 项，当前位置若仍在则继续显示',
      )
  }
  for (const key of keys(a.params, b.params)) {
    if (a.params[key] === b.params[key]) continue
    const timer = Object.values(b.timers).some(
      (x) => x.duration_source.type === 'param' && x.duration_source.key === key,
    )
    const count = Object.values(b.state).find(
      (x) => x.type === 'integer' && typeof x.max === 'object' && x.max.param === key,
    )
    const label = timer ? '默认时长（秒）' : count ? '计数上限' : '参数'
    lines.add(label + ' ' + (a.params[key] ?? '未设置') + ' → ' + (b.params[key] ?? '移除'))
    if (count && b.params[key] < a.params[key]) lines.add('超过新上限的进度将调整至 ' + b.params[key])
  }
  const oldActions = actions(a),
    newActions = actions(b)
  for (const input of keys(oldActions, newActions)) {
    const old = oldActions[input],
      next = newActions[input]
    if (equal(old, next)) continue
    const title = trigger(a, input, old || next)
    if (!equal(logs(old), logs(next))) {
      lines.add(
        !logs(next).length
          ? '停止记录' + title
          : !logs(old).length
            ? '开始记录' + title
            : '调整' + title + '的记录方式',
      )
      retained.add('已有记录保留')
      for (const [key, action] of Object.entries(newActions)) {
        if (key !== input && logs(action).length && equal(oldActions[key], action))
          retained.add(trigger(b, key, action) + '仍会记录')
      }
    }
    if (!next || !old) lines.add((next ? '新增操作 · ' : '移除操作 · ') + title)
    else if (
      !equal(other(old), other(next)) ||
      !equal(old.when, next.when) ||
      (equal(logs(old), logs(next)) && !equal(old.steps, next.steps))
    ) {
      const names = {
        'state.reset': '恢复初始计数',
        'state.increment': '计数',
        'step.next': '下一步',
        'step.previous': '上一步',
        'content.next': '向后翻页',
        'content.previous': '向前翻页',
        'list.toggle': '勾选',
        'timer.start': '开始计时',
        'timer.reset': '重置计时',
        'timer.toggle': '切换计时',
        'alert.show': '提醒',
        'data.refresh': '刷新数据',
      }
      const missing = other(old)
        .filter((s) => !other(next).some((x) => x.op === s.op))
        .map((s) => names[s.op])
      const added = other(next)
        .filter((s) => !other(old).some((x) => x.op === s.op))
        .map((s) => names[s.op])
      if (missing.length) lines.add(title + '移除' + missing.join('、'))
      if (added.length) lines.add(title + '新增' + added.join('、'))
      if (!missing.length && !added.length) lines.add(title + '的操作或触发顺序有变化，请先试用')
    } else if (old.label !== next.label) lines.add(title + '改为' + trigger(b, input, next))
  }
  if (
    equal(a.state, b.state) &&
    equal(a.params, b.params) &&
    equal(a.timers, b.timers) &&
    equal(a.components, b.components) &&
    equal(
      [...keys(oldActions, newActions)].map((k) => [oldActions[k]?.when, other(oldActions[k])]),
      [...keys(oldActions, newActions)].map((k) => [newActions[k]?.when, other(newActions[k])]),
    ) &&
    Object.keys(oldActions).some((k) => !equal(logs(oldActions[k]), logs(newActions[k])))
  )
    retained.add('其他操作和进度不变')
  if (!equal(a.timers, b.timers)) lines.add('计时设置变化，原计时可能无法延续')
  if (!equal(a.data, b.data)) lines.add('数据来源或查询对象调整为' + (query(b) || '不再使用外部数据'))
  if (!equal(a.layout, b.layout)) lines.add('调整显示布局')
  if (!equal(a.components, b.components)) {
    const fields = (c: AppConfig) =>
      Object.values(c.components).map((x) =>
        x.type === 'Data'
          ? fieldLabel(c.data?.source, x.field)
          : 'label' in x
            ? x.label
            : { Text: '正文', Step: '步骤', List: '清单' }[x.type],
      )
    lines.add('显示内容 · ' + fields(b).join('、'))
  }
  if (!lines.size) lines.add('内部配置有调整，请先试用并核对实际效果')
  return { lines: [...lines], retained: [...retained] }
}
