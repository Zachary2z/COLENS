import { AppSchema, registry, type AppConfig } from '@lensforge/core'

// Only supply standard controls for a single, unconditional content collection.
// Never reassign a key occupied by an independent action.
function navigation(c: AppConfig, fixes: string[]) {
  const collections = Object.values(c.components).filter((x) => x.type === 'List' || x.type === 'Text')
  if (collections.length !== 1) return
  const view = collections[0]
  if (view.type !== 'Text' && view.type !== 'List') return
  const key = view.key,
    data = c.state[key],
    bindings = c.input_bindings
  if (!data || data.type !== (view.type === 'Text' ? 'pages' : 'list') || data.initial.length < 2) return
  const actions = Object.values(c.actions)
  if (
    actions.some(
      (a) =>
        a.when ||
        a.steps.length !== 1 ||
        a.steps[0].when ||
        !('key' in a.steps[0]) ||
        a.steps[0].key !== key ||
        !['list.toggle', 'content.next', 'content.previous'].includes(a.steps[0].op),
    )
  )
    return
  const primary = c.actions[bindings.primary]?.steps[0]?.op
  if (!primary || (view.type === 'List' && primary !== 'list.toggle')) return
  for (const direction of ['next', 'previous'] as const) {
    const op = `content.${direction}` as const
    if (bindings[direction] === bindings.primary && primary === op) {
      delete bindings[direction]
      fixes.push('保留主键的 ' + op + '，去除同向重复键')
    }
    // An existing unbound action may be intentionally unreachable. Return
    // it for review instead of guessing how to wire it.
    if (bindings[direction] || actions.some((a) => a.steps[0].op === op)) continue
    const id = 'nav_' + direction
    if (
      Object.hasOwn(c.actions, id) ||
      Object.values(bindings).includes(id) ||
      !registry.inputs.includes(direction)
    )
      continue
    c.actions[id] = { steps: [{ op, key }] }
    bindings[direction] = id
    fixes.push('补充空闲键 ' + direction + ' → ' + op)
  }
}

// At the clamped maximum only, the post-increment value and the bound
// parameter are identical. Never substitute at an intermediate milestone.
function terminalReference(c: AppConfig, fixes: string[]) {
  const counters = Object.values(c.state).filter((x) => x.type === 'integer')
  if (counters.length !== 1) return
  for (const a of Object.values(c.actions)) {
    const [inc, alert] = a.steps
    if (
      a.when ||
      a.steps.length !== 2 ||
      inc.op !== 'state.increment' ||
      inc.value <= 0 ||
      inc.when ||
      alert.op !== 'alert.show' ||
      alert.param !== inc.key ||
      Object.hasOwn(c.params, inc.key) ||
      !alert.message.includes('{value}')
    )
      continue
    const d = c.state[inc.key],
      w = alert.when
    if (
      d?.type !== 'integer' ||
      typeof d.max === 'number' ||
      !Object.hasOwn(c.params, d.max.param) ||
      !w ||
      w.key !== inc.key ||
      !['eq', 'gte'].includes(w.op) ||
      typeof w.value === 'number' ||
      w.value.param !== d.max.param
    )
      continue
    alert.param = d.max.param
    fixes.push('上限处提醒引用同源参数 ' + alert.param)
  }
}

export function creationDefaults(raw: unknown, customControls = false) {
  const parsed = AppSchema.safeParse(raw)
  if (!parsed.success) return
  const fixes: string[] = []
  if (customControls !== true) navigation(parsed.data, fixes)
  terminalReference(parsed.data, fixes)
  if (fixes.length) return { config: parsed.data, fixes }
}
