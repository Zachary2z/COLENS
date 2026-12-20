import {
  advance,
  migrate,
  resolve,
  type AppVersion,
  type Input,
  type Issue,
  type Action,
} from '@lensforge/core'

// Only a newly generated, single-purpose increment can receive a whole-action guard.
export function completionGuard(v: AppVersion, a: Action) {
  const c = v.config,
    first = a.steps[0]
  if (a.when || first.op !== 'state.increment' || first.value <= 0 || first.when) return
  const d = c.state[first.key]
  if (d.type !== 'integer') return
  const max = d.max
  const same = (w: Action['when']) => w?.key === first.key && JSON.stringify(w.value) === JSON.stringify(max)
  const notice = a.steps[1]
  if (a.steps.length === 2 && notice.op === 'alert.show' && same(notice.when) && notice.when?.op === 'gte')
    return { key: first.key, op: 'lt' as const, value: max }
  if (!a.steps.some((s) => s.op === 'alert.show' && same(s.when) && s.when?.op === 'eq')) return
  const starts = a.steps.filter((s) => s.op === 'timer.start' && same(s.when) && s.when?.op === 'lt')
  if (
    a.steps
      .slice(1)
      .every(
        (s) =>
          (s.op === 'alert.show' && same(s.when) && s.when?.op === 'eq') ||
          (s.op === 'log.append' && s.payload_keys.includes(first.key)) ||
          starts.includes(s) ||
          (s.op === 'timer.reset' && starts.some((t) => t.op === 'timer.start' && t.timer_id === s.timer_id)),
      )
  )
    return { key: first.key, op: 'lt' as const, value: max }
}

// A boundary return terminates the whole action. For unconditional navigation
// track the range of cursors still able to reach the next operation.
export function effectIssues(v: AppVersion, replay = false, literals: readonly string[] = []) {
  const c = v.config,
    issues: Issue[] = []
  // Only alert.show interpolates values. Static content and literal examples
  // must remain printable. The runtime substitutes one {value} with param.
  for (const [name, a] of Object.entries(c.actions))
    for (const [index, x] of a.steps.entries()) {
      if (x.op !== 'alert.show') continue
      const rendered = x.param ? x.message.replace('{value}', String(c.params[x.param])) : x.message
      for (const [token] of rendered.matchAll(/(?:\$?\{\{?\s*[\p{L}_][\p{L}\p{N}_.-]*\s*\}\}?)/gu)) {
        if (literals.includes(token)) continue
        issues.push({
          layer: 'logic',
          code: 'unresolved_placeholder',
          path: '/actions/' + name + '/steps/' + index + '/message',
          message: '显示时将残留 ' + token + '。只允许 {value} 配合已声明的 param，或改为不含变量的文字。',
        })
        break
      }
    }
  for (const [input, id] of Object.entries(c.input_bindings)) {
    const a = c.actions[id]
    if (!a) continue
    const ranges = new Map<string, [number, number]>()
    for (const [i, s] of a.steps.entries()) {
      const path = '/actions/' + id + '/steps/' + i
      if (
        s.op === 'step.next' ||
        s.op === 'step.previous' ||
        s.op === 'content.next' ||
        s.op === 'content.previous'
      ) {
        const key = 'steps_key' in s ? s.steps_key : s.key
        const d = c.state[key]
        if (d.type === 'integer') continue
        const end = d.initial.length - 1
        const [lo, hi] = ranges.get(key) ?? [0, end]
        const delta = s.op.endsWith('.next') ? 1 : -1
        const next: [number, number] = [Math.max(0, lo + delta), Math.min(end, hi + delta)]
        if (s.when) {
          ranges.set(key, [Math.min(lo, next[0]), Math.max(hi, next[1])])
          continue
        }
        if (next[0] > next[1] && i + 1 < a.steps.length) {
          issues.push({
            layer: 'simulation',
            code: 'blocked_effect',
            path,
            message:
              input +
              ' 的 ' +
              s.op +
              ' 必然越界并中止后续 ' +
              a.steps
                .slice(i + 1)
                .map((x) => x.op)
                .join('、') +
              '。移除无效导航，将必要动作直接绑定到可用输入。计数联动倒计时用 Metric 和 Timer。',
          })
          break
        }
        ranges.set(key, next)
      }
      if (s.op !== 'state.increment' || s.value <= 0) continue
      const d = c.state[s.key]
      if (d.type !== 'integer') continue
      const max = resolve(c, d.max)
      if (max <= d.min) continue
      const alerts = a.steps.filter((x) => x.op === 'alert.show')
      const visible = Object.values(c.components).some(
        (x) => x.type === 'Metric' && x.key === s.key && x.show_max,
      )
      const coupled = a.steps.some(
        (x) =>
          (x.op === 'timer.start' || x.op === 'timer.toggle') &&
          x.when?.key === s.key &&
          ['lt', 'lte'].includes(x.when.op) &&
          resolve(c, x.when.value) + Number(x.when.op === 'lte') === max,
      )
      // A displayed goal or the end of a linked interval is independent of
      // the (possibly missing) predicate on the completion effect.
      const bounded = a.when?.key === s.key && a.when.op === 'lt' && resolve(c, a.when.value) === max
      const inferCompletion = alerts.some(
        (x) => x.when?.key === s.key && ['eq', 'gte'].includes(x.when.op) && resolve(c, x.when.value) === max,
      )
      if ((visible || coupled || bounded) && inferCompletion) {
        const failure = checkTransition(v, input as Input, s.key, s.value, max, a)
        if (failure)
          issues.push({
            layer: 'simulation',
            code: 'completion_transition',
            path,
            message: failure + '。递增后按目标条件单独显示达标提示，普通反馈和阶段提示请使用不同内容。',
          })
      }
      const state = migrate(v)
      state.values[s.key] = Math.max(d.min, max - s.value)
      const end = advance(v, state, input as Input, 0)
      if (end.state.values[s.key] !== max || !end.view.alert) continue
      const after = { ...end.state }
      delete after.alert
      const repeat = advance(v, after, input as Input, 1)
      if (repeat.state.values[s.key] !== max || repeat.view.alert !== end.view.alert) continue
      if (
        !a.steps.some(
          (x) =>
            x.op === 'alert.show' &&
            x.when?.key === s.key &&
            ['eq', 'gte'].includes(x.when.op) &&
            resolve(c, x.when.value) === max,
        )
      )
        continue
      if (repeat.records.length || !replay)
        issues.push({
          layer: 'simulation',
          code: 'repeated_completion',
          path,
          message:
            input +
            ' 在达到上限后再次输入重复触发完成提示。请对完成动作增加递增前 lt 上限条件，重置和独立操作另行绑定。',
        })
    }
    issues.push(...linkedTargets(v, input as Input, id))
  }
  return issues
}

// A timer restricted to the unfinished side and a completion alert on the
// opposite side jointly identify a boundary. A milestone alone does not.
function linkedTargets(v: AppVersion, input: Input, id: string): Issue[] {
  const c = v.config,
    a = c.actions[id],
    issues: Issue[] = []
  for (const [index, op] of a.steps.entries()) {
    if (op.op !== 'state.increment' || op.value <= 0) continue
    const key = op.key,
      d = c.state[key]
    if (d.type !== 'integer') continue
    const max = resolve(c, d.max)
    for (const start of a.steps) {
      if (
        (start.op !== 'timer.start' && start.op !== 'timer.toggle') ||
        start.when?.key !== key ||
        !['lt', 'lte'].includes(start.when.op)
      )
        continue
      const bound = start.when.value
      const target = resolve(c, bound) + (start.when.op === 'lte' ? 1 : 0)
      const finish = a.steps.find(
        (x) =>
          x.op === 'alert.show' &&
          x.when?.key === key &&
          ['eq', 'gte', 'gt'].includes(x.when.op) &&
          resolve(c, x.when.value) + (x.when.op === 'gt' ? 1 : 0) === target,
      )
      if (!finish?.when || target <= d.min) continue
      // Independent milestone counters may intentionally continue. A separately
      // reset interval with no displayed denominator can be valid in that case.
      const ongoing = max > target
      const denominator = Object.values(c.components).some(
        (x) => x.type === 'Metric' && x.key === key && x.show_max,
      )

      const failures: string[] = []
      const path = '/actions/' + id + '/steps/' + index
      const value = finish.when.value
      const refs = [d.max, bound, value]
      const named = refs.filter((x) => typeof x !== 'number')
      if (max !== target && (!ongoing || denominator))
        failures.push('达标条件为 ' + target + '，状态上限为 ' + max + '，无法保证进度分母及关联计时一致')
      else if (
        max === target &&
        typeof d.max !== 'number' &&
        named.length &&
        (named.length !== refs.length || named.some((x) => x.param !== named[0].param))
      )
        failures.push('达标、计时与上限依赖不同引用，版本调整后可能分离')
      const timer = start.timer_id
      const state = migrate(v)
      state.values[key] = Math.max(d.min, target - op.value)
      state.timers[timer] = { status: 'Running', deadline_ms: 1000 }
      const end = advance(v, state, input, 0)
      if (end.state.values[key] < target || !end.view.alert) failures.push('跨越目标时未达标或未提示')
      const restored = migrate(v, { version: v, state: end.state })
      if (
        restored.timers[timer].status === 'Running' ||
        restored.timers[timer].status === 'Paused' ||
        advance(v, restored, 'tick', 1001).view.alert
      )
        failures.push('提前达标后恢复仍有旧周期或迟到提醒')
      const repeat = advance(v, restored, input, 1)
      if (
        (!ongoing && (repeat.state.values[key] > end.state.values[key] || repeat.records.length)) ||
        (repeat.view.alert === end.view.alert && !!end.view.alert)
      )
        failures.push('达标后再次输入仍递增、记录或重复提示')
      if (failures.length)
        issues.push({
          layer: 'simulation',
          path,
          code: 'goal_conflict',
          message:
            failures.join('。') +
            '。请让整数 max、动作级 lt、递增后的 timer.start lt 与完成提醒 eq 共用同一目标参数。若仅为可越过的里程碑，请明确区分独立计时和里程碑。',
        })
    }
  }
  return issues
}

// Probe only reachable stride positions and the neighbourhood of action predicates.
// Compare the final visible effect, not the presence of any alert in a step.
function checkTransition(
  v: AppVersion,
  input: Input,
  key: string,
  stride: number,
  max: number,
  action: Action,
) {
  const initial = migrate(v).values[key]
  const last = Math.ceil((max - initial) / stride) - 1
  if (last < 0) return
  const run = (index: number) => {
    const state = migrate(v)
    state.values[key] = initial + index * stride
    return advance(v, state, input, 0)
  }
  const end = run(last)
  if (end.state.values[key] !== max || !end.view.alert) return '绑定上限的提醒在首次达到边界时未显示'
  const probes = new Set([0, Math.floor(last / 2), last - 1])
  for (const step of action.steps) {
    if (step.op !== 'alert.show' || step.when?.key !== key) continue
    const at = Math.floor((resolve(v.config, step.when.value) - initial) / stride)
    for (const delta of [-2, -1, 0, 1]) probes.add(at + delta)
  }

  for (const index of probes) {
    if (index < 0 || index >= last) continue
    const mid = run(index)
    if (mid.state.values[key] >= max || !mid.view.alert) continue
    if (mid.view.alert === end.view.alert)
      return '计数为 ' + mid.state.values[key] + ' 时已显示与达标时相同的提示'
  }
}

// Stateless, bounded probes. No natural language or model labels are inputs.
export function runtimeEvidence(v: AppVersion) {
  const c = v.config
  const initial = migrate(v)
  const frame = ({ view, records }: ReturnType<typeof advance>) => ({ view, records })
  return Object.entries(c.input_bindings)
    .filter(([key]) => key !== 'back')
    .map(([key, id]) => {
      const input = key as Input
      const first = advance(v, structuredClone(initial), input, 0)
      // A single frame only proves the current viewport. Replay navigation
      // from the same fresh snapshot and expose focus and actual window IDs.
      const navigation = []
      if (c.actions[id].steps.some((s) => s.op === 'content.next' || s.op === 'step.next')) {
        let step = first
        const limit = Math.max(
          0,
          ...Object.values(c.state).map((d) => (d.type === 'integer' ? 0 : d.initial.length)),
        )
        for (let count = 1; count < limit; count++) {
          const focus = Object.entries(step.view.slots).flatMap(([slot, v]) =>
            v.type === 'Text' || v.type === 'Step' || v.type === 'List'
              ? [
                  {
                    slot,
                    position: v.position,
                    total: v.total,
                    title: v.title,
                    visible_ids: v.type === 'List' ? v.rows.map((r) => r.id) : undefined,
                  },
                ]
              : [],
          )
          if (!focus.length) break
          navigation.push({ count, focus })
          if (focus.every((f) => f.position === f.total)) break
          step = advance(v, structuredClone(step.state), input, count)
        }
      }
      const edges = c.actions[id].steps.flatMap((step) => {
        if (step.op !== 'state.increment' || step.value <= 0) return []
        const def = c.state[step.key]
        if (def.type !== 'integer') return []
        const max = resolve(c, def.max)
        const start = initial.values[step.key]
        const before = start + Math.max(0, Math.ceil((max - start) / step.value) - 1) * step.value
        const at = (n: number) =>
          advance(v, { ...structuredClone(initial), values: { ...initial.values, [step.key]: n } }, input, 0)
        const end = at(before)
        const after = structuredClone(end.state)
        delete after.alert
        return [
          {
            key: step.key,
            before,
            penultimate: before > start ? frame(at(before - step.value)) : undefined,
            edge: frame(end),
            repeat: frame(advance(v, after, input, 1)),
          },
        ]
      })
      const reopen = migrate(v, { version: v, state: first.state })
      return {
        from: 'fresh_snapshot',
        input,
        ...frame(first),
        ...(navigation.length && { navigation }),
        after_input: { values: first.state.values, checked: first.state.checked },
        after_reopen: { values: reopen.values, checked: reopen.checked },
        edges,
      }
    })
}

// Each branch runs on a clone; never seed the user's actual runtime.
export function lifecycleEvidence(v: AppVersion) {
  const c = v.config
  const inputs = (['primary', 'next', 'previous'] as const).filter((i) => c.input_bindings[i])
  const initial = migrate(v)
  function run(state: typeof initial, input: Input | 'tick', at: number) {
    const out = advance(v, structuredClone(state), input, at)
    return { input, at, state: out.state, events: out.records.map((r) => r.event) }
  }
  const paths = inputs.flatMap((input) => {
    const steps = c.actions[c.input_bindings[input]!].steps
    const first = run(initial, input, 0)
    const controls = inputs.flatMap((control) => {
      if (!c.actions[c.input_bindings[control]!].steps.some((s) => s.op === 'timer.toggle')) return []
      const pause = run(first.state, control, 1)
      if (!Object.values(pause.state.timers).some((t) => t.status === 'Paused')) return []
      const reopened = migrate(v, { version: v, state: pause.state })
      return [{ pause, reopened, resume: run(reopened, control, 2) }]
    })
    const boundaries = steps
      .flatMap((step) => {
        if (step.op !== 'state.increment' || step.value <= 0) return []
        const d = c.state[step.key]
        if (d.type !== 'integer') return []
        const near = structuredClone(first.state)
        near.values[step.key] = Math.max(d.min, resolve(c, d.max) - step.value)
        const edge = run(near, input, 1)
        const reopened = migrate(v, { version: v, state: edge.state })
        const deadline = Math.max(
          1,
          ...Object.values(near.timers).map((t) => (t.status === 'Running' ? t.deadline_ms : 0)),
        )
        return [
          {
            near,
            edge,
            reopened,
            after_deadline: run(reopened, 'tick', deadline + 1),
            controls_after_edge: inputs.map((i) => run(reopened, i, 2)),
          },
        ]
      })
      .slice(0, 2)
    return controls.length || boundaries.length ? [{ first, controls, boundaries }] : []
  })
  return paths.length ? { initial, paths } : undefined
}
