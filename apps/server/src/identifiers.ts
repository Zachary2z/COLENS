// Only visit schema-defined ID positions in a detached JSON tree. Never fold
// display strings, capabilities, operations, external log names or system keys.
type Row = Record<string, unknown>
const row = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x)
const fold = (s: string) => (/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(s) ? s.toLowerCase() : s)

export function normalizeIdentifiers(raw: unknown, editing: boolean) {
  if (!row(raw)) return
  const c = structuredClone(raw)
  const changes: string[] = []
  let ambiguous = false
  function rename(path: string, from: string, to: string) {
    if (from !== to) changes.push(path + ' ' + from + ' → ' + to)
  }
  function declarations(group: string, active = true) {
    const source = c[group],
      keys = new Set<string>()
    if (row(source) && active) {
      const entries = Object.entries(source).map(([key, value]) => {
        const id = fold(key)
        if (keys.has(id)) ambiguous = true
        keys.add(id)
        rename(group, key, id)
        return [id, value]
      })
      c[group] = Object.fromEntries(entries)
    }
    return (value: unknown) => {
      if (typeof value !== 'string') return value
      const id = fold(value)
      if (!keys.has(id)) return value
      rename(group + ' 引用', value, id)
      return id
    }
  }
  // Persistent identities are only allocated on creation. Let the ordinary
  // validation/repair path handle malformed state or item IDs on edits.
  const action = declarations('actions'),
    state = declarations('state', !editing)
  const timer = declarations('timers', !editing),
    param = declarations('params', !editing)
  declarations('components')
  const rows = (value: unknown) => (row(value) ? Object.values(value).filter(row) : [])
  function amount(x: unknown) {
    if (row(x) && 'param' in x) x.param = param(x.param)
  }
  function condition(x: unknown) {
    if (!row(x)) return
    if ('key' in x) x.key = state(x.key)
    amount(x.value)
  }
  function references(x: Row) {
    if ('timer_id' in x) x.timer_id = timer(x.timer_id)
    if ('steps_key' in x) x.steps_key = state(x.steps_key)
    if ('key' in x) x.key = state(x.key)
  }
  for (const item of rows(c.components)) references(item)
  for (const spec of rows(c.timers)) {
    const src = spec.duration_source
    if (!row(src)) continue
    if (src.type === 'param' && 'key' in src) src.key = param(src.key)
    if ('steps_key' in src) src.steps_key = state(src.steps_key)
  }
  for (const variable of rows(c.state)) {
    amount(variable.max)
    if (editing || !Array.isArray(variable.initial)) continue
    const ids = new Set<string>()
    for (const entry of variable.initial) {
      if (!row(entry) || typeof entry.id !== 'string') continue
      const id = fold(entry.id)
      if (ids.has(id)) ambiguous = true
      ids.add(id)
      rename('item', entry.id, id)
      entry.id = id
    }
  }
  for (const a of rows(c.actions)) {
    condition(a.when)
    if (!Array.isArray(a.steps)) continue
    for (const step of a.steps.filter(row)) {
      condition(step.when)
      references(step)
      if (step.op === 'alert.show' && 'param' in step) step.param = param(step.param)
      if (step.op === 'log.append' && Array.isArray(step.payload_keys))
        step.payload_keys = step.payload_keys.map(state)
    }
  }
  const bindings = c.input_bindings
  if (row(bindings))
    for (const k of ['primary', 'previous', 'next']) if (k in bindings) bindings[k] = action(bindings[k])
  if (row(c.events)) {
    const entries = Object.entries(c.events).map(([name, target]) => [
      name.replace(
        /^timer\.([A-Za-z][A-Za-z0-9_]{0,39})\.finished$/,
        (_, id: string) => 'timer.' + timer(id) + '.finished',
      ),
      action(target),
    ])
    c.events = Object.fromEntries(entries)
    if (Object.keys(c.events as Row).length !== entries.length) ambiguous = true
  }
  if (!changes.length) return
  return { config: ambiguous ? raw : c, ambiguous, changes }
}
