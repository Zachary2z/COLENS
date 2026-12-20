import { advance, migrate, type AppVersion, type Issue, type Input } from '@lensforge/core'

// Literal evidence comes from the request or an explicitly bound conversation excerpt.
export type Material =
  | { mode: 'missing' }
  | {
      mode: 'verbatim'
      body: string
      separate: boolean
      checklist?: boolean
      retain_prefix?: boolean
    }
  | {
      mode: 'enumeration'
      fragment: string
      checklist: boolean
      agreed?: string[]
    }
  | { mode: 'outline' }
  | { mode: 'creative' }

// Previously displayed content is a material source only for the bound
// version. Keep collection identity separate from display position.
export function visibleEntries(base?: AppVersion) {
  const entries: { key: string; id: string; text: string; type: string }[] = []
  if (!base) return entries
  for (const c of Object.values(base.config.components)) {
    if (c.type !== 'Text' && c.type !== 'List' && c.type !== 'Step') continue
    const key = c.type === 'Step' ? c.steps_key : c.key
    const def = base.config.state[key]
    if (def.type === 'integer') continue
    for (const row of def.initial)
      entries.push({
        key,
        type: def.type,
        id: row.id,
        text: 'title' in row ? row.title : row.text,
      })
  }
  return entries
}

export function groundedItems(items: string[], sources: string[], base?: AppVersion) {
  const existing = visibleEntries(base)
  // Personal orders the final collection. Mention order cannot constrain an
  // insertion or move. Consume each literal span once, longest first, without
  // joining the text on either side into a new (unattested) phrase.
  const fragments = [...new Set(sources)]
  return [...items]
    .sort((a, b) => b.length - a.length)
    .every((item) => {
      if (!item) return false
      const retained = existing.findIndex((entry) => entry.text === item)
      if (retained >= 0) {
        existing.splice(retained, 1)
        return true
      }
      const index = fragments.findIndex((part) => part.includes(item))
      if (index < 0) return false
      const part = fragments[index]
      const offset = part.indexOf(item)
      fragments.splice(index, 1, part.slice(0, offset), part.slice(offset + item.length))
      return true
    })
}

export const sourceQuestion = '请提供要使用的完整材料，用“原文：”引出正文。需要分行展示时请每行写一段。'
// display names and unbound pages must never satisfy the source requirement.
export function materialIssue(v: AppVersion, material?: Material, base?: AppVersion): Issue | undefined {
  if (!material || material.mode === 'creative' || material.mode === 'outline') return
  const issue: Issue = {
    layer: 'simulation',
    path: '/components',
    code: 'material_mismatch',
    message: sourceQuestion,
  }
  if (material.mode === 'missing') return issue
  if (material.checklist && !Object.values(v.config.components).some((x) => x.type === 'List'))
    return {
      ...issue,
      message: '用户给出的是可勾选条目，使用 List 逐项保留原文并绑定勾选、双向导航。',
    }
  const rows: string[] = []
  // A modification may supply only new literals. Compare those against the
  // edited rows, never against array offsets or invisible base collections.
  const edits: string[] = []
  const original = visibleEntries(base?.app_id === v.app_id ? base : undefined)
  let state = migrate(v)
  for (const component of Object.values(v.config.components)) {
    if (component.type !== 'Text' && component.type !== 'List' && component.type !== 'Step') continue
    const key = component.type === 'Step' ? component.steps_key : component.key
    const collection = v.config.state[key]
    if (collection.type === 'integer') continue
    const forward = Object.entries(v.config.input_bindings).find(
      ([input, name]) =>
        input !== 'back' &&
        v.config.actions[name].steps.some(
          (s) => (s.op === 'content.next' && s.key === key) || (s.op === 'step.next' && s.steps_key === key),
        ),
    )?.[0]
    for (let i = 0; i < collection.initial.length; i++) {
      if (i && !forward) return issue
      const frame = advance(v, state, i ? (forward as Input) : 'tick', i)
      const shown = frame.view.slots[component.slot]
      if (!shown || !('title' in shown) || shown.position !== i + 1) return issue
      rows.push(shown.title)
      const retained = original.some(
        (entry) =>
          entry.key === key &&
          entry.type === collection.type &&
          entry.id === collection.initial[i].id &&
          entry.text === shown.title,
      )
      if (!retained) edits.push(shown.title)
      state = frame.state
    }
  }
  if (material.mode === 'enumeration') {
    if (
      material.agreed
        ? JSON.stringify(rows) === JSON.stringify(material.agreed) ||
          (edits.length > 0 && JSON.stringify(edits) === JSON.stringify(material.agreed))
        : rows.join('') === material.fragment
    )
      return
    if (base && material.agreed)
      return {
        ...issue,
        message:
          '按 agreed 核对完整展示内容或本次新增、改写的条目及其顺序。原有内容沿用原 ID，保留未要求改变的部分。',
      }
    return {
      ...issue,
      message: '核对用户列举的内容，按顺序逐项保留，不含介绍语，不增删条目或改动数值。',
    }
  }
  if (material.retain_prefix) {
    // A local literal is never a licence to replace a whole collection.
    // Require a single unchanged visible collection followed by exactly the supplied text.
    const mismatch = {
      ...issue,
      message: '逐项保留原有条目的键、ID、顺序与内容，只在末尾展示新增原文。',
    }
    if (!base || base.app_id !== v.app_id) return mismatch
    const original = Object.values(base.config.components).flatMap((c) =>
      c.type === 'Text' || c.type === 'List' ? [c.key] : [],
    )
    if (original.length !== 1) return mismatch
    const key = original[0]
    const before = base.config.state[key],
      after = v.config.state[key]
    if (
      (before?.type !== 'list' && before?.type !== 'pages') ||
      after?.type !== before.type ||
      !Object.values(v.config.components).some(
        (c) => (c.type === 'Text' || c.type === 'List') && c.key === key,
      ) ||
      rows.length !== after.initial.length ||
      before.initial.some((entry, i) => entry.id !== after.initial[i]?.id || entry.text !== rows[i])
    )
      return mismatch
    rows.splice(0, before.initial.length)
  }
  const lines = material.body.split(/\r?\n/)
  const expected = lines
  if (
    rows.join('') === lines.join('') &&
    (!material.separate || JSON.stringify(rows) === JSON.stringify(expected))
  )
    return
  return {
    ...issue,
    message: '按用户提供的原文依次展示，逐字保留标点，不能改写、缺漏或添加内容。核对实际可达页面及分行要求。',
  }
}
