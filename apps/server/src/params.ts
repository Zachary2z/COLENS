import type { AppVersion } from '@lensforge/core'

import { z } from 'zod'

// Compatibility only. Never derive a value or permission from an echoed literal.
// A named snapshot, unlike presentation text, must still exist at execution.
const legacyPart = z.union([
  z.strictObject({ quote: z.string(), at: z.int().optional() }),
  z.strictObject({ memory: z.int().nonnegative() }),
  z.strictObject({ tool: z.string().min(1).max(16) }),
  z.strictObject({
    ref: z.string().min(1).max(16),
    speaker: z.enum(['user', 'answer']),
    quote: z.string().optional(),
  }),
])
export const legacyBasis = z.union([
  legacyPart,
  z.strictObject({
    calc: z.enum(['add', 'subtract', 'multiply', 'divide']),
    left: legacyPart,
    right: legacyPart,
  }),
])

// The model chooses a role and a final integer. Only the server maps it to an editable key.
export const adjustments = z
  .array(
    z.strictObject({
      role: z.enum(['target', 'duration']),
      value: z.int().positive(),
      quote: z.string().optional(),
      basis: legacyBasis.optional(),
    }),
  )
  .min(1)
  .max(2)
export function parameterEdit(v: AppVersion, selection: unknown) {
  const parsed = adjustments.safeParse(selection)
  if (!parsed.success) return
  const c = v.config
  // Resolve roles from schema references, never from app names or parameter IDs.
  const limits = Object.entries(c.state).flatMap(([id, s]) =>
    s.type === 'integer' && typeof s.max !== 'number' ? [{ id, key: s.max.param }] : [],
  )
  const timers = Object.entries(c.timers)
  const components = Object.values(c.components)
  const changes: Record<string, number> = {}
  const requested = new Set<string>()
  for (const { role, value } of parsed.data) {
    const time = role === 'duration'
    let key: string
    if (time) {
      if (timers.length !== 1) return
      const [id, { duration_source: source }] = timers[0]
      // Duration belongs to a runnable timer, independent of which values the HUD displays.
      const starts = Object.values(c.input_bindings).some((action) =>
        c.actions[action]?.steps.some(
          (s) => (s.op === 'timer.start' || s.op === 'timer.toggle') && s.timer_id === id,
        ),
      )
      if (source.type !== 'param' || !starts) return
      key = source.key
      if (limits.some((x) => x.key === key)) return
    } else {
      if (limits.length !== 1) return
      const limit = limits[0]
      const metric = components.find((x) => x.type === 'Metric' && x.key === limit.id && x.show_max)
      if (!metric || metric.type !== 'Metric') return
      if (
        Object.values(c.actions).some((a) =>
          a.steps.some(
            (s) =>
              s.op === 'state.increment' &&
              s.key === limit.id &&
              s.value < -1 &&
              value > -s.value &&
              c.params[limit.key] === -s.value,
          ),
        )
      )
        return

      key = limit.key
      if (timers.some(([, t]) => t.duration_source.type === 'param' && t.duration_source.key === key)) return
    }
    // A timer duration must not double as a counter threshold. Bounds may
    // drive the associated counter's own completion logic, not another one's.
    for (const action of Object.values(c.actions)) {
      for (const { when } of [action, ...action.steps]) {
        if (
          when &&
          typeof when.value !== 'number' &&
          when.value.param === key &&
          (time || when.key !== limits[0].id)
        )
          return
      }
    }
    if (!Object.hasOwn(c.params, key) || requested.has(key)) return
    requested.add(key)
    if (value !== c.params[key]) changes[key] = value
  }
  return changes
}
