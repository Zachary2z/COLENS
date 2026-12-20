import { advance, migrate, resolve, type AppVersion, type Input, type Issue } from '@lensforge/core'

// For each count input, sample reachable increments and both sides of its
// predicates. A log elsewhere (including a timer callback) cannot prove it.
export function recordIssue(v: AppVersion, required: boolean, base?: AppVersion): Issue | undefined {
  const c = v.config
  const fail = (reason: string, path = '/actions'): Issue => ({
    layer: 'simulation',
    path,
    code: 'missing_record',
    message: reason + '。计数逐次留存时，在递增后的同一动作执行一次 log.append，payload_keys 包含该计数键。',
  })
  let logged = false
  for (const [input, name] of Object.entries({ ...c.input_bindings, ...c.events })) {
    if (input === 'back') continue
    const action = c.actions[name]
    const timer = Object.keys(c.timers).find((id) => input === 'timer.' + id + '.finished')
    const run = (state = migrate(v)) => {
      if (!timer) return advance(v, state, input as Input, 0)
      return advance(
        v,
        { ...state, timers: { ...state.timers, [timer]: { status: 'Running', deadline_ms: 0 } } },
        'tick',
        0,
      )
    }
    const first = run()
    if (!timer)
      logged ||= !!(first.records.length || advance(v, first.state, 'tick', 86400000).records.length)
    for (const step of action.steps) {
      if (step.op !== 'state.increment') continue
      const { key, value } = step
      // Bind the contract to the trigger, state and event, never the action dictionary key.
      const events = action.steps.flatMap((s) =>
        s.op === 'log.append' && s.payload_keys.includes(key) ? [s.event] : [],
      )
      const old = base?.config
      const oldName = old && { ...old.input_bindings, ...old.events }[input]
      const prior = oldName && old?.actions[oldName]
      const retained =
        prior && prior.steps.some((s) => s.op === 'state.increment' && s.key === key && s.value > 0)
          ? prior.steps.flatMap((s) =>
              s.op === 'log.append' &&
              !s.when &&
              s.payload_keys.includes(key) &&
              action.steps.some(
                (x) =>
                  x.op === 'log.append' && !x.when && x.event === s.event && x.payload_keys.includes(key),
              )
                ? [s.event]
                : [],
            )
          : []
      // An absent emitter is a reviewable removal. Any actual emission observing
      // this increment must carry its resulting value, including renamed events.
      const each = value > 0 && ((required && !timer) || retained.length > 0)
      if (!each && !events.length) continue
      const d = c.state[key]
      if (d.type !== 'integer') continue
      const max = resolve(c, d.max)
      const limit = value > 0 ? max : d.min
      // A decrement may first become usable after a different input.
      const origin = !each && d.initial === limit ? (value > 0 ? d.min : max) : d.initial
      const last = Math.ceil((limit - origin) / value) - 1
      const probes = new Set([0, 1, Math.floor(last / 2), last])
      const goal = Object.values(c.components).some((x) => x.type === 'Metric' && x.key === key && x.show_max)
      for (const { when } of [action, ...action.steps]) {
        if (when?.key !== key) continue
        const at = Math.floor((resolve(c, when.value) - origin) / value)
        for (const delta of [-2, -1, 0, 1]) probes.add(at + delta)
      }
      let seen = false
      const values = new Set([...probes].filter((n) => n >= 0 && n <= last).map((n) => origin + n * value))
      for (const start of values) {
        const state = migrate(v)
        state.values[key] = start
        const frame = run(state)
        const current = frame.state.values[key]
        if ((current - start) * value <= 0) continue
        const records = frame.records.filter((r) => Object.hasOwn(r.payload, key))
        if (
          records.some((r) => r.payload[key] !== current) ||
          (each && (records.length !== 1 || retained.some((event) => records[0].event !== event)))
        )
          return fail(
            input + ' 使 ' + key + ' 变为 ' + current + '，未写入唯一对应的新值',
            '/actions/' + name,
          )
        if (
          each &&
          !timer &&
          goal &&
          current === max &&
          run(frame.state).records.some((r) => Object.hasOwn(r.payload, key))
        )
          return fail(input + ' 达标后重复输入仍产生记录', '/actions/' + name)
        seen = true
        if (!timer) logged ||= records.length > 0
      }
      if (each && !seen) return fail('未能验证 ' + key + ' 的有效增量和对应记录')
    }
  }
  if (required && !logged) return fail('实际输入和到期均未产生记录')
}
