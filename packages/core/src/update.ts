import patch, { type Operation } from 'fast-json-patch'
import type { AppVersion, Frame, Input, Result, Snapshot, SyncStatus, Version } from './contracts.js'
import { createRuntime, migrate } from './runtime.js'
import { prepareVersion } from './validate.js'

export type Review = { base: Version; candidate: AppVersion; diff: Operation[]; needs_confirmation: boolean }
export type ExpectedParams = Readonly<Record<string, number>>

function error(code: string, message: string, path = '/revision'): Result<never> {
  return { ok: false, issues: [{ layer: 'version', path, code, message }] }
}

export function reviewUpdate(
  stable: AppVersion,
  input: unknown,
  expected: ExpectedParams = {},
  available?: readonly string[],
): Result<Review> {
  const result = prepareVersion(input, available)
  if (!result.ok) return result
  const candidate = result.value
  const { app_id, revision } = stable
  if (candidate.app_id !== app_id) return error('identity', '不能替换另一个应用', '/app_id')
  if (candidate.revision !== revision + 1) return error('stale', '需要稳定版的下一版本')
  const diff = patch.compare(stable.config, candidate.config)
  if (!diff.length) return error('unchanged', '未发生配置变更', '/config')
  // Intent comes from the caller, never from the generated configuration.
  const keys = Object.keys(expected)
  const exact =
    keys.length === diff.length &&
    keys.every(
      (k) =>
        Object.hasOwn(stable.config.params, k) &&
        diff.some((op) => op.op === 'replace' && op.path === '/params/' + k && op.value === expected[k]),
    )
  return { ok: true, value: { base: { app_id, revision }, candidate, diff, needs_confirmation: !exact } }
}

// Confirmation is the server-held review shown to the user. Recheck at commit time.
export function applyUpdate(
  stable: Snapshot,
  input: unknown,
  expected: ExpectedParams = {},
  confirmed?: Review,
  available?: readonly string[],
): Result<Snapshot> {
  const review = reviewUpdate(stable.version, input, expected, available)
  if (!review.ok) return review
  const { candidate, diff, needs_confirmation } = review.value
  if (
    needs_confirmation &&
    (!confirmed ||
      confirmed.base.app_id !== stable.version.app_id ||
      confirmed.base.revision !== stable.version.revision ||
      JSON.stringify(confirmed.diff) !== JSON.stringify(diff) ||
      patch.compare(confirmed.candidate, candidate).length)
  )
    return error('confirmation_required', '需要确认当前版本的完整变更', '/config')
  return { ok: true, value: { version: candidate, state: migrate(candidate, stable) } }
}

export { receiveVersion, restoreSnapshot } from './device.js'

export function acknowledge(target: Version, observed: Version, proof: 'ack' | 'readback'): SyncStatus {
  return observed.app_id === target.app_id && observed.revision === target.revision
    ? { status: 'applied', target, proof }
    : { status: 'pending', target }
}

// Isolated, disposable session. No write-back of the effective config or preview logs.
export function temporaryRuntime(
  stable: Snapshot,
  overrides: ExpectedParams,
  clock: () => number,
): Result<{ dispatch(input?: Input | 'tick'): Omit<Frame, 'records'> }> {
  const { version } = stable
  const params = { ...version.config.params }
  for (const [k, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(params, k)) return error('unknown_param', '未知临时参数', '/params/' + k)
    params[k] = value
  }
  const result = prepareVersion({ ...version, config: { ...version.config, params } })
  if (!result.ok) return result
  const session = createRuntime(result.value, clock, stable)
  return {
    ok: true,
    value: {
      dispatch(input) {
        const { state, view, back } = session.dispatch(input)
        return { state, view, back }
      },
    },
  }
}
