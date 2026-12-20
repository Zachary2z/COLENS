import {
  sources,
  validProjection,
  dataOptions,
  type QueryMode,
  type AppConfig,
  type Issue,
} from '@lensforge/core'

export function dataSlots(c?: AppConfig) {
  return Object.values(c?.components ?? {})
    .flatMap((x) => (x.type === 'Data' ? [{ slot: x.slot, key: x.field }] : []))
    .sort((a, b) => a.slot.localeCompare(b.slot))
}
// Only a selected field literal can be resolved. No tokenization of an instruction.
export function fieldId(literal: string, source: keyof typeof sources) {
  const ids = Object.entries(sources[source].fields).filter(([key, f]) =>
    [key, f.label, ...f.aliases].includes(literal),
  )
  if (ids.length === 1) return ids[0][0]
}
// A field edit is a version-bound selection. Without an explicit selection
// an existing binding is immutable. The candidate cannot supply its own scope.
export function dataIssue(
  expected: readonly string[] | undefined,
  c: AppConfig,
  old?: AppConfig,
): Issue | undefined {
  if (!c.data && !old?.data) return
  const before = dataSlots(old),
    after = dataSlots(c)
  if (
    !c.data ||
    (old?.data && old.data.source !== c.data.source) ||
    (expected
      ? expected.length !== after.length || after.some((v, i) => expected[i] !== v.key)
      : old?.data && JSON.stringify(before) !== JSON.stringify(after))
  ) {
    return {
      path: '/components',
      layer: 'logic',
      code: 'field_scope',
      message: '核对注册来源与字段槽位 ' + JSON.stringify(expected ?? before),
    }
  }
}
// Bind only a registered selection or a confirmed preference from the current snapshot.
// Presentation copy alone can never supply an object.
export type DataSource = keyof typeof sources
export type DataSelection = {
  source: DataSource
  fields: string[]
  subject?: string
  quote?: string
  default_ref?: number
}
export function dataEvidence(
  selection: DataSelection | undefined,
  defaults: readonly { value: string }[],
  mode?: QueryMode,
) {
  if (!selection) return
  const { source, fields, subject, default_ref } = selection
  if (!Object.hasOwn(sources, source) || !validProjection(source, mode, fields)) return
  const cited = default_ref === undefined ? undefined : defaults[default_ref]
  const id = subject && subjectAnswer(source, subject)
  if (subject && !id) return
  const selected = default_ref === undefined ? id : cited && subjectAnswer(source, cited.value)
  if (default_ref !== undefined && (!selected || (id && id !== selected))) return
  if (!selected) return { ask: subjectQuestion(source) }
  return { source, fields, subject: selected, mode: dataOptions(source, mode)?.mode }
}

export function subjectQuestion(id: DataSource) {
  const s = sources[id]
  return 'teams' in s
    ? '想关注哪一支 NBA 球队？'
    : '想查看哪个城市？当前支持' + Object.keys(s.cities).join('、') + '。'
}
// Exact registration only, after Personal has selected the object.
export function subjectAnswer(id: DataSource, text: string) {
  const value = text.trim().toLowerCase()
  const s = sources[id]
  if ('cities' in s) return Object.keys(s.cities).find((c) => c === value)
  const matches = Object.entries(s.teams).filter(([code, team]) =>
    [code, team.label, team.name].some((n) => n.toLowerCase() === value),
  )
  return matches.length === 1 ? matches[0][0] : undefined
}
