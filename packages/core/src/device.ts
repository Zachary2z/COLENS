import { z } from 'zod'
import { limits, type Result, type Snapshot } from './contracts.js'
import { migrate } from './runtime.js'
import { prepareVersion } from './validate.js'
export * from './runtime.js'

function error(code: string, message: string, path = '/revision'): Result<never> {
  return { ok: false, issues: [{ layer: 'version', path, code, message }] }
}

// Object order has no meaning in JSON. Array order (actions, steps) does.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  )
}
const cycle_ms = z.int().positive().max(86400000).optional()
const storedState = z.object({
  app_id: z.string(),
  revision: z.int().positive(),
  values: z.record(z.string(), z.int()),
  checked: z.record(z.string(), z.array(z.string()).max(limits.entries)).optional(),
  timers: z.record(
    z.string(),
    z.discriminatedUnion('status', [
      z.object({ status: z.enum(['Idle', 'Finished']) }),
      z.object({ status: z.literal('Running'), cycle_ms, deadline_ms: z.int().positive() }),
      z.object({ status: z.literal('Paused'), cycle_ms, remaining_ms: z.int().positive().max(86400000) }),
    ]),
  ),
})

// Storage is an untrusted boundary. The short-lived UI alert is deliberately not restored.
export function restoreSnapshot(
  app_id: string,
  raw: unknown,
  available?: readonly string[],
): Result<Snapshot> {
  if (!raw || typeof raw !== 'object' || !('version' in raw) || !('state' in raw))
    return error('snapshot', '快照不完整', '')
  const prepared = prepareVersion(raw.version, available)
  if (!prepared.ok) return prepared
  const version = prepared.value
  const result = storedState.safeParse(raw.state)
  if (!result.success) return error('snapshot', '运行状态损坏', '/state')
  const state = result.data
  if (version.app_id !== app_id || state.app_id !== app_id || state.revision !== version.revision)
    return error('identity', '快照与应用或版本不匹配', '/state')
  // Validate membership against the saved revision, before migrating to a different ordering.
  for (const [key, def] of Object.entries(version.config.state)) {
    if (def.type !== 'list') continue
    const ids = state.checked?.[key]
    if (
      !ids ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !def.initial.some((item) => item.id === id))
    )
      return error('snapshot', '清单勾选数据损坏', '/state/checked/' + key)
  }
  return { ok: true, value: { version, state: migrate(version, { state, version }) } }
}

// Device installs may skip revisions, but cannot roll back or overwrite an existing revision.
export function receiveVersion(
  app_id: string,
  input: unknown,
  old?: Snapshot,
  available?: readonly string[],
): Result<Snapshot> {
  const next = prepareVersion(input, available)
  if (!next.ok) return next
  const version = next.value
  if (version.app_id !== app_id || (old && old.version.app_id !== app_id))
    return error('identity', '应用 ID 不匹配', '/app_id')
  if (old && version.revision <= old.version.revision) {
    if (
      version.revision === old.version.revision &&
      canonical(old.version.config) === canonical(version.config)
    )
      return { ok: true, value: old }
    return error('stale', '设备已有更新版本或同版本内容冲突')
  }
  return { ok: true, value: { version, state: migrate(version, old) } }
}
