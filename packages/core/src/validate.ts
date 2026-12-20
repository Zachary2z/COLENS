import { validProjection, querySelection } from './data.js'
import { AppSchema, type AppConfig, type Condition } from './schema.js'
import { limits, registry, type AppVersion, type Input, type Issue, type Result } from './contracts.js'
import { advance, migrate, resolve } from './runtime.js'

function pointer(parts: PropertyKey[]) {
  return parts.map((part) => '/' + String(part).replaceAll('~', '~0').replaceAll('/', '~1')).join('')
}

export function validate(
  input: unknown,
  available: readonly string[] = registry.capabilities,
): Result<AppConfig> {
  // Some record parsers silently drop this key. Never accept a different program by omission.
  if (input && typeof input === 'object') {
    for (const [field, value] of Object.entries(input)) {
      if (value && typeof value === 'object' && Object.hasOwn(value, '__proto__'))
        return {
          ok: false,
          issues: [
            {
              layer: 'schema',
              code: 'unsafe_key',
              path: pointer([field, '__proto__']),
              message: '禁止原型字段',
            },
          ],
        }
    }
  }
  const parsed = AppSchema.safeParse(input)
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => ({
        layer: 'schema',
        code: i.code,
        path: pointer(i.path),
        message: i.message,
      })),
    }
  const c = parsed.data
  const issues: Issue[] = []
  function fail(layer: Issue['layer'], path: string, code: string, message: string) {
    issues.push({ layer, path, code, message })
  }
  function ref(dict: object, key: string, path: string) {
    if (!Object.hasOwn(dict, key)) fail('reference', path, 'missing_ref', '找不到 ' + key)
    return Object.hasOwn(dict, key)
  }
  function variable(key: string, type: AppConfig['state'][string]['type'], path: string) {
    if (ref(c.state, key, path) && c.state[key].type !== type)
      fail('reference', path, 'wrong_type', '需要 ' + type)
  }
  function condition(w: Condition | undefined, path: string) {
    if (!w) return
    variable(w.key, 'integer', path + '/when/key')
    if (typeof w.value !== 'number') ref(c.params, w.value.param, path + '/when/value/param')
    const def = c.state[w.key]
    if (
      def?.type === 'integer' &&
      typeof def.max !== 'number' &&
      typeof w.value === 'number' &&
      w.value === resolve(c, def.max)
    )
      fail('logic', path + '/when/value', 'duplicate_bound', '请引用上限参数 ' + def.max.param)
  }
  function fits(label: string, max: number, path: string) {
    if ([...label].length > max) fail('layout', path, 'overflow', '最多 ' + max + ' 个字符')
  }
  const caps = new Set(['display', 'input', 'state'])
  fits(c.name, limits.name, '/name')
  for (const [k, v] of Object.entries(c.state)) {
    const p = '/state/' + k
    if (v.type === 'integer') {
      if (typeof v.max !== 'number') ref(c.params, v.max.param, p + '/max/param')
      if (v.min > v.initial || v.initial > resolve(c, v.max))
        fail('logic', p, 'bounds', '需要 min ≤ initial ≤ max')
    } else {
      caps.add(registry.variables[v.type].capability)
      const ids = new Set<string>()
      v.initial.forEach((step, i) => {
        const path = p + '/initial/' + i
        if (ids.has(step.id)) fail('logic', path + '/id', 'duplicate_id', '条目 ID 重复')
        ids.add(step.id)
        if ('title' in step) fits(step.title, limits.step, path + '/title')
        else fits(step.text, v.type === 'pages' ? limits.page : limits.item, path + '/text')
      })
    }
  }
  for (const [id, t] of Object.entries(c.timers)) {
    caps.add('timer')
    const p = '/timers/' + id + '/duration_source',
      src = t.duration_source
    if (src.type === 'current_step') variable(src.steps_key, 'steps', p + '/steps_key')
    else if (ref(c.params, src.key, p + '/key') && (c.params[src.key] < 1 || c.params[src.key] > 86400))
      fail('logic', '/params/' + src.key, 'duration', '时长应为 1～86400 秒')
  }
  const slots: Record<string, readonly string[]> = registry.layouts[c.layout.preset]
  const items = Object.values(c.components)
  const fields = items.flatMap((x) => (x.type === 'Data' ? [x.field] : []))
  const actions = Object.values(c.actions)
  if (c.data || fields.length || actions.some((a) => a.steps.some((s) => s.op === 'data.refresh'))) {
    const a = c.actions[c.input_bindings.primary]
    if (
      !c.data ||
      !fields.length ||
      !validProjection(c.data.source, querySelection(c.data).mode, fields) ||
      fields.length !== items.length ||
      [c.state, c.timers, c.events, c.params].some((d) => Object.keys(d).length) ||
      actions.length !== 1 ||
      !a ||
      (a.label !== undefined && a.label !== '刷新') ||
      a.when ||
      a.steps.length !== 1 ||
      a.steps[0].op !== 'data.refresh' ||
      a.steps[0].when ||
      c.input_bindings.next ||
      c.input_bindings.previous
    )
      fail(
        'logic',
        '/data',
        'binding',
        '只读数据需指定来源与对应查询参数及该模式允许的字段，全部槽位绑定不同 Data 字段，空状态，按钮名为刷新或省略，仅 primary 对应一个无条件 data.refresh',
      )
  }
  const used = new Set<string>()
  let stepKey: string | undefined, timerKey: string | undefined
  for (const [id, v] of Object.entries(c.components)) {
    const path = '/components/' + id
    if (!slots[v.slot]?.includes(v.type) || used.has(v.slot))
      fail('layout', path + '/slot', 'slot', '槽位不匹配或已占用')
    used.add(v.slot)
    caps.add(registry.components[v.type].capability)
    if ('label' in v) fits(v.label, limits.label, path + '/label')
    if (v.type === 'Metric') {
      const def = c.state[v.key]
      if (
        c.layout.preset === 'single_focus' &&
        v.show_max &&
        def?.type === 'integer' &&
        (def.min !== 0 || typeof def.max === 'number' || !(c.params[def.max.param] > 0))
      )
        fail(
          'logic',
          path + '/show_max',
          'focus_goal',
          '单指标进度需要从零起算且上限引用正目标参数，普通累计省略 show_max',
        )
      if (c.layout.preset === 'metric_list' && c.state[v.key]?.type === 'list') {
        if (!Object.values(c.components).some((item) => item.type === 'List' && item.key === v.key))
          fail('logic', path + '/key', 'list_source', '进度须引用右侧清单')
      } else variable(v.key, 'integer', path + '/key')
    } else if (v.type === 'Text' || v.type === 'List')
      variable(v.key, v.type === 'Text' ? 'pages' : 'list', path + '/key')
    else if (v.type === 'Step') {
      variable(v.steps_key, 'steps', path + '/steps_key')
      stepKey = v.steps_key
    } else if (v.type === 'Timer') {
      ref(c.timers, v.timer_id, path + '/timer_id')
      if (c.layout.preset === 'single_focus' && c.timers[v.timer_id]?.duration_source.type !== 'param')
        fail('logic', path + '/timer_id', 'focus_duration', '独立倒计时必须绑定参数时长')
      timerKey = v.timer_id
    }
  }
  for (const slot of Object.keys(slots))
    if (!used.has(slot)) fail('layout', '/components', 'missing_slot', '缺少 ' + slot)
  for (const [key, def] of Object.entries(c.state)) {
    if (
      (def.type === 'list' || def.type === 'pages') &&
      !Object.values(c.components).some((v) => (v.type === 'Text' || v.type === 'List') && v.key === key)
    )
      fail('layout', '/state/' + key, 'invisible', '内容必须绑定可见组件')
  }
  const source = timerKey && c.timers[timerKey]?.duration_source
  if (stepKey && source && source.type === 'current_step' && source.steps_key !== stepKey)
    fail('logic', '/timers/' + timerKey, 'step_source', '步骤与计时来源不同')
  let budget = 0
  for (const [key, name] of Object.entries(c.input_bindings)) {
    if (key !== 'back' && ref(c.actions, name, '/input_bindings/' + key))
      budget = Math.max(budget, c.actions[name].steps.length)
  }
  for (const [event, name] of Object.entries(c.events)) {
    const path = '/events/' + event
    ref(c.timers, event.split('.')[1], path)
    if (!ref(c.actions, name, path)) continue
    const steps = c.actions[name].steps
    budget += steps.length
    if (steps.some((s) => s.op === 'timer.start' || s.op === 'timer.toggle'))
      fail('logic', path, 'event_chain', '结束事件不能启动计时器')
  }
  if (budget > 64) fail('logic', '/events', 'budget', '同一帧最多执行 64 步')
  for (const [id, action] of Object.entries(c.actions)) {
    const base = '/actions/' + id
    if (action.label) fits(action.label, limits.action, base + '/label')
    condition(action.when, base)
    action.steps.forEach((s, i) => {
      const p = base + '/steps/' + i
      condition(s.when, p)
      const requires = registry.operationSpecs[s.op].anyOf
      // Navigation takes its capability from the referenced collection.
      if (requires.length === 1) caps.add(requires[0])
      switch (s.op) {
        case 'state.reset':
        case 'state.increment':
          variable(s.key, 'integer', p + '/key')
          break
        case 'content.next':
        case 'content.previous':
          variable(s.key, c.state[s.key]?.type === 'list' ? 'list' : 'pages', p + '/key')
          break
        case 'list.toggle':
          variable(s.key, 'list', p + '/key')
          break
        case 'step.next':
        case 'step.previous':
          variable(s.steps_key, 'steps', p + '/steps_key')
          break
        case 'timer.reset':
        case 'timer.start':
        case 'timer.toggle':
          ref(c.timers, s.timer_id, p + '/timer_id')
          break
        case 'alert.show': {
          if (s.param) ref(c.params, s.param, p + '/param')
          if (s.message.split('{value}').length !== (s.param ? 2 : 1))
            fail('logic', p + '/message', 'placeholder', '参数与占位符须一一对应')
          fits(
            s.message.replace('{value}', String(s.param && c.params[s.param])),
            limits.alert,
            p + '/message',
          )
          break
        }
        case 'log.append':
          s.payload_keys.forEach((key, j) => ref(c.state, key, p + '/payload_keys/' + j))
      }
    })
  }
  for (const [i, key] of c.required_capabilities.entries()) {
    if (!registry.capabilities.some((cap) => cap === key))
      fail('capability', '/required_capabilities/' + i, 'unsupported', '本版不支持 ' + key)
  }
  // Declared extras cannot grant rights. Always derive the effective list from the program.
  c.required_capabilities = [...caps].sort()
  for (const cap of caps)
    if (!available.includes(cap))
      fail('capability', '/required_capabilities', 'unavailable', '当前适配器不支持 ' + cap)
  return issues.length ? { ok: false, issues } : { ok: true, value: c }
}

// No user snapshot, clock, or storage enters the simulation.
export function simulate(version: AppVersion): Result<number> {
  let frames = 0
  let changed = false
  try {
    const inputs = Object.keys(version.config.input_bindings) as Input[]
    const focus =
      version.config.layout.preset === 'single_focus'
        ? Object.values(version.config.components)[0]
        : undefined
    let visibleChange = false
    for (const first of inputs.filter((i) => i !== 'back')) {
      let state = migrate(version)
      let now = 0
      for (const input of ['tick', first, 'tick', 'primary', 'next', 'previous', 'back'] as const) {
        const frame = advance(version, state, input, now)
        if (focus?.type === 'Metric' && frame.state.values[focus.key] !== state.values[focus.key])
          visibleChange = true
        if (focus?.type === 'Timer' && frame.state.timers[focus.timer_id].status === 'Running')
          visibleChange = true
        if (frame.refresh || frame.records.length || JSON.stringify(frame.state) !== JSON.stringify(state))
          changed = true
        state = frame.state
        frames++
        now += input === first ? 86400000 : 1
      }
    }
    if ((focus?.type === 'Metric' || focus?.type === 'Timer') && !visibleChange)
      throw Error('单焦点按键必须能改变所展示的指标或启动所展示的倒计时')
    // Walk each visible collection with real inputs, without touching live snapshots.
    for (const [key, def] of Object.entries(version.config.state)) {
      if (def.type !== 'pages' && def.type !== 'list') continue
      let state = migrate(version)
      function probe(op: 'content.next' | 'content.previous' | 'list.toggle', from = state) {
        const input = inputs.find((i) => {
          const action = version.config.input_bindings[i]
          return (
            i !== 'back' &&
            action &&
            version.config.actions[action].steps.some((s) => s.op === op && 'key' in s && s.key === key)
          )
        })
        if (!input) throw Error(key + ' 缺少可用输入 ' + op)
        frames++
        return advance(version, from, input, 0).state
      }
      for (const [index, item] of def.initial.entries()) {
        if (index) state = probe('content.next')
        if (state.values[key] !== index) throw Error(key + ' 无法逐项前进')
        if (def.type === 'list') {
          const once = probe('list.toggle')
          const twice = probe('list.toggle', once)
          const has = (s: typeof state) => s.checked![key].includes(item.id)
          if (
            once.values[key] !== index ||
            twice.values[key] !== index ||
            has(state) === has(once) ||
            has(state) !== has(twice)
          )
            throw Error(key + ' 需要可逆的当前项勾选')
        }
      }
      for (let i = def.initial.length - 2; i >= 0; i--) {
        state = probe('content.previous')
        if (state.values[key] !== i) throw Error(key + ' 无法逐项返回')
      }
    }
    if (!changed)
      return {
        ok: false,
        issues: [
          {
            layer: 'simulation',
            path: '/input_bindings',
            code: 'inert',
            message: '初始交互未产生状态、提醒或记录',
          },
        ],
      }
    return { ok: true, value: frames }
  } catch (e) {
    return {
      ok: false,
      issues: [{ layer: 'simulation', path: '/actions', code: 'interaction', message: String(e) }],
    }
  }
}

export function prepareVersion(input: unknown, available?: readonly string[]): Result<AppVersion> {
  if (
    !input ||
    typeof input !== 'object' ||
    !('config' in input) ||
    !('app_id' in input) ||
    !('revision' in input) ||
    typeof input.revision !== 'number' ||
    !Number.isSafeInteger(input.revision) ||
    input.revision < 1
  )
    return {
      ok: false,
      issues: [
        { layer: 'version', path: '/revision', code: 'invalid_version', message: '需要带正整数版本的配置' },
      ],
    }
  const checked = validate(input.config, available)
  if (!checked.ok) return checked
  if (input.app_id !== checked.value.app_id)
    return {
      ok: false,
      issues: [{ layer: 'version', path: '/app_id', code: 'identity', message: '配置与应用 ID 不一致' }],
    }
  const version = { app_id: input.app_id, revision: input.revision, config: checked.value }
  const run = simulate(version)
  return run.ok ? { ok: true, value: version } : run
}
