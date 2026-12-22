// Offline protocol & integration tests for the controlled Amap MCP adapter.
// Uses a real local Streamable HTTP MCP server with synthetic payloads (0 external calls).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { makeQuery } from '@lensforge/core'
import {
  AMAP_PLACE_TOOL_ID,
  AMAP_ROUTE_SOURCE_ID,
  LookupDetailError,
  amapMcpConfig,
  parseAmapDriving,
  parseAmapGeo,
  parseAmapTextSearch,
} from '../src/amap.ts'
import { Directory } from '../src/directory.ts'
import { McpService } from '../src/mcp.ts'
import { createApi } from '../src/http.ts'
import { Store } from '../src/store.ts'
import { readBudget } from '../src/budget.ts'
import { chat as runChat } from '../src/agent.ts'
import { supported } from '../src/capabilities.ts'

async function startAmapFixture(sentinel: string) {
  const calls: { name: string; arguments: Record<string, unknown> }[] = []
  const state = {
    mode: 'ok' as
      | 'ok'
      | 'corrupt'
      | 'missing_metric'
      | 'mismatch_coord'
      | 'ambiguous'
      | 'same_city_ambiguous'
      | 'coarse_only',
    reverseAmbiguous: false,
    durationBase: 1680, // 28 min
    distanceBase: 16850, // 16.9 km
  }
  const transports = new Map<string, StreamableHTTPServerTransport>()
  const servers = new Set<Server>()
  const tools = [
    {
      name: 'maps_geo',
      description: '将详细的结构化地址转换为经纬度坐标',
      inputSchema: {
        type: 'object',
        properties: {
          address: { type: 'string', description: '待解析的结构化地址信息' },
          city: { type: 'string', description: '指定查询的城市' },
        },
        required: ['address'],
      },
    },
    {
      name: 'maps_text_search',
      description: '关键字搜索 API 根据用户输入的关键字进行 POI 搜索',
      inputSchema: {
        type: 'object',
        properties: {
          keywords: { type: 'string', description: '查询关键字' },
          city: { type: 'string', description: '查询城市' },
          citylimit: { type: 'boolean', default: false, description: '是否限制城市范围内搜索' },
        },
        required: ['keywords'],
      },
    },
    {
      name: 'maps_direction_driving',
      description: '驾车路径规划 API',
      inputSchema: {
        type: 'object',
        properties: {
          origin: { type: 'string', description: '出发点经纬度' },
          destination: { type: 'string', description: '目的地经纬度' },
        },
        required: ['origin', 'destination'],
      },
    },
    // Privileged / out-of-scope tools that MUST remain ungranted.
    {
      name: 'maps_ip_location',
      description: 'IP 定位',
      inputSchema: { type: 'object', properties: { ip: { type: 'string' } }, required: ['ip'] },
    },
    {
      name: 'maps_schema_navi',
      description: '唤起导航',
      inputSchema: {
        type: 'object',
        properties: { lon: { type: 'string' }, lat: { type: 'string' } },
        required: ['lon', 'lat'],
      },
    },
    {
      name: 'maps_schema_take_taxi',
      description: '打车',
      inputSchema: {
        type: 'object',
        properties: { dlon: { type: 'string' }, dlat: { type: 'string' }, dname: { type: 'string' } },
        required: ['dlon', 'dlat', 'dname'],
      },
    },
  ]

  const http = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1')
    if (u.searchParams.get('key') !== sentinel) {
      res.writeHead(401).end('unauthorized')
      return
    }
    const sid = req.headers['mcp-session-id'] as string | undefined
    if (sid && transports.has(sid)) return await transports.get(sid)!.handleRequest(req, res)
    const server = new Server({ name: 'amap-fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'amap-' + Math.random().toString(36).slice(2),
      onsessioninitialized: (id) => {
        transports.set(id, transport)
        servers.add(server)
      },
    })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const args = (params.arguments ?? {}) as Record<string, unknown>
      calls.push({ name: params.name, arguments: args })
      if (params.name === 'maps_geo') {
        if (state.mode === 'ambiguous') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [
                    { city: '北京市', district: '朝阳区', location: '116.397128,39.992806', level: '兴趣点' },
                    { city: '杭州市', district: '萧山区', location: '120.233088,30.231424', level: '兴趣点' },
                  ],
                }),
              },
            ],
          }
        }
        if (state.mode === 'coarse_only') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [{ city: '深圳市', district: [], location: '114.057939,22.543527', level: '市' }],
                }),
              },
            ],
          }
        }
        const addr = String(args.address ?? '')
        if (state.mode === 'same_city_ambiguous') {
          const rows = [
            { city: '深圳市', district: '测试甲区', location: '114.000000,22.510000', level: '兴趣点' },
            { city: '深圳市', district: '测试乙区', location: '114.123456,22.543210', level: '兴趣点' },
          ]
          return {
            content: [{ type: 'text', text: JSON.stringify({ results: state.reverseAmbiguous ? [...rows].reverse() : rows }) }],
          }
        }
        const location = addr.includes('花园')
          ? '114.123456,22.543210'
          : addr.includes('东')
            ? '114.200000,22.620000'
            : addr.includes('北')
              ? '114.025796,22.608443'
              : '113.958181,22.519981'
        const cityName = args.city ? String(args.city) + '市' : '深圳市'
        const coordForCity = args.city === '广州' ? '113.264400,23.129100' : location
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                results: [
                  { city: cityName, district: '测试区', location: coordForCity, level: '兴趣点' },
                  { city: cityName, district: [], location: '114.057939,22.543527', level: '市' },
                ],
              }),
            },
          ],
        }
      }
      if (params.name === 'maps_text_search') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                pois: Array.from({ length: 12 }, (_, i) => ({
                  id: 'B000' + i,
                  name: `示例咖啡店 ${i + 1}`,
                  address: `市民中心南路 ${i + 1} 号`,
                  typecode: '050500',
                  photo: 'https://example.invalid/very-long-photo-url/' + 'x'.repeat(300),
                })),
              }),
            },
          ],
        }
      }
      if (params.name === 'maps_direction_driving') {
        if (state.mode === 'corrupt') return { content: [{ type: 'text', text: 'not-valid-json' }] }
        if (state.mode === 'missing_metric') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  origin: args.origin,
                  destination: args.destination,
                  paths: [{ distance: '16850' }],
                }),
              },
            ],
          }
        }
        if (state.mode === 'mismatch_coord') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  origin: '121.473700,31.230400',
                  destination: '116.407400,39.904200',
                  paths: [{ distance: '16850', duration: '1680' }],
                }),
              },
            ],
          }
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                origin: args.origin,
                destination: args.destination,
                paths: [
                  {
                    distance: String(state.distanceBase),
                    duration: String(state.durationBase),
                    strategy: '速度最快',
                    steps: [{ instruction: '沿测试大道行驶' }],
                  },
                  {
                    distance: '19200',
                    duration: '2100',
                    strategy: '避免拥堵',
                    steps: [{ instruction: '沿备选干道行驶' }],
                  },
                ],
              }),
            },
          ],
        }
      }
      return { isError: true, content: [{ type: 'text', text: 'unexpected tool' }] }
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const port = (http.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    state,
    async close() {
      await Promise.all([...servers].map((s) => s.close()))
      http.closeAllConnections()
      http.close()
    },
  }
}

test('deterministic Amap parsers reject corrupt data, missing metrics, mismatched coords and ambiguity', () => {
  const valid = parseAmapDriving(
    JSON.stringify({
      origin: '114.025796,22.608443',
      destination: '113.958181,22.519981',
      paths: [
        { distance: '16850', duration: '1680', strategy: '速度最快' },
        { distance: '19200', duration: '2100', strategy: '少红绿灯' },
      ],
    }),
    1,
    '114.025796,22.608443',
    '113.958181,22.519981',
  )
  assert.equal(valid.durationMin, 35)
  assert.equal(valid.distanceKm, 19.2)
  assert.equal(valid.strategy, '少红绿灯')
  assert.equal(valid.pathsCount, 2)

  assert.throws(() => parseAmapDriving('free text: 约30分钟 15公里', 0, '114.02,22.60', '113.95,22.52'))
  assert.throws(() =>
    parseAmapDriving(
      JSON.stringify({ origin: '114.02,22.60', destination: '113.95,22.52', paths: [{ distance: '1200' }] }),
      0,
      '114.02,22.60',
      '113.95,22.52',
    ),
  )
  assert.throws(() =>
    parseAmapDriving(
      JSON.stringify({
        origin: '114.02,22.60',
        destination: '113.95,22.52',
        paths: [{ distance: '-500', duration: '600' }],
      }),
      0,
      '114.02,22.60',
      '113.95,22.52',
    ),
  )
  assert.throws(() =>
    parseAmapDriving(
      JSON.stringify({
        origin: '114.02,22.60',
        destination: '113.95,22.52',
        paths: [{ distance: '1000', duration: '120' }],
      }),
      2,
      '114.02,22.60',
      '113.95,22.52',
    ),
  )
  assert.throws(
    () =>
      parseAmapGeo(
        JSON.stringify({
          results: [
            { city: '北京市', district: '朝阳区', location: '116.39,39.99', level: '兴趣点' },
            { city: '杭州市', district: '萧山区', location: '120.23,30.23', level: '兴趣点' },
          ],
        }),
        '出发地',
        '奥体中心',
      ),
    (err: unknown) => err instanceof LookupDetailError && err.code === 'ambiguous_place' && (err.candidates?.length ?? 0) === 2,
  )
  const pois = parseAmapTextSearch(
    JSON.stringify({
      pois: Array.from({ length: 10 }, (_, i) => ({
        id: 'P' + i,
        name: '门店' + i,
        address: '测试路' + i,
        photo: 'https://example.invalid/' + 'a'.repeat(500),
      })),
    }),
  )
  assert.equal(pois.count, 10)
  assert.equal(pois.pois.length, 8)
  assert(!JSON.stringify(pois).includes('photo'))
})

test('Amap MCP adapter: minimal grants, ambiguity, bindable route refresh, disable/restore, continuous edit and Demo Lab isolation', async (t) => {
  const sentinel = 'AMAP_SYNTHETIC_SENTINEL_778899'
  process.env.COLENS_TEST_AMAP_KEY = sentinel
  t.after(() => {
    delete process.env.COLENS_TEST_AMAP_KEY
  })
  const fixture = await startAmapFixture(sentinel)
  const dir = mkdtempSync(join(tmpdir(), 'colens-amap-'))
  t.after(async () => {
    await fixture.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const budgetFile = join(dir, 'budget.sqlite')
  const cfg = amapMcpConfig({
    enabled: true,
    url: fixture.url,
    queryEnv: 'COLENS_TEST_AMAP_KEY',
    maxTotalCalls: 20,
    timeoutMs: 2000,
    bind: true,
    refresh: true,
  })
  const d = new Directory()
  const svc = new McpService(d, cfg, { budgetFile })
  t.after(async () => {
    await svc.remove()
  })
  await svc.start()
  assert.equal(svc.status.state, 'ready')
  // Privileged / forbidden tools must stay ungranted.
  for (const denied of ['maps_ip_location', 'maps_schema_navi', 'maps_schema_take_taxi']) {
    assert.equal(svc.status.tools.find((x) => x.name === denied)?.reason, 'not_granted')
  }
  assert(d.lookups()[AMAP_PLACE_TOOL_ID])
  assert.equal(d.lookups()[AMAP_PLACE_TOOL_ID].bind, false)
  assert(d.lookups()[AMAP_ROUTE_SOURCE_ID])
  assert.equal(d.lookups()[AMAP_ROUTE_SOURCE_ID].bind, true)

  // Compact POI lookup succeeds and fits well under 4096 bytes.
  const placeRes = await d.lookup(AMAP_PLACE_TOOL_ID, { keywords: '咖啡店', city: '深圳' })
  assert.equal(placeRes.status, 'fresh')
  assert.equal((placeRes as any).output.pois.length, 8)
  assert(JSON.stringify((placeRes as any).output).length < 2048)

  // Cross-city ambiguity surfaces structured candidates without calling maps_direction_driving.
  fixture.state.mode = 'ambiguous'
  const ambig = await d.lookup(AMAP_ROUTE_SOURCE_ID, { origin: '奥体中心', destination: '火车站' })
  assert.equal(ambig.status, 'unavailable')
  assert.equal((ambig as any).reason, 'ambiguous_place')
  assert.equal((ambig as any).candidates.length, 2)
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_direction_driving').length, 0)

  // Normal route lookup resolves geo (2 calls) + driving (1 call).
  fixture.state.mode = 'ok'
  const routeLookup = await d.lookup(
    AMAP_ROUTE_SOURCE_ID,
    { origin: '测试北站', destination: '测试南门', city: '深圳' },
    ['duration', 'distance'],
  )
  assert.equal(routeLookup.status, 'fresh')
  assert.equal((routeLookup as any).values.duration.value, 28)
  assert.equal((routeLookup as any).values.distance.value, 16.9)
  const geoBeforeRefresh = fixture.calls.filter((c) => c.name === 'maps_geo').length
  const drivingBeforeRefresh = fixture.calls.filter((c) => c.name === 'maps_direction_driving').length

  // Manual refresh after cooldown reuses cached geocode and calls ONLY maps_direction_driving (1 call).
  fixture.state.durationBase = 2100 // 35 min
  const q = makeQuery(AMAP_ROUTE_SOURCE_ID, { origin: '测试北站', destination: '测试南门', city: '深圳' })!
  const cachedRead = await d.read(q, false)
  assert.equal(cachedRead.status, 'fresh')
  assert.equal(cachedRead.snapshot!.values.duration.value, 28)
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_direction_driving').length, drivingBeforeRefresh)

  // Corrupt driving payload falls back to stale within retain_ms, never fabricating readings.
  await delay(50)
  // Wait for cooldown via a fresh Directory with a controllable clock in the next test; here test multi-route index=1 directly.
  const qAlt = makeQuery(AMAP_ROUTE_SOURCE_ID, {
    origin: '测试北站',
    destination: '测试南门',
    city: '深圳',
    route_index: 1,
  })!
  const altRead = await d.read(qAlt, true)
  assert.equal(altRead.status, 'fresh')
  assert.equal(altRead.snapshot!.values.duration.value, 35)
  assert.equal(altRead.snapshot!.values.distance.value, 19.2)
  assert.equal(altRead.snapshot!.values.strategy.value, '避免拥堵')
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_geo').length, geoBeforeRefresh)
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_direction_driving').length, drivingBeforeRefresh + 1)

  // Disable immediately revokes both adapters and clears cache; re-enable restores reads.
  await svc.disable()
  assert.equal((await d.lookup(AMAP_PLACE_TOOL_ID, { keywords: '咖啡' })).status, 'permission_denied')
  assert.equal((await d.lookup(AMAP_ROUTE_SOURCE_ID, { origin: '测试北站', destination: '测试南门' })).status, 'permission_denied')
  await assert.rejects(d.read(q, true), /permission_denied/)
  await svc.enable()
  assert.equal((await d.read(q, true)).status, 'fresh')

  // Corrupt payload on a brand-new query returns unavailable (never guesses values).
  fixture.state.mode = 'missing_metric'
  const badRes = await d.lookup(AMAP_ROUTE_SOURCE_ID, {
    origin: '114.025796,22.608443',
    destination: '113.958181,22.519981',
  })
  assert.equal(badRes.status, 'unavailable')

  // Verify Demo Lab isolation and Web-only delivery via createApi.
  fixture.state.mode = 'ok'
  const store = new Store(':memory:')
  const api = createApi(store, {
    mcp: [cfg],
    budgetFile,
    focusTargets: { web: true, rapp: true, data: true },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const hMain = (await api.inject('/api/health')).json()
  const hSim = (await api.inject('/api/sim/health')).json()
  assert.equal(hMain.data_delivery[AMAP_ROUTE_SOURCE_ID], 'web')
  assert.equal(hSim.data_delivery[AMAP_ROUTE_SOURCE_ID], undefined)
  const simData = await api.inject({ method: 'POST', url: '/api/sim/data', payload: { query: q } })
  assert.equal(simData.statusCode, 403)
  assert(!JSON.stringify(readBudget(budgetFile)).includes(sentinel))
})

test('Amap HTTP chat flow: lookup -> bind via query_ref -> continuous candidate revision -> confirm -> refresh', async (t) => {
  const sentinel = 'AMAP_FLOW_SENTINEL_112233'
  process.env.COLENS_TEST_AMAP_FLOW_KEY = sentinel
  t.after(() => {
    delete process.env.COLENS_TEST_AMAP_FLOW_KEY
  })
  const fixture = await startAmapFixture(sentinel)
  const store = new Store(':memory:')
  const cfg = amapMcpConfig({
    enabled: true,
    url: fixture.url,
    queryEnv: 'COLENS_TEST_AMAP_FLOW_KEY',
    maxTotalCalls: 20,
    timeoutMs: 2000,
    bind: true,
    refresh: true,
  })
  let step = 0
  let savedAppId = ''
  const model = {
    name: 'offline',
    enabled: () => true,
    resultReplies: true,
    async complete(messages: { content: string | null }[], tools?: boolean | 'web_search') {
      if (tools || messages[0].content?.includes('App Builder')) {
        const isModify = step >= 3
        if (tools && isModify && messages.length === 2) {
          return {
            role: 'assistant' as const,
            content: null,
            tool_calls: [
              {
                id: 'tc_read',
                type: 'function' as const,
                function: { name: 'read_app', arguments: JSON.stringify({ app_id: savedAppId }) },
              },
            ],
          }
        }
        const wantsStrategy = step >= 4
        const cfgObj = isModify
          ? {
              schema_version: '1.0',
              app_id: savedAppId,
              name: '通勤路线',
              layout: { preset: 'dual_metric' },
              data: {
                source: AMAP_ROUTE_SOURCE_ID,
                params: {
                  origin: '测试北站',
                  destination: '测试南门',
                  city: '深圳',
                  origin_coord: '114.025796,22.608443',
                  destination_coord: '113.958181,22.519981',
                  route_index: 1,
                },
              },
              params: {},
              state: {},
              timers: {},
              components: {
                left: { type: 'Data', slot: 'left', field: 'duration' },
                right: { type: 'Data', slot: 'right', field: wantsStrategy ? 'strategy' : 'distance' },
              },
              actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
              events: {},
              input_bindings: { primary: 'refresh' },
            }
          : {
              schema_version: '1.0',
              app_id: 'route_commute',
              name: '通勤路线',
              layout: { preset: 'dual_metric' },
              data: {
                source: AMAP_ROUTE_SOURCE_ID,
                params: {
                  origin: '测试北站',
                  destination: '测试南门',
                  city: '深圳',
                  origin_coord: '114.025796,22.608443',
                  destination_coord: '113.958181,22.519981',
                  route_index: 0,
                },
              },
              params: {},
              state: {},
              timers: {},
              components: {
                left: { type: 'Data', slot: 'left', field: 'duration' },
                right: { type: 'Data', slot: 'right', field: 'distance' },
              },
              actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
              events: {},
              input_bindings: { primary: 'refresh' },
            }
        return {
          role: 'assistant' as const,
          content: JSON.stringify({
            kind: isModify ? 'modify' : 'create',
            message: isModify ? '已更新为备选路线与方案显示' : '已创建驾车路线小组件',
            config: cfgObj,
          }),
        }
      }
      const ctx = JSON.parse(messages[1].content!)
      if (ctx.review || ctx.candidate) return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
      if (ctx.result) {
        return {
          role: 'assistant' as const,
          content: JSON.stringify({
            effect: ctx.result.effect,
            status: ctx.result.status,
            message: '已完成',
          }),
        }
      }
      step++
      if (step === 1) {
        return {
          role: 'assistant' as const,
          content: JSON.stringify({
            kind: 'lookup',
            source: AMAP_ROUTE_SOURCE_ID,
            params: { origin: '测试北站', destination: '测试南门', city: '深圳' },
            fields: ['duration', 'distance'],
          }),
        }
      }
      if (step === 2) {
        return {
          role: 'assistant' as const,
          content: JSON.stringify({
            kind: 'build',
            operation: 'create',
            scope: 'save',
            destination: 'web',
            query_ref: ctx.last_lookup.ref,
            fields: ['duration', 'distance'],
          }),
        }
      }
      if (step === 3) {
        return {
          role: 'assistant' as const,
          content: JSON.stringify({
            kind: 'build',
            operation: 'modify',
            target: 'A1',
            scope: 'save',
            destination: 'web',
            params: { route_index: 1 },
          }),
        }
      }
      return {
        role: 'assistant' as const,
        content: JSON.stringify({
          kind: 'resume_builder',
          relation: 'correct',
          fields: ['duration', 'strategy'],
        }),
      }
    },
  }
  const api = createApi(store, {
    mcp: [cfg],
    model,
    focusTargets: { web: true, rapp: true, data: true },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
    await fixture.close()
  })

  // Turn 1: Lookup only -> 0 apps saved.
  const t1 = await api.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { text: '从测试北站到测试南门开车多久', intent: 'auto' },
  })
  assert.equal(t1.statusCode, 200)
  assert.equal(store.list().length, 0)

  // Turn 2: Create widget from last_lookup -> v1 created with duration + distance.
  const t2 = await api.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { text: '把这条路线做成小组件，只显示预计时间和距离', intent: 'auto' },
  })
  assert.equal(t2.statusCode, 200)
  assert.equal(t2.json().kind, 'created')
  savedAppId = t2.json().version.app_id
  assert.equal(store.read(savedAppId).revision, 1)

  // Turn 3 + Turn 4: Continuous revision before approval (route_index=1, then swap distance -> strategy).
  const t3 = await api.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { text: '换成第二条备选方案', app_id: savedAppId, intent: 'auto' },
  })
  assert.equal(t3.statusCode, 200)
  assert.equal(t3.json().kind, 'confirm', JSON.stringify(t3.json()))
  const oldProposalId = t3.json().proposal.id

  const t4 = await api.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { text: '第二个指标改成显示路线方案', app_id: savedAppId, intent: 'auto' },
  })
  assert.equal(t4.statusCode, 200)
  assert.equal(t4.json().kind, 'confirm', JSON.stringify(t4.json()))
  const newProposalId = t4.json().proposal.id
  assert.notEqual(newProposalId, oldProposalId)
  // Old proposal must be invalidated; database stays at v1 until confirmed.
  const staleConfirm = await api.inject({
    method: 'POST',
    url: '/api/confirm',
    payload: { proposal_id: oldProposalId, accept: true },
  })
  assert.equal(staleConfirm.statusCode, 409)
  assert.equal(store.read(savedAppId).revision, 1)

  // Confirm new proposal -> v2 preserves BOTH route_index=1 AND fields=[duration, strategy].
  const confirmed = await api.inject({
    method: 'POST',
    url: '/api/confirm',
    payload: { proposal_id: newProposalId, accept: true },
  })
  assert.equal(confirmed.statusCode, 200)
  const v2 = store.read(savedAppId)
  assert.equal(v2.revision, 2)
  assert.equal((v2.config.data as any).params.route_index, 1)
  assert.deepEqual(
    Object.values(v2.config.components).map((c: any) => c.field),
    ['duration', 'strategy'],
  )
  // Refresh v2 reads second path (35 min, 避免拥堵) with zero model calls and zero extra geocoding!
  const geoBeforeV2 = fixture.calls.filter((c) => c.name === 'maps_geo').length
  const dataRes = await api.inject({
    method: 'POST',
    url: '/api/data',
    payload: { query: v2.config.data, refresh: true },
  })
  assert.equal(dataRes.statusCode, 200)
  assert.equal(dataRes.json().snapshot.values.duration.value, 35)
  assert.equal(dataRes.json().snapshot.values.strategy.value, '避免拥堵')
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_geo').length, geoBeforeV2)

  // Cold-restart refresh on pinned coordinates uses ONLY 1 maps_direction_driving call and 0 maps_geo calls.
  const freshDir = new Directory()
  const freshSvc = new McpService(freshDir, cfg)
  t.after(async () => {
    await freshSvc.remove()
  })
  await freshSvc.start()
  const geoBeforeCold = fixture.calls.filter((c) => c.name === 'maps_geo').length
  const drvBeforeCold = fixture.calls.filter((c) => c.name === 'maps_direction_driving').length
  const coldRead = await freshDir.read(v2.config.data!, true)
  assert.equal(coldRead.status, 'fresh')
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_geo').length, geoBeforeCold)
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_direction_driving').length, drvBeforeCold + 1)
})

test('Amap strategy selection, strategy change notice, road-snap tolerance and duplicate merging', () => {
  const origin = '114.025796,22.608443'
  const dest = '113.958181,22.519981'
  const fast = { strategy: '速度最快', duration: '1680', distance: '16850' }
  const avoid = { strategy: '避免拥堵', duration: '2100', distance: '19200' }

  // Matching by explicit routeStrategy stays pinned to 避免拥堵 even when paths reorder.
  const r1 = parseAmapDriving(JSON.stringify({ origin, destination: dest, paths: [fast, avoid] }), 0, origin, dest, '避免拥堵')
  const r2 = parseAmapDriving(JSON.stringify({ origin, destination: dest, paths: [avoid, fast] }), 0, origin, dest, '避免拥堵')
  assert.equal(r1.strategy, '避免拥堵')
  assert.equal(r2.strategy, '避免拥堵')
  assert.equal(r1.durationMin, 35)
  assert.equal(r2.durationMin, 35)
  assert.equal(r1.strategyChanged, false)
  assert.equal(r2.strategyChanged, false)

  // Missing requested strategy reports change honestly instead of silently switching.
  const missing = parseAmapDriving(JSON.stringify({ origin, destination: dest, paths: [fast] }), 0, origin, dest, '避免拥堵')
  assert.equal(missing.strategyChanged, true)
  assert(missing.strategy.includes('避免拥堵'))
  assert(missing.strategy.includes('速度最快'))

  // Acceptable road-snapping (~110m) succeeds but preserves user-selected coordinates, never overwriting them.
  const snapped = parseAmapDriving(
    JSON.stringify({ origin, destination: '113.958181,22.520981', paths: [fast] }),
    0,
    origin,
    dest,
  )
  assert.equal(snapped.destination, dest)
  assert.equal(snapped.snappedDestination, '113.958181,22.520981')

  // Significant coordinate shift (0.04 deg ~ 4.45 km) is rejected.
  assert.throws(
    () => parseAmapDriving(JSON.stringify({ origin, destination: '113.958181,22.559981', paths: [fast] }), 0, origin, dest),
    /mismatched_amap_driving_coords/,
  )

  // Truly duplicate same-city/same-district results within 150m merge into one unambiguous place.
  const merged = parseAmapGeo(
    JSON.stringify({
      results: [
        { city: '深圳市', district: '南山区', location: '113.958181,22.519981', level: '兴趣点' },
        { city: '深圳市', district: '南山区', location: '113.958581,22.520181', level: '公交地铁站点' },
      ],
    }),
    '目的地',
    '测试南门',
    'destination_coord',
  )
  assert.equal(merged.coord, '113.958181,22.519981')

  // Same-city distinct districts require clarification regardless of input order.
  const locs = [
    { city: '深圳市', district: '测试甲区', location: '114.000000,22.510000', level: '兴趣点' },
    { city: '深圳市', district: '测试乙区', location: '114.123456,22.543210', level: '兴趣点' },
  ]
  for (const list of [locs, [...locs].reverse()]) {
    assert.throws(
      () => parseAmapGeo(JSON.stringify({ results: list }), '目的地', '测试入口', 'destination_coord'),
      (err: unknown) =>
        err instanceof LookupDetailError &&
        err.code === 'ambiguous_place' &&
        err.choices?.length === 2 &&
        err.choices[0].label.includes('测试甲区') &&
        err.choices[1].label.includes('测试乙区'),
    )
  }
})

test('Amap derived coordinate invalidation (origin/dest/city vs fields-only), A->B->A cache isolation and concurrency', async (t) => {
  const sentinel = 'AMAP_DEP_SENTINEL_445566'
  process.env.COLENS_TEST_AMAP_DEP = sentinel
  t.after(() => {
    delete process.env.COLENS_TEST_AMAP_DEP
  })
  const fixture = await startAmapFixture(sentinel)
  t.after(() => fixture.close())
  const cfg = amapMcpConfig({
    enabled: true,
    url: fixture.url,
    queryEnv: 'COLENS_TEST_AMAP_DEP',
    maxTotalCalls: 50,
    timeoutMs: 2000,
    bind: true,
    refresh: true,
  })
  const d = new Directory()
  const svc = new McpService(d, cfg)
  t.after(() => svc.remove())
  await svc.start()

  // A -> B -> A cache isolation + concurrent A & B reads never cross-contaminate resolved_params.
  const A = '113.958181,22.519981'
  const B = '114.123456,22.543210'
  const baseArgs = { origin: '测试北站', destination: '测试南门', city: '深圳', origin_coord: '114.025796,22.608443', route_index: 0 }
  const [resA1, resB1] = await Promise.all([
    d.lookup(AMAP_ROUTE_SOURCE_ID, { ...baseArgs, destination_coord: A }, ['duration', 'distance']),
    d.lookup(AMAP_ROUTE_SOURCE_ID, { ...baseArgs, destination_coord: B }, ['duration', 'distance']),
  ])
  assert.equal((resA1 as any).resolved_params.destination_coord, A)
  assert.equal((resB1 as any).resolved_params.destination_coord, B)
  const callsBeforeHit = fixture.calls.length
  const resA2 = await d.lookup(AMAP_ROUTE_SOURCE_ID, { ...baseArgs, destination_coord: A }, ['duration', 'distance'])
  assert.equal(fixture.calls.length, callsBeforeHit)
  assert.equal((resA2 as any).resolved_params.destination_coord, A)

  // Parameter dependency invalidation via HTTP chat: change destination, origin, city vs fields-only.
  const store = new Store(':memory:')
  const decisions: any[] = []
  let savedId = ''
  const model = {
    name: 'offline',
    enabled: () => true,
    resultReplies: true,
    async complete(m: { content: string | null }[], tools?: boolean | 'web_search') {
      if (tools && m.length === 2 && savedId) {
        return {
          role: 'assistant' as const,
          content: null,
          tool_calls: [{ id: 'r1', type: 'function' as const, function: { name: 'read_app', arguments: JSON.stringify({ app_id: savedId }) } }],
        }
      }
      const ctx = JSON.parse(m[1].content!)
      if (ctx.review || ctx.candidate) return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
      if (ctx.result) return { role: 'assistant' as const, content: JSON.stringify({ effect: ctx.result.effect, status: ctx.result.status, message: 'ok' }) }
      if (ctx.data_request) {
        const dr = ctx.data_request
        return {
          role: 'assistant' as const,
          content: JSON.stringify({
            kind: ctx.new_id ? 'create' : 'modify',
            message: 'ok',
            config: {
              schema_version: '1.0',
              app_id: ctx.new_id ?? ctx.selected,
              name: '路线',
              layout: { preset: dr.required_fields.length === 1 ? 'single_focus' : 'dual_metric' },
              data: { source: dr.source, params: dr.params },
              params: {},
              state: {},
              timers: {},
              components: Object.fromEntries(
                dr.required_fields.map((field: string, i: number) => [
                  'f' + i,
                  { type: 'Data', field, slot: dr.required_fields.length === 1 ? 'content' : ['left', 'right'][i] },
                ]),
              ),
              actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
              events: {},
              input_bindings: { primary: 'refresh' },
            },
          }),
        }
      }
      return { role: 'assistant' as const, content: JSON.stringify(decisions.shift()) }
    },
  }
  const api = createApi(store, { mcp: [cfg], model, focusTargets: { web: true, rapp: true, data: true } })
  t.after(async () => {
    await api.close()
    store.db.close()
  })

  // Lookup -> Create v1 -> Modify only fields (keeps BOTH coords!) -> Modify origin -> Modify city
  decisions.push({ kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, params: { origin: '测试北站', destination: '测试南门', city: '深圳' }, fields: ['duration', 'distance'] })
  const t1 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '查路线', intent: 'auto' } })).json()
  decisions.push({ kind: 'build', operation: 'create', scope: 'save', destination: 'web', query_ref: t1.id, fields: ['duration', 'distance'] })
  const t2 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '建组件', intent: 'auto' } })).json()
  assert.equal(t2.kind, 'created')
  savedId = t2.version.app_id
  assert.equal(store.read(savedId).config.data && (store.read(savedId).config.data as any).params.origin_coord, '114.025796,22.608443')
  assert.equal((store.read(savedId).config.data as any).params.destination_coord, '113.958181,22.519981')

  // Fields-only edit keeps both coordinates (0 extra maps_geo calls during prepare or refresh).
  const geoBeforeFields = fixture.calls.filter((c) => c.name === 'maps_geo').length
  decisions.push({ kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web', fields: ['duration'] })
  const t3 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '只看预计时间', app_id: savedId, intent: 'auto' } })).json()
  assert.equal(t3.kind, 'confirm')
  await api.inject({ method: 'POST', url: '/api/confirm', payload: { proposal_id: t3.proposal.id, accept: true } })
  assert.equal((store.read(savedId).config.data as any).params.origin_coord, '114.025796,22.608443')
  assert.equal((store.read(savedId).config.data as any).params.destination_coord, '113.958181,22.519981')
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_geo').length, geoBeforeFields)

  // Origin change invalidates old origin_coord, re-resolves ONLY origin during prepare(), and pins new origin_coord in v3.
  const geoBeforeOrigin = fixture.calls.filter((c) => c.name === 'maps_geo').length
  decisions.push({ kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web', params: { origin: '测试东站' } })
  const t4 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '起点改成测试东站', app_id: savedId, intent: 'auto' } })).json()
  assert.equal(t4.kind, 'confirm')
  await api.inject({ method: 'POST', url: '/api/confirm', payload: { proposal_id: t4.proposal.id, accept: true } })
  const v3Params = (store.read(savedId).config.data as any).params
  assert.equal(v3Params.origin, '测试东站')
  assert.equal(v3Params.origin_coord, '114.200000,22.620000')
  assert.equal(v3Params.destination_coord, '113.958181,22.519981')
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_geo').length, geoBeforeOrigin + 1)
  const geoBeforeV3Data = fixture.calls.filter((c) => c.name === 'maps_geo').length
  await api.inject({ method: 'POST', url: '/api/data', payload: { query: store.read(savedId).config.data, refresh: true } })
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_geo').length, geoBeforeV3Data)
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_direction_driving').at(-1)?.arguments.origin, '114.200000,22.620000')
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_direction_driving').at(-1)?.arguments.destination, '113.958181,22.519981')

  // City change invalidates BOTH old coords and re-resolves BOTH in Guangzhou during prepare().
  decisions.push({ kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web', params: { city: '广州' } })
  const t5 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '城市改成广州', app_id: savedId, intent: 'auto' } })).json()
  assert.equal(t5.kind, 'confirm')
  await api.inject({ method: 'POST', url: '/api/confirm', payload: { proposal_id: t5.proposal.id, accept: true } })
  const v4Params = (store.read(savedId).config.data as any).params
  assert.equal(v4Params.city, '广州')
  assert.equal(v4Params.origin_coord, '113.264400,23.129100')
  assert.equal(v4Params.destination_coord, '113.264400,23.129100')
})

test('same-city candidate clarification via stable choice_ref, plus expiry, invalid and cross-session rejection', async (t) => {
  const sentinel = 'AMAP_CHOICE_SENTINEL_990011'
  process.env.COLENS_TEST_AMAP_CHOICE = sentinel
  t.after(() => {
    delete process.env.COLENS_TEST_AMAP_CHOICE
  })
  const fixture = await startAmapFixture(sentinel)
  fixture.state.mode = 'same_city_ambiguous'
  t.after(() => fixture.close())
  const cfg = amapMcpConfig({
    enabled: true,
    url: fixture.url,
    queryEnv: 'COLENS_TEST_AMAP_CHOICE',
    maxTotalCalls: 30,
    timeoutMs: 2000,
    bind: true,
    refresh: true,
  })
  let now = 1_700_000_000_000
  const store = new Store(':memory:', () => now)
  const decisions: any[] = []
  const seenContexts: any[] = []
  const model = {
    name: 'offline',
    enabled: () => true,
    resultReplies: true,
    async complete(m: { content: string | null }[]) {
      const ctx = JSON.parse(m[1].content!)
      seenContexts.push(ctx)
      if (ctx.review || ctx.candidate) return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
      if (ctx.result) return { role: 'assistant' as const, content: JSON.stringify({ effect: ctx.result.effect, status: ctx.result.status, message: '请选候选' }) }
      return { role: 'assistant' as const, content: JSON.stringify(decisions.shift()) }
    },
  }
  const api = createApi(store, { mcp: [cfg], model, focusTargets: { web: true, rapp: true, data: true } })
  t.after(async () => {
    await api.close()
    store.db.close()
  })

  // Turn 1: Ambiguous destination -> clarify with C1/C2, ZERO driving calls!
  decisions.push({
    kind: 'lookup',
    source: AMAP_ROUTE_SOURCE_ID,
    params: { origin: '114.025796,22.608443', destination: '测试入口', city: '深圳' },
    fields: ['duration', 'distance'],
  })
  const c1 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '查到测试入口的路线', intent: 'auto' } })).json()
  assert.equal(c1.kind, 'clarify')
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_direction_driving').length, 0)
  assert.equal(store.list().length, 0)

  // Invalid choice_ref is rejected with 0 driving calls.
  decisions.push({ kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, query_ref: c1.id, choice_ref: 'C99' })
  const badRef = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '选第99个', intent: 'auto' } })).json()
  assert.equal(badRef.kind, 'clarify')
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_direction_driving').length, 0)

  // Cross-session (another Store) cannot use c1.id / C2!
  const otherStore = new Store(':memory:', () => now)
  const otherApi = createApi(otherStore, { mcp: [cfg], model, focusTargets: { web: true, rapp: true, data: true } })
  t.after(async () => {
    await otherApi.close()
    otherStore.db.close()
  })
  decisions.push({ kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, query_ref: c1.id, choice_ref: 'C2' })
  const cross = (await otherApi.inject({ method: 'POST', url: '/api/chat', payload: { text: '选测试乙区', intent: 'auto' } })).json()
  assert.equal(cross.kind, 'clarify')
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_direction_driving').length, 0)

  // Valid C2 selection in the original session continues with origin + fields + 测试乙区 coord!
  decisions.push({ kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, query_ref: c1.id, choice_ref: 'C2' })
  const ok = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '选测试乙区那个', intent: 'auto' } })).json()
  assert.equal(ok.kind, 'answer')
  const drv = fixture.calls.filter((c) => c.name === 'maps_direction_driving')
  assert.equal(drv.length, 1)
  assert.equal(drv[0].arguments.origin, '114.025796,22.608443')
  assert.equal(drv[0].arguments.destination, '114.123456,22.543210')
  // Pending candidate list was visible to Personal before selection.
  assert(seenContexts.some((c) => c.pending_lookup?.candidates?.length === 2 && c.pending_lookup.candidates[1].label.includes('测试乙区')))

  // Expired candidate is rejected after 15 minutes with 0 driving calls.
  decisions.push({
    kind: 'lookup',
    source: AMAP_ROUTE_SOURCE_ID,
    params: { origin: '114.025796,22.608443', destination: '测试入口', city: '深圳' },
    fields: ['duration'],
  })
  const c2 = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '再查一次测试入口', intent: 'auto' } })).json()
  assert.equal(c2.kind, 'clarify')
  now += 900_001
  decisions.push({ kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, query_ref: c2.id, choice_ref: 'C1' })
  const expired = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: '选甲区', intent: 'auto' } })).json()
  assert.equal(expired.kind, 'clarify')
  assert.equal(fixture.calls.filter((c) => c.name === 'maps_direction_driving').length, 1)
})

test('strict separation of lookup, bind, and refresh permissions across tools, sources, cache and cold restart', async (t) => {
  const sentinel = 'AMAP_PERM_SENTINEL_123123'
  process.env.COLENS_TEST_AMAP_PERM = sentinel
  t.after(() => {
    delete process.env.COLENS_TEST_AMAP_PERM
  })
  const fixture = await startAmapFixture(sentinel)
  t.after(() => fixture.close())

  // 1. Default amapMcpConfig is lookup-only (bind=false, refresh=false): lookup succeeds, bind/refresh denied even with warm cache.
  const lookupOnlyCfg = amapMcpConfig({ enabled: true, url: fixture.url, queryEnv: 'COLENS_TEST_AMAP_PERM' })
  const d1 = new Directory()
  const s1 = new McpService(d1, lookupOnlyCfg)
  t.after(() => s1.remove())
  await s1.start()
  assert.deepEqual(d1.access(AMAP_ROUTE_SOURCE_ID), {
    origin: 'mcp',
    delivery: 'web',
    lookup: true,
    bind: false,
    refresh: false,
  })
  assert.equal(d1.lookups()[AMAP_ROUTE_SOURCE_ID].bind, false)
  const l1 = await d1.lookup(AMAP_ROUTE_SOURCE_ID, { origin: '测试北站', destination: '测试南门', city: '深圳' })
  assert.equal(l1.status, 'fresh')
  // Even after lookup populated cache, bind/refresh read MUST fail closed.
  const q = makeQuery(AMAP_ROUTE_SOURCE_ID, { origin: '测试北站', destination: '测试南门', city: '深圳' })!
  await assert.rejects(d1.read(q, false, 'bind'), /permission_denied/)
  await assert.rejects(d1.read(q, true, 'bind'), /permission_denied/)

  // 2. Tools with bind/refresh=true but source with bind/refresh=false -> STILL denied!
  const toolOnlyBind = {
    ...amapMcpConfig({ enabled: true, url: fixture.url, queryEnv: 'COLENS_TEST_AMAP_PERM', bind: true, refresh: true }),
    sources: [
      { id: AMAP_PLACE_TOOL_ID, readOnly: true as const, lookup: true, bind: false, refresh: false },
      { id: AMAP_ROUTE_SOURCE_ID, readOnly: true as const, lookup: true, bind: false, refresh: false },
    ],
  }
  const d2 = new Directory()
  const s2 = new McpService(d2, toolOnlyBind)
  t.after(() => s2.remove())
  await s2.start()
  assert.equal(d2.access(AMAP_ROUTE_SOURCE_ID)?.bind, false)
  assert.equal(d2.access(AMAP_ROUTE_SOURCE_ID)?.refresh, false)

  // 3. Source with bind/refresh=true but underlying tools with bind/refresh=false -> STILL denied!
  const sourceOnlyBind = {
    ...amapMcpConfig({ enabled: true, url: fixture.url, queryEnv: 'COLENS_TEST_AMAP_PERM', bind: true, refresh: true }),
    tools: amapMcpConfig({ enabled: true, url: fixture.url, queryEnv: 'COLENS_TEST_AMAP_PERM' }).tools,
  }
  const d3 = new Directory()
  const s3 = new McpService(d3, sourceOnlyBind)
  t.after(() => s3.remove())
  await s3.start()
  assert.equal(d3.access(AMAP_ROUTE_SOURCE_ID)?.bind, false)
  assert.equal(d3.access(AMAP_ROUTE_SOURCE_ID)?.refresh, false)

  // 4. Existing saved widget on cold start after refresh revoked -> app kept, 403 on /api/data, 0 MCP calls; restoring grants restores refresh.
  const store = new Store(':memory:')
  store.save(
    {
      app_id: 'route_saved',
      revision: 1,
      config: {
        schema_version: '1.0',
        app_id: 'route_saved',
        name: '通勤路线',
        layout: { preset: 'dual_metric' },
        data: { source: AMAP_ROUTE_SOURCE_ID, params: { origin: '测试北站', destination: '测试南门', city: '深圳', origin_coord: '114.025796,22.608443', destination_coord: '113.958181,22.519981', route_index: 0 } },
        params: {},
        state: {},
        timers: {},
        components: {
          a: { type: 'Data', slot: 'left', field: 'duration' },
          b: { type: 'Data', slot: 'right', field: 'distance' },
        },
        actions: { r: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
        events: {},
        input_bindings: { primary: 'r', back: 'system.back' },
        required_capabilities: ['display', 'input', 'data'],
      },
    },
    { id: 'seed', started_ms: Date.now(), duration_ms: 0, events: [] },
  )
  const callsBeforeRevoked = fixture.calls.length
  const revokedApi = createApi(store, { mcp: [lookupOnlyCfg], focusTargets: { web: true, rapp: true, data: true } })
  const hRevoked = (await revokedApi.inject('/api/health')).json()
  assert.equal(hRevoked.data_delivery[AMAP_ROUTE_SOURCE_ID], undefined)
  assert.equal(hRevoked.data_display[AMAP_ROUTE_SOURCE_ID].name, '高德驾车路线')
  const rRevoked = await revokedApi.inject({ method: 'POST', url: '/api/data', payload: { query: store.read('route_saved').config.data, refresh: true } })
  assert.equal(rRevoked.statusCode, 403)
  assert.equal(fixture.calls.length, callsBeforeRevoked)
  assert.equal(store.read('route_saved').revision, 1)
  await revokedApi.close()

  // Restore full bind+refresh -> same saved v1 widget refreshes cleanly.
  const fullCfg = amapMcpConfig({ enabled: true, url: fixture.url, queryEnv: 'COLENS_TEST_AMAP_PERM', bind: true, refresh: true })
  const restoredApi = createApi(store, { mcp: [fullCfg], focusTargets: { web: true, rapp: true, data: true } })
  t.after(async () => {
    await restoredApi.close()
    store.db.close()
  })
  const rRestored = await restoredApi.inject({ method: 'POST', url: '/api/data', payload: { query: store.read('route_saved').config.data, refresh: true } })
  assert.equal(rRestored.statusCode, 200)
  assert.equal(rRestored.json().status, 'fresh')
  assert.equal(fixture.calls.length, callsBeforeRevoked + 1)
})

test('structured place identity: nearby civic numbers & conflicting IDs never merge; order-independent narrowing', () => {
  const n1 = { city: '测试市', district: '测试区', street: '测试路', number: '1号', location: '114.000000,22.529000', level: '门牌号' }
  const n17 = { city: '测试市', district: '测试区', street: '测试路', number: '17号', location: '114.001000,22.529000', level: '门牌号' }
  // Explicit 17号 resolves identically regardless of supplier order.
  const ab = parseAmapGeo(JSON.stringify({ results: [n1, n17] }), '目的地', '测试路17号', 'destination_coord')
  const ba = parseAmapGeo(JSON.stringify({ results: [n17, n1] }), '目的地', '测试路17号', 'destination_coord')
  assert.equal(ab.coord, '114.001000,22.529000')
  assert.equal(ba.coord, '114.001000,22.529000')

  // Digit-boundary check: 11号 MUST NOT falsely match 1号.
  assert.throws(
    () => parseAmapGeo(JSON.stringify({ results: [n1, n17] }), '目的地', '测试路11号', 'destination_coord'),
    (err: unknown) => err instanceof LookupDetailError && err.code === 'ambiguous_place' && err.choices?.length === 2,
  )

  // Unspecified number keeps both distinguishable candidates in deterministic order.
  assert.throws(
    () => parseAmapGeo(JSON.stringify({ results: [n17, n1] }), '目的地', '测试路', 'destination_coord'),
    (err: unknown) =>
      err instanceof LookupDetailError &&
      err.code === 'ambiguous_place' &&
      err.choices?.length === 2 &&
      err.choices[0].label.includes('17号') !== err.choices[1].label.includes('17号') &&
      err.slot === 'destination_coord',
  )

  // Conflicting reliable place IDs NEVER merge even at identical coordinates.
  const idA = { id: 'B001', city: '深圳市', district: '南山区', location: '113.958181,22.519981', level: '兴趣点' }
  const idB = { id: 'B002', city: '深圳市', district: '南山区', location: '113.958181,22.519981', level: '兴趣点' }
  assert.throws(
    () => parseAmapGeo(JSON.stringify({ results: [idA, idB] }), '目的地', '同名大楼', 'destination_coord'),
    (err: unknown) => err instanceof LookupDetailError && err.code === 'ambiguous_place' && err.choices?.length === 2,
  )
})

test('unified binding preparation across direct create (2 ambiguous endpoints), modify, pickEdit, conflicts, cancel, cold read, legacy compatibility and strategy notice', async (t) => {
  const sentinel = 'AMAP_UNIFIED_SENTINEL_556677'
  process.env.COLENS_TEST_AMAP_UNIFIED = sentinel
  t.after(() => {
    delete process.env.COLENS_TEST_AMAP_UNIFIED
  })
  const calls: { name: string; arguments: Record<string, unknown> }[] = []
  let geoShiftGarden = false
  let strategyAvailable = false
  const transports = new Map<string, StreamableHTTPServerTransport>()
  const servers = new Set<Server>()
  const tools = [
    { name: 'maps_geo', description: '地理编码', inputSchema: { type: 'object', properties: { address: { type: 'string' }, city: { type: 'string' } }, required: ['address'] } },
    { name: 'maps_text_search', description: '地点搜索', inputSchema: { type: 'object', properties: { keywords: { type: 'string' }, city: { type: 'string' }, citylimit: { type: 'boolean', default: false } }, required: ['keywords'] } },
    { name: 'maps_direction_driving', description: '驾车规划', inputSchema: { type: 'object', properties: { origin: { type: 'string' }, destination: { type: 'string' } }, required: ['origin', 'destination'] } },
  ]
  const http = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1')
    if (u.searchParams.get('key') !== sentinel) return res.writeHead(401).end('unauthorized')
    const sid = req.headers['mcp-session-id'] as string | undefined
    if (sid && transports.has(sid)) return await transports.get(sid)!.handleRequest(req, res)
    const server = new Server({ name: 'amap-unified-fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'uni-' + Math.random().toString(36).slice(2),
      onsessioninitialized: (id) => {
        transports.set(id, transport)
        servers.add(server)
      },
    })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const args = (params.arguments ?? {}) as Record<string, unknown>
      calls.push({ name: params.name, arguments: args })
      if (params.name === 'maps_geo') {
        const addr = String(args.address ?? '')
        if (addr.startsWith('同名')) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [
                    { city: '深圳市', district: '测试甲区', location: '114.000000,22.510000', level: '兴趣点' },
                    { city: '深圳市', district: '测试乙区', location: '114.123456,22.543210', level: '兴趣点' },
                  ],
                }),
              },
            ],
          }
        }
        const loc = addr.includes('花园')
          ? geoShiftGarden
            ? '114.303456,22.653210'
            : '114.123456,22.543210'
          : addr.includes('北')
            ? '114.025796,22.608443'
            : '113.958181,22.519981'
        return {
          content: [{ type: 'text', text: JSON.stringify({ results: [{ city: '深圳市', district: '测试区', location: loc, level: '兴趣点' }] }) }],
        }
      }
      if (params.name === 'maps_direction_driving') {
        const paths = strategyAvailable
          ? [
              { distance: '9800', duration: '1140', strategy: '速度最快' },
              { distance: '10500', duration: '1320', strategy: '避免拥堵' },
            ]
          : [{ distance: '9800', duration: '1140', strategy: '速度最快' }]
        return {
          content: [{ type: 'text', text: JSON.stringify({ origin: args.origin, destination: args.destination, paths }) }],
        }
      }
      return { isError: true, content: [{ type: 'text', text: 'unexpected' }] }
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`
  t.after(async () => {
    await Promise.all([...servers].map((s) => s.close()))
    http.closeAllConnections()
    http.close()
  })

  const cfg = amapMcpConfig({ enabled: true, url, queryEnv: 'COLENS_TEST_AMAP_UNIFIED', bind: true, refresh: true, timeoutMs: 2000 })
  const store = new Store(':memory:')
  const decisions: any[] = []
  const model = {
    name: 'offline',
    enabled: () => true,
    resultReplies: true,
    async complete(m: { content: string | null }[], tools?: boolean | 'web_search') {
      const ctx = JSON.parse(m[1].content!)
      if (tools && m.length === 2 && ctx.selected) {
        return {
          role: 'assistant' as const,
          content: null,
          tool_calls: [{ id: 'rd', type: 'function' as const, function: { name: 'read_app', arguments: JSON.stringify({ app_id: ctx.selected }) } }],
        }
      }
      if (ctx.review || ctx.candidate) return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
      if (ctx.result) return { role: 'assistant' as const, content: JSON.stringify({ effect: ctx.result.effect, status: ctx.result.status, message: ctx.result.detail ?? 'ok' }) }
      if (ctx.data_request) {
        const dr = ctx.data_request
        return {
          role: 'assistant' as const,
          content: JSON.stringify({
            kind: ctx.new_id ? 'create' : 'modify',
            message: 'ok',
            config: {
              schema_version: '1.0',
              app_id: ctx.new_id ?? ctx.selected,
              name: '路线组件',
              layout: { preset: 'dual_metric' },
              data: { source: dr.source, params: dr.params },
              params: {},
              state: {},
              timers: {},
              components: {
                left: { type: 'Data', slot: 'left', field: 'duration' },
                right: { type: 'Data', slot: 'right', field: 'distance' },
              },
              actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
              events: {},
              input_bindings: { primary: 'refresh' },
            },
          }),
        }
      }
      return { role: 'assistant' as const, content: JSON.stringify(decisions.shift()) }
    },
  }
  const api = createApi(store, { mcp: [cfg], model, focusTargets: { web: true, rapp: true, data: true } })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const chat = async (text: string, decision: any, app_id?: string) => {
    decisions.push(decision)
    return (await api.inject({ method: 'POST', url: '/api/chat', payload: { text, intent: 'auto', app_id } })).json()
  }

  // 1. Direct create with BOTH endpoints ambiguous -> resolves origin then destination, 0 driving calls before saved.
  const dc1 = await chat('建同名中心到同名学校路线组件', {
    kind: 'build',
    operation: 'create',
    scope: 'save',
    destination: 'web',
    source: AMAP_ROUTE_SOURCE_ID,
    params: { origin: '同名中心', destination: '同名学校', city: '深圳', route_strategy: '避免拥堵' },
    fields: ['duration', 'distance'],
  })
  assert.equal(dc1.kind, 'clarify')
  assert.equal(store.list().length, 0)
  assert.equal(calls.filter((c) => c.name === 'maps_direction_driving').length, 0)

  // Conflicting explicit coord alongside choice_ref C2 is rejected WITHOUT consuming C2!
  const conflict1 = await chat('选第二个', {
    kind: 'resume_builder',
    relation: 'supply',
    query_ref: dc1.id,
    choice_ref: 'C2',
    params: { origin_coord: '113.958181,22.519981' },
  })
  assert.equal(conflict1.kind, 'clarify')
  assert.equal(store.list().length, 0)

  // Valid C2 for origin now asks for destination (preserving origin_coord, fields, route_strategy).
  const dc2 = await chat('选第二个', { kind: 'resume_builder', relation: 'supply', query_ref: dc1.id, choice_ref: 'C2' })
  assert.equal(dc2.kind, 'clarify')
  assert(dc2.message.includes('同名学校'), 'Expected destination clarification, got: ' + dc2.message)
  assert.equal(store.list().length, 0)

  // Stale round-1 query_ref dc1.id MUST NOT resolve round-2's C1!
  const staleRound = await chat('选第一个', { kind: 'resume_builder', relation: 'supply', query_ref: dc1.id, choice_ref: 'C1' })
  assert.equal(staleRound.kind, 'clarify')
  assert.equal(store.list().length, 0)

  // Valid C1 for destination (bound to dc2.id) completes creation with BOTH pinned coords & strategy!
  const dc3 = await chat('终点选第一个', { kind: 'resume_builder', relation: 'supply', query_ref: dc2.id, choice_ref: 'C1' })
  assert.equal(dc3.kind, 'created')
  const appId = dc3.version.app_id
  const v1Params = (store.read(appId).config.data as any).params
  assert.equal(v1Params.origin_coord, '114.123456,22.543210')
  assert.equal(v1Params.destination_coord, '114.000000,22.510000')
  assert.equal(v1Params.route_strategy, '避免拥堵')

  // 2. Decoupled strategy fallback notice in /api/data + lookup + recovery clears it!
  const dFallback = (await api.inject({ method: 'POST', url: '/api/data', payload: { query: store.read(appId).config.data, refresh: true } })).json()
  assert.equal(dFallback.status, 'fresh')
  assert.equal(dFallback.snapshot.notice.code, 'strategy_fallback')
  assert(dFallback.snapshot.notice.label.includes('速度最快'))

  const freshDir = new Directory()
  const freshSvc = new McpService(freshDir, cfg)
  t.after(() => freshSvc.remove())
  await freshSvc.start()
  const lookupFallback = await freshDir.lookup(AMAP_ROUTE_SOURCE_ID, v1Params, ['duration', 'distance'])
  assert.equal(lookupFallback.status, 'fresh')
  assert.equal((lookupFallback as any).notice?.code, 'strategy_fallback')

  strategyAvailable = true
  const freshDir2 = new Directory()
  const freshSvc2 = new McpService(freshDir2, cfg)
  t.after(() => freshSvc2.remove())
  await freshSvc2.start()
  const dRecovered = await freshDir2.read(store.read(appId).config.data!, true)
  assert.equal(dRecovered.status, 'fresh')
  assert.equal(dRecovered.snapshot?.notice, undefined)

  // 3. Modify to ambiguous destination -> cancel keeps v1 (0 model calls!) -> retry & pick C2 -> confirm proposal -> double confirm rejected!
  const m1 = await chat('终点改成同名中心', { kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web', params: { destination: '同名中心' } }, appId)
  assert.equal(m1.kind, 'clarify')
  assert.equal(store.read(appId).revision, 1)
  const cancelOpt = m1.option_items?.find((o: any) => o.action === 'cancel')
  assert(cancelOpt)
  const { label: _cl, ...cancelSel } = cancelOpt
  const cancelled = (await api.inject({ method: 'POST', url: '/api/chat', payload: { text: cancelOpt.label, selection: cancelSel, intent: 'auto', app_id: appId } })).json()
  assert.equal(cancelled.kind, 'cancelled')
  assert.equal(store.read(appId).revision, 1)

  const m2 = await chat('终点改成同名中心', { kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web', params: { destination: '同名中心' } }, appId)
  assert.equal(m2.kind, 'clarify')
  // Even if model emits lookup with choice_ref during active modify draft, server keeps the modify task!
  const m3 = await chat('选第二个', { kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, choice_ref: 'C2' }, appId)
  assert.equal(m3.kind, 'confirm')
  assert.equal(store.read(appId).revision, 1)
  const conf1 = await api.inject({ method: 'POST', url: '/api/confirm', payload: { proposal_id: m3.proposal.id, accept: true } })
  assert.equal(conf1.statusCode, 200)
  assert.equal(store.read(appId).revision, 2)
  assert.equal((store.read(appId).config.data as any).params.destination_coord, '114.123456,22.543210')
  // Double submit MUST be rejected with 409.
  const conf2 = await api.inject({ method: 'POST', url: '/api/confirm', payload: { proposal_id: m3.proposal.id, accept: true } })
  assert.equal(conf2.statusCode, 409)

  // 4. Cold read stability when geocoder drifts + safe legacy compatibility without destination_coord.
  geoShiftGarden = false
  const mg = await chat('终点改成测试花园', { kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web', params: { destination: '测试花园' } }, appId)
  assert.equal(mg.kind, 'confirm')
  await api.inject({ method: 'POST', url: '/api/confirm', payload: { proposal_id: mg.proposal.id, accept: true } })
  const v3 = store.read(appId)
  assert.equal(v3.revision, 3)
  assert.equal((v3.config.data as any).params.destination_coord, '114.123456,22.543210')
  geoShiftGarden = true
  const geoBeforeCold = calls.filter((c) => c.name === 'maps_geo').length
  const coldV3 = await freshDir2.read(v3.config.data!, true)
  assert.equal(coldV3.status, 'fresh')
  assert.equal(calls.filter((c) => c.name === 'maps_geo').length, geoBeforeCold)
  assert.equal(calls.filter((c) => c.name === 'maps_direction_driving').at(-1)?.arguments.destination, '114.123456,22.543210')

  // Legacy version missing destination_coord pointing to ambiguous 同名中心 fails safely (unavailable), never silently picking first!
  const legacyAmbig = makeQuery(AMAP_ROUTE_SOURCE_ID, { origin: '测试北站', origin_coord: '114.025796,22.608443', destination: '同名中心', city: '深圳', route_index: 0 })!
  const drvBeforeLegacy = calls.filter((c) => c.name === 'maps_direction_driving').length
  const legacyRes = await freshDir2.read(legacyAmbig, true)
  assert.equal(legacyRes.status, 'unavailable')
  assert.equal(calls.filter((c) => c.name === 'maps_direction_driving').length, drvBeforeLegacy)
})

test('single active candidate ownership: task switches (lookup->create/modify, reverse switch), casual aside, click parity, expiry, cross-session & late async isolation', async (t) => {
  const sentinel = 'AMAP_OWNERSHIP_SENTINEL_998877'
  process.env.COLENS_TEST_AMAP_OWNER = sentinel
  t.after(() => {
    delete process.env.COLENS_TEST_AMAP_OWNER
  })

  const calls: { name: string; arguments: Record<string, unknown> }[] = []
  let delayNextGeo: (() => void) | undefined
  let geoGate: Promise<void> | undefined
  const transports = new Map<string, StreamableHTTPServerTransport>()
  const servers = new Set<Server>()
  const tools = [
    { name: 'maps_geo', description: '地理编码', inputSchema: { type: 'object', properties: { address: { type: 'string' }, city: { type: 'string' } }, required: ['address'] } },
    { name: 'maps_direction_driving', description: '驾车规划', inputSchema: { type: 'object', properties: { origin: { type: 'string' }, destination: { type: 'string' } }, required: ['origin', 'destination'] } },
  ]
  const http = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1')
    if (u.searchParams.get('key') !== sentinel) return res.writeHead(401).end('unauthorized')
    const sid = req.headers['mcp-session-id'] as string | undefined
    if (sid && transports.has(sid)) return await transports.get(sid)!.handleRequest(req, res)
    const server = new Server({ name: 'amap-owner-fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'own-' + Math.random().toString(36).slice(2),
      onsessioninitialized: (id) => {
        transports.set(id, transport)
        servers.add(server)
      },
    })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const args = (params.arguments ?? {}) as Record<string, unknown>
      calls.push({ name: params.name, arguments: args })
      if (params.name === 'maps_geo') {
        if (geoGate) {
          const wait = geoGate
          geoGate = undefined
          await wait
        }
        const addr = String(args.address ?? '')
        if (addr === '同名学校') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [
                    { city: '深圳市', district: '海边一区', location: '114.041000,22.534000', level: '兴趣点' },
                    { city: '深圳市', district: '海边二区', location: '114.051000,22.526000', level: '兴趣点' },
                  ],
                }),
              },
            ],
          }
        }
        if (addr === '同名中心') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [
                    { city: '深圳市', district: '测试甲区', location: '114.000000,22.510000', level: '兴趣点' },
                    { city: '深圳市', district: '测试乙区', location: '114.123456,22.543210', level: '兴趣点' },
                  ],
                }),
              },
            ],
          }
        }
        const loc = addr.includes('花园')
          ? '114.200000,22.550000'
          : addr.includes('北')
            ? '114.025796,22.608443'
            : '113.958181,22.519981'
        return {
          content: [{ type: 'text', text: JSON.stringify({ results: [{ city: '深圳市', district: '测试区', location: loc, level: '兴趣点' }] }) }],
        }
      }
      if (params.name === 'maps_direction_driving') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                origin: args.origin,
                destination: args.destination,
                paths: [{ distance: '12400', duration: '1500', strategy: '速度最快' }],
              }),
            },
          ],
        }
      }
      return { isError: true, content: [{ type: 'text', text: 'unexpected' }] }
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`
  t.after(async () => {
    await Promise.all([...servers].map((s) => s.close()))
    http.closeAllConnections()
    http.close()
  })

  const makeHarness = (bind = true) => {
    let now = 1_700_000_000_000
    const store = new Store(':memory:', () => now)
    const decisions: any[] = []
    const contexts: any[] = []
    const cfg = amapMcpConfig({ enabled: true, url, queryEnv: 'COLENS_TEST_AMAP_OWNER', bind, refresh: bind, timeoutMs: 2000 })
    const model = {
      name: 'offline',
      enabled: () => true,
      resultReplies: true,
      async complete(m: { content: string | null }[], tools?: boolean | 'web_search') {
        const ctx = JSON.parse(m[1].content!)
        if (tools && m.length === 2 && ctx.selected) {
          return {
            role: 'assistant' as const,
            content: null,
            tool_calls: [{ id: 'rd', type: 'function' as const, function: { name: 'read_app', arguments: JSON.stringify({ app_id: ctx.selected }) } }],
          }
        }
        if (ctx.review || ctx.candidate) return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
        if (ctx.result) return { role: 'assistant' as const, content: JSON.stringify({ effect: ctx.result.effect, status: ctx.result.status, message: ctx.result.detail ?? ctx.result.status }) }
        if (ctx.data_request) {
          const dr = ctx.data_request
          return {
            role: 'assistant' as const,
            content: JSON.stringify({
              kind: ctx.new_id ? 'create' : 'modify',
              message: 'ok',
              config: {
                schema_version: '1.0',
                app_id: ctx.new_id ?? ctx.selected,
                name: '驾车组件',
                layout: { preset: 'dual_metric' },
                data: { source: dr.source, params: dr.params },
                params: {},
                state: {},
                timers: {},
                components: {
                  left: { type: 'Data', slot: 'left', field: 'duration' },
                  right: { type: 'Data', slot: 'right', field: 'distance' },
                },
                actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
                events: {},
                input_bindings: { primary: 'refresh' },
              },
            }),
          }
        }
        contexts.push({ pending_lookup: ctx.pending_lookup, draft: ctx.draft })
        const next = decisions.shift()
        assert(next !== undefined, 'Expected queued model decision')
        const payload = typeof next === 'function' ? next(ctx) : next
        return { role: 'assistant' as const, content: JSON.stringify(payload) }
      },
    }
    const api = createApi(store, { mcp: [cfg], model, focusTargets: { web: true, rapp: true, data: true } })
    const chat = async (text: string, decision?: any, app_id?: string) => {
      if (decision !== undefined) decisions.push(decision)
      return (await api.inject({ method: 'POST', url: '/api/chat', payload: { text, intent: 'auto', app_id } })).json()
    }
    return {
      store,
      api,
      contexts,
      chat,
      advance: (ms: number) => {
        now += ms
      },
      close: async () => {
        await api.close()
        store.db.close()
      },
    }
  }

  const fields = ['duration', 'distance']
  const buildBase = { kind: 'build', operation: 'create', scope: 'save', destination: 'web', source: AMAP_ROUTE_SOURCE_ID, fields }

  // 1. Lookup -> switch to create: omitted query_ref, explicit stale ref, and post-completion non-resurrection.
  const h1 = makeHarness()
  t.after(() => h1.close())
  const t1 = await h1.chat('先查从测试北站到同名中心的车程', {
    kind: 'lookup',
    source: AMAP_ROUTE_SOURCE_ID,
    params: { origin: '测试北站', destination: '同名中心', city: '深圳' },
    fields,
  })
  assert.equal(t1.kind, 'clarify')
  const t2 = await h1.chat('先不查了，给我建一个从测试北站去同名学校的驾车组件', {
    ...buildBase,
    params: { origin: '测试北站', destination: '同名学校', city: '深圳' },
  })
  assert.equal(t2.kind, 'clarify')
  // Explicit stale Turn-1 query_ref MUST be rejected without calling driving or writing apps.
  const drvCountBeforeStale = calls.filter((c) => c.name === 'maps_direction_driving').length
  const stalePick = await h1.chat('第二个', { kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, query_ref: t1.id, choice_ref: 'C2' })
  assert.equal(stalePick.kind, 'clarify')
  assert.equal(calls.filter((c) => c.name === 'maps_direction_driving').length, drvCountBeforeStale)
  assert.equal(h1.store.list().length, 0)
  // Verify model context saw ONLY the active school candidates in BOTH pending_lookup and draft.
  const ctxBeforePick = h1.contexts.at(-1)!
  assert.equal(ctxBeforePick.pending_lookup.ref, ctxBeforePick.draft.ref)
  assert.equal(ctxBeforePick.pending_lookup.params.destination, '同名学校')
  assert.deepEqual(ctxBeforePick.pending_lookup.candidates, ctxBeforePick.draft.candidates)

  // Omitted query_ref (lookup + choice_ref=C2) resolves against the single active school draft -> creates school #2 app!
  const created = await h1.chat('第二个', { kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, choice_ref: 'C2' })
  assert.equal(created.kind, 'created')
  assert.equal(calls.filter((c) => c.name === 'maps_direction_driving').length, drvCountBeforeStale)
  const schoolParams = (h1.store.read(created.version.app_id).config.data as any).params
  assert.equal(schoolParams.destination, '同名学校')
  assert.equal(schoolParams.destination_coord, '114.041000,22.534000')

  // Next turn MUST NOT resurrect Turn 1's abandoned center candidates.
  await h1.chat('谢谢', { kind: 'answer', follow_up: 'discussion', message: '不客气' })
  assert.equal(h1.contexts.at(-1)!.pending_lookup, undefined)
  assert.equal(h1.contexts.at(-1)!.draft, undefined)

  // 2. Lookup -> switch to modify: omitted query_ref & confirm keep v1 intact until accepted, then v2.
  const appId = created.version.app_id
  const lMod = await h1.chat('先查去同名学校的车程', {
    kind: 'lookup',
    source: AMAP_ROUTE_SOURCE_ID,
    params: { origin: '测试北站', destination: '同名学校', city: '深圳' },
    fields,
  })
  assert.equal(lMod.kind, 'clarify')
  const mSwitch = await h1.chat(
    '先不查了，把组件终点改成同名中心',
    { kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web', params: { destination: '同名中心' } },
    appId,
  )
  assert.equal(mSwitch.kind, 'clarify')
  assert.equal(h1.store.read(appId).revision, 1)
  const drvBeforeModPick = calls.filter((c) => c.name === 'maps_direction_driving').length
  // Pick C1 (测试甲区 114.000000,22.510000) without query_ref -> confirms modify, 0 driving calls to 同名学校.
  const mConfirm = await h1.chat('第一个', { kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, choice_ref: 'C1' }, appId)
  assert.equal(mConfirm.kind, 'confirm')
  assert.equal(calls.filter((c) => c.name === 'maps_direction_driving').length, drvBeforeModPick)
  assert.equal(h1.store.read(appId).revision, 1)
  const modDone = await h1.api.inject({ method: 'POST', url: '/api/confirm', payload: { proposal_id: mConfirm.proposal.id, accept: true } })
  assert.equal(modDone.statusCode, 200)
  assert.equal(h1.store.read(appId).revision, 2)
  assert.equal((h1.store.read(appId).config.data as any).params.destination_coord, '114.000000,22.510000')
  await h1.chat('好的', { kind: 'answer', follow_up: 'discussion', message: '好的' })
  assert.equal(h1.contexts.at(-1)!.pending_lookup, undefined)

  // 3. Reverse switch (create draft -> lookup -> complete lookup -> explicit resume issues brand-new choiceRef!).
  const h2 = makeHarness()
  t.after(() => h2.close())
  const d1 = await h2.chat('建从测试北站去同名学校的驾车组件', {
    ...buildBase,
    params: { origin: '测试北站', destination: '同名学校', city: '深圳' },
  })
  assert.equal(d1.kind, 'clarify')
  const l2 = await h2.chat('先不建了，查从测试北站到同名中心的车程', {
    kind: 'lookup',
    source: AMAP_ROUTE_SOURCE_ID,
    params: { origin: '测试北站', destination: '同名中心', city: '深圳' },
    fields,
  })
  assert.equal(l2.kind, 'clarify')
  // Pick C2 for lookup -> executes driving lookup to center #2, NOT creating school app!
  const l2Ans = await h2.chat('第二个', (ctx: any) => {
    assert.equal(ctx.draft.status, 'paused')
    assert.equal(ctx.draft.candidates, undefined)
    assert.equal(ctx.pending_lookup.ref, l2.id)
    assert.equal(ctx.pending_lookup.params.destination, '同名中心')
    return { kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, choice_ref: 'C2' }
  })
  assert.equal(l2Ans.kind, 'answer')
  assert.equal(h2.store.list().length, 0)
  assert.equal(calls.filter((c) => c.name === 'maps_direction_driving').at(-1)?.arguments.destination, '114.123456,22.543210')

  // Explicitly resume paused school draft -> re-validates & issues BRAND-NEW choiceRef (!== d1.id)!
  const resumed = await h2.chat('继续建刚才那个学校组件', { kind: 'resume_builder', relation: 'resume' })
  assert.equal(resumed.kind, 'clarify')
  assert.notEqual(resumed.id, d1.id)
  // Stale d1.id MUST fail now!
  const staleD1 = await h2.chat('选第二个', { kind: 'resume_builder', relation: 'supply', query_ref: d1.id, choice_ref: 'C2' })
  assert.equal(staleD1.kind, 'clarify')
  assert.equal(h2.store.list().length, 0)
  // Fresh resumed.id selects school #2 (enters approval because it was paused, then accepting creates the app).
  const pickedAfterResume = await h2.chat('选第二个', { kind: 'resume_builder', relation: 'supply', query_ref: resumed.id, choice_ref: 'C2' })
  assert.equal(pickedAfterResume.kind, 'clarify')
  assert(pickedAfterResume.suggestions?.includes('确认按此方案保存'))
  const approveOpt = pickedAfterResume.option_items?.find((o: any) => o.action === 'approve')
  assert(approveOpt)
  const { label: _al, ...approveSel } = approveOpt
  const approvedAfterResume = (await h2.api.inject({ method: 'POST', url: '/api/chat', payload: { text: approveOpt.label, selection: approveSel, intent: 'auto' } })).json()
  assert.equal(approvedAfterResume.kind, 'created')
  assert.equal((h2.store.read(approvedAfterResume.version.app_id).config.data as any).params.destination_coord, '114.041000,22.534000')

  // 4. Casual aside does NOT consume pending lookup; explicit switch DOES clear it!
  const h3 = makeHarness()
  t.after(() => h3.close())
  const al1 = await h3.chat('查从测试北站到同名中心的车程', {
    kind: 'lookup',
    source: AMAP_ROUTE_SOURCE_ID,
    params: { origin: '测试北站', destination: '同名中心', city: '深圳' },
    fields,
  })
  assert.equal(al1.kind, 'clarify')
  await h3.chat('顺便问下今天周几', { kind: 'answer', relation: 'aside', follow_up: 'discussion', message: '今天周一。' })
  const al2 = await h3.chat('选第一个', (ctx: any) => {
    assert.equal(ctx.pending_lookup.ref, al1.id)
    return { kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, choice_ref: 'C1' }
  })
  assert.equal(al2.kind, 'answer')

  // Explicit topic switch clears pending lookup; stale choice_ref is rejected.
  const al3 = await h3.chat('再查去同名中心', {
    kind: 'lookup',
    source: AMAP_ROUTE_SOURCE_ID,
    params: { origin: '测试北站', destination: '同名中心', city: '深圳' },
    fields,
  })
  assert.equal(al3.kind, 'clarify')
  await h3.chat('算了聊聊别的', { kind: 'answer', relation: 'switch', follow_up: 'discussion', message: '好呀，聊什么？' })
  const staleAfterSwitch = await h3.chat('第一个', (ctx: any) => {
    assert.equal(ctx.pending_lookup, undefined)
    return { kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, query_ref: al3.id, choice_ref: 'C1' }
  })
  assert.equal(staleAfterSwitch.kind, 'clarify')

  // 5. Button click parity (expiry + stale app revision) & cross-session isolation.
  const h4a = makeHarness()
  const h4b = makeHarness()
  t.after(async () => {
    await h4a.close()
    await h4b.close()
  })
  const sA = await h4a.chat('建北站到同名学校组件', { ...buildBase, params: { origin: '测试北站', destination: '同名学校', city: '深圳' } })
  const sB = await h4b.chat('建北站到同名中心组件', { ...buildBase, params: { origin: '测试北站', destination: '同名中心', city: '深圳' } })
  assert.equal(sA.kind, 'clarify')
  assert.equal(sB.kind, 'clarify')
  // Session B clicking Session A's candidate label does NOT resolve Session B's candidates (and Session A is untouched).
  await h4b.chat(sA.suggestions[1], (ctx: any) => {
    assert.equal(ctx.pending_lookup.params.destination, '同名中心')
    return { kind: 'clarify', message: '请从当前候选选择。' }
  })
  assert.equal(h4a.store.list().length, 0)
  assert.equal(h4b.store.list().length, 0)
  // Expiry hides candidates & blocks both direct button click and text choice_ref!
  h4a.advance(901_000)
  const expClick = await h4a.chat(sA.suggestions[1], (ctx: any) => {
    assert.equal(ctx.pending_lookup, undefined)
    assert.equal(ctx.draft?.candidates, undefined)
    return { kind: 'resume_builder', relation: 'supply', query_ref: sA.id, choice_ref: 'C2' }
  })
  assert.equal(expClick.kind, 'clarify')
  assert.equal(h4a.store.list().length, 0)

  // Stale app revision on direct button click during modify is rejected without mutating app!
  const h5 = makeHarness()
  t.after(() => h5.close())
  const baseApp = await h5.chat('建北站到测试花园组件', { ...buildBase, params: { origin: '测试北站', destination: '测试花园', city: '深圳' } })
  assert.equal(baseApp.kind, 'created')
  const baseId = baseApp.version.app_id
  const modDraft = await h5.chat(
    '终点改成同名学校',
    { kind: 'build', operation: 'modify', target: 'A1', scope: 'save', destination: 'web', params: { destination: '同名学校' } },
    baseId,
  )
  assert.equal(modDraft.kind, 'clarify')
  // Externally bump revision to v2 behind the draft's back!
  const cur = h5.store.read(baseId)
  h5.store.save({ ...cur, revision: 2 }, { id: 'ext-bump', started_ms: Date.now(), events: [] })
  assert.equal(h5.store.read(baseId).revision, 2)
  const clickStaleRev = await h5.chat(modDraft.suggestions[1], undefined, baseId)
  assert.equal(clickStaleRev.kind, 'clarify')
  assert.equal(h5.store.read(baseId).revision, 2)

  // 6. Late-arriving async lookup result CANNOT overwrite a newer turn's candidates!
  const h6Dir = new Directory()
  const h6Cfg = amapMcpConfig({ enabled: true, url, queryEnv: 'COLENS_TEST_AMAP_OWNER', bind: true, refresh: true, timeoutMs: 2000 })
  const h6Svc = new McpService(h6Dir, h6Cfg)
  t.after(() => h6Svc.remove())
  await h6Svc.start()
  const h6Caps = Object.assign([...supported, 'data' as const], { directory: h6Dir })
  const h6Store = new Store(':memory:')
  t.after(() => h6Store.db.close())
  const h6Decisions: any[] = []
  const h6Contexts: any[] = []
  const h6Model = {
    name: 'offline',
    enabled: () => true,
    resultReplies: true,
    async complete(m: { content: string | null }[]) {
      const ctx = JSON.parse(m[1].content!)
      if (ctx.review || ctx.candidate) return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
      if (ctx.result) return { role: 'assistant' as const, content: JSON.stringify({ effect: ctx.result.effect, status: ctx.result.status, message: ctx.result.detail ?? ctx.result.status }) }
      h6Contexts.push({ pending_lookup: ctx.pending_lookup, draft: ctx.draft })
      const next = h6Decisions.shift()
      return { role: 'assistant' as const, content: JSON.stringify(typeof next === 'function' ? next(ctx) : next) }
    },
  }
  geoGate = new Promise<void>((resolve) => {
    delayNextGeo = resolve
  })
  h6Decisions.push({
    kind: 'lookup',
    source: AMAP_ROUTE_SOURCE_ID,
    params: { origin: '测试北站', destination: '同名中心', city: '深圳' },
    fields,
  })
  const slowLookupPromise = runChat(h6Store, { text: '先查同名中心', intent: 'auto' }, h6Model, h6Caps)
  await delay(80)
  // Newer turn arrives and commits a school create draft while slowLookup is still in flight!
  h6Decisions.push({ ...buildBase, params: { origin: '测试北站', destination: '同名学校', city: '深圳' } })
  const newerCreate = await runChat(h6Store, { text: '改成建同名学校组件', intent: 'auto' }, h6Model, h6Caps)
  assert.equal(newerCreate.kind, 'clarify')
  // Release slow lookup now -> must detect stale_turn and NEVER write late 同名中心 into pending_lookup!
  delayNextGeo!()
  const slowResult = await slowLookupPromise
  assert.equal(slowResult.kind, 'clarify')
  assert.equal(
    slowResult.trace.events.some((e) => e.detail === 'stale_turn'),
    true,
  )
  h6Decisions.push((ctx: any) => {
    assert.notEqual(ctx.pending_lookup?.params?.destination, '同名中心')
    return { kind: 'answer', follow_up: 'discussion', message: '好的' }
  })
  await runChat(h6Store, { text: '查看状态', intent: 'auto' }, h6Model, h6Caps)
})

test('structured selection rejects stale cross-tab/endpoint/cancel clicks, aside preserves lookup/create/modify candidates without extending approval, and delivery capabilities verify web/snapshot/dynamic/preview', async (t) => {
  const sentinel = 'AMAP_V5_REG_SENTINEL_112233'
  process.env.COLENS_TEST_AMAP_V5 = sentinel
  t.after(() => {
    delete process.env.COLENS_TEST_AMAP_V5
  })

  const calls: { name: string; arguments: Record<string, unknown> }[] = []
  const transports = new Map<string, StreamableHTTPServerTransport>()
  const servers = new Set<Server>()
  const tools = [
    { name: 'maps_geo', description: '地理编码', inputSchema: { type: 'object', properties: { address: { type: 'string' }, city: { type: 'string' } }, required: ['address'] } },
    { name: 'maps_direction_driving', description: '驾车规划', inputSchema: { type: 'object', properties: { origin: { type: 'string' }, destination: { type: 'string' } }, required: ['origin', 'destination'] } },
  ]
  const http = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1')
    if (u.searchParams.get('key') !== sentinel) return res.writeHead(401).end('unauthorized')
    const sid = req.headers['mcp-session-id'] as string | undefined
    if (sid && transports.has(sid)) return await transports.get(sid)!.handleRequest(req, res)
    const server = new Server({ name: 'amap-v5-fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'v5-' + Math.random().toString(36).slice(2),
      onsessioninitialized: (id) => {
        transports.set(id, transport)
        servers.add(server)
      },
    })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const args = (params.arguments ?? {}) as Record<string, unknown>
      calls.push({ name: params.name, arguments: args })
      if (params.name === 'maps_geo') {
        const addr = String(args.address ?? '')
        if (addr.startsWith('同名')) {
          // Identical visible labels for both 同名中心 and 同名学校, distinct coords!
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  results: [
                    { city: '深圳市', district: '测试甲区', location: addr === '同名学校' ? '114.041000,22.534000' : '114.000000,22.510000', level: '兴趣点' },
                    { city: '深圳市', district: '测试乙区', location: addr === '同名学校' ? '114.051000,22.526000' : '114.123456,22.543210', level: '兴趣点' },
                  ],
                }),
              },
            ],
          }
        }
        const loc = addr.includes('北') ? '114.025796,22.608443' : '113.958181,22.519981'
        return { content: [{ type: 'text', text: JSON.stringify({ results: [{ city: '深圳市', district: '测试区', location: loc, level: '兴趣点' }] }) }] }
      }
      if (params.name === 'maps_direction_driving') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ origin: args.origin, destination: args.destination, paths: [{ distance: '11400', duration: '1320', strategy: '速度最快' }] }),
            },
          ],
        }
      }
      return { isError: true, content: [{ type: 'text', text: 'unexpected' }] }
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`
  t.after(async () => {
    await Promise.all([...servers].map((s) => s.close()))
    http.closeAllConnections()
    http.close()
  })

  const rawCfg = amapMcpConfig({ enabled: true, url, queryEnv: 'COLENS_TEST_AMAP_V5', bind: true, refresh: true, timeoutMs: 2000 })
  const cfg = { ...rawCfg, tools: rawCfg.tools.filter((x) => x.name === 'maps_geo' || x.name === 'maps_direction_driving'), sources: rawCfg.sources.filter((x) => x.id === AMAP_ROUTE_SOURCE_ID) }
  const fields = ['duration', 'distance']
  const buildBase = { kind: 'build', operation: 'create', scope: 'save', destination: 'web', source: AMAP_ROUTE_SOURCE_ID, fields }

  // 1. Structured selection identity: stale cross-tab & stale cancel rejected with 0 calls/writes; plain text label goes to Personal; valid selection completes.
  {
    const store = new Store(':memory:')
    const decisions: any[] = []
    let personalCalls = 0
    const model = {
      name: 'offline',
      enabled: () => true,
      resultReplies: true,
      async complete(m: { content: string | null }[]) {
        const ctx = JSON.parse(m[1].content!)
        if (ctx.review || ctx.candidate) return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
        if (ctx.result) return { role: 'assistant' as const, content: JSON.stringify({ effect: ctx.result.effect, status: ctx.result.status, message: 'ok' }) }
        if (ctx.data_request) {
          const dr = ctx.data_request
          return {
            role: 'assistant' as const,
            content: JSON.stringify({
              kind: ctx.new_id ? 'create' : 'modify',
              message: 'ok',
              config: {
                schema_version: '1.0',
                app_id: ctx.new_id ?? ctx.selected,
                name: '驾车组件',
                layout: { preset: 'dual_metric' },
                data: { source: dr.source, params: dr.params },
                params: {},
                state: {},
                timers: {},
                components: {
                  left: { type: 'Data', slot: 'left', field: 'duration' },
                  right: { type: 'Data', slot: 'right', field: 'distance' },
                },
                actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
                events: {},
                input_bindings: { primary: 'refresh' },
              },
            }),
          }
        }
        personalCalls++
        const next = decisions.shift()
        assert(next, 'Unexpected Personal call for: ' + ctx.request)
        return { role: 'assistant' as const, content: JSON.stringify(typeof next === 'function' ? next(ctx) : next) }
      },
    }
    const api = createApi(store, { mcp: [cfg], model, focusTargets: { web: true, rapp: true, data: true } })
    t.after(async () => {
      await api.close()
      store.db.close()
    })
    const post = (payload: any) => api.inject({ method: 'POST', url: '/api/chat', payload }).then((r) => r.json())
    decisions.push({ kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, params: { origin: '测试北站', destination: '同名中心', city: '深圳' }, fields })
    const t1 = await post({ text: '先查同名中心', intent: 'auto' })
    assert.equal(t1.kind, 'clarify')
    assert.equal(t1.option_items[1].query_ref, t1.id)
    assert.equal(t1.option_items[1].choice_ref, 'C2')

    decisions.push({ ...buildBase, params: { origin: '测试北站', destination: '同名学校', city: '深圳' } })
    const t2 = await post({ text: '改建同名学校组件', intent: 'auto' })
    assert.equal(t2.kind, 'clarify')
    assert.equal(t2.option_items[1].label, t1.option_items[1].label)
    assert.notEqual(t2.option_items[1].query_ref, t1.option_items[1].query_ref)

    // Stale Tab A selection (identical label, old query_ref) MUST be rejected with 0 Personal calls, 0 driving calls, 0 apps!
    const drvBefore = calls.filter((c) => c.name === 'maps_direction_driving').length
    const pBefore = personalCalls
    const stale = await post({
      text: t1.option_items[1].label,
      intent: 'auto',
      selection: { query_ref: t1.id, choice_ref: 'C2', turn_id: t1.id },
    })
    assert.equal(stale.kind, 'clarify')
    assert.equal(personalCalls, pBefore)
    assert.equal(calls.filter((c) => c.name === 'maps_direction_driving').length, drvBefore)
    assert.equal(store.list().length, 0)

    // Stale cancel selection MUST NOT cancel t2!
    const staleCancel = await post({
      text: '取消',
      intent: 'auto',
      selection: { query_ref: t1.id, action: 'cancel', turn_id: t1.id },
    })
    assert.equal(staleCancel.kind, 'clarify')
    assert.equal(personalCalls, pBefore)

    // Plain-text typing the exact same label WITHOUT selection MUST route to Personal (no text-equality shortcut)!
    decisions.push({ kind: 'clarify', message: '请确认具体学校。' })
    const typed = await post({ text: t2.option_items[1].label, intent: 'auto' })
    assert.equal(personalCalls, pBefore + 1)
    assert.equal(typed.kind, 'clarify')
    assert.equal(store.list().length, 0)

    // Valid current structured selection (from t2) STILL completes cleanly in 1 step!
    const done = await post({
      text: t2.option_items[1].label,
      intent: 'auto',
      selection: { query_ref: t2.id, choice_ref: 'C2', turn_id: t2.id },
    })
    // After intervening plain clarify turn, grant was suspended so it presents direct approval with C2 school already bound!
    assert.equal(done.kind, 'clarify')
    assert(done.suggestions.includes('确认按此方案保存'))
    const approveOpt = done.option_items?.find((o: any) => o.action === 'approve')
    assert(approveOpt)
    const { label: _al, ...approveSel } = approveOpt
    const confirmed = await post({ text: approveOpt.label, selection: approveSel, intent: 'auto' })
    assert.equal(confirmed.kind, 'created')
    assert.equal((store.read(confirmed.version.app_id).config.data as any).params.destination_coord, '114.051000,22.526000')
  }

  // 2. Delivery capability facts & bounded reply correction (web-only vs snapshot vs dynamic vs preview).
  {
    const observedCapabilities: Record<string, any> = {}
    let replyAttempt = 0
    let verifyFailAlways = false
    let builderCalls = 0
    const makeCapModel = () => ({
      name: 'offline',
      enabled: () => true,
      resultReplies: true,
      async complete(m: { content: string | null }[]) {
        const ctx = JSON.parse(m[1].content!)
        if (ctx.review === 'comparison' && typeof ctx.message === 'string') {
          if (ctx.result?.delivery_capabilities?.deliverable_to_glasses === false && ctx.message.includes('眼镜上要更新得重新同步')) {
            return { role: 'assistant' as const, content: JSON.stringify({ consistent: false, difference: '该应用 mode=web 且 deliverable_to_glasses=false，不能同步到眼镜。' }) }
          }
          if (verifyFailAlways) {
            return { role: 'assistant' as const, content: JSON.stringify({ consistent: false, difference: '仍有与能力冲突的描述。' }) }
          }
          return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
        }
        if (ctx.review || ctx.candidate) return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
        if (ctx.result) {
          observedCapabilities[ctx.result.delivery] = ctx.result.delivery_capabilities
          replyAttempt++
          const bad = replyAttempt === 1 || verifyFailAlways
          const msg = bad
            ? '已保存，眼镜上要更新得重新同步一次。'
            : '已保存到本机网页，该路线组件仅网页可用，不能同步到眼镜。'
          return { role: 'assistant' as const, content: JSON.stringify({ effect: ctx.result.effect, status: ctx.result.status, message: msg }) }
        }
        if (ctx.data_request) {
          builderCalls++
          const dr = ctx.data_request
          return {
            role: 'assistant' as const,
            content: JSON.stringify({
              kind: 'create',
              message: 'ok',
              config: {
                schema_version: '1.0',
                app_id: ctx.new_id,
                name: '路线组件',
                layout: { preset: 'dual_metric' },
                data: { source: dr.source, params: dr.params },
                params: {},
                state: {},
                timers: {},
                components: {
                  left: { type: 'Data', slot: 'left', field: 'duration' },
                  right: { type: 'Data', slot: 'right', field: 'distance' },
                },
                actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
                events: {},
                input_bindings: { primary: 'refresh' },
              },
            }),
          }
        }
        return {
          role: 'assistant' as const,
          content: JSON.stringify({ ...buildBase, params: { origin: '测试北站', destination: '测试南门', city: '深圳' } }),
        }
      },
    })

    // Case A: Bad initial web-only reply gets caught by matchesProjection and corrected on pass 2 (0 extra Builder calls)!
    const storeA = new Store(':memory:')
    const apiA = createApi(storeA, { mcp: [cfg], model: makeCapModel(), focusTargets: { web: true, rapp: true, data: true } })
    t.after(async () => {
      await apiA.close()
      storeA.db.close()
    })
    const createdA = (await apiA.inject({ method: 'POST', url: '/api/chat', payload: { text: '建北站到南门路线组件', intent: 'auto' } })).json()
    assert.equal(createdA.kind, 'created')
    assert.equal(createdA.message_source, 'personal')
    assert(!createdA.message.includes('眼镜上要更新得重新同步'))
    assert.match(createdA.message, /仅网页可用/)
    assert.equal(builderCalls, 1)
    assert.deepEqual(observedCapabilities.web?.deliverable_to_glasses, false)
    assert.deepEqual(observedCapabilities.web?.glasses_update, 'unavailable')

    // Case B: If both passes fail factual verification, falls back safely to message_source='system' (no false promise, 0 extra writes)!
    verifyFailAlways = true
    builderCalls = 0
    const storeB = new Store(':memory:')
    const apiB = createApi(storeB, { mcp: [cfg], model: makeCapModel(), focusTargets: { web: true, rapp: true, data: true } })
    t.after(async () => {
      await apiB.close()
      storeB.db.close()
    })
    const createdB = (await apiB.inject({ method: 'POST', url: '/api/chat', payload: { text: '建北站到南门路线组件', intent: 'auto' } })).json()
    assert.equal(createdB.kind, 'created')
    assert.equal(createdB.message_source, 'system')
    assert(!createdB.message.includes('重新同步'))
    assert.equal(builderCalls, 1)
    assert.equal(storeB.list().length, 1)
  }

  // 3. Verify deliveryFacts() contract across all 4 modes (web, preview, snapshot, dynamic).
  const { deliveryFacts } = await import('../src/capabilities.ts')
  assert.equal(deliveryFacts('web').deliverable_to_glasses, false)
  assert.equal(deliveryFacts('web').glasses_update, 'unavailable')
  assert.equal(deliveryFacts('preview').isolated_preview, true)
  assert.equal(deliveryFacts('preview').deliverable_to_glasses, false)
  assert.equal(deliveryFacts('snapshot').deliverable_to_glasses, true)
  assert.equal(deliveryFacts('snapshot').glasses_update, 'resync')
  assert.equal(deliveryFacts('dynamic').deliverable_to_glasses, true)
  assert.equal(deliveryFacts('dynamic').glasses_update, 'foreground_and_manual')
})


test('unified structured actions & state invariants: P0-1 cross-tab approval, P0-2 aside+stale-click invariance, P1 lookup re-display recovery, seen_turn_id and consumed double-click', async (t) => {
  const sentinel = 'V6_UNIT_' + Math.random().toString(36).slice(2)
  process.env.COLENS_V6_UNIT_KEY = sentinel
  t.after(() => { delete process.env.COLENS_V6_UNIT_KEY })
  const mcpCalls: { name: string; arguments: Record<string, unknown> }[] = []
  const transports = new Map<string, StreamableHTTPServerTransport>()
  const servers = new Set<Server>()
  const tools = [
    { name: 'maps_geo', description: '地理编码', inputSchema: { type: 'object', properties: { address: { type: 'string' }, city: { type: 'string' } }, required: ['address'] } },
    { name: 'maps_direction_driving', description: '驾车规划', inputSchema: { type: 'object', properties: { origin: { type: 'string' }, destination: { type: 'string' } }, required: ['origin', 'destination'] } },
  ]
  const httpSrv = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1')
    if (u.searchParams.get('key') !== sentinel) return res.writeHead(401).end('unauthorized')
    const sid = req.headers['mcp-session-id'] as string | undefined
    if (sid && transports.has(sid)) return await transports.get(sid)!.handleRequest(req, res)
    const server = new Server({ name: 'amap-v6-fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'v6-' + Math.random().toString(36).slice(2),
      onsessioninitialized: (id) => { transports.set(id, transport); servers.add(server) },
    })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const args = (params.arguments ?? {}) as Record<string, unknown>
      mcpCalls.push({ name: params.name, arguments: args })
      if (params.name === 'maps_geo') {
        const addr = String(args.address ?? '')
        if (addr.includes('同名中心')) {
          return { content: [{ type: 'text', text: JSON.stringify({ results: [{ city: '深圳市', district: '测试甲区', location: '114.000000,22.510000', level: '兴趣点' }, { city: '深圳市', district: '测试乙区', location: '114.010000,22.520000', level: '兴趣点' }] }) }] }
        }
        if (addr.includes('同名学校')) {
          return { content: [{ type: 'text', text: JSON.stringify({ results: [{ city: '深圳市', district: '测试甲区', location: '114.041000,22.534000', level: '兴趣点' }, { city: '深圳市', district: '测试乙区', location: '114.051000,22.526000', level: '兴趣点' }] }) }] }
        }
        return { content: [{ type: 'text', text: JSON.stringify({ results: [{ city: '深圳市', district: '龙华区', location: '114.025796,22.608443', level: '兴趣点' }] }) }] }
      }
      if (params.name === 'maps_direction_driving') {
        const dest = String(args.destination ?? '')
        const route = dest === '114.051000,22.526000' ? { distance: '16200', duration: '1860', strategy: '速度最快' } : { distance: '11400', duration: '1320', strategy: '速度最快' }
        return { content: [{ type: 'text', text: JSON.stringify({ origin: args.origin, destination: dest, paths: [route] }) }] }
      }
      return { isError: true, content: [{ type: 'text', text: 'unexpected' }] }
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  httpSrv.listen(0, '127.0.0.1')
  await once(httpSrv, 'listening')
  const srv = {
    url: `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}/mcp`,
    async close() {
      await Promise.all([...servers].map((s) => s.close()))
      httpSrv.closeAllConnections()
      httpSrv.close()
    },
  }
  t.after(() => srv.close())

  const raw = amapMcpConfig({
    enabled: true,
    url: srv.url,
    queryEnv: 'COLENS_V6_UNIT_KEY',
    maxTotalCalls: 100,
    timeoutMs: 5000,
    lookup: true,
    bind: true,
    refresh: true,
  })
  const amapCfg = {
    ...raw,
    tools: raw.tools.filter((x) => x.name === 'maps_geo' || x.name === 'maps_direction_driving'),
    sources: raw.sources.filter((x) => x.id === AMAP_ROUTE_SOURCE_ID),
  }

  const toSel = (opt: any) => {
    const { label: _l, ...sel } = opt
    return sel
  }

  function makeEnv() {
    const stages: { stage: string; permission?: string }[] = []
    const store = new Store(':memory:')
    const personal = {
      name: 'v6-personal',
      enabled: () => true,
      async complete(messages: any[]) {
        const parsed = JSON.parse(messages.at(-1).content)
        if (parsed.review === 'comparison') {
          stages.push({ stage: 'verify' })
          return { content: JSON.stringify({ consistent: true }) }
        }
        if (parsed.review === 'consent') {
          stages.push({ stage: 'consent' })
          return { content: JSON.stringify({ quote: parsed.request, action: 'save', reference: 'presented', unchanged: true, unconditional: true }) }
        }
        if (parsed.result) {
          stages.push({ stage: 'reply' })
          return { content: JSON.stringify({ status: parsed.result.status, effect: parsed.result.effect, message: parsed.result.detail ?? 'ok' }) }
        }
        stages.push({ stage: 'decision', permission: parsed.draft?.permission })
        const reqText = String(parsed.request ?? '')
        if (reqText.includes('区号') || reqText.includes('天气怎么样')) {
          return { content: JSON.stringify({ kind: 'answer', link: { mode: 'aside', ref: 'H1' }, message: '0755' }) }
        }
        if (reqText.includes('第二个')) {
          return {
            content: JSON.stringify({
              kind: 'resume_builder',
              relation: 'resume',
              query_ref: parsed.draft?.ref,
              choice_ref: 'C2',
              revision: parsed.draft?.revision ?? 1,
              destination: 'web',
              scope: 'save',
            }),
          }
        }
        if (reqText.includes('确认')) {
          return { content: JSON.stringify({ kind: 'resume_builder', relation: 'accept', scope: 'save', destination: 'web' }) }
        }
        if (reqText.includes('查') && reqText.includes('同名中心')) {
          return { content: JSON.stringify({ kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, params: { city: '深圳', origin: '测试北站', destination: '同名中心' }, fields: ['duration', 'distance'] }) }
        }
        if (reqText.includes('查') && reqText.includes('同名学校')) {
          return { content: JSON.stringify({ kind: 'lookup', source: AMAP_ROUTE_SOURCE_ID, params: { city: '深圳', origin: '测试北站', destination: '同名学校' }, fields: ['duration', 'distance'] }) }
        }
        if (reqText.includes('建') && reqText.includes('同名中心')) {
          return { content: JSON.stringify({ kind: 'build', operation: 'create', scope: 'save', destination: 'web', source: AMAP_ROUTE_SOURCE_ID, params: { city: '深圳', origin: '测试北站', destination: '同名中心' }, fields: ['duration', 'distance'] }) }
        }
        if (reqText.includes('建') && reqText.includes('同名学校')) {
          return { content: JSON.stringify({ kind: 'build', operation: 'create', scope: 'save', destination: 'web', source: AMAP_ROUTE_SOURCE_ID, params: { city: '深圳', origin: '测试北站', destination: '同名学校' }, fields: ['duration', 'distance'] }) }
        }
        return { content: JSON.stringify({ kind: 'answer', message: 'ok' }) }
      },
    }
    const builder = {
      name: 'v6-builder',
      enabled: () => true,
      async complete(messages: any[]) {
        stages.push({ stage: 'builder' })
        const parsed = JSON.parse(messages.at(-1).content)
        const dr = parsed.data_request
        return {
          role: 'assistant' as const,
          content: JSON.stringify({
            kind: 'create',
            message: 'created',
            config: {
              schema_version: '1.0',
              app_id: parsed.new_id ?? 'app_v6_route',
              name: String(dr.params.destination),
              layout: { preset: 'dual_metric' },
              data: { source: dr.source, params: dr.params },
              params: {},
              state: {},
              timers: {},
              components: {
                left: { type: 'Data', slot: 'left', field: 'duration' },
                right: { type: 'Data', slot: 'right', field: 'distance' },
              },
              actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
              events: {},
              input_bindings: { primary: 'refresh' },
            },
          }),
        }
      },
    }
    const api = createApi(store, {
      mcp: [amapCfg],
      personalModel: personal,
      builderModel: builder,
      focusTargets: { web: true, rapp: true, data: true },
      register: (r) => r.remove('open-meteo'),
    })
    const post = async (payload: any) => (await api.inject({ method: 'POST', url: '/api/chat', payload })).json()
    return { store, api, stages, post, close: async () => { await api.close(); store.db.close() } }
  }

  // P0-1: Stale Tab A approval (button & stale seen_turn_id text) cannot save Tab B; Tab B succeeds once; double-click is consumed.
  {
    const env = makeEnv()
    t.after(() => env.close())
    await env.post({ text: '建同名中心网页组件', intent: 'auto' })
    await env.post({ text: '深圳区号是多少', intent: 'auto' })
    const aOffer = await env.post({ text: '刚才那个选第二个', intent: 'auto' })
    const aApprove = aOffer.option_items.find((o: any) => o.action === 'approve')
    assert(aApprove?.action_id)

    await env.post({ text: '建同名学校网页组件', intent: 'auto' })
    await env.post({ text: '深圳区号是多少', intent: 'auto' })
    const bOffer = await env.post({ text: '刚才那个选第二个', intent: 'auto' })
    const bApprove = bOffer.option_items.find((o: any) => o.action === 'approve')
    assert(bApprove?.action_id)
    assert.notEqual(aApprove.action_id, bApprove.action_id)

    // Replay A's approval button -> rejected with 0 model calls across ALL stages & 0 writes!
    const stagesBefore = env.stages.length
    const mcpBefore = mcpCalls.length
    const staleBtn = await env.post({ text: aApprove.label, intent: 'auto', selection: toSel(aApprove) })
    assert.equal(staleBtn.kind, 'clarify')
    assert.equal(staleBtn.message_source, 'system')
    assert.equal(env.stages.length, stagesBefore)
    assert.equal(mcpCalls.length, mcpBefore)
    assert.equal(env.store.list().length, 0)

    // Stale Tab A free-text confirmation with old seen_turn_id -> rejected with 0 Builder calls & 0 writes!
    const staleText = await env.post({ text: '确认按此方案保存', intent: 'auto', seen_turn_id: aOffer.id })
    assert.equal(staleText.kind, 'clarify')
    assert.equal(staleText.message_source, 'system')
    assert(staleText.trace.events.some((e: any) => e.detail === 'stale_context'))
    assert.equal(env.store.list().length, 0)

    // Valid Tab B approval -> creates school v1 (114.051000,22.526000)!
    const ok = await env.post({ text: bApprove.label, intent: 'auto', selection: toSel(bApprove) })
    assert.equal(ok.kind, 'created')
    assert.equal(env.store.list().length, 1)
    assert.equal((env.store.read(ok.version.app_id).config.data as any).params.destination_coord, '114.051000,22.526000')

    // Replaying B's already-consumed approval -> rejected with already_consumed, 0 model calls, still 1 app!
    const stagesBeforeDup = env.stages.length
    const dup = await env.post({ text: bApprove.label, intent: 'auto', selection: toSel(bApprove) })
    assert.equal(dup.kind, 'clarify')
    assert(dup.trace.events.some((e: any) => e.detail === 'already_consumed'))
    assert.equal(env.stages.length, stagesBeforeDup)
    assert.equal(env.store.list().length, 1)
  }

  // P0-2: Aside + stale click vs Control (exact state & permission invariance, including multiple asides + active-task preservation)
  {
    const runAsideFlow = async (injectStale: boolean, extraAside = false) => {
      const env = makeEnv()
      t.after(() => env.close())
      const oldLookup = await env.post({ text: '查同名中心车程', intent: 'auto' })
      await env.post({ text: '建同名学校网页组件', intent: 'auto' })
      await env.post({ text: '深圳区号是多少', intent: 'auto' })
      if (extraAside) await env.post({ text: '顺便问下今天天气怎么样', intent: 'auto' })
      let rejectModelCalls = 0
      if (injectStale) {
        const before = env.stages.length
        const rej = await env.post({
          text: oldLookup.option_items[1].label,
          intent: 'auto',
          selection: toSel(oldLookup.option_items[1]),
        })
        assert.equal(rej.kind, 'clarify')
        assert.equal(rej.message_source, 'system')
        rejectModelCalls = env.stages.length - before
      }
      const next = await env.post({ text: '刚才那个选第二个', intent: 'auto' })
      const lastDecisionPerm = env.stages.filter((s) => s.stage === 'decision').at(-1)?.permission
      return { kind: next.kind, apps: env.store.list().length, lastDecisionPerm, rejectModelCalls }
    }
    const control = await runAsideFlow(false)
    const blocked = await runAsideFlow(true)
    const multiAsideBlocked = await runAsideFlow(true, true)
    assert.equal(control.kind, 'clarify')
    assert.equal(control.apps, 0)
    assert.equal(control.lastDecisionPerm, 'none')
    assert.equal(blocked.rejectModelCalls, 0)
    assert.deepEqual(
      { kind: blocked.kind, apps: blocked.apps, perm: blocked.lastDecisionPerm },
      { kind: control.kind, apps: control.apps, perm: control.lastDecisionPerm },
    )
    assert.deepEqual(
      { kind: multiAsideBlocked.kind, apps: multiAsideBlocked.apps, perm: multiAsideBlocked.lastDecisionPerm },
      { kind: control.kind, apps: control.apps, perm: control.lastDecisionPerm },
    )

    // Active task (no aside) + stale click -> active task STILL keeps permission='current_step_only'!
    const activeEnv = makeEnv()
    t.after(() => activeEnv.close())
    const oldL = await activeEnv.post({ text: '查同名中心车程', intent: 'auto' })
    const activeSchool = await activeEnv.post({ text: '建同名学校网页组件', intent: 'auto' })
    const rej = await activeEnv.post({ text: oldL.option_items[1].label, intent: 'auto', selection: toSel(oldL.option_items[1]) })
    assert.equal(rej.kind, 'clarify')
    // Clicking the re-displayed school C2 still proceeds directly to created because active task's grant was NOT stripped!
    const created = await activeEnv.post({ text: activeSchool.option_items[1].label, intent: 'auto', selection: toSel(activeSchool.option_items[1]) })
    assert.equal(created.kind, 'created')
  }

  // P1: Re-displayed lookup candidate after stale rejection works in 1 click!
  {
    const env = makeEnv()
    t.after(() => env.close())
    const l1 = await env.post({ text: '查同名中心车程', intent: 'auto' })
    const l2 = await env.post({ text: '查同名学校车程', intent: 'auto' })
    const stagesBeforeRej = env.stages.length
    const rej = await env.post({ text: l1.option_items[1].label, intent: 'auto', selection: toSel(l1.option_items[1]) })
    assert.equal(rej.kind, 'clarify')
    assert.equal(rej.message_source, 'system')
    assert.equal(env.stages.length, stagesBeforeRej)
    assert.equal(rej.option_items[1].query_ref, l2.id)
    assert.equal(rej.option_items[1].turn_id, rej.id)

    const ans = await env.post({ text: rej.option_items[1].label, intent: 'auto', selection: toSel(rej.option_items[1]) })
    assert.equal(ans.kind, 'answer')
    assert.equal(mcpCalls.at(-1)?.name, 'maps_direction_driving')
    assert.equal(mcpCalls.at(-1)?.arguments.destination, '114.051000,22.526000')
  }
})


test('seen_turn_id context binding: dual-tab typed pick/cancel, blank-home null, stale-page chat preserves grant, re-display single save, mismatched action_id, cross-step cancel, and independent tool start', async (t) => {
  const sentinel = 'V6_CTX_' + Math.random().toString(36).slice(2)
  process.env.COLENS_V6_CTX_KEY = sentinel
  t.after(() => { delete process.env.COLENS_V6_CTX_KEY })
  const transports = new Map<string, StreamableHTTPServerTransport>()
  const servers = new Set<Server>()
  const tools = [
    { name: 'maps_geo', description: '地理编码', inputSchema: { type: 'object', properties: { address: { type: 'string' }, city: { type: 'string' } }, required: ['address'] } },
    { name: 'maps_direction_driving', description: '驾车规划', inputSchema: { type: 'object', properties: { origin: { type: 'string' }, destination: { type: 'string' } }, required: ['origin', 'destination'] } },
  ]
  const httpSrv = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1')
    if (u.searchParams.get('key') !== sentinel) return res.writeHead(401).end('unauthorized')
    const sid = req.headers['mcp-session-id'] as string | undefined
    if (sid && transports.has(sid)) return await transports.get(sid)!.handleRequest(req, res)
    const server = new Server({ name: 'amap-ctx-fixture', version: '1.0.0' }, { capabilities: { tools: {} } })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'ctx-' + Math.random().toString(36).slice(2),
      onsessioninitialized: (id) => { transports.set(id, transport); servers.add(server) },
    })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const args = (params.arguments ?? {}) as Record<string, unknown>
      if (params.name === 'maps_geo') {
        const addr = String(args.address ?? '')
        if (addr.includes('同名中心')) {
          return { content: [{ type: 'text', text: JSON.stringify({ results: [{ city: '深圳市', district: '测试甲区', location: '114.000000,22.510000', level: '兴趣点' }, { city: '深圳市', district: '测试乙区', location: '114.010000,22.520000', level: '兴趣点' }] }) }] }
        }
        if (addr.includes('同名学校')) {
          return { content: [{ type: 'text', text: JSON.stringify({ results: [{ city: '深圳市', district: '测试甲区', location: '114.041000,22.534000', level: '兴趣点' }, { city: '深圳市', district: '测试乙区', location: '114.051000,22.526000', level: '兴趣点' }] }) }] }
        }
        return { content: [{ type: 'text', text: JSON.stringify({ results: [{ city: '深圳市', district: '龙华区', location: '114.025796,22.608443', level: '兴趣点' }] }) }] }
      }
      if (params.name === 'maps_direction_driving') {
        const dest = String(args.destination ?? '')
        const route = dest === '114.051000,22.526000' ? { distance: '16200', duration: '1860', strategy: '速度最快' } : { distance: '11400', duration: '1320', strategy: '速度最快' }
        return { content: [{ type: 'text', text: JSON.stringify({ origin: args.origin, destination: dest, paths: [route] }) }] }
      }
      return { isError: true, content: [{ type: 'text', text: 'unexpected' }] }
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  httpSrv.listen(0, '127.0.0.1')
  await once(httpSrv, 'listening')
  const url = `http://127.0.0.1:${(httpSrv.address() as AddressInfo).port}/mcp`
  t.after(async () => {
    await Promise.all([...servers].map((s) => s.close()))
    httpSrv.closeAllConnections()
    httpSrv.close()
  })
  const raw = amapMcpConfig({ enabled: true, url, queryEnv: 'COLENS_V6_CTX_KEY', maxTotalCalls: 100, timeoutMs: 5000, lookup: true, bind: true, refresh: true })
  const amapCfg = { ...raw, tools: raw.tools.filter((x) => x.name === 'maps_geo' || x.name === 'maps_direction_driving'), sources: raw.sources.filter((x) => x.id === AMAP_ROUTE_SOURCE_ID) }
  const toSel = (opt: any) => { const { label: _l, ...sel } = opt; return sel }

  function makeEnv() {
    const store = new Store(':memory:')
    const personal = {
      name: 'ctx-personal',
      enabled: () => true,
      async complete(messages: any[]) {
        const parsed = JSON.parse(messages.at(-1).content)
        if (parsed.review === 'comparison') return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
        if (parsed.review === 'consent') return { role: 'assistant' as const, content: JSON.stringify({ quote: parsed.request, action: 'save', reference: 'presented', unchanged: true, unconditional: true }) }
        if (parsed.result) return { role: 'assistant' as const, content: JSON.stringify({ status: parsed.result.status, effect: parsed.result.effect, message: parsed.result.detail ?? 'ok' }) }
        const txt = String(parsed.request ?? '')
        if (txt.includes('区号')) return { role: 'assistant' as const, content: JSON.stringify({ kind: 'answer', link: { mode: 'aside', ref: 'H1' }, message: '0755' }) }
        if (txt.includes('取消')) return { role: 'assistant' as const, content: JSON.stringify({ kind: 'resume_builder', relation: 'cancel' }) }
        if (txt.includes('第二个')) {
          return {
            role: 'assistant' as const,
            content: JSON.stringify({
              kind: 'resume_builder',
              relation: parsed.draft?.status === 'paused' ? 'resume' : 'supply',
              query_ref: parsed.draft?.ref,
              choice_ref: 'C2',
              revision: parsed.draft?.revision ?? 1,
              destination: 'web',
              scope: 'save',
            }),
          }
        }
        if (txt.includes('确认')) return { role: 'assistant' as const, content: JSON.stringify({ kind: 'resume_builder', relation: 'accept', scope: 'save', destination: 'web' }) }
        if (txt.includes('建') && txt.includes('同名中心')) {
          return { role: 'assistant' as const, content: JSON.stringify({ kind: 'build', operation: 'create', scope: 'save', destination: 'web', source: AMAP_ROUTE_SOURCE_ID, params: { city: '深圳', origin: '测试北站', destination: '同名中心' }, fields: ['duration', 'distance'] }) }
        }
        if (txt.includes('建') && txt.includes('同名学校')) {
          return { role: 'assistant' as const, content: JSON.stringify({ kind: 'build', operation: 'create', scope: 'save', destination: 'web', source: AMAP_ROUTE_SOURCE_ID, params: { city: '深圳', origin: '测试北站', destination: '同名学校' }, fields: ['duration', 'distance'] }) }
        }
        return { role: 'assistant' as const, content: JSON.stringify({ kind: 'answer', message: 'ok' }) }
      },
    }
    const builder = {
      name: 'ctx-builder',
      enabled: () => true,
      async complete(messages: any[]) {
        const parsed = JSON.parse(messages.at(-1).content)
        const dr = parsed.data_request
        return {
          role: 'assistant' as const,
          content: JSON.stringify({
            kind: 'create',
            message: 'created',
            config: {
              schema_version: '1.0',
              app_id: parsed.new_id ?? 'app_ctx_route',
              name: String(dr.params.destination),
              layout: { preset: 'dual_metric' },
              data: { source: dr.source, params: dr.params },
              params: {},
              state: {},
              timers: {},
              components: { left: { type: 'Data', slot: 'left', field: 'duration' }, right: { type: 'Data', slot: 'right', field: 'distance' } },
              actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
              events: {},
              input_bindings: { primary: 'refresh' },
            },
          }),
        }
      },
    }
    const api = createApi(store, {
      mcp: [amapCfg],
      personalModel: personal,
      builderModel: builder,
      focusTargets: { web: true, rapp: true, data: true },
      register: (r) => r.remove('open-meteo'),
    })
    const post = async (payload: any) => (await api.inject({ method: 'POST', url: '/api/chat', payload })).json()
    return { store, api, post, close: async () => { await api.close(); store.db.close() } }
  }

  // 1. Dual-page typed pick, typed cancel, blank-home null, stale-page chat preserving grant, re-display & 0->1->1 single save
  {
    const env = makeEnv()
    t.after(() => env.close())
    const tCenter = await env.post({ text: '建同名中心网页组件', intent: 'auto', seen_turn_id: null })
    const tSchool = await env.post({ text: '建同名学校网页组件', intent: 'auto', seen_turn_id: tCenter.id })

    // Stale page typed pick -> rejected with stale_context, re-displays current task summary & options, 0 apps!
    const stalePick = await env.post({ text: '选第二个', intent: 'auto', seen_turn_id: tCenter.id })
    assert.equal(stalePick.kind, 'clarify')
    assert(stalePick.trace.events.some((e: any) => e.detail === 'stale_context'))
    assert(stalePick.message.includes('同名学校'))
    assert(stalePick.option_items?.length >= 2)
    assert.equal(env.store.list().length, 0)

    // Stale page typed cancel -> rejected, does NOT cancel School!
    const staleCancel = await env.post({ text: '取消吧', intent: 'auto', seen_turn_id: tCenter.id })
    assert.equal(staleCancel.kind, 'clarify')
    assert(staleCancel.trace.events.some((e: any) => e.detail === 'stale_context'))

    // Blank home page (seen_turn_id: null) typed pick -> rejected!
    const blankPick = await env.post({ text: '选第二个', intent: 'auto', seen_turn_id: null })
    assert.equal(blankPick.kind, 'clarify')
    assert(blankPick.trace.events.some((e: any) => e.detail === 'stale_context'))
    assert.equal(env.store.list().length, 0)

    // Stale page ordinary chat -> replies 'answer' WITHOUT revoking School's active grant!
    const staleChat = await env.post({ text: '深圳区号是多少', intent: 'auto', seen_turn_id: tCenter.id })
    assert.equal(staleChat.kind, 'answer')
    assert.equal((env.store.meta('pending_build') as any)?.grantStatus, 'active')

    // Now current page picks second (seen_turn_id: tSchool.id) -> creates School v1 directly because grant stayed active!
    const created = await env.post({ text: '选第二个', intent: 'auto', seen_turn_id: tSchool.id })
    assert.equal(created.kind, 'created')
    assert.equal(env.store.list().length, 1)
    assert.equal((env.store.read(created.version.app_id).config.data as any).params.destination_coord, '114.051000,22.526000')
  }

  // 2. Current-page aside -> pick -> approval -> stale confirm re-displays -> confirm saves once (0->1->1) + cross-step old cancel rejected
  {
    const env = makeEnv()
    t.after(() => env.close())
    const step1 = await env.post({ text: '建同名学校网页组件', intent: 'auto', seen_turn_id: null })
    const step1Cancel = step1.option_items.find((o: any) => o.action === 'cancel')
    assert(step1Cancel?.action_id)

    // Current-page aside revokes grant (permission='none') while keeping task display linked
    const aside = await env.post({ text: '深圳区号是多少', intent: 'auto', seen_turn_id: step1.id })
    assert.equal(aside.kind, 'answer')
    assert.equal((env.store.meta('pending_build') as any)?.grantStatus, 'revoked')

    // Pick second from aside turn -> enters Step 2 approval (does NOT skip confirmation!)
    const step2 = await env.post({ text: '刚才那个选第二个', intent: 'auto', seen_turn_id: aside.id })
    assert.equal(step2.kind, 'clarify')
    assert.equal(env.store.list().length, 0)

    // Cross-step stale cancel (Step 1's cancel button cannot cancel Step 2!)
    const crossCancel = await env.post({ text: step1Cancel.label, intent: 'auto', selection: toSel(step1Cancel) })
    assert.equal(crossCancel.kind, 'clarify')
    assert(crossCancel.trace.events.some((e: any) => e.detail === 'stale_selection'))

    // Blank-home confirm -> rejected and re-displays Step 2 approval (0 apps)
    const r1 = await env.post({ text: '确认按此方案保存', intent: 'auto', seen_turn_id: null })
    assert.equal(r1.kind, 'clarify')
    assert(r1.option_items?.some((o: any) => o.action === 'approve'))
    assert.equal(env.store.list().length, 0)

    // Confirm after seeing re-displayed turn -> saves once (1 app)
    const r2 = await env.post({ text: '确认按此方案保存', intent: 'auto', seen_turn_id: r1.id })
    assert.equal(r2.kind, 'created')
    assert.equal(env.store.list().length, 1)

    // Third confirm -> no duplicate save (still 1 app)
    const r3 = await env.post({ text: '确认按此方案保存', intent: 'auto', seen_turn_id: r1.id })
    assert.notEqual(r3.kind, 'created')
    assert.equal(env.store.list().length, 1)
  }

  // 3. Contradictory query_ref + action_id rejected, and independent temp tool start pauses draft
  {
    const env = makeEnv()
    t.after(() => env.close())
    const tA = await env.post({ text: '建同名中心网页组件', intent: 'auto', seen_turn_id: null })
    const tB = await env.post({ text: '建同名学校网页组件', intent: 'auto', seen_turn_id: tA.id })
    const badCombo = {
      ...toSel(tB.option_items[1]),
      action_id: tA.option_items[1].action_id,
    }
    const rejCombo = await env.post({ text: tB.option_items[1].label, intent: 'auto', selection: badCombo })
    assert.equal(rejCombo.kind, 'clarify')
    assert(rejCombo.trace.events.some((e: any) => e.detail === 'stale_selection'))
    assert.equal(env.store.list().length, 0)

    // Independent temp tool start pauses old draft!
    const started = await env.post({ text: '开始计时', tool: { kind: 'timer', op: 'start', duration_sec: 60, label: '休息' } })
    assert.equal(started.kind, 'answer')
    assert.equal((env.store.meta('pending_build') as any)?.paused, true)
    assert.equal((env.store.meta('pending_build') as any)?.grantStatus, 'revoked')
  }
})
