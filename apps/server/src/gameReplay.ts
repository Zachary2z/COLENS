import { sources, type GameQuery } from '@lensforge/core'
import { gamesClient, nbaTransport } from './nba.ts'

// Fictional upstream rows only. The public transport still enforces its
// response limit, parser, quota and query-keyed cache. No network fallback.
export function gameReplay(now = Date.now) {
  const teams = Object.entries(sources['bdl-nba'].teams)
  const steps = [[0, 0, 0], [1, 15, 12], [1, 18, 14], [2, 40, 36], null, [4, 94, 98], [4, 100, 102]] as const
  let elapsed = 0,
    started: number | undefined
  const age = () => elapsed + (started === undefined ? 0 : Math.max(0, now() - started))
  const step = () => Math.min(steps.length - 1, Math.floor(age() / 60000))
  const transport = nbaTransport(
    'simulation',
    async (url) => {
      const id = Number(new URL(String(url)).searchParams.get('team_ids[]'))
      const index = teams.findIndex(([, team]) => team.id === id)
      if (index < 0) throw Error('unknown')
      const i = step(),
        row = steps[i]
      if (!row) return new Response(null, { status: 503 })
      const side = (j: number) => ({ id: teams[j][1].id, abbreviation: teams[j][0] })
      const [period, away, home] = row
      const state = i === 0 ? 'scheduled' : i === steps.length - 1 ? 'final' : 'in_progress'
      return Response.json({
        data: [
          {
            id: 900000 + id,
            datetime: new Date(now() - age() + 60000).toISOString(),
            home_team: side(index),
            visitor_team: side((index + 1) % teams.length),
            home_team_score: home,
            visitor_team_score: away,
            period,
            status: state,
            status_state: state,
            time: state === 'in_progress' ? (i === 1 ? '06:20' : '01:10') : null,
          },
        ],
        meta: {},
      })
    },
    now,
  )
  const client = gamesClient(transport, now)
  return {
    transport,
    control(action: 'start' | 'pause' | 'status') {
      if (action === 'start' && started === undefined) started = now()
      if (action === 'pause') {
        elapsed = age()
        started = undefined
      }
      return {
        simulated: true,
        playing: started !== undefined && step() < steps.length - 1,
        step: step(),
        step_ms: 60000,
      }
    },
    async read(query: GameQuery, refresh = false) {
      const result = await client(query, refresh)
      const snapshot = result.snapshot
      if (!snapshot) return result
      const copy = structuredClone(snapshot)
      for (const v of new Set(Object.values(copy.values))) v.detail = '模拟 ' + (v.detail ?? '')
      return { ...result, snapshot: copy }
    },
  }
}
