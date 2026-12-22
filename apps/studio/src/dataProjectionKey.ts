import type { AppVersion } from '@lensforge/core'
import { dataQueryKey } from '@lensforge/core/runtime'

export type DataSpaceKind = 'prod' | 'sim' | 'replay'

/**
 * Compute the stable projection identity for external read-only data fetching.
 *
 * Depends ONLY on:
 * - active space (`prod` | `sim` | `replay`)
 * - whether the display is an active app (`act`) or a specific isolated preview session (`iso:<sessionId>`)
 * - app_id, revision, and canonical `dataQueryKey(config.data)`
 *
 * Pure frame ticks (250ms clock) or UI-only frame updates do NOT change `isolatedSessionId`,
 * so they never change this key or restart/abort in-flight data requests.
 * Switching to a new preview session, saved version, app, revision, query, or environment
 * produces a new key and isolates stale responses.
 */
export function buildDataProjectionKey(
  space: DataSpaceKind,
  version: AppVersion | null | undefined,
  isolatedSessionId: number | null,
): string | null {
  const query = version?.config.data
  if (!version || !query) return null
  const scope = isolatedSessionId !== null ? `iso:${isolatedSessionId}` : 'act'
  return `${space}:${scope}:${version.app_id}:${version.revision}:${dataQueryKey(query)}`
}
