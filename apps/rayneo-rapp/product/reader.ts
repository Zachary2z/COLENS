// Use a pinned HTTPS origin from build settings, never from AppConfig.
import { z } from 'zod'
import { dataQueryKey, dataSpec, sources, type DataQuery, type DataResult } from '@lensforge/core/runtime'
import { boundedBody } from './publicData.ts'
const label = z.string().min(1).max(48)
const time = z.int().positive()
const slot = z.strictObject({
  label: label.optional(),
  detail: label,
  value: label,
  time_ms: time,
  end_ms: time.optional(),
})
const schema = z.strictObject({
  status: z.enum(['fresh', 'stale']),
  snapshot: z.strictObject({
    query: z.strictObject({
      source: z.literal('bdl-nba'),
      team: z.enum(Object.keys(sources['bdl-nba'].teams)),
      mode: z.enum(Object.keys(sources['bdl-nba'].modes)),
    }),
    fetched_ms: time,
    game: z.strictObject({
      state: z.enum(['scheduled', 'in_progress', 'final', 'empty']),
      id: z.int().positive().optional(),
      tipoff_ms: time.optional(),
    }),
    values: z.strictObject(Object.fromEntries(Object.keys(sources['bdl-nba'].fields).map(k => [k, slot]))),
  }),
})
export type Grant = {
  origin: string
  token: string
  expires: number
  app_id: string
  revision: number
  key: string
}
export function reader(
  origin: string,
  token: string,
  query: DataQuery,
  request: typeof fetch = fetch,
  now = Date.now,
  fallback?: DataResult['snapshot'],
) {
  if (
    !/^https:\/\/[a-z0-9.-]+$/.test(origin) ||
    !/^[a-f0-9]{64}$/.test(token) ||
    dataSpec(query.source)?.device !== 'snapshot'
  )
    throw Error('grant')
  const policy = dataSpec(query.source)!.refresh
  let last = fallback && dataQueryKey(fallback.query) === dataQueryKey(query) ? fallback : undefined,
    pending: Promise<DataResult> | undefined
  async function load(): Promise<DataResult> {
    try {
      const text = await boundedBody(request, origin + '/data', 8192, { Authorization: 'Bearer ' + token })
      const { snapshot: s, status } = schema.parse(JSON.parse(text))
      if (
        dataQueryKey(s.query as DataQuery) !== dataQueryKey(query) ||
        s.fetched_ms < (last?.fetched_ms ?? 0) ||
        s.fetched_ms > now() + 30000 ||
        now() - s.fetched_ms >= policy.retain_ms
      )
        throw Error('scope')
      last = { ...s, query }
      return { status, snapshot: last }
    } catch {
      return last && now() - last.fetched_ms < policy.retain_ms
        ? { status: 'stale', snapshot: last }
        : { status: 'unavailable' }
    }
  }
  return () =>
    (pending ??= load().finally(() => {
      pending = undefined
    }))
}
