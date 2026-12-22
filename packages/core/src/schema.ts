import { type DataParams, type InputSpec, dataSpec, dataOptions, type DataQuery } from './data.js'
import { z } from 'zod'
import { limits, registry } from './contracts.js'

const id = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,39}$/)
  .refine((k) => !Object.prototype.hasOwnProperty.call(Object.prototype, k) && k !== 'prototype')
const text = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\u0000-\u001f\u007f]+$/)
const integer = z.int().min(-999999).max(999999)
const seconds = z.int().min(1).max(86400)
const dict = <T extends z.ZodType>(item: T) => z.record(id, item).refine((v) => Object.keys(v).length <= 32)
const param = z.strictObject({ param: id })
const number = z.union([integer, param])
const variable = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('integer'), initial: integer, min: integer, max: number }),
  z.strictObject({
    type: z.literal('steps'),
    initial: z
      .array(z.strictObject({ id, title: text, duration: seconds }))
      .min(1)
      .max(limits.entries),
  }),
  z.strictObject({
    type: z.literal('pages'),
    initial: z.array(z.strictObject({ id, text })).min(1).max(limits.entries),
  }),
  z.strictObject({
    type: z.literal('list'),
    initial: z
      .array(z.strictObject({ id, text, checked: z.boolean().default(false) }))
      .min(1)
      .max(limits.entries),
  }),
])
const timer = z.strictObject({
  duration_source: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('param'), key: id }),
    z.strictObject({ type: z.literal('current_step'), steps_key: id }),
  ]),
})
const condition = z.strictObject({ key: id, op: z.enum(['lt', 'eq', 'gt', 'lte', 'gte']), value: number })
const when = condition.optional()
const op = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('data.refresh'), when }),
  z.strictObject({ op: z.literal('state.reset'), key: id, when }),
  z.strictObject({ op: z.literal('state.increment'), key: id, value: integer.refine((v) => v !== 0), when }),
  z.strictObject({ op: z.enum(['step.next', 'step.previous']), steps_key: id, when }),
  z.strictObject({ op: z.enum(['content.next', 'content.previous', 'list.toggle']), key: id, when }),
  z.strictObject({ op: z.enum(['timer.start', 'timer.reset', 'timer.toggle']), timer_id: id, when }),
  z.strictObject({
    op: z.literal('alert.show'),
    message: text,
    param: id.optional(),
    auto_dismiss_ms: z.int().min(250).max(10000).default(3000),
    when,
  }),
  z.strictObject({ op: z.literal('log.append'), event: id, payload_keys: z.array(id).max(8), when }),
])
const action = z.strictObject({
  label: text.optional(),
  when,
  steps: z.array(op).min(1).max(limits.actionSteps),
})
const slot = z.enum(['left', 'right', 'content', 'timer'])
// A deliberately small input dialect. Only declared properties reach an adapter.
export const sourceId = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,63}$/)
  .refine((k) => !(k in Object.prototype) && k !== 'prototype')
export function inputSchema(fields: Record<string, InputSpec>, partial = false) {
  function parameter(s: InputSpec): z.ZodType {
    let rule: z.ZodType
    if (s.type === 'string')
      rule = z
        .string()
        .trim()
        .min(1)
        .max(s.maxLength ?? 200)
        .refine((v) => !s.enum || s.enum.includes(v))
    else if (s.type === 'number')
      rule = (s.integer ? z.int() : z.number())
        .min(s.min ?? -Number.MAX_SAFE_INTEGER)
        .max(s.max ?? Number.MAX_SAFE_INTEGER)
    else if (s.type === 'boolean') rule = z.boolean()
    else rule = inputSchema(s.properties, partial)
    return partial
      ? rule.optional()
      : s.default !== undefined
        ? rule.prefault(s.default)
        : s.optional
          ? rule.optional()
          : rule
  }
  return z.strictObject(Object.fromEntries(Object.entries(fields).map(([k, s]) => [k, parameter(s)])))
}
export const queryArguments = z.record(sourceId, z.unknown()).refine((v) => JSON.stringify(v).length <= 2048)
export function makeQuery(source: string, args: DataParams, mode?: string): DataQuery | undefined {
  const def = dataSpec(source),
    options = dataOptions(source, mode)
  if (!def || !options || !queryArguments.safeParse(args).success) return
  const parsed = inputSchema(def.input).safeParse(args)
  if (!parsed.success || !queryArguments.safeParse(parsed.data).success) return
  return {
    source,
    ...(def.subjectKey ? parsed.data : { params: parsed.data }),
    ...(options.mode && { mode: options.mode }),
  } as DataQuery
}
export const DataQuerySchema: z.ZodType<DataQuery> = z
  .strictObject({
    source: sourceId,
    mode: sourceId.optional(),
    params: queryArguments.optional(),
  })
  .catchall(z.unknown())
  .transform((value, ctx) => {
    const { source, mode, params, ...flat } = value
    const def = dataSpec(source)
    const part = def?.subjectKey ? !params && flat : !Object.keys(flat).length && params
    const q = part && makeQuery(source, part, mode)
    if (!q || (def?.subjectKey && def.modes && !mode)) {
      ctx.addIssue({ code: 'custom', message: 'Unregistered or invalid data query' })
      return z.NEVER
    }
    return q
  })
const component = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('Data'), slot, field: sourceId }),
  z.strictObject({ type: z.enum(['Text', 'List']), slot, key: id }),
  z.strictObject({
    type: z.literal('Metric'),
    slot,
    label: text,
    key: id,
    show_max: z.boolean().default(false),
  }),
  z.strictObject({ type: z.literal('Timer'), slot, label: text, timer_id: id }),
  z.strictObject({ type: z.literal('Step'), slot, steps_key: id }),
])
export const AppSchema = z.strictObject({
  schema_version: z.literal('1.0'),
  app_id: id,
  name: text,
  layout: z.strictObject({
    preset: z.enum(
      Object.keys(registry.layouts) as [keyof typeof registry.layouts, ...(keyof typeof registry.layouts)[]],
    ),
  }),
  data: DataQuerySchema.optional(),
  params: dict(integer).default({}),
  state: dict(variable),
  timers: dict(timer).default({}),
  components: dict(component),
  actions: dict(action),
  events: z.record(z.string().regex(/^timer\.[a-z][a-z0-9_]{0,39}\.finished$/), id).default({}),
  input_bindings: z.strictObject({
    primary: id,
    next: id.optional(),
    previous: id.optional(),
    back: z.literal('system.back').default('system.back'),
  }),
  required_capabilities: z.array(id).max(16).default([]),
})
export type AppConfig = z.output<typeof AppSchema>
export type Action = AppConfig['actions'][string]
export type Condition = NonNullable<Action['when']>
export type Component = AppConfig['components'][string]
export type Variable = AppConfig['state'][string]

// Structural generation aid. References, capabilities and simulation still require prepareVersion.
export function generationSchema() {
  return z.toJSONSchema(AppSchema, { io: 'input' })
}
