import type { AppConfig, HudView } from './contracts.js'
function field(
  label: string,
  unit: string,
  precision: number,
  min: number,
  max: number,
  kind: 'model' | 'forecast' | 'game' = 'model',
  type: 'number' | 'code' | 'text' = 'number',
) {
  return {
    label,
    unit,
    precision,
    min,
    max,
    kind,
    type,
    aliases: [] as string[],
  }
}
export const sources = {
  'open-meteo': {
    name: 'Open-Meteo',
    subjectKey: 'city',
    description: '公开城市，不定位。当前模型估算及本小时预报。',
    topics: ['天气', '气象'],
    serverOnly: false,
    refresh: {
      mode: 'poll',
      interval_ms: 300000,
      retain_ms: 86400000,
      model_ms: 900000,
      valid_ms: 1800000,
      cooldown_ms: 5000,
      retry_ms: 30000,
    },
    cities: {
      深圳: [22.5431, 114.0579],
      北京: [39.9042, 116.4074],
      上海: [31.2304, 121.4737],
      广州: [23.1291, 113.2644],
    },
    fields: {
      temperature_2m: { ...field('气温', '°C', 1, -90, 65), aliases: ['温度'] },
      wind_speed_10m: field('风速', 'km/h', 1, 0, 500),
      apparent_temperature: field('体感温度', '°C', 1, -120, 100),
      relative_humidity_2m: {
        ...field('相对湿度', '%', 0, 0, 100),
        aliases: ['湿度'],
      },
      uv_index: { ...field('紫外线指数', '', 1, 0, 40), aliases: ['紫外线'] },
      weather_code: field('天气状况', '', 0, 0, 99, 'model', 'code'),
      precipitation_probability: {
        ...field('降水概率', '%', 0, 0, 100, 'forecast'),
        aliases: ['降雨概率'],
      },
    },
  },
  'bdl-nba': {
    name: 'BALLDONTLIE',
    subjectKey: 'team',
    description: '球队代码。比分客队在前，可能延迟，非直播。',
    defaultMode: 'latest',
    modes: {
      latest: {
        meaning: '进行中优先，否则近7天最近赛果，再否则未来14天首场',
        fields: ['score', 'matchup', 'tipoff'],
      },
      next: { meaning: '仅未来14天下一场', fields: ['matchup', 'tipoff'] },
    },
    topics: ['NBA'],
    serverOnly: true,
    teams: {
      ATL: { id: 1, name: 'Hawks', label: '老鹰' },
      BOS: { id: 2, name: 'Celtics', label: '凯尔特人' },
      BKN: { id: 3, name: 'Nets', label: '篮网' },
      CHA: { id: 4, name: 'Hornets', label: '黄蜂' },
      CHI: { id: 5, name: 'Bulls', label: '公牛' },
      CLE: { id: 6, name: 'Cavaliers', label: '骑士' },
      DAL: { id: 7, name: 'Mavericks', label: '独行侠' },
      DEN: { id: 8, name: 'Nuggets', label: '掘金' },
      DET: { id: 9, name: 'Pistons', label: '活塞' },
      GSW: { id: 10, name: 'Warriors', label: '勇士' },
      HOU: { id: 11, name: 'Rockets', label: '火箭' },
      IND: { id: 12, name: 'Pacers', label: '步行者' },
      LAC: { id: 13, name: 'Clippers', label: '快船' },
      LAL: { id: 14, name: 'Lakers', label: '湖人' },
      MEM: { id: 15, name: 'Grizzlies', label: '灰熊' },
      MIA: { id: 16, name: 'Heat', label: '热火' },
      MIL: { id: 17, name: 'Bucks', label: '雄鹿' },
      MIN: { id: 18, name: 'Timberwolves', label: '森林狼' },
      NOP: { id: 19, name: 'Pelicans', label: '鹈鹕' },
      NYK: { id: 20, name: 'Knicks', label: '尼克斯' },
      OKC: { id: 21, name: 'Thunder', label: '雷霆' },
      ORL: { id: 22, name: 'Magic', label: '魔术' },
      PHI: { id: 23, name: '76ers', label: '76人' },
      PHX: { id: 24, name: 'Suns', label: '太阳' },
      POR: { id: 25, name: 'Trail Blazers', label: '开拓者' },
      SAC: { id: 26, name: 'Kings', label: '国王' },
      SAS: { id: 27, name: 'Spurs', label: '马刺' },
      TOR: { id: 28, name: 'Raptors', label: '猛龙' },
      UTA: { id: 29, name: 'Jazz', label: '爵士' },
      WAS: { id: 30, name: 'Wizards', label: '奇才' },
    },
    refresh: {
      mode: 'poll',
      interval_ms: 60000,
      retain_ms: 900000,
      model_ms: 0,
      valid_ms: 120000,
      cooldown_ms: 15000,
      retry_ms: 30000,
    },
    fields: {
      score: {
        ...field('比分', '', 0, 0, 0, 'game', 'text'),
        aliases: ['赛果'],
      },
      matchup: {
        ...field('对阵', '', 0, 0, 0, 'game', 'text'),
        aliases: ['对手'],
      },
      tipoff: {
        ...field('开赛时间', '', 0, 0, 0, 'game', 'text'),
        aliases: ['开球时间'],
      },
    },
  },
} as const
export const dataFields = {
  ...sources['open-meteo'].fields,
  ...sources['bdl-nba'].fields,
}
export type DataField = keyof typeof dataFields
export type WeatherQuery = {
  source: 'open-meteo'
  city: keyof (typeof sources)['open-meteo']['cities']
}
export type GameQuery = {
  source: 'bdl-nba'
  team: keyof (typeof sources)['bdl-nba']['teams']
  mode: keyof (typeof sources)['bdl-nba']['modes']
  city?: never
}
export type DataQuery = WeatherQuery | GameQuery
// Configuration constraints only. A provider response may be empty or unavailable.
export const dataCapacity = 2
export type QueryMode = GameQuery['mode']
export function dataOptions(source: keyof typeof sources, requested?: string) {
  const spec = sources[source]
  if (!('modes' in spec))
    return requested === undefined ? { mode: undefined, fields: Object.keys(spec.fields) } : undefined
  const mode = requested ?? spec.defaultMode
  if (!Object.prototype.hasOwnProperty.call(spec.modes, mode)) return
  return {
    mode: mode as QueryMode,
    fields: [...spec.modes[mode as QueryMode].fields] as string[],
  }
}
export function validProjection(
  source: keyof typeof sources,
  mode: string | undefined,
  fields: readonly string[],
) {
  const options = dataOptions(source, mode)
  return (
    !!options &&
    fields.length >= 1 &&
    fields.length <= dataCapacity &&
    new Set(fields).size === fields.length &&
    fields.every((k) => options.fields.includes(k))
  )
}
export function querySelection(q: DataQuery) {
  return {
    source: q.source,
    subject: 'team' in q ? q.team : q.city,
    mode: 'mode' in q ? q.mode : undefined,
  }
}
export const isServerData = (q: DataQuery) => sources[q.source].serverOnly
export const dataQueryKey = (q: DataQuery) =>
  q.source === 'open-meteo' ? q.source + ':' + q.city : q.source + ':' + q.team + ':' + q.mode
export const dataSubject = (q: DataQuery) =>
  q.source === 'open-meteo'
    ? q.city
    : sources[q.source].teams[q.team].label + (q.mode === 'next' ? '·下场' : '·近况')
export type DataSnapshot = {
  query: DataQuery
  fetched_ms: number
  game?: {
    state: 'scheduled' | 'in_progress' | 'final' | 'empty'
    id?: number
    tipoff_ms?: number
  }
  values: Partial<
    Record<
      DataField,
      {
        value: number | string
        label?: string
        detail?: string
        time_ms: number
        end_ms?: number
      }
    >
  >
}
export type DataResult = {
  status: 'fresh' | 'stale' | 'unavailable'
  snapshot?: DataSnapshot
}
export type DataSlot = {
  type: 'Data'
  field: DataField
  label: string
  display: string
  time: string
}
export function localTime(t: number) {
  return new Date(t + 28800000).toISOString().slice(11, 16)
}
// Each value is self-contained for single_focus. In a pair, show the
// game identity and status once, regardless of the order selected by Builder.
function gamePair(left: DataSlot, right: DataSlot, state: NonNullable<DataSnapshot['game']>['state']) {
  if (state === 'empty') {
    right.display = '—'
    right.time = ''
    return
  }
  const pair = [left, right]
  const matchup = pair.find((x) => x.field === 'matchup')
  const score = pair.find((x) => x.field === 'score')
  const tipoff = pair.find((x) => x.field === 'tipoff')
  if (matchup && score) {
    matchup.time = ''
    score.label = state === 'scheduled' ? '开赛时间' : dataFields.score.label
  }
  if (tipoff) {
    tipoff.label = '开赛时间'
    tipoff.time = '北京时间'
    if (score && state === 'scheduled') {
      // A score by itself falls back to tipoff; here it already has a slot.
      score.display = '—'
      score.time = score.time.replace(/ 北京$/, '')
    }
  }
}
export function projectData(
  view: HudView,
  c: AppConfig,
  result: DataResult | undefined,
  now: number,
): HudView {
  const q = c.data
  if (!q) return view
  const raw = result?.snapshot
  const s =
    raw &&
    dataQueryKey(raw.query) === dataQueryKey(q) &&
    raw.query.source === q.source &&
    now - raw.fetched_ms < sources[q.source].refresh.retain_ms &&
    result?.status !== 'unavailable'
      ? raw
      : undefined
  const slots = { ...view.slots }
  let stale =
    result?.status === 'stale' ||
    (!!s &&
      (now - s.fetched_ms >= (sources[q.source].refresh.model_ms || sources[q.source].refresh.valid_ms) ||
        now < s.fetched_ms))
  let any = false
  for (const x of Object.values(c.components)) {
    if (x.type !== 'Data') continue
    const f = dataFields[x.field],
      v = s?.values[x.field]
    let display = '—',
      time = ''
    if (v) {
      any = true
      if (v.end_ms !== undefined ? now >= v.end_ms : now - v.time_ms >= sources[q.source].refresh.valid_ms)
        stale = true
      time =
        v.detail ??
        (v.end_ms !== undefined
          ? '预报 ' + localTime(v.time_ms) + '–' + localTime(v.end_ms)
          : '模型 ' + localTime(v.time_ms))
      display = typeof v.value === 'number' ? v.value.toFixed(f.precision) + f.unit : v.value
    }
    slots[x.slot] = {
      type: 'Data',
      field: x.field,
      label: v?.label ?? f.label,
      display,
      time,
    }
  }
  const { left, right } = slots
  if (
    q.source === 'bdl-nba' &&
    s?.game &&
    left?.type === 'Data' &&
    right?.type === 'Data' &&
    s.values[left.field] &&
    s.values[right.field]
  )
    gamePair(left, right, s.game.state)
  return {
    ...view,
    slots,
    data: {
      source: sources[q.source].name,
      city: q.city ?? '',
      subject: dataSubject(q),
      status: !any ? 'unavailable' : stale ? 'stale' : 'fresh',
      ...(s ? { fetched_ms: s.fetched_ms } : {}),
    },
  }
}

// A timestamp, not a timer. Only a visible host schedules I/O.
export function dataDueAt(q: DataQuery, s: DataSnapshot) {
  const p = sources[q.source].refresh
  const t = s.fetched_ms
  const boundary = !p.model_ms ? Infinity : (Math.floor(t / p.model_ms) + 1) * p.model_ms
  return Math.min(
    t + p.interval_ms,
    boundary,
    ...Object.values(s.values).map((v) => v.end_ms ?? v.time_ms + p.valid_ms),
  )
}
export function nextDataRefreshMs(
  q: DataQuery,
  result: DataResult | undefined,
  now: number,
  consecutiveFailures = 0,
) {
  const p = sources[q.source].refresh,
    s = result?.snapshot
  if (
    !s ||
    result?.status !== 'fresh' ||
    dataQueryKey(s.query) !== dataQueryKey(q) ||
    s.query.source !== q.source
  )
    return Math.min(p.interval_ms, p.retry_ms * 2 ** Math.max(0, consecutiveFailures - 1))
  return Math.max(p.cooldown_ms, Math.min(p.interval_ms, dataDueAt(q, s) - now))
}

// Shared optical presentation. Preserve the detailed per-field projection for audit and adapters.
export function dataFace(
  view: HudView,
  mode: 'dynamic' | 'snapshot' | 'simulation',
  loading: 'initial' | 'manual' | 'auto' | 'none',
) {
  const meta = view.data
  if (!meta) return
  const fields = [view.slots.content, view.slots.left, view.slots.right].filter(
    (s): s is DataSlot => s?.type === 'Data',
  )
  const details = fields.map((s) => {
    const kind = dataFields[s.field].kind
    if (!s.time) return ''
    if (kind === 'model') return '估算 ' + s.time.slice(-5)
    return s.time
  })
  const distinct = [...new Set(details.filter(Boolean))]
  // A missing value must not inherit its neighbour's forecast window.
  const common =
    distinct.length === 1 && fields.every((s) => s.display !== '—' || dataFields[s.field].kind === 'game')
      ? distinct[0]
      : ''
  const readings = fields.map((s, i) => {
    const spec = dataFields[s.field]
    const unit = spec.unit && s.display.endsWith(spec.unit) ? spec.unit : ''
    const value = unit ? s.display.slice(0, -unit.length) : s.display
    const note = common ? '' : details[i]
    return { label: [s.label, note].filter(Boolean).join(' · '), value, unit }
  })
  const [object] = (meta.subject || meta.city).split('·')
  const subject = object && !view.name.includes(object) ? object : ''
  const old = meta.status === 'stale'
  const status =
    loading === 'initial' && !meta.fetched_ms
      ? '正在获取'
      : meta.status === 'unavailable'
        ? mode === 'snapshot'
          ? '请重新同步'
          : '暂不可用'
        : old
          ? '旧数据'
          : loading === 'manual'
            ? '刷新中'
            : ''
  const source = mode === 'simulation' ? '模拟回放' : meta.source
  const stamp = meta.fetched_ms === undefined ? '' : localTime(meta.fetched_ms)
  const simultaneous = mode === 'dynamic' && !!stamp && common === '估算 ' + stamp
  const updated = simultaneous
    ? '估算与更新 ' + stamp
    : stamp && (mode === 'snapshot' ? '快照 ' : mode === 'simulation' ? '' : '更新 ') + stamp
  return {
    readings,
    context: [status, simultaneous ? '' : common].filter(Boolean).join(' · '),
    caption: [subject, source, updated || (mode === 'snapshot' ? '快照' : '')]
      .filter(Boolean)
      .join('   ·   '),
    stale: old,
  }
}
