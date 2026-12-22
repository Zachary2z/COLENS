import { isDeepStrictEqual } from 'node:util'
import {
  dataSpec,
  makeQuery,
  querySelection,
  type DataParams,
  type InputSpec,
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
export function fieldId(literal: string, source: string) {
  const ids = Object.entries(dataSpec(source)?.fields ?? {}).filter(([key, f]) =>
    [key, f.label, ...(f.aliases ?? [])].includes(literal),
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
export type DataSource = string
export type DataSelection = {
  source: DataSource
  fields: string[]
  params?: Record<string, unknown>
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
  if (!dataSpec(source) || !validProjection(source, mode, fields)) return
  if (selection.params) {
    if (subject !== undefined || default_ref !== undefined) return
    const q = makeQuery(source, selection.params, mode)
    if (!q) return
    return { ...querySelection(q), fields }
  }
  const cited = default_ref === undefined ? undefined : defaults[default_ref]
  const id = subject && subjectAnswer(source, subject)
  if (subject && !id) return
  const selected = default_ref === undefined ? id : cited && subjectAnswer(source, cited.value)
  if (default_ref !== undefined && (!selected || (id && id !== selected))) return
  if (!selected) return { ask: subjectQuestion(source) }
  return { source, fields, subject: selected, mode: dataOptions(source, mode)?.mode }
}

export function subjectQuestion(id: DataSource) {
  const spec = dataSpec(id)
  return spec?.objects
    ? '请选择查询对象。' + spec.description
    : '请补充查询参数 ' + Object.keys(spec?.input ?? {}).join('、')
}
// Merge only explicitly supplied properties. When an InputSpec map is provided,
// invalidate any derived parameter whose declared upstream dependencies changed
// unless the patch explicitly supplies a new value for that derived parameter.
export function mergeParams(
  prior: DataParams | undefined,
  patch: DataParams = {},
  spec?: Record<string, InputSpec>,
  depth = 0,
): DataParams {
  const merged: DataParams = { ...prior, ...patch }
  if (depth < 4) {
    for (const [k, v] of Object.entries(patch)) {
      const old = prior?.[k]
      const childSpec = spec?.[k]?.type === 'object' ? spec[k].properties : undefined
      if (
        v &&
        old &&
        typeof v === 'object' &&
        typeof old === 'object' &&
        !Array.isArray(v) &&
        !Array.isArray(old)
      ) {
        merged[k] = mergeParams(old as DataParams, v as DataParams, childSpec, depth + 1)
      }
    }
  }
  if (spec && prior) {
    const changed = new Set<string>()
    for (const k of Object.keys(patch)) {
      if (!isDeepStrictEqual(prior[k], merged[k])) changed.add(k)
    }
    if (changed.size) {
      let progress = true
      while (progress) {
        progress = false
        for (const [k, def] of Object.entries(spec)) {
          if (!def.derivedFrom?.length || Object.hasOwn(patch, k) || !(k in merged)) continue
          if (def.derivedFrom.some((dep) => changed.has(dep))) {
            delete merged[k]
            if (!changed.has(k)) {
              changed.add(k)
              progress = true
            }
          }
        }
      }
    }
  }
  return merged
}

export function boundQuery(source: string, identity: string, mode?: string) {
  const key = dataSpec(source)?.subjectKey
  if (key) return makeQuery(source, { [key]: identity }, mode)
  try {
    return makeQuery(source, JSON.parse(identity), mode)
  } catch {
    return
  }
}

// Selection keys for composite objects are canonical, never parsed out of a conversation.
export function subjectAnswer(id: DataSource, text: string) {
  const value = text.trim().toLowerCase()
  const spec = dataSpec(id)
  if (!spec) return
  if (!spec.objects) {
    const query = boundQuery(id, text)
    return query && querySelection(query).subject
  }
  const matches = Object.entries(spec.objects).filter(([code, item]) =>
    [code, item.label, item.name].some((n) => n?.toLowerCase() === value),
  )
  return matches.length === 1 ? matches[0][0] : undefined
}
