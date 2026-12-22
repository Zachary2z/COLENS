import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canonical, sourceId, type DataSpec, type InputSpec } from '@lensforge/core'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'

// Closed allowlist for HTTPS endpoints authorized to receive query-parameter authentication.
export const queryAuthAllowlist: readonly { origin: string; pathname: string; param: string }[] = [
  { origin: 'https://mcp.amap.com', pathname: '/mcp', param: 'key' },
]

const label = z.string().trim().min(1).max(120)
const fields = z.record(
  sourceId,
  z.strictObject({
    key: sourceId.optional(),
    label,
    unit: z.string().max(20),
    precision: z.int().min(0).max(8),
    requires: z.array(sourceId).optional(),
    excludes: z.array(sourceId).optional(),
    description: label.optional(),
  }),
)
const ms = z.int().positive()
const mapping = z.strictObject({
  fields,
  timeKey: sourceId.optional(), // epoch milliseconds; otherwise receipt time
  modeParam: sourceId.optional(),
  modes: z.record(sourceId, z.strictObject({ meaning: label, fields: z.array(sourceId) })).optional(),
  defaultMode: sourceId.optional(),
  refresh: z.strictObject({
    mode: z.literal('poll'),
    interval_ms: ms,
    valid_ms: ms,
    cooldown_ms: ms,
    retry_ms: ms,
    retain_ms: ms,
    model_ms: z.literal(0).default(0),
  }),
})
const grant = z.strictObject({
  name: z.string().min(1).max(128),
  readOnly: z.literal(true),
  description: label.optional(),
  lookup: z.boolean().default(false),
  bind: z.boolean().default(false),
  refresh: z.boolean().default(false),
  expose: z.boolean().default(true),
  mapping: mapping.optional(),
})
const sourceGrant = z.strictObject({
  id: sourceId,
  readOnly: z.literal(true),
  lookup: z.boolean().default(false),
  bind: z.boolean().default(false),
  refresh: z.boolean().default(false),
})
export const serviceConfig = z
  .strictObject({
    id: sourceId.max(24),
    name: label,
    transport: z.literal('streamable-http'),
    url: z.url().refine((value) => {
      const u = new URL(value)
      return (
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        (u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(u.hostname)))
      )
    }),
    enabled: z.boolean().default(false),
    adapter: z.enum(['amap']).optional(),
    bearerEnv: z
      .string()
      .regex(/^[A-Z_][A-Z0-9_]*$/)
      .optional(),
    queryAuth: z
      .strictObject({
        param: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/),
        env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/),
      })
      .optional(),
    timeoutMs: z.int().min(50).max(60000).default(8000),
    maxBytes: z.int().min(1024).max(1048576).default(65536),
    callsPerMinute: z.int().min(1).max(600).default(20),
    maxTotalCalls: z.int().min(0).max(100000).optional(),
    tools: z
      .array(grant)
      .max(64)
      .refine((rows) => new Set(rows.map((r) => r.name)).size === rows.length),
    sources: z
      .array(sourceGrant)
      .max(16)
      .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length)
      .default([]),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.sources.length && !cfg.adapter) {
      ctx.addIssue({ code: 'custom', path: ['sources'], message: 'adapter_required_for_sources' })
      return
    }
    if (cfg.bearerEnv && cfg.queryAuth) {
      ctx.addIssue({ code: 'custom', path: ['queryAuth'], message: 'conflicting_auth' })
      return
    }
    if (!cfg.queryAuth) return
    const u = new URL(cfg.url)
    const loopback = u.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(u.hostname) && u.pathname === '/mcp'
    const allowedHttps =
      u.protocol === 'https:' &&
      queryAuthAllowlist.some(
        (rule) =>
          rule.origin === u.origin && rule.pathname === u.pathname && rule.param === cfg.queryAuth!.param,
      )
    if (!loopback && !allowedHttps)
      ctx.addIssue({ code: 'custom', path: ['queryAuth'], message: 'disallowed_query_auth' })
  })
export type McpConfig = z.input<typeof serviceConfig>
type Grant = z.output<typeof grant>

// Compile only the supported, closed subset. Do not execute remote schema code,
// resolve refs or coerce strings to a requested type.
type Obj = Record<string, unknown>
function object(value: unknown): Obj {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw Error('invalid_schema')
  return value as Obj
}
function cleanText(raw: unknown, max: number) {
  if (typeof raw !== 'string') return undefined
  const text = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max)
  return text || undefined
}
function keys(o: Obj, allowed: string[]) {
  if (Object.keys(o).some((k) => !['type', 'title', 'description', ...allowed].includes(k)))
    throw Error('unsupported_constraint')
}
// Normalize only semantically unordered `required` sets across nested JSON Schema objects.
// Preserve meaningful array ordering (such as display field slots or enums).
export function normalizeSchema(raw: unknown, depth = 0): unknown {
  if (!raw || Array.isArray(raw) || typeof raw !== 'object' || depth > 5) return raw
  const node = raw as Obj
  const out: Obj = { ...node }
  if (node.type === 'object') {
    if (Array.isArray(node.required)) {
      const req = [...new Set(node.required.map(String))].sort()
      if (req.length) out.required = req
      else delete out.required
    }
    if (node.properties && !Array.isArray(node.properties) && typeof node.properties === 'object') {
      const props: Obj = {}
      for (const [k, v] of Object.entries(node.properties as Obj)) {
        props[k] = normalizeSchema(v, depth + 1)
      }
      out.properties = props
    }
  }
  return out
}
export function contractId(
  serviceId: string,
  name: string,
  inputSchema: unknown,
  outputSchema: unknown,
  grantMapping: unknown,
  spec: unknown,
) {
  const signature = canonical([
    name,
    normalizeSchema(inputSchema),
    outputSchema ? normalizeSchema(outputSchema) : undefined,
    grantMapping,
    spec,
  ])
  return 'mcp_' + serviceId + '_' + createHash('sha256').update(signature).digest('hex').slice(0, 24)
}
function permutations(items: string[]): string[][] {
  if (items.length <= 1) return [items.slice()]
  const out: string[][] = []
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)]
    for (const tail of permutations(rest)) out.push([items[i], ...tail])
  }
  return out
}
function collectRequiredNodes(raw: unknown, out: Obj[], depth = 0) {
  if (!raw || Array.isArray(raw) || typeof raw !== 'object' || depth > 5) return
  const node = raw as Obj
  if (node.type === 'object') {
    if (Array.isArray(node.required) && node.required.length > 1) out.push(node)
    if (node.properties && !Array.isArray(node.properties) && typeof node.properties === 'object') {
      for (const v of Object.values(node.properties as Obj)) collectRequiredNodes(v, out, depth + 1)
    }
  }
}
// Cryptographically verify whether a legacy saved ID was computed from the exact same
// tool contract before `required` set normalization. Never matches across services or
// incompatible schema changes.
export function matchesLegacyContractId(
  candidateId: string,
  serviceId: string,
  name: string,
  inputSchema: unknown,
  outputSchema: unknown,
  grantMapping: unknown,
  spec: unknown,
): boolean {
  const prefix = 'mcp_' + serviceId + '_'
  if (!candidateId.startsWith(prefix) || candidateId.length !== prefix.length + 24) return false
  const digest = (inSchema: unknown, outSchema: unknown) =>
    prefix +
    createHash('sha256')
      .update(canonical([name, inSchema, outSchema, grantMapping, spec]))
      .digest('hex')
      .slice(0, 24)
  if (digest(inputSchema, outputSchema) === candidateId) return true
  const inClone = structuredClone(inputSchema)
  const outClone = outputSchema ? structuredClone(outputSchema) : undefined
  const nodes: Obj[] = []
  collectRequiredNodes(inClone, nodes)
  collectRequiredNodes(outClone, nodes)
  if (!nodes.length) return false
  let total = 1
  for (const n of nodes) {
    const len = (n.required as string[]).length
    for (let k = 2; k <= len; k++) {
      total *= k
      if (total > 5040) break
    }
    if (total > 5040) break
  }
  if (total <= 5040) {
    const choices = nodes.map((n) => permutations((n.required as string[]).map(String)))
    const search = (idx: number): boolean => {
      if (idx === nodes.length) return digest(inClone, outClone) === candidateId
      for (const perm of choices[idx]) {
        nodes[idx].required = perm
        if (search(idx + 1)) return true
      }
      return false
    }
    return search(0)
  }
  // Bounded fallback when total permutations exceed cap: check sorted and reversed orders.
  for (const mode of ['sorted', 'reversed'] as const) {
    for (const n of nodes) {
      const req = (n.required as string[]).map(String)
      n.required = mode === 'sorted' ? [...req].sort() : [...req].reverse()
    }
    if (digest(inClone, outClone) === candidateId) return true
  }
  return false
}
function shape(raw: unknown, depth = 0, output = false) {
  const node = object(raw)
  keys(node, ['properties', 'required', 'additionalProperties', ...(depth === 0 ? ['$schema'] : [])])
  if (
    node.$schema !== undefined &&
    !['https://json-schema.org/draft/2020-12/schema', 'http://json-schema.org/draft-07/schema#'].includes(
      String(node.$schema),
    )
  )
    throw Error('unsupported_dialect')
  if (
    depth > 4 ||
    node.type !== 'object' ||
    (node.additionalProperties !== undefined && node.additionalProperties !== false)
  )
    throw Error('unsupported_object')
  const props = object(node.properties ?? {})
  const required = z.array(z.string()).parse(node.required ?? [])
  if (Object.keys(props).length > 40 || required.some((k) => !Object.hasOwn(props, k)))
    throw Error('invalid_properties')
  const rules: Record<string, z.ZodType> = {},
    input: Record<string, InputSpec> = {}
  for (const [key, value] of Object.entries(props)) {
    sourceId.parse(key)
    const p = object(value)
    const optional = !required.includes(key)
    let rule: z.ZodType
    let def: InputSpec
    const common = output ? [] : ['default']
    switch (p.type) {
      case 'object': {
        const sub = shape(p, depth + 1, output)
        rule = sub.schema
        def = { type: 'object', properties: sub.input }
        break
      }
      case 'number':
      case 'integer': {
        keys(p, [...common, 'minimum', 'maximum'])
        const min = z.number().optional().parse(p.minimum),
          max = z.number().optional().parse(p.maximum)
        if ((min ?? -Infinity) > (max ?? Infinity)) throw Error('invalid_range')
        let num = p.type === 'integer' ? z.int() : z.number()
        if (min !== undefined) num = num.min(min)
        if (max !== undefined) num = num.max(max)
        rule = num
        def = { type: 'number', integer: p.type === 'integer', min, max }
        break
      }
      case 'boolean':
        keys(p, common)
        rule = z.boolean()
        def = { type: 'boolean' }
        break
      case 'string': {
        keys(p, [...common, 'maxLength', 'enum', 'minLength'])
        const maxLength = z
          .int()
          .min(1)
          .max(4096)
          .default(output ? 4096 : 200)
          .parse(p.maxLength)
        const min = z
          .int()
          .min(0)
          .max(output ? maxLength : 1)
          .default(output ? 0 : 1)
          .parse(p.minLength)
        const values = z.array(z.string().min(1).max(maxLength)).min(1).max(128).optional().parse(p.enum)
        const str = z
          .string()
          .min(output ? min : 1)
          .max(maxLength)
        rule = values ? z.enum(values).pipe(str) : str
        def = { type: 'string', maxLength, enum: values }
        break
      }
      default:
        throw Error('unsupported_type')
    }
    const propDesc = cleanText(p.description, 160)
    if (propDesc) def.description = propDesc
    if (p.default !== undefined) {
      if (!optional) throw Error('required_default')
      def.default = rule.parse(p.default) as InputSpec['default']
      rule = rule.default(def.default!)
    } else if (optional) {
      rule = rule.optional()
      def.optional = true
    }
    if (propDesc) rule = rule.describe(propDesc)
    rules[key] = rule
    input[key] = def
  }
  const rootDesc = cleanText(node.description, 160)
  const obj = z.strictObject(rules)
  return { schema: rootDesc ? obj.describe(rootDesc) : obj, input }
}

export function describe(tool: Tool, grant: Grant, name: string, allowAdapterRights = false) {
  if (
    tool.annotations?.destructiveHint === true ||
    tool.annotations?.readOnlyHint === false ||
    tool.execution?.taskSupport === 'required'
  )
    throw Error('unsupported_execution')
  const parsed = shape(tool.inputSchema)
  const output = tool.outputSchema ? shape(tool.outputSchema, 0, true) : undefined
  const description = grant.description || cleanText(tool.description, 240) || tool.name
  const base = { spec: undefined, name, description, input: parsed.schema, inputSpec: parsed.input, output: output?.schema }
  const map = grant.mapping
  if (!map) {
    if ((grant.bind || grant.refresh) && !(allowAdapterRights && !grant.expose)) throw Error('mapping_required')
    return base
  }
  if (!output) throw Error('output_required')
  const input = { ...parsed.input }
  if (map.modeParam) {
    const m = input[map.modeParam]
    if (
      m?.type !== 'string' ||
      !m.enum ||
      !map.modes ||
      !map.defaultMode ||
      Object.keys(map.modes).some((k) => !m.enum!.includes(k))
    )
      throw Error('invalid_modes')
    delete input[map.modeParam]
  } else if (map.modes || map.defaultMode) throw Error('missing_mode_param')
  if (map.timeKey && output.input[map.timeKey]?.type !== 'number') throw Error('invalid_time_key')
  const fields: DataSpec['fields'] = {}
  for (const [id, { key, ...f }] of Object.entries(map.fields)) {
    const prop = output.input[key ?? id]
    if (!prop || !(prop.type === 'string' || prop.type === 'number')) throw Error('invalid_mapping')
    fields[id] = {
      ...f,
      kind: 'observation',
      type: prop.type === 'number' ? 'number' : 'text',
      ...(prop.type === 'number' && { min: prop.min, max: prop.max }),
    }
  }
  const spec: DataSpec = {
    name,
    description,
    input,
    fields,
    modes: map.modes,
    defaultMode: map.defaultMode,
    refresh: map.refresh,
  }
  return { ...base, spec }
}
