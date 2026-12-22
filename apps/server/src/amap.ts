// Controlled, deterministic Amap MCP result adapter.
// All upstream requests flow exclusively through an authorized McpService bridge.
// Never falls back to REST, web search, or synthetic data; never fabricates coordinates.
import { z } from 'zod'
import type { DataDisplay, DataParams, DataSpec } from '@lensforge/core'
import { LookupDetailError, type Directory, type LookupChoice, type PrepareResult } from './directory.ts'
import type { McpBridge } from './mcp.ts'

export { LookupDetailError }

export const AMAP_ROUTE_SOURCE_ID = 'amap_driving_route'
export const AMAP_PLACE_TOOL_ID = 'amap_place_search'

const COARSE_LEVELS = new Set(['国家', '省', '市', '区县', '自治区', '直辖市'])
const COORD_RE = /^(-?\d{1,3}(?:\.\d{1,8})?),(-?\d{1,2}(?:\.\d{1,8})?)$/
const DUPLICATE_PLACE_METERS = 150
const MAX_ROAD_SNAP_METERS = 1500

export function parseCoord(raw: unknown): { lng: number; lat: number; text: string } | undefined {
  if (typeof raw !== 'string') return
  const m = raw.trim().match(COORD_RE)
  if (!m) return
  const lng = Number(m[1])
  const lat = Number(m[2])
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || lng < -180 || lng > 180 || lat < -90 || lat > 90)
    return
  return { lng, lat, text: `${m[1]},${m[2]}` }
}

export function haversineMeters(
  a: { lng: number; lat: number },
  b: { lng: number; lat: number },
): number {
  const rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad
  const dLng = (b.lng - a.lng) * rad
  const sLat = Math.sin(dLat / 2)
  const sLng = Math.sin(dLng / 2)
  const h = sLat * sLat + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * sLng * sLng
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)))
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const t = value.trim()
    return t || undefined
  }
  return undefined
}

function parseNonNegativeNumber(raw: unknown, max: number): number | undefined {
  let n: number
  if (typeof raw === 'number') n = raw
  else if (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())) n = Number(raw.trim())
  else return undefined
  if (!Number.isFinite(n) || n < 0 || n > max) return undefined
  return n
}

export type ResolvedPlace = {
  coord: string
  id?: string
  city?: string
  district?: string
  street?: string
  number?: string
  building?: string
  level?: string
  candidateCount: number
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9'
}

function matchesStructuredNumber(query: string, num: string): boolean {
  if (!num) return false
  let pos = 0
  while (pos <= query.length - num.length) {
    const idx = query.indexOf(num, pos)
    if (idx < 0) return false
    const before = idx > 0 ? query[idx - 1] : undefined
    const after = idx + num.length < query.length ? query[idx + num.length] : undefined
    const startsDigit = isAsciiDigit(num[0])
    const endsDigit = isAsciiDigit(num[num.length - 1])
    if ((!startsDigit || !isAsciiDigit(before)) && (!endsDigit || !isAsciiDigit(after))) return true
    pos = idx + 1
  }
  return false
}

export function parseAmapGeo(
  rawText: string,
  fieldLabel: string,
  query: string,
  coordField?: 'origin_coord' | 'destination_coord',
): ResolvedPlace {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw Error('invalid_amap_geo_json')
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as Record<string, unknown>).results)) {
    throw Error('invalid_amap_geo_structure')
  }
  const rows = (parsed as { results: unknown[] }).results
  type Candidate = {
    coord: { lng: number; lat: number; text: string }
    id?: string
    adcode?: string
    city?: string
    district?: string
    township?: string
    street?: string
    number?: string
    neighborhood?: string
    building?: string
    level?: string
    coarse: boolean
  }
  const candidates: Candidate[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    const coord = parseCoord(r.location)
    if (!coord) continue
    const level = asNonEmptyString(r.level)
    const id = asNonEmptyString(r.id) ?? asNonEmptyString(r.poiid)
    const adcode = asNonEmptyString(r.adcode)
    const city = asNonEmptyString(r.city) ?? asNonEmptyString(r.province)
    const district = asNonEmptyString(r.district)
    const township = asNonEmptyString(r.township)
    const street = asNonEmptyString(r.street)
    const number = asNonEmptyString(r.number)
    const neighborhood = asNonEmptyString(r.neighborhood)
    const building = asNonEmptyString(r.building)
    candidates.push({
      coord,
      id,
      adcode,
      city,
      district,
      township,
      street,
      number,
      neighborhood,
      building,
      level,
      coarse: !!level && COARSE_LEVELS.has(level),
    })
  }
  const specific = candidates.filter((c) => !c.coarse)
  if (!specific.length) {
    throw new LookupDetailError(
      'unresolved_place',
      `未能精确定位${fieldLabel}「${query}」，请补充更完整的地点或城市名称。`,
      undefined,
      undefined,
      undefined,
      coordField,
    )
  }
  const sortKey = (c: Candidate) =>
    [
      c.city ?? '',
      c.district ?? '',
      c.street ?? '',
      c.number ?? '',
      c.building ?? '',
      c.neighborhood ?? '',
      c.id ?? '',
      c.coord.text,
    ].join('|')
  const sortedSpecific = [...specific].sort((a, b) => sortKey(a).localeCompare(sortKey(b), 'zh-Hans-CN'))

  // Merge ONLY genuinely identical places using structured identity fields.
  // Conflicting place IDs, streets, civic numbers, buildings, or neighborhoods MUST NEVER be merged.
  const conflicts = (a?: string, b?: string) => Boolean(a && b && a !== b)
  const samePlaceIdentity = (a: Candidate, b: Candidate): boolean => {
    if (a.id && b.id) return a.id === b.id
    if (a.city !== b.city || a.district !== b.district) return false
    if (
      conflicts(a.adcode, b.adcode) ||
      conflicts(a.township, b.township) ||
      conflicts(a.street, b.street) ||
      conflicts(a.number, b.number) ||
      conflicts(a.building, b.building) ||
      conflicts(a.neighborhood, b.neighborhood)
    )
      return false
    // Distinct civic-number specificity on the same street is not treated as identical unless exact same coord.
    if (a.street && b.street && Boolean(a.number) !== Boolean(b.number) && a.coord.text !== b.coord.text)
      return false
    return haversineMeters(a.coord, b.coord) <= DUPLICATE_PLACE_METERS
  }

  const deduped: Candidate[] = []
  for (const c of sortedSpecific) {
    if (!deduped.some((x) => samePlaceIdentity(x, c))) deduped.push(c)
  }

  // Narrow strictly when the structured query verbatim contains an unambiguous structured field
  // from Amap's own JSON response (district -> street -> civic number with digit boundary -> building/neighborhood).
  let effective = deduped
  const narrowBy = (predicate: (c: Candidate) => boolean) => {
    if (effective.length <= 1) return
    const matched = effective.filter(predicate)
    if (matched.length >= 1 && matched.length < effective.length) effective = matched
  }
  narrowBy((c) => Boolean(c.district && query.includes(c.district)))
  narrowBy((c) => Boolean(c.street && query.includes(c.street)))
  narrowBy((c) => Boolean(c.number && matchesStructuredNumber(query, c.number)))
  narrowBy((c) => Boolean((c.building && query.includes(c.building)) || (c.neighborhood && query.includes(c.neighborhood))))

  if (effective.length > 1) {
    const ordered = [...effective].sort((a, b) => sortKey(a).localeCompare(sortKey(b), 'zh-Hans-CN'))
    const baseLabels = ordered.map(
      (c) =>
        [
          c.city,
          c.district,
          c.street && c.number ? c.street + c.number : c.street || c.number,
          c.building || c.neighborhood,
          c.level,
        ]
          .filter(Boolean)
          .join(' · ') || c.coord.text,
    )
    const labelCounts = new Map<string, number>()
    for (const l of baseLabels) labelCounts.set(l, (labelCounts.get(l) ?? 0) + 1)
    const choices: LookupChoice[] = ordered.slice(0, 6).map((c, i) => {
      const base = baseLabels[i]
      const label = (labelCounts.get(base) ?? 0) > 1 ? `${base} (${c.coord.text})` : base
      return {
        label,
        patch: coordField ? { [coordField]: c.coord.text } : { coord: c.coord.text },
        ...(coordField ? { slot: coordField } : {}),
      }
    })
    const distinctCities = new Set(ordered.map((c) => c.city).filter(Boolean))
    const scopeHint = distinctCities.size > 1 ? '在多个城市' : '存在多个不同位置的候选点'
    throw new LookupDetailError(
      'ambiguous_place',
      `${fieldLabel}「${query}」${scopeHint}，请先确认要使用的具体位置。`,
      choices.map((c) => c.label),
      choices,
      undefined,
      coordField,
    )
  }

  const chosen = effective[0]
  return {
    coord: chosen.coord.text,
    ...(chosen.id && { id: chosen.id }),
    city: chosen.city,
    district: chosen.district,
    street: chosen.street,
    ...(chosen.number && { number: chosen.number }),
    ...(chosen.building && { building: chosen.building }),
    level: chosen.level,
    candidateCount: 1,
  }
}

export type ParsedDrivingRoute = {
  /** User-selected or geocoded endpoint coordinates (never overwritten by road snapping). */
  origin: string
  destination: string
  /** Road-snapped endpoint coordinates echoed by Amap response (validated within tolerance). */
  snappedOrigin: string
  snappedDestination: string
  durationMin: number
  distanceKm: number
  strategy: string
  actualStrategy: string
  requestedStrategy?: string
  strategyChanged: boolean
  pathsCount: number
  routeIndex: number
}

export function parseAmapDriving(
  rawText: string,
  routeIndex: number,
  expectedOrigin: string,
  expectedDest: string,
  routeStrategy?: string,
): ParsedDrivingRoute {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw Error('invalid_amap_driving_json')
  }
  if (!parsed || typeof parsed !== 'object') throw Error('invalid_amap_driving_structure')
  const obj = parsed as Record<string, unknown>
  const container =
    obj.route && typeof obj.route === 'object' && !Array.isArray(obj.route)
      ? (obj.route as Record<string, unknown>)
      : obj
  const snappedOrigin = parseCoord(container.origin)
  const snappedDest = parseCoord(container.destination)
  const expOrigin = parseCoord(expectedOrigin)
  const expDest = parseCoord(expectedDest)
  if (!snappedOrigin || !snappedDest || !expOrigin || !expDest) throw Error('invalid_amap_driving_coords')
  // Reject coordinates shifted beyond acceptable road-snapping distance (1.5 km).
  if (
    haversineMeters(snappedOrigin, expOrigin) > MAX_ROAD_SNAP_METERS ||
    haversineMeters(snappedDest, expDest) > MAX_ROAD_SNAP_METERS
  ) {
    throw Error('mismatched_amap_driving_coords')
  }
  const paths = container.paths
  if (!Array.isArray(paths) || !paths.length) throw Error('missing_amap_driving_paths')

  const wantedStrategy = asNonEmptyString(routeStrategy)
  let chosenIndex = routeIndex
  let strategyChanged = false
  if (wantedStrategy) {
    const matchedIdx = paths.findIndex(
      (p) =>
        p &&
        typeof p === 'object' &&
        !Array.isArray(p) &&
        asNonEmptyString((p as Record<string, unknown>).strategy) === wantedStrategy,
    )
    if (matchedIdx >= 0) {
      chosenIndex = matchedIdx
    } else {
      chosenIndex = Number.isInteger(routeIndex) && routeIndex >= 0 && routeIndex < paths.length ? routeIndex : 0
      strategyChanged = true
    }
  } else if (!Number.isInteger(chosenIndex) || chosenIndex < 0 || chosenIndex >= paths.length) {
    throw Error('invalid_route_index')
  }

  const selected = paths[chosenIndex]
  if (!selected || typeof selected !== 'object' || Array.isArray(selected))
    throw Error('invalid_amap_driving_path')
  const path = selected as Record<string, unknown>
  // Strictly require BOTH distance (meters) and duration (seconds) from the SAME selected path.
  const meters = parseNonNegativeNumber(path.distance, 20_000_000)
  const seconds = parseNonNegativeNumber(path.duration, 600_000)
  if (meters === undefined || seconds === undefined) throw Error('invalid_amap_driving_metrics')
  const distanceKm = Math.round((meters / 1000) * 10) / 10
  const durationMin = seconds === 0 ? 0 : Math.max(1, Math.round(seconds / 60))
  const rawStrategy = asNonEmptyString(path.strategy)
  const baseStrategy = rawStrategy
    ? rawStrategy.slice(0, 40)
    : paths.length > 1
      ? `驾车方案 ${chosenIndex + 1}/${paths.length}`
      : '高德首推驾车方案'
  const strategy = strategyChanged
    ? `已变为${baseStrategy}（原策略「${wantedStrategy}」暂不可用）`.slice(0, 80)
    : baseStrategy
  return {
    origin: expOrigin.text,
    destination: expDest.text,
    snappedOrigin: snappedOrigin.text,
    snappedDestination: snappedDest.text,
    durationMin,
    distanceKm,
    strategy,
    actualStrategy: baseStrategy,
    ...(wantedStrategy && { requestedStrategy: wantedStrategy }),
    strategyChanged,
    pathsCount: paths.length,
    routeIndex: chosenIndex,
  }
}

export type ParsedPlaceSearch = {
  provider: string
  count: number
  pois: { name: string; address?: string; typecode?: string; id?: string }[]
}

export function parseAmapTextSearch(rawText: string): ParsedPlaceSearch {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw Error('invalid_amap_search_json')
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as Record<string, unknown>).pois)) {
    throw Error('invalid_amap_search_structure')
  }
  const rawPois = (parsed as { pois: unknown[] }).pois
  const pois: ParsedPlaceSearch['pois'] = []
  for (const row of rawPois) {
    if (!row || typeof row !== 'object') continue
    const p = row as Record<string, unknown>
    const name = asNonEmptyString(p.name)
    if (!name) continue
    pois.push({
      name: name.slice(0, 80),
      ...(asNonEmptyString(p.address) && { address: asNonEmptyString(p.address)!.slice(0, 120) }),
      ...(asNonEmptyString(p.typecode) && { typecode: asNonEmptyString(p.typecode)!.slice(0, 24) }),
      ...(asNonEmptyString(p.id) && { id: asNonEmptyString(p.id)!.slice(0, 32) }),
    })
    if (pois.length >= 8) break
  }
  return { provider: '高德地图 MCP', count: rawPois.length, pois }
}

export const amapDrivingRouteSpec: DataSpec = {
  name: '高德驾车路线',
  description:
    '通过高德地图 MCP 查询两点间驾车预计时间与距离（仅作路况估算参考，非实时导航）。支持公开地名或经纬度坐标。',
  topics: ['驾车路线', '预计时间', '路线距离'],
  input: {
    origin: {
      type: 'string',
      maxLength: 100,
      description: '出发地公开地名（如车站、地标名称）或经纬度坐标「经度,纬度」',
    },
    destination: {
      type: 'string',
      maxLength: 100,
      description: '目的地公开地名（如公园、地标名称）或经纬度坐标「经度,纬度」',
    },
    city: {
      type: 'string',
      maxLength: 40,
      optional: true,
      description: '所在城市名称（如「深圳」），用于限定公开地名解析范围、避免跨城歧义',
    },
    origin_coord: {
      type: 'string',
      maxLength: 40,
      optional: true,
      derivedFrom: ['origin', 'city'],
      description: '可选：已确认的出发地经纬度「经度,纬度」，随 origin 或 city 变更自动失效并重新解析',
    },
    destination_coord: {
      type: 'string',
      maxLength: 40,
      optional: true,
      derivedFrom: ['destination', 'city'],
      description: '可选：已确认的目的地经纬度「经度,纬度」，随 destination 或 city 变更自动失效并重新解析',
    },
    route_index: {
      type: 'number',
      integer: true,
      min: 0,
      max: 4,
      default: 0,
      description: '按方案序号选择驾车路线，0 表示高德首推方案',
    },
    route_strategy: {
      type: 'string',
      maxLength: 40,
      optional: true,
      description: '可选：指定路线策略名称（如「避免拥堵」「速度最快」）；填写时优先按策略匹配方案',
    },
  },
  fields: {
    duration: {
      label: '预计时间',
      unit: '分钟',
      precision: 0,
      type: 'number',
      kind: 'model',
      min: 0,
      max: 10000,
      description: '驾车预计耗时（分钟），由高德返回秒数确定性换算，仅作估算参考',
    },
    distance: {
      label: '路线距离',
      unit: 'km',
      precision: 1,
      type: 'number',
      kind: 'model',
      min: 0,
      max: 20000,
      description: '驾车路线总距离（公里），由高德返回米数确定性换算',
    },
    strategy: {
      label: '路线方案',
      unit: '',
      precision: 0,
      type: 'text',
      kind: 'model',
      description: '当前所选高德驾车路线方案或策略变化说明',
    },
  },
  refresh: {
    mode: 'poll',
    interval_ms: 300000,
    cooldown_ms: 5000,
    valid_ms: 600000,
    retain_ms: 1800000,
    retry_ms: 60000,
    model_ms: 0,
  },
}

export const amapDrivingDisplayHint: DataDisplay = {
  name: amapDrivingRouteSpec.name,
  fields: Object.fromEntries(Object.entries(amapDrivingRouteSpec.fields).map(([k, f]) => [k, f.label])),
}

const placeSearchInput = z
  .strictObject({
    keywords: z.string().trim().min(1).max(100).describe('地点或兴趣点搜索关键词，如「深圳市民中心 咖啡店」'),
    city: z.string().trim().min(1).max(40).optional().describe('城市名称，如「深圳」，用于限定搜索范围'),
    citylimit: z.boolean().default(false).describe('是否仅返回指定城市内的结果，默认不限制'),
  })
  .describe('高德地图公开地点与兴趣点关键词搜索（只读，不取用个人位置）')

const placeSearchOutput = z.strictObject({
  provider: z.string(),
  count: z.int().nonnegative(),
  pois: z.array(
    z.strictObject({
      name: z.string(),
      address: z.string().optional(),
      typecode: z.string().optional(),
      id: z.string().optional(),
    }),
  ),
})

export function attachAmapAdapters(directory: Directory, bridge: McpBridge): () => void {
  const registeredIds: string[] = []
  const geoCache = new Map<string, { place: ResolvedPlace; expires: number }>()
  const GEO_TTL_MS = 1800000

  async function resolvePlace(
    label: string,
    query: string,
    coordField: 'origin_coord' | 'destination_coord',
    explicitCoord?: string,
    city?: string,
  ) {
    if (explicitCoord) {
      const c = parseCoord(explicitCoord)
      if (!c) throw Error('invalid_explicit_coord')
      return { coord: c.text, candidateCount: 1 } satisfies ResolvedPlace
    }
    const direct = parseCoord(query)
    if (direct) return { coord: direct.text, candidateCount: 1 } satisfies ResolvedPlace
    const cacheKey = `${city ?? ''}\0${query}`
    const cached = geoCache.get(cacheKey)
    if (cached && Date.now() < cached.expires) return cached.place
    const raw = await bridge.callTool('maps_geo', city ? { address: query, city } : { address: query })
    if (typeof raw !== 'string') throw Error('invalid_amap_geo_response')
    const resolved = parseAmapGeo(raw, label, query, coordField)
    if (geoCache.size >= 128) {
      const firstKey = geoCache.keys().next().value
      if (firstKey !== undefined) geoCache.delete(firstKey)
    }
    geoCache.set(cacheKey, { place: resolved, expires: Date.now() + GEO_TTL_MS })
    return resolved
  }

  // Register compact, bounded place search ONLY when explicitly authorized in BOTH sources and maps_text_search.
  // Place search is strictly lookup-only and never bindable.
  const placeGrant = bridge.sourceRights(AMAP_PLACE_TOOL_ID)
  const searchTool = bridge.toolRights('maps_text_search')
  if (placeGrant?.lookup && searchTool?.lookup && !directory.has(AMAP_PLACE_TOOL_ID)) {
    directory.registerTool(
      {
        id: AMAP_PLACE_TOOL_ID,
        name: `${bridge.serviceName} · 地点搜索`,
        description: '通过高德地图 MCP 按关键词搜索公开地点与兴趣点（只读，不取用个人位置，不可绑定为组件）。',
        origin: 'mcp',
        input: placeSearchInput,
        output: placeSearchOutput,
        async execute(args: DataParams) {
          const parsed = placeSearchInput.parse(args)
          const raw = await bridge.callTool('maps_text_search', parsed)
          if (typeof raw !== 'string') throw Error('invalid_amap_search_response')
          return parseAmapTextSearch(raw)
        },
      },
      true,
    )
    registeredIds.push(AMAP_PLACE_TOOL_ID)
  }

  // Compute effective permissions for the composite driving route source as the strict intersection
  // of explicit source grants and underlying tool grants. Never hardcode bind/refresh to true.
  const routeGrant = bridge.sourceRights(AMAP_ROUTE_SOURCE_ID)
  const geoTool = bridge.toolRights('maps_geo')
  const drvTool = bridge.toolRights('maps_direction_driving')
  const routeRights = {
    lookup: Boolean(routeGrant?.lookup && geoTool?.lookup && drvTool?.lookup),
    bind: Boolean(routeGrant?.bind && geoTool?.lookup && drvTool?.lookup && drvTool?.bind),
    refresh: Boolean(routeGrant?.refresh && geoTool?.lookup && drvTool?.lookup && drvTool?.refresh),
  }
  async function resolveEndpoints(args: DataParams) {
    const origin = String(args.origin ?? '').trim()
    const destination = String(args.destination ?? '').trim()
    const city = typeof args.city === 'string' && args.city.trim() ? args.city.trim() : undefined
    const originCoordArg =
      typeof args.origin_coord === 'string' && args.origin_coord.trim()
        ? args.origin_coord.trim()
        : undefined
    const destCoordArg =
      typeof args.destination_coord === 'string' && args.destination_coord.trim()
        ? args.destination_coord.trim()
        : undefined
    const routeIndex = typeof args.route_index === 'number' ? args.route_index : 0
    const routeStrategy =
      typeof args.route_strategy === 'string' && args.route_strategy.trim()
        ? args.route_strategy.trim()
        : undefined
    let from: ResolvedPlace
    try {
      from = await resolvePlace('出发地', origin, 'origin_coord', originCoordArg, city)
    } catch (err) {
      if (err instanceof LookupDetailError) {
        const validDest = destCoordArg && parseCoord(destCoordArg)?.text
        throw new LookupDetailError(
          err.code,
          err.message,
          err.candidates,
          err.choices,
          validDest ? { destination_coord: validDest } : err.partialResolved,
          err.slot ?? 'origin_coord',
        )
      }
      throw err
    }
    let to: ResolvedPlace
    try {
      to = await resolvePlace('目的地', destination, 'destination_coord', destCoordArg, city)
    } catch (err) {
      if (err instanceof LookupDetailError) {
        // Preserve the already-resolved origin coordinate for the next clarification turn.
        throw new LookupDetailError(
          err.code,
          err.message,
          err.candidates,
          err.choices,
          { origin_coord: from.coord },
          err.slot ?? 'destination_coord',
        )
      }
      throw err
    }
    const resolved_params: DataParams = {
      origin,
      destination,
      ...(city && { city }),
      origin_coord: from.coord,
      destination_coord: to.coord,
      route_index: routeIndex,
      ...(routeStrategy && { route_strategy: routeStrategy }),
    }
    return { from, to, routeIndex, routeStrategy, resolved_params }
  }

  if ((routeRights.lookup || (routeRights.bind && routeRights.refresh)) && !directory.has(AMAP_ROUTE_SOURCE_ID)) {
    directory.register(
      {
        id: AMAP_ROUTE_SOURCE_ID,
        origin: 'mcp',
        spec: amapDrivingRouteSpec,
        async prepare(args: DataParams): Promise<PrepareResult> {
          // Resolve and pin both endpoints before build/save WITHOUT calling maps_direction_driving.
          try {
            const { resolved_params } = await resolveEndpoints(args)
            return { status: 'resolved', params: resolved_params }
          } catch (err) {
            if (err instanceof LookupDetailError) {
              if (err.choices?.length) {
                return {
                  status: 'ambiguous',
                  code: err.code,
                  message: err.message,
                  ...(err.slot ? { slot: err.slot } : {}),
                  candidates: err.candidates ?? err.choices.map((c) => c.label),
                  choices: err.choices,
                  ...(err.partialResolved && { partialResolved: err.partialResolved }),
                }
              }
              return { status: 'failed', code: err.code, message: err.message }
            }
            return { status: 'failed', code: 'unresolved_place', message: '地点解析失败，请核对起终点后重试。' }
          }
        },
        async load(args: DataParams) {
          const { from, to, routeIndex, routeStrategy, resolved_params } = await resolveEndpoints(args)
          const raw = await bridge.callTool('maps_direction_driving', {
            origin: from.coord,
            destination: to.coord,
          })
          if (typeof raw !== 'string') throw Error('invalid_amap_driving_response')
          const route = parseAmapDriving(raw, routeIndex, from.coord, to.coord, routeStrategy)
          const now = Date.now()
          // Atomically bind the user-confirmed/geocoded endpoint coordinates alongside the readings.
          // Never overwrite user-confirmed coordinates with road-snapped response points.
          const finalResolved: DataParams = {
            ...resolved_params,
            route_index: route.routeIndex,
          }
          return {
            fetched_ms: now,
            resolved_params: finalResolved,
            ...(route.strategyChanged && {
              notice: {
                code: 'strategy_fallback',
                label: `策略改为${route.actualStrategy}`.slice(0, 32),
                detail: `原策略「${route.requestedStrategy}」暂不可用，当前采用「${route.actualStrategy}」`.slice(0, 160),
              },
            }),
            values: {
              duration: { value: route.durationMin, time_ms: now },
              distance: { value: route.distanceKm, time_ms: now },
              strategy: { value: route.strategy, time_ms: now },
            },
          }
        },
      },
      routeRights,
    )
    registeredIds.push(AMAP_ROUTE_SOURCE_ID)
  }

  return () => {
    geoCache.clear()
    for (const id of registeredIds) directory.remove(id)
  }
}

// Minimum-privilege Amap MCP config template.
// Defaults fail closed: enabled=false, route bind=false, route refresh=false.
// Callers must explicitly opt in bind and refresh to allow persistent route widgets.
export function amapMcpConfig(overrides: {
  enabled?: boolean
  url?: string
  maxTotalCalls?: number
  callsPerMinute?: number
  timeoutMs?: number
  queryEnv?: string
  lookup?: boolean
  bind?: boolean
  refresh?: boolean
} = {}) {
  const lookup = overrides.lookup ?? true
  const bind = overrides.bind ?? false
  const refresh = overrides.refresh ?? false
  return {
    id: 'amap',
    name: '高德地图',
    transport: 'streamable-http' as const,
    url: overrides.url ?? 'https://mcp.amap.com/mcp',
    enabled: overrides.enabled ?? false,
    adapter: 'amap' as const,
    queryAuth: { param: 'key', env: overrides.queryEnv ?? 'AMAP_MAPS_API_KEY' },
    timeoutMs: overrides.timeoutMs ?? 15000,
    maxBytes: 262144,
    callsPerMinute: overrides.callsPerMinute ?? 20,
    ...(overrides.maxTotalCalls !== undefined && { maxTotalCalls: overrides.maxTotalCalls }),
    tools: [
      { name: 'maps_geo', readOnly: true as const, lookup, expose: false },
      { name: 'maps_text_search', readOnly: true as const, lookup, expose: false },
      { name: 'maps_direction_driving', readOnly: true as const, lookup, bind, refresh, expose: false },
    ],
    sources: [
      { id: AMAP_PLACE_TOOL_ID, readOnly: true as const, lookup, bind: false, refresh: false },
      { id: AMAP_ROUTE_SOURCE_ID, readOnly: true as const, lookup, bind, refresh },
    ],
  }
}
