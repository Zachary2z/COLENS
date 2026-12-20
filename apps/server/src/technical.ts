// No request, conversation or model description in the validation API.
// Literal tokens and exact rows are opaque user data, compared byte for byte.
import {
  AppSchema,
  advance,
  counterIntervals,
  migrate,
  prepareVersion,
  type AppVersion,
  type ExecutionTrace,
  type Issue,
  type Result,
} from '@lensforge/core'
import { completionGuard, effectIssues } from './effects.ts'
import { movedIdentity, rekeyed } from './impact.ts'
import { recordIssue } from './records.ts'
import { materialIssue, type Material } from './material.ts'
import { event } from './store.ts'

// Only lift an unambiguous standalone countdown. No inferred duration or lost references.
export function singleTimer(raw: unknown, t: ExecutionTrace) {
  const parsed = AppSchema.safeParse(raw)
  if (!parsed.success) return raw
  const c = parsed.data
  const [view] = Object.values(c.components)
  if (
    c.layout.preset !== 'single_focus' ||
    Object.keys(c.components).length !== 1 ||
    view.type !== 'Timer' ||
    view.slot !== 'content' ||
    Object.keys(c.timers).length !== 1 ||
    Object.keys(c.state).length ||
    Object.keys(c.params).length !== 1
  )
    return raw
  const timer = c.timers[view.timer_id],
    src = timer?.duration_source
  if (
    src?.type !== 'param' ||
    !Object.hasOwn(c.params, src.key) ||
    Object.values(c.actions).some((a) => a.when || a.steps.some((s) => s.when || ('param' in s && s.param)))
  )
    return raw
  c.layout.preset = 'step_card'
  c.state.sequence = {
    type: 'steps',
    initial: [{ id: 'first', title: c.name, duration: c.params[src.key] }],
  }
  c.params = {}
  timer.duration_source = { type: 'current_step', steps_key: 'sequence' }
  c.components = {
    heading: { type: 'Step', slot: 'content', steps_key: 'sequence' },
    clock: { ...view, slot: 'timer' },
  }
  event(t, 'guard', '单计时映射到单步骤 step_card')
  return c
}

// Resolve only unambiguous omissions in a newly generated config; never silently rewrite an edit.
export function normalizeCreation(v: AppVersion, t: ExecutionTrace, replay = false) {
  const config = structuredClone(v.config)
  const fixes: string[] = []
  const reachable = new Set([...Object.values(config.input_bindings), ...Object.values(config.events)])
  // A timer.toggle binding already covers pause and resume. Remove only redundant, unreachable controls.
  const toggles = Object.entries(config.actions)
    .filter(([id]) => reachable.has(id))
    .flatMap(([, a]) => a.steps.flatMap((s) => (s.op === 'timer.toggle' ? [s.timer_id] : [])))
  for (const [id, action] of Object.entries(config.actions)) {
    if (
      !reachable.has(id) &&
      action.steps.every(
        (s) => (s.op === 'timer.toggle' || s.op === 'timer.start') && toggles.includes(s.timer_id),
      )
    ) {
      delete config.actions[id]
      fixes.push('去掉已由 toggle 覆盖的未绑定计时操作')
    }
  }
  for (const a of Object.values(config.actions)) {
    const guard = replay !== true && completionGuard({ ...v, config }, a)
    if (guard) {
      a.when = guard
      fixes.push('完成动作在上限处停止，避免重复提醒与记录')
      continue
    }
    const first = a.steps[0]
    if (
      replay === true ||
      a.when ||
      first.op !== 'state.increment' ||
      first.value <= 0 ||
      first.when ||
      !a.steps.some((s) => s.op === 'log.append')
    )
      continue
    const def = config.state[first.key]
    if (
      def.type === 'integer' &&
      typeof def.max !== 'number' &&
      a.steps.some(
        (s) =>
          s.when?.key === first.key &&
          s.when.op === 'eq' &&
          JSON.stringify(s.when.value) === JSON.stringify(def.max),
      )
    ) {
      a.when = { key: first.key, op: 'lt', value: def.max }
      fixes.push('达到上限后停止重复计数及记录')
    }
  }
  if (fixes.length) event(t, 'guard', '确定性修补 · ' + fixes.join('，'))
  return prepareVersion({ ...v, config })
}
export type Integrity = { replay?: boolean; literalTokens?: string[]; history?: boolean; material?: Material }
export function validateCandidate(
  v: AppVersion,
  { history = false, material, replay = false, literalTokens }: Integrity = {},
  preserve?: AppVersion,
): Result<AppVersion> {
  const c = v.config,
    issues: Issue[] = []
  const bound = new Set([...Object.values(c.input_bindings), ...Object.values(c.events)])
  for (const key of Object.keys(c.actions))
    if (!bound.has(key))
      issues.push({
        layer: 'logic',
        path: '/actions/' + key,
        code: 'unreachable',
        message: '动作没有输入或事件入口，请将必要步骤合并到已绑定的动作',
      })
  const source = materialIssue(v, material, preserve)
  if (source) issues.push(source)
  if (preserve) {
    for (const group of ['timers', 'state'] as const) {
      const key = rekeyed(preserve.config[group], c[group])
      if (key)
        issues.push({
          layer: 'version',
          path: '/' + group + '/' + key,
          code: 'binding_identity',
          message: '相同定义的运行对象请沿用稳定键，不能仅改键丢失进度。',
        })
    }
    for (const [key, prior] of Object.entries(preserve.config.state)) {
      if (movedIdentity(prior, c.state[key]))
        issues.push({
          layer: 'version',
          path: '/state/' + key,
          code: 'item_identity',
          message: '同一集合内未变的内容必须保留原 ID，不能按位置重新编号。',
        })
    }
  }
  const missing = recordIssue(v, history === true, preserve)
  if (missing) issues.push(missing)
  const inputs = Object.values(c.input_bindings)
  if (new Set(inputs).size !== inputs.length)
    issues.push({
      layer: 'logic',
      path: '/input_bindings',
      code: 'duplicate',
      message: '输入不要重复指向同一动作，省略多余输入',
    })
  // Ordinary simulation lets the first cycle expire before the next input.
  // Also try the final increment while a previous interval is still running.
  for (const { input, name, index, id, key, max, ambiguous, bound, actionGuard } of counterIntervals(c)) {
    const path = '/actions/' + name + '/steps/' + index
    if (ambiguous) {
      issues.push({
        layer: 'logic',
        path,
        code: 'ambiguous_timer',
        message:
          '计时器 ' +
          id +
          ' 在以下动作存在不同用途的启动入口 ' +
          Object.entries(c.actions)
            .flatMap(([key, a]) =>
              a.steps
                .filter(
                  (s) =>
                    'timer_id' in s && s.timer_id === id && ['timer.start', 'timer.toggle'].includes(s.op),
                )
                .map((s) => key + ' ' + s.op),
            )
            .join('、') +
          '。独立用途请拆分计时器。关联用途在递增后的启动步骤和独立手动 toggle 上用同一计数键 lt 同一上限引用，手动控制无需递增。',
      })
      continue
    }
    const def = c.state[key]
    if (def.type !== 'integer' || max === def.min) continue
    if (typeof def.max !== 'number' && typeof bound === 'number') {
      issues.push({
        layer: 'logic',
        path: (actionGuard ? '/actions/' + name : path) + '/when/value',
        code: 'duplicate_bound',
        message: '整数条件只在当前版本等价。请使用 lt 并直接引用上限参数 ' + def.max.param,
      })
      continue
    }
    const state = migrate(v)
    state.values[key] = max - 1
    state.timers[id] = { status: 'Running', deadline_ms: 1000 }
    const end = advance(v, state, input, 0).state
    if (end.values[key] === max && end.timers[id].status !== 'Idle')
      issues.push({
        layer: 'simulation',
        path,
        code: 'terminal_timer',
        message: '提前达到上限后仍有未结束的计时。先递增，再用 lt 和该计数器的上限控制启动。',
      })
  }
  issues.push(...effectIssues(v, replay === true, literalTokens))
  return issues.length ? { ok: false, issues } : { ok: true, value: v }
}
