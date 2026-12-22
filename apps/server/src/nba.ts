// Server only. Team codes and provider IDs come from /v1/teams, not model output.
import { sources, type GameQuery, type DataSnapshot } from '@lensforge/core'
import { boundedBody, cachedReader } from './publicData.ts'
import { z } from 'zod'
const provider = sources['bdl-nba']
const team = z.object({ id: z.int().positive(), abbreviation: z.string().regex(/^[A-Z]{3}$/) })
const game = z.object({
  id: z.int().positive(),
  datetime: z.iso.datetime({ offset: true }).nullable(),
  home_team: team,
  visitor_team: team,
  home_team_score: z.int().nonnegative().max(999).nullish(),
  visitor_team_score: z.int().nonnegative().max(999).nullish(),
  status: z.string(),
  status_state: z.string().optional(),
  postponed: z.boolean().optional(),
  period: z.int().nonnegative(),
  time: z.string().nullable(),
})
const page = z.object({ data: z.array(game).max(50), meta: z.object({ next_cursor: z.null().optional() }) })
export function gamesEndpoint(q: GameQuery, now: number) {
  const day = (i: number) => new Date(now + i * 86400000).toISOString().slice(0, 10)
  return (
    'https://api.balldontlie.io/v1/games?team_ids[]=' +
    provider.teams[q.team].id +
    '&start_date=' +
    day(-7) +
    '&end_date=' +
    day(14) +
    '&per_page=50'
  )
}
// The game clock is a provider reading, never a countdown from fetch time.
function progress(g: z.infer<typeof game>) {
  const raw = g.time?.trim() ?? ''
  if (/^halftime$/i.test(g.status.trim()) || /^halftime$/i.test(raw)) return '中场'
  if (!g.period) return '进行中'
  const period = g.period > 4 ? 'OT' + (g.period - 4) : 'Q' + g.period
  const parts = /^(?:(Q[1-4]|OT[1-9]?)\s+)?(\d{1,2}):([0-5]\d)$/.exec(raw)
  const label = '进行中 ' + period
  if (!parts) return label
  const [, prefix, minutes, seconds] = parts
  if (prefix && (prefix === 'OT' ? 'OT1' : prefix) !== period) return label
  if (Number(minutes) * 60 + Number(seconds) > (g.period > 4 ? 300 : 720)) return label
  return label + ' ' + minutes + ':' + seconds
}
export function parseGames(q: GameQuery, body: string, at: number, partial = false): DataSnapshot {
  const rows = page
    .parse(JSON.parse(body))
    .data.flatMap((g) => {
      if (
        ![g.home_team, g.visitor_team].every(
          (t) =>
            Object.hasOwn(provider.teams, t.abbreviation) &&
            provider.teams[t.abbreviation as GameQuery['team']].id === t.id,
        ) ||
        g.home_team.id === g.visitor_team.id ||
        ![g.home_team.id, g.visitor_team.id].includes(provider.teams[q.team].id)
      )
        throw Error('team')
      if (g.postponed || ['postponed', 'canceled', 'abandoned'].includes(g.status_state ?? '')) return []
      const state =
        g.status_state ??
        (/^Final\b/.test(g.status)
          ? 'final'
          : /Qtr|Halftime|OT/.test(g.status)
            ? 'in_progress'
            : g.period === 0
              ? 'scheduled'
              : 'unknown')
      if (!g.datetime || !['scheduled', 'in_progress', 'final'].includes(state)) throw Error('uncertain')
      return [{ g, state, start: Date.parse(g.datetime) }]
    })
    .sort((a, b) => a.start - b.start)
  const upcoming = rows.find((r) => r.state === 'scheduled' && r.start > at)
  const selected =
    q.mode === 'next'
      ? upcoming
      : (rows.findLast((r) => r.state === 'in_progress') ??
        rows.findLast((r) => r.state === 'final') ??
        upcoming)
  const snap: DataSnapshot = { query: q, fetched_ms: at, values: {} }
  if (!selected) {
    snap.game = { state: 'empty' }
    for (const key of ['matchup', 'score', 'tipoff'] as const)
      snap.values[key] = {
        value: '暂无比赛',
        time_ms: at,
        detail: q.mode === 'next' ? '后14天' : '前7至后14天',
      }
    return snap
  }
  const { g, start, state } = selected
  const scheduled = state === 'scheduled',
    final = state === 'final'
  const match = g.visitor_team.abbreviation + '@' + g.home_team.abbreviation
  const date = new Date(start + 28800000).toISOString().slice(5, 16).replace('T', ' ')
  const status = scheduled ? '未开赛' : final ? '已结束' : progress(g)
  const missingScore = !scheduled && (g.home_team_score == null || g.visitor_team_score == null)
  if (missingScore && !partial) throw Error('missing scores')
  snap.game = { id: g.id, tipoff_ms: start, state: scheduled ? 'scheduled' : final ? 'final' : 'in_progress' }
  const value = (label: string, value: string, detail: string) => ({
    label,
    value,
    detail,
    time_ms: at,
    ...(scheduled && start < at + provider.refresh.interval_ms ? { end_ms: start } : {}),
  })
  snap.values.matchup = value('客队@主队', match, status)
  snap.values.tipoff = value(match, date, status + ' 北京')
  if (missingScore) return snap
  snap.values.score = scheduled
    ? snap.values.tipoff
    : value(match, g.visitor_team_score + ':' + g.home_team_score, status)
  return snap
}
// One limiter per API instance shared by Lab and normal sessions. Separate result caches.
export function nbaTransport(key: string, request: typeof fetch = fetch, now = Date.now) {
  let attempts: number[] = []
  return async (q: GameQuery) => {
    const t = now()
    attempts = attempts.filter((x) => t - x < 60000)
    if (!key.trim() || attempts.length >= 5) throw Error('not available')
    attempts.push(t)
    const body = await boundedBody(request, gamesEndpoint(q, t), 131072, { Authorization: key })
    return parseGames(q, body, now(), true)
  }
}
export function gamesClient(load: ReturnType<typeof nbaTransport>, now = Date.now) {
  return cachedReader(load, now)
}
