import { z } from 'zod'
import { querySelection, fieldLabel, type AppConfig, type Issue } from '@lensforge/core'
import { fieldId, subjectAnswer, dataSlots, type DataSource } from './dataGuard.ts'

// Data changes reference registry keys. Literal content changes reference source spans.
const span = z.string().trim().min(1).max(800)
export const delta = z.strictObject({
  part: z.enum(['field', 'subject', 'requirement']),
  op: z.enum(['set', 'add', 'remove', 'replace', 'keep', 'exclude']),
  value: span,
  from: span.optional(),
})
type Change = z.infer<typeof delta>
export type Work = {
  partial?: Record<string, unknown>
  dispositions?: {
    input: string
    original: string
    ref?: string
    revision: number
    action: 'withdraw' | 'replace' | 'reaffirm'
  }[]
  revision: number
  request: string
  history: { input: string; changes: Change[] }[]
  selected?: boolean
  initialFields?: string[]
  fields?: string[]
  defaulted?: boolean
  subject?: string
  excludedSubjects?: string[]
  range?: string
  excluded: string[]
  keep: string[]
  requiredItems?: string[]
  citations?: { ref: string; speaker: 'user' | 'answer'; quote: string }[]
  materials?: string[]
  protectedSlots?: Record<string, string>
}
export function initialWork(request: string, source?: DataSource, selection?: string[]): Work {
  return {
    revision: 1,
    request,
    history: [],
    excluded: [],
    keep: [],
    fields: source ? (selection?.slice() ?? []) : undefined,
  }
}
// Validate against immutable inputs first. No partial commits if a later edit conflicts.
export function revise(previous: Work, input: string, changes: Change[], source?: DataSource) {
  const work = structuredClone(previous)
  const fields = new Set<string>()
  const protectedFields = new Set<string>()
  const baseline = previous.fields ?? []
  if (source) work.initialFields ??= [...baseline]
  // A keep is an assertion about the pre-edit selection. Resolve its
  // referent there, not by searching the first instruction.
  for (const c of changes)
    if (c.op === 'keep' && source) {
      const id = fieldId(c.value, source)
      const object = subjectAnswer(source, c.value)
      if ((id && !baseline.includes(id)) || (object && object !== previous.subject)) return
      if (id) protectedFields.add(id)
    }
  const reset = changes.some((c) => c.part === 'field' && c.op === 'set')
  if (reset) {
    if (!source || changes.some((c) => c.part === 'field' && c.op !== 'set' && c.op !== 'keep')) return
    work.fields = []
    delete work.defaulted
    delete work.protectedSlots
  }
  let appended = false
  const key = (name: string) => {
    if (!source) return
    return fieldId(name, source)
  }
  for (const change of changes) {
    const { part, op, value, from } = change
    const cited =
      part !== 'requirement' ||
      input.includes(value) ||
      (op === 'keep' &&
        (previous.request.includes(value) || previous.history.some((h) => h.input.includes(value))))
    if (!cited || (op === 'replace') !== !!from) return
    const drop = op === 'remove' || op === 'exclude'
    if (part === 'subject') {
      if (
        !source ||
        !['replace', 'set', 'keep'].includes(op) ||
        changes.filter((x) => x.part === part).length !== 1
      )
        return
      const chosen = subjectAnswer(source, value)
      const prior = work.subject
      if (!chosen || (from && subjectAnswer(source, from) !== prior)) return
      if (op === 'keep' && chosen !== prior) return
      work.subject = chosen
      work.excludedSubjects = [
        ...new Set([...(work.excludedSubjects ?? []), ...(prior ? [prior] : [])]),
      ].filter((x) => x !== chosen)
    } else if (part === 'field') {
      const id = key(value)
      if (reset && op === 'keep') {
        if (!id || from || !baseline.includes(id)) return
        continue
      }
      const old = from ? key(from) : undefined
      if (
        !id ||
        !work.fields ||
        fields.has(id) ||
        (from && (!old || id === old || !work.fields.includes(old)))
      )
        return
      fields.add(id)
      if (old) {
        work.fields.splice(work.fields.indexOf(old), 1, id)
        work.excluded.push(old)
        fields.add(old)
      }
      if (op === 'keep' && !previous.fields?.includes(id)) return
      if (drop) {
        if (op === 'remove' && !work.fields.includes(id)) return
        work.fields = work.fields.filter((f) => f !== id)
        work.excluded.push(id)
      } else {
        work.excluded = work.excluded.filter((f) => f !== id)
        if (!work.fields.includes(id)) work.fields.push(id)
      }
      if (new Set(work.fields).size !== work.fields.length) return
      if (work.protectedSlots && (old || drop)) delete work.protectedSlots[old ?? id]
    } else {
      if (source) {
        // A cited qualifier may accompany an explicit registered projection.
        // It contributes evidence only, never a binding or a permission.
        if (op === 'keep') work.keep.push(value)
        else if (
          (op === 'set' || op === 'add') &&
          changes.some((c) => c.part === 'field' && c.op !== 'keep')
        ) {
          work.request += '\n' + value
        } else return
        continue
      }
      if (op === 'set') return
      const old = from ?? (op === 'remove' ? value : undefined)
      if (op === 'exclude' && !work.excluded.includes(value)) work.excluded.push(value)
      if (old) {
        const chunks = work.request.split(old)
        if (chunks.length !== 2) return
        work.request = chunks.join(from ? value : '')
        work.keep = work.keep.filter((x) => x !== old)
        if (work.requiredItems)
          work.requiredItems = work.requiredItems.flatMap((x) => (x !== old ? [x] : from ? [value] : []))
      } else if (op === 'keep') {
        if (!input.includes(value) && !work.request.includes(value)) return
        work.keep.push(value)
      } else if (!appended) {
        work.request += '\n' + input
        appended = true
      }
    }
  }
  if (
    !work.request.trim() ||
    work.request.length > 3000 ||
    [...protectedFields].some((id) => !work.fields?.includes(id))
  )
    return
  if (previous.fields?.length !== 2 || work.fields?.length !== 2) delete work.protectedSlots
  work.keep = [...new Set(work.keep)]
  work.history.push({ input, changes })
  work.revision++
  return work
}
// One projection per task. Resolve a delta against its immutable base, then
// check any redundant full target. Neither representation carries consent.
type Projection = { subject?: string | null; range?: string; fields?: string[]; changes?: Change[] }
export function mergeProjection(base: Work, input: string, source: DataSource, selection: Projection) {
  const { subject, fields, range } = selection
  const edits = [...(selection.changes ?? [])]
  const chosen = subject && subjectAnswer(source, subject)
  if (subject && !chosen) return
  if (chosen && !edits.some((c) => c.part === 'subject'))
    edits.push({ part: 'subject', op: 'set', value: chosen })
  if (subject === null && edits.some((c) => c.part === 'subject')) return
  if (fields && !edits.some((c) => c.part === 'field' && c.op !== 'keep')) {
    for (const value of fields) edits.push({ part: 'field', op: 'set', value })
  }
  const next = revise(base, input, edits, source)
  if (!next || (chosen && chosen !== next.subject)) return
  if (fields && (fields.length !== next.fields?.length || fields.some((id, i) => next.fields?.[i] !== id)))
    return
  if (range !== undefined) next.range = range
  if (next.fields?.length) next.selected = true
  return next
}

export function revisedFields(work?: Work) {
  return work?.selected ||
    work?.defaulted ||
    work?.history.some((h) =>
      h.changes.some((c) => c.part === 'field' || (c.part === 'subject' && work.fields?.length)),
    )
    ? work.fields
    : undefined
}
export function verifyFields(config: AppConfig, work: Work): Issue | undefined {
  const binding = config.data
  if (
    work.subject &&
    (!binding ||
      querySelection(binding).subject !== work.subject ||
      (work.range && (!('mode' in binding) || binding.mode !== work.range)))
  )
    return {
      layer: 'logic',
      path: '/data',
      code: 'query_source',
      message: '核对有效查询对象和范围，不要恢复旧值',
    }
  const expected = revisedFields(work)
  if (!expected) return
  const actual: string[] = dataSlots(config).map((s) => s.key)
  const moved =
    work.protectedSlots &&
    Object.values(config.components).some(
      (c) =>
        c.type === 'Data' &&
        work.protectedSlots?.[c.field] !== undefined &&
        work.protectedSlots[c.field] !== c.slot,
    )
  if (
    moved ||
    actual.length !== expected.length ||
    expected.some((k, i) => k !== actual[i]) ||
    work.excluded.some((k) => actual.includes(k))
  )
    return {
      layer: 'logic',
      path: '/components',
      code: 'field_scope',
      message: '按有效修订展示 ' + expected.join('、') + '。排除 ' + work.excluded.join('、'),
    }
}

export function fieldLabels(work: Work, source?: string) {
  return revisedFields(work)?.map((k) => fieldLabel(source, k))
}

// Start from the stable projection unless revising an uncommitted candidate.
// A selection is not an authorization: these paths may only produce diffs.
export function editWork(
  config: AppConfig,
  input: string,
  changes: Change[],
  previous?: Work,
  origins: string[] = [],
  selection: Projection = {},
) {
  const q = config.data
  if (!q) {
    if (!changes.every((c) => c.part === 'requirement')) return
    if (previous) {
      const extended = revise(previous, input, changes)
      if (extended) return extended
      // A correction may address an item from the existing projection.
      const existing = Object.values(config.state).flatMap((s) =>
        s.type === 'integer' ? [] : s.initial.map((item) => ('text' in item ? item.text : item.title)),
      )
      if (
        !changes.every((c) => {
          const original = c.op === 'remove' && !c.from ? c.value : c.op === 'replace' ? c.from : undefined
          return original && existing.filter((x) => x === original).length === 1 && input.includes(c.value)
        })
      )
        return
      return {
        ...previous,
        revision: previous.revision + 1,
        request: previous.request + '\n' + input,
        history: [...previous.history, { input, changes }],
      }
    }
    // On an existing app the authoritative base is the actual configuration.
    // Never splice a quoted clause out of the old creation request.
    if (
      !changes.every(
        (c) =>
          input.includes(c.value) &&
          (c.op === 'replace' ? !!c.from && origins.some((x) => x.includes(c.from!)) : !c.from),
      )
    )
      return
    const current = initialWork(input)
    current.keep = changes.filter((c) => c.op === 'keep').map((c) => c.value)
    current.history.push({ input, changes })
    return current
  }
  const baseline = previous ? structuredClone(previous) : initialWork(input, q.source)
  const outputs = dataSlots(config)
  baseline.fields = outputs.map((c) => c.key)
  baseline.subject = querySelection(q).subject
  baseline.range = querySelection(q).mode
  baseline.protectedSlots = Object.fromEntries(outputs.map((c) => [c.key, c.slot]))
  return mergeProjection(baseline, input, q.source, { ...selection, changes })
}
