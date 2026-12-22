// The directory holds executable grants for ONE deployment and data space.
// Core holds only immutable, public contracts. Discovery never grants access.
import { z } from 'zod'
import {
  readingStatus,
  readingKeys,
  dataSpec,
  installDataSpec,
  inputSchema,
  sourceId,
  DataQuerySchema,
  dataOptions,
  queryArguments,
  queryParams,
  querySelection,
  makeQuery,
  dataQueryKey,
  type DataQuery,
  type DataResult,
  type DataSnapshot,
  type DataSpec,
  type DataParams,
  type Capability,
} from '@lensforge/core'
import { cachedReader } from './publicData.ts'
import { operations } from './tools.ts'

export type LookupChoice = {
  label: string
  patch: DataParams
  slot?: string
}

export type PrepareResult =
  | { status: 'resolved'; params: DataParams }
  | {
      status: 'ambiguous'
      code: string
      message: string
      slot?: string
      candidates: readonly string[]
      choices: readonly LookupChoice[]
      partialResolved?: DataParams
    }
  | { status: 'failed'; code: string; message: string }

export class LookupDetailError extends Error {
  readonly code: string
  readonly slot?: string
  readonly candidates?: readonly string[]
  readonly choices?: readonly LookupChoice[]
  readonly partialResolved?: DataParams
  constructor(
    code: string,
    message: string,
    candidates?: readonly string[],
    choices?: readonly LookupChoice[],
    partialResolved?: DataParams,
    slot?: string,
  ) {
    super(message)
    this.code = code
    this.slot = slot
    this.candidates = candidates
    this.choices = choices
    this.partialResolved = partialResolved
  }
}

type Origin = 'api' | 'mcp'
export type Rights = {
  lookup?: boolean
  bind?: boolean
  refresh?: boolean
  allow?: (query: DataQuery, purpose: 'lookup' | 'bind') => boolean
}
type Reader = (q: DataQuery, force?: boolean) => Promise<DataResult>
type Entry = {
  origin: Origin
  spec: DataSpec
  rights: Rights
  read: Reader
  prepare?: (args: DataParams, mode?: string) => Promise<PrepareResult>
  detail?: (key: string) => LookupDetailError | undefined
  delivery: 'web' | 'dynamic' | 'snapshot'
}
export type DataAdapter = {
  id: string
  origin: Origin
  spec: DataSpec
  load: (args: DataParams, mode?: string) => Promise<Omit<DataSnapshot, 'query' | 'game'>>
  /** Optional binding preparation step (resolves derived/ambiguous inputs before build/save). */
  prepare?: (args: DataParams, mode?: string) => Promise<PrepareResult>
}
// Extension port for a controlled read-only operation without a stable projection.
export type ReadTool = {
  id: string
  name: string
  description: string
  origin: Origin
  input: z.ZodObject
  output?: z.ZodType
  execute: (args: DataParams) => Promise<unknown>
}
const value = z.strictObject({
  value: z.union([z.number(), z.string().min(1).max(120)]),
  time_ms: z.int().nonnegative().max(8640000000000000),
  end_ms: z.int().positive().max(8640000000000000).optional(),
})
const noticeSchema = z.strictObject({
  code: sourceId,
  label: z.string().trim().min(1).max(32),
  detail: z.string().trim().min(1).max(160).optional(),
})
const resultSchema = z.strictObject({
  fetched_ms: z.int().nonnegative(),
  values: z.record(sourceId, value),
  resolved_params: queryArguments.optional(),
  notice: noticeSchema.optional(),
})
function validateResult(raw: unknown, query: DataQuery, spec: DataSpec, now: number) {
  const { fetched_ms, values, resolved_params, notice } = resultSchema.parse(raw)
  if (fetched_ms > now || now - fetched_ms >= spec.refresh.valid_ms || !Object.keys(values).length)
    throw Error('invalid_snapshot')
  for (const [k, v] of Object.entries(values)) {
    const f = spec.fields[k]
    if (
      !f ||
      (f.type === 'number'
        ? typeof v.value !== 'number' || v.value < (f.min ?? -Infinity) || v.value > (f.max ?? Infinity)
        : typeof v.value !== 'string') ||
      (v.end_ms !== undefined
        ? v.end_ms <= v.time_ms || v.end_ms <= now
        : v.time_ms > now || now - v.time_ms >= spec.refresh.valid_ms)
    )
      throw Error('invalid_value')
  }
  const validatedResolved = resolved_params ? inputSchema(spec.input).parse(resolved_params) : undefined
  const allowed = dataOptions(query.source, 'mode' in query ? query.mode : undefined)!.fields
  return {
    query,
    values: Object.fromEntries(Object.entries(values).filter(([k]) => allowed.includes(k))),
    fetched_ms,
    ...(validatedResolved && { resolved_params: validatedResolved }),
    ...(notice && { notice }),
  }
}
function checkContract(spec: DataSpec) {
  const { refresh, fields, input, modes, defaultMode } = spec
  if (
    !spec.name ||
    !spec.description ||
    !Object.keys(fields).length ||
    refresh.mode !== 'poll' ||
    [
      refresh.interval_ms,
      refresh.valid_ms,
      refresh.retry_ms,
      refresh.model_ms,
      refresh.cooldown_ms,
      refresh.retain_ms,
    ].some((n) => !Number.isSafeInteger(n)) ||
    Object.entries(refresh).some(
      ([k, n]) =>
        k !== 'mode' && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < (k === 'model_ms' ? 0 : 1)),
    ) ||
    refresh.retain_ms < refresh.valid_ms ||
    refresh.cooldown_ms > refresh.interval_ms ||
    (modes ? !defaultMode || !Object.hasOwn(modes, defaultMode) : !!defaultMode)
  )
    throw Error('invalid_contract')
  function parameters(params: DataSpec['input'], depth: number) {
    if (depth > 4) throw Error('input_depth')
    for (const [id, s] of Object.entries(params)) {
      sourceId.parse(id)
      if (s.type === 'object') parameters(s.properties, depth + 1)
      else if (s.type === 'number') {
        if ((s.min ?? -Infinity) > (s.max ?? Infinity)) throw Error('invalid_input_range')
      } else if (s.type === 'string') {
        if (
          (s.maxLength !== undefined && (!Number.isSafeInteger(s.maxLength) || s.maxLength < 1)) ||
          (s.enum && (!s.enum.length || s.enum.some((v) => !v.trim() || v.length > (s.maxLength ?? 200))))
        )
          throw Error('invalid_input_string')
      } else if (s.type !== 'boolean') throw Error('invalid_input_type')
      if (s.default !== undefined) inputSchema({ [id]: s }).parse({})
      if (s.derivedFrom) {
        if (
          !s.derivedFrom.length ||
          new Set(s.derivedFrom).size !== s.derivedFrom.length ||
          s.derivedFrom.some((dep) => dep === id || !Object.hasOwn(params, dep))
        )
          throw Error('invalid_input_dependency')
      }
    }
  }
  parameters(input, 0)
  for (const [id, f] of Object.entries(fields)) {
    sourceId.parse(id)
    const rules = [...(f.requires ?? []), ...(f.excludes ?? [])]
    if (rules.some((k) => k === id || !Object.hasOwn(fields, k)) || new Set(rules).size !== rules.length)
      throw Error('invalid_dependency')
    if (
      !['number', 'code', 'text'].includes(f.type) ||
      typeof f.unit !== 'string' ||
      !['forecast', 'observation', 'game', 'model'].includes(f.kind)
    )
      throw Error('invalid_field')
    if (
      (f.min ?? -Infinity) > (f.max ?? Infinity) ||
      !f.label ||
      !Number.isInteger(f.precision) ||
      f.precision < 0 ||
      f.precision > 8
    )
      throw Error('invalid_field')
  }
  for (const [id, m] of Object.entries(modes ?? {})) {
    sourceId.parse(id)
    if (
      !m.fields.length ||
      new Set(m.fields).size !== m.fields.length ||
      m.fields.some((k) => !Object.hasOwn(fields, k))
    )
      throw Error('invalid_mode')
  }
}
export class Directory {
  // Keep public schema metadata available to reopen a retired widget. This
  // set is never consulted for execution, discovery or grant checks.
  private readonly published = new Set<string>()
  private data = new Map<string, Entry>()
  private aliases = new Map<string, string>()
  private tools = new Map<string, { tool: ReadTool; enabled: boolean }>()
  private now: () => number
  constructor(now = Date.now) {
    this.now = now
  }
  private resolveEntry(id: string) {
    return this.data.get(this.aliases.get(id) ?? id)
  }
  // Device grants only originate in the bundled provider wiring.
  builtin(id: string, read: Reader, delivery: Entry['delivery'], lookup = false) {
    const spec = dataSpec(id)
    if (!spec?.device) throw Error('unknown builtin')
    this.data.set(id, { origin: 'api', spec, read, delivery, rights: { lookup, bind: true, refresh: true } })
  }
  register(adapter: DataAdapter, rights: Rights = {}) {
    const { id, spec, load, prepare, origin } = adapter
    sourceId.parse(id)
    if (this.tools.has(id)) throw Error('duplicate_id')
    checkContract(spec)
    installDataSpec(id, spec)
    const definition = dataSpec(id)!
    if (rights.bind && rights.refresh) this.published.add(id)
    const details = new Map<string, LookupDetailError>()
    const read = cachedReader(async (q: DataQuery) => {
      const key = dataQueryKey(q)
      details.delete(key)
      try {
        const raw = await load(structuredClone(queryParams(q)), 'mode' in q ? q.mode : undefined)
        return validateResult(raw, q, definition, this.now())
      } catch (err) {
        if (err instanceof LookupDetailError) details.set(key, err)
        throw err
      }
    }, this.now)
    this.data.set(id, {
      origin,
      spec: definition,
      read,
      ...(prepare && { prepare }),
      detail: (key) => details.get(key),
      delivery: 'web',
      rights: { ...rights },
    })
  }
  registerTool(tool: ReadTool, enabled = false) {
    sourceId.parse(tool.id)
    if (dataSpec(tool.id)) throw Error('duplicate_id')
    this.tools.set(tool.id, { tool: { ...tool, input: tool.input.strict() }, enabled })
  }
  alias(legacyId: string, primaryId: string) {
    sourceId.parse(legacyId)
    const entry = this.data.get(primaryId)
    if (!entry || this.data.has(legacyId) || this.tools.has(legacyId) || this.aliases.has(legacyId))
      throw Error('invalid_alias')
    installDataSpec(legacyId, entry.spec)
    this.aliases.set(legacyId, primaryId)
    if (entry.rights.bind && entry.rights.refresh) this.published.add(legacyId)
  }
  aliasIds() {
    return [...this.aliases.keys()]
  }
  has(id: string) {
    return this.tools.has(id) || this.data.has(id) || this.aliases.has(id)
  }
  disable(id: string) {
    const primary = this.aliases.get(id) ?? id
    const row = this.data.get(primary),
      op = this.tools.get(id)
    if (row) this.data.set(primary, { ...row, rights: {} })
    if (op) this.tools.set(id, { ...op, enabled: false })
  }
  remove(id: string) {
    this.data.delete(id)
    this.tools.delete(id)
    for (const [alias, target] of [...this.aliases.entries()]) {
      if (alias === id || target === id) this.aliases.delete(alias)
    }
  }
  access(id: string) {
    const row = this.resolveEntry(id)
    if (!row) return
    const { rights, origin, delivery } = row
    // The current HUD always includes a refresh operation.
    return {
      origin,
      delivery,
      lookup: !!rights.lookup,
      bind: !!rights.bind && !!rights.refresh,
      refresh: !!rights.refresh,
    }
  }
  ids() {
    return [...this.data.keys()]
  }
  contracts() {
    return Object.fromEntries([...this.published].map((id) => [id, dataSpec(id)!]))
  }
  lookups(bindingIds: readonly string[] = this.ids()) {
    const reads: [string, Record<string, unknown>][] = [...this.tools.values()]
      .filter((x) => x.enabled)
      .map(({ tool: t }) => [
        t.id,
        {
          name: t.name,
          description: t.description,
          origin: t.origin,
          input: z.toJSONSchema(t.input, { io: 'input' }),
          output: t.output ? z.toJSONSchema(t.output) : 'text',
          bind: false,
        },
      ])
    for (const [id, { spec, origin, rights }] of this.data)
      if (rights.lookup)
        reads.push([
          id,
          {
            name: spec.name,
            description: spec.description,
            origin,
            input: spec.input,
            valid_ms: spec.refresh.valid_ms,
            fields: spec.fields,
            modes: spec.modes,
            default_mode: spec.defaultMode,
            bind: bindingIds.includes(id) && this.access(id)!.bind,
          },
        ])
    return Object.fromEntries(
      reads.map(([id, desc]) => [
        id,
        { ...desc, execution: 'lookup', effect: 'read_only', scope: 'once', targets: ['chat'] },
      ]),
    )
  }
  permits(query: DataQuery, purpose: 'lookup' | 'bind') {
    const allow = this.resolveEntry(query.source)?.rights.allow
    return (
      !!this.access(query.source)?.[purpose] && (!allow || allow(structuredClone(query), purpose) === true)
    )
  }
  async prepare(input: DataQuery, purpose: 'lookup' | 'bind' = 'bind'): Promise<PrepareResult> {
    const query = DataQuerySchema.parse(input)
    const entry = this.resolveEntry(query.source)
    if (!entry || !this.permits(query, purpose))
      return { status: 'failed', code: 'permission_denied', message: '此查询未获应用绑定权限，未保存。' }
    if (!entry.prepare) return { status: 'resolved', params: structuredClone(queryParams(query)) }
    try {
      const raw = await entry.prepare(structuredClone(queryParams(query)), 'mode' in query ? query.mode : undefined)
      if (entry !== this.resolveEntry(query.source) || !this.permits(query, purpose))
        return { status: 'failed', code: 'permission_denied', message: '来源权限已变化，未保存。' }
      if (raw.status === 'resolved') {
        const validated = inputSchema(entry.spec.input).parse(raw.params)
        return { status: 'resolved', params: validated }
      }
      if (raw.status === 'ambiguous') {
        const partialValidator = inputSchema(entry.spec.input, true)
        const partialResolved = raw.partialResolved ? partialValidator.parse(raw.partialResolved) : undefined
        const choices = raw.choices.map((c) => ({
          label: c.label,
          patch: partialValidator.parse(c.patch),
          ...(c.slot ? { slot: c.slot } : {}),
        }))
        return {
          status: 'ambiguous',
          code: raw.code,
          message: raw.message,
          ...(raw.slot ? { slot: raw.slot } : {}),
          candidates: raw.candidates.length ? raw.candidates : choices.map((c) => c.label),
          choices,
          ...(partialResolved && { partialResolved }),
        }
      }
      return raw
    } catch (err) {
      if (err instanceof LookupDetailError) {
        if (err.choices?.length) {
          const partialValidator = inputSchema(entry.spec.input, true)
          const partialResolved = err.partialResolved ? partialValidator.parse(err.partialResolved) : undefined
          const choices = err.choices.map((c) => ({
            label: c.label,
            patch: partialValidator.parse(c.patch),
            ...(c.slot ? { slot: c.slot } : {}),
          }))
          return {
            status: 'ambiguous',
            code: err.code,
            message: err.message,
            ...(err.slot ? { slot: err.slot } : {}),
            candidates: err.candidates?.length ? err.candidates : choices.map((c) => c.label),
            choices,
            ...(partialResolved && { partialResolved }),
          }
        }
        return { status: 'failed', code: err.code, message: err.message }
      }
      return { status: 'failed', code: 'unavailable', message: '参数解析失败，请稍后重试。' }
    }
  }
  async read(input: DataQuery, refresh = false, purpose: 'lookup' | 'bind' = 'bind') {
    const query = DataQuerySchema.parse(input)
    const entry = this.resolveEntry(query.source)
    if (!entry || !this.permits(query, purpose)) throw Error('permission_denied')
    const key = dataQueryKey(query)
    const result = await entry.read(query, refresh)
    if (
      entry !== this.resolveEntry(query.source) ||
      !this.permits(query, purpose) ||
      (result.snapshot && key !== dataQueryKey(result.snapshot.query))
    )
      throw Error('binding_changed')
    return structuredClone(result)
  }
  async lookup(source: string, args: DataParams, fields?: string[], mode?: string) {
    const op = this.tools.get(source)
    if (!queryArguments.safeParse(args).success) return { status: 'invalid_parameters' }
    if (op?.enabled) {
      const parsed = op.tool.input.safeParse(args)
      if (!parsed.success || fields || mode) return { status: 'invalid_parameters' }
      try {
        const raw = await op.tool.execute(parsed.data)
        const output = (op.tool.output ?? z.string().min(1)).parse(raw)
        if (this.tools.get(source) !== op || JSON.stringify(output).length > 4096)
          return { status: 'unavailable' }
        return { status: 'fresh', source, output }
      } catch (err) {
        if (err instanceof LookupDetailError) {
          return {
            status: 'unavailable',
            source,
            reason: err.code,
            detail: err.message,
            ...(err.candidates?.length && { candidates: err.candidates }),
          }
        }
        return { status: 'unavailable' }
      }
    }
    if (!this.access(source)?.lookup) return { status: 'permission_denied' }
    const query = makeQuery(source, args, mode),
      options = dataOptions(source, mode)
    if (
      !query ||
      !options ||
      (fields &&
        (!fields.length ||
          new Set(fields).size !== fields.length ||
          fields.some((k) => !options.fields.includes(k))))
    )
      return { status: 'invalid_parameters' }
    if (!this.permits(query, 'lookup')) return { status: 'permission_denied' }
    try {
      const result = await this.read(query, false, 'lookup')
      const snapshot = result.snapshot
      const status = readingStatus(query, result, this.now(), fields ?? options.fields)
      if (!snapshot || status === 'unavailable') {
        const detail = this.resolveEntry(source)?.detail?.(dataQueryKey(query))
        return {
          status: 'unavailable',
          source,
          query,
          ...(detail && {
            reason: detail.code,
            detail: detail.message,
            ...(detail.slot && { slot: detail.slot }),
            ...(detail.candidates?.length && { candidates: detail.candidates }),
            ...(detail.choices?.length && { choices: detail.choices }),
            ...(detail.partialResolved && { partial_resolved: detail.partialResolved }),
          }),
        }
      }
      const spec = dataSpec(source)!
      const selected = fields ?? options.fields
      const values = Object.fromEntries(
        selected
          .filter((k) => readingKeys(snapshot, k))
          .map((k) => [
            k,
            {
              label: spec.fields[k].label,
              unit: spec.fields[k].unit,
              kind: spec.fields[k].kind,
              ...snapshot.values[k],
            },
          ]),
      )
      return {
        status,
        source,
        provider: spec.name,
        query,
        ...(snapshot.resolved_params && { resolved_params: snapshot.resolved_params }),
        ...(snapshot.notice && { notice: snapshot.notice }),
        fields: selected,
        missing: selected.filter((k) => !Object.hasOwn(values, k)),
        values,
        fetched_ms: snapshot.fetched_ms,
        game: snapshot.game,
      }
    } catch (err) {
      if (err instanceof LookupDetailError) {
        return {
          status: 'unavailable',
          source,
          query,
          reason: err.code,
          detail: err.message,
          ...(err.slot && { slot: err.slot }),
          ...(err.candidates?.length && { candidates: err.candidates }),
          ...(err.choices?.length && { choices: err.choices }),
          ...(err.partialResolved && { partial_resolved: err.partialResolved }),
        }
      }
      return { status: 'unavailable', source, query }
    }
  }
}
export function directory(caps: readonly Capability[] & { directory?: Directory }) {
  return caps.directory
}
// One discovery surface, separate dispatchers for local mutations and read-only services.
export function toolCatalog(caps: readonly Capability[], bindingIds: readonly string[]) {
  return {
    local: operations.map((a) => ({
      ...a.guide,
      origin: 'local' as const,
      execution: a.policy.effect === 'query' ? 'query' : 'action',
      targets: ['studio'],
      output: a.kind,
      bind: false,
    })),
    lookup: directory(caps)?.lookups(bindingIds) ?? {},
  }
}
