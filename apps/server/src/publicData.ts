// Shared by the two network hosts. Never import this adapter into Core.
import {
  dataDueAt,
  dataSpec,
  dataQueryKey,
  sources,
  type DataResult,
  type DataSnapshot,
  type DataQuery,
  type WeatherQuery,
} from '@lensforge/core/runtime'
const weather = sources['open-meteo']
export const weatherHost = 'api.open-meteo.com'
type DataField = keyof typeof weather.fields
const current = (Object.keys(weather.fields) as DataField[]).filter((k) => weather.fields[k].kind === 'model')
const codes: Record<number, string> = {
  0: '晴',
  1: '晴间多云',
  2: '多云',
  3: '阴',
  45: '雾',
  48: '雾凇',
  51: '小毛雨',
  53: '毛毛雨',
  55: '密毛雨',
  56: '冻毛雨',
  57: '强冻毛雨',
  61: '小雨',
  63: '中雨',
  65: '大雨',
  66: '冻雨',
  67: '强冻雨',
  71: '小雪',
  73: '中雪',
  75: '大雪',
  77: '雪粒',
  80: '小阵雨',
  81: '阵雨',
  82: '强阵雨',
  85: '阵雪',
  86: '强阵雪',
  95: '雷暴',
  96: '雷暴冰雹',
  99: '强雷雹',
}
export function endpoint(q: DataQuery) {
  if ('params' in q || q.source !== 'open-meteo' || !Object.hasOwn(weather.cities, q.city))
    throw Error('query')
  const [lat, lon] = weather.cities[q.city]
  return (
    'https://' +
    weatherHost +
    ':443/v1/forecast?latitude=' +
    lat +
    '&longitude=' +
    lon +
    '&current=' +
    current.join(',') +
    '&hourly=precipitation_probability&forecast_hours=4&timezone=Asia%2FShanghai'
  )
}
function timestamp(t: unknown) {
  if (typeof t !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(t)) throw Error('time')
  const ms = Date.parse(t + '+08:00')
  if (!Number.isFinite(ms) || new Date(ms + 28800000).toISOString().slice(0, 16) !== t) throw Error('time')
  return ms
}
export function parseWeather(query: WeatherQuery, body: string, at: number): DataSnapshot {
  const d = JSON.parse(body),
    c = d.current,
    u = d.current_units,
    h = d.hourly,
    k = 'precipitation_probability'
  const [lat, lon] = weather.cities[query.city]
  if (
    !Number.isFinite(d.latitude) ||
    !Number.isFinite(d.longitude) ||
    Math.abs(d.latitude - lat) > 0.5 ||
    Math.abs(d.longitude - lon) > 0.5 ||
    d.utc_offset_seconds !== 28800
  )
    throw Error('metadata')
  const values: DataSnapshot['values'] = {}
  function value(key: DataField, n: unknown) {
    const f = weather.fields[key]
    if (n == null) return
    if (
      typeof n !== 'number' ||
      !Number.isFinite(n) ||
      n < f.min ||
      n > f.max ||
      (!f.precision && !Number.isInteger(n))
    )
      throw Error('value')
    return f.type === 'code' ? codes[n] : n
  }
  if (c != null) {
    if (c.interval !== 900) throw Error('metadata')
    const time_ms = timestamp(c.time)
    if (time_ms > at + 120000 || at - time_ms >= 1800000) throw Error('outdated')
    for (const field of current) {
      if (c[field] == null) continue
      if (u[field] !== (field === 'weather_code' ? 'wmo code' : weather.fields[field].unit))
        throw Error('unit')
      const v = value(field, c[field])
      if (v !== undefined) values[field] = { value: v, time_ms }
    }
  }
  if (h?.[k] != null) {
    if (
      d.hourly_units?.[k] !== '%' ||
      !Array.isArray(h.time) ||
      !Array.isArray(h[k]) ||
      h.time.length !== h[k].length ||
      h.time.length > 5
    )
      throw Error('forecast metadata')
    const ends: number[] = h.time.map(timestamp)
    if (ends.some((e, i) => e % 3600000 !== 0 || (i > 0 && e - ends[i - 1] !== 3600000))) throw Error('hours')
    const j = ends.findIndex((e) => e > at),
      end_ms = ends[j]
    if (j < 0 || end_ms - at > 3600000) throw Error('forecast')
    const rain = value(k, h[k][j])
    if (rain !== undefined) values[k] = { value: rain, time_ms: end_ms - 3600000, end_ms }
  }
  if (!Object.keys(values).length) throw Error('empty')
  return { query, values, fetched_ms: at }
}
async function read(q: WeatherQuery, request: typeof fetch, now: () => number) {
  return parseWeather(q, await boundedBody(request, endpoint(q), 16384), now())
}
export async function boundedBody(
  request: typeof fetch,
  url: string,
  limit: number,
  headers?: Record<string, string>,
) {
  const abort = new AbortController(),
    timeout = setTimeout(() => abort.abort(), 10000)
  try {
    const r = await request(url, { headers, signal: abort.signal, redirect: 'error', credentials: 'omit' })
    if (!r.ok || !r.body || Number(r.headers.get('content-length')) > limit) throw Error('response')
    const reader = r.body.getReader(),
      decoder = new TextDecoder('utf-8', { fatal: true })
    let bytes = 0,
      body = ''
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > limit) throw Error('limit')
      body += decoder.decode(part.value, { stream: true })
    }
    if (abort.signal.aborted) throw Error('timeout')
    return body + decoder.decode()
  } finally {
    clearTimeout(timeout)
    abort.abort()
  }
}
// Cache lifetime is the host session. Bound cardinality even with free-form parameters.
export function dataClient(request: typeof fetch = fetch, now = Date.now) {
  const client = cachedReader<WeatherQuery>((q) => read(q, request, now), now)
  return async (q: DataQuery, refresh = false): Promise<DataResult> =>
    !('params' in q) && q.source === 'open-meteo' ? client(q, refresh) : { status: 'unavailable' }
}
export function cachedReader<Q extends DataQuery>(load: (q: Q) => Promise<DataSnapshot>, now: () => number) {
  const cache = new Map<string, DataResult>(),
    pending = new Map<string, Promise<DataResult>>(),
    attempt = new Map<string, number>(),
    clocks = new Map<string, { fetched: number; samples: Map<string, number> }>()
  return async (q: Q, refresh = false): Promise<DataResult> => {
    const policy = dataSpec(q.source)!.refresh
    const key = dataQueryKey(q),
      busy = pending.get(key)
    if (busy) return busy
    const last = cache.get(key),
      s = last?.snapshot,
      t = now()
    if (last && t >= (attempt.get(key) ?? 0) && t - (attempt.get(key) ?? 0) < policy.cooldown_ms) return last
    if (!refresh && last?.status === 'fresh' && s && t >= s.fetched_ms && t < dataDueAt(q, s)) return last
    if (!attempt.has(key) && attempt.size >= 128) {
      const old = [...attempt.keys()].find((k) => !pending.has(k))
      if (old === undefined) return { status: 'unavailable' }
      cache.delete(old)
      attempt.delete(old)
      clocks.delete(old)
    }
    attempt.set(key, t)
    const fallback = (): DataResult =>
      s && now() - s.fetched_ms < policy.retain_ms
        ? { status: 'stale', snapshot: s }
        : { status: 'unavailable' }
    const work = Promise.resolve()
      .then(() => load({ ...q }))
      .then((snapshot): DataResult => {
        // Retain watermarks, never splice values from separate responses.
        const clock = clocks.get(key) ?? { fetched: 0, samples: new Map<string, number>() }
        if (dataQueryKey(snapshot.query) !== key || snapshot.fetched_ms < clock.fetched) return fallback()
        const values = Object.fromEntries(
          Object.entries(snapshot.values).filter(([k, v]) => v.time_ms >= (clock.samples.get(k) ?? 0)),
        )
        if (!Object.keys(values).length) return fallback()
        clock.fetched = snapshot.fetched_ms
        for (const [k, v] of Object.entries(values)) clock.samples.set(k, v.time_ms)
        clocks.set(key, clock)
        return { status: 'fresh', snapshot: { ...snapshot, values } }
      }, fallback)
      .then((result) => {
        cache.set(key, result)
        return result
      })
      .finally(() => pending.delete(key))
    pending.set(key, work)
    return work
  }
}
