import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { makeQuery } from '@lensforge/core'
import { McpService } from '../src/mcp.ts'
import { Directory } from '../src/directory.ts'
import { serve, params } from './mcp-fixture.ts'
import { Store } from '../src/store.ts'
import { createApi } from '../src/http.ts'

async function until(fn) {
  for (let i = 0; i < 150 && !fn(); i++) await delay(20)
  assert(fn())
}
async function setup(t, id = 'lab', d = new Directory(), cfg = {}) {
  const f = await serve(id)
  const service = new McpService(d, { ...f.config, ...cfg })
  t.after(async () => {
    await service.remove()
    await f.close()
  })
  await service.start()
  const ids = Object.fromEntries(service.status.tools.map((r) => [r.name, r.id]))
  assert.equal(service.status.state, 'ready', JSON.stringify(service.status))
  assert(ids.notice && ids.observe, JSON.stringify(service.status))
  return { f, d, service, text: ids.notice, source: ids.observe }
}
test('streamable HTTP negotiates, pages and enforces discovery, input and mapping boundaries', async (t) => {
  const { d, f, text, source, service } = await setup(t)
  assert(service.status.protocol)
  assert.deepEqual(f.events, ['initialize', 'list', 'list.next'])
  assert.deepEqual(
    service.status.tools.filter((x) => !x.id).map((x) => x.reason),
    ['not_granted', 'unsupported_execution', 'unsupported_constraint'],
  )
  assert.equal(d.lookups()[text].bind, false)
  assert.equal(makeQuery(text, { topic: 'hi' }), undefined)
  assert.equal((await d.lookup('unknown', {})).status, 'permission_denied')
  assert.equal((await d.lookup(text, { topic: 'hi', extra: true })).status, 'invalid_parameters')
  assert.equal((await d.lookup(source, { ...params, band: 'c' })).status, 'invalid_parameters')
  assert.equal((await d.lookup(source, params, ['score'], 'compact')).status, 'invalid_parameters')
  assert.equal(f.calls.length, 0)
  const r = await d.lookup(source, params, ['score'])
  assert.equal(r.values.score.value, 61)
  assert.deepEqual(f.calls[0].arguments, { ...params, mode: 'detail', seconds: 15 })
  assert.throws(() => new McpService(d, f.config), /duplicate_service/)
  await service.disable()
  assert(f.events.includes('delete'))
  assert.equal((await d.lookup(source, params)).status, 'permission_denied')
  await service.enable()
  assert.equal((await d.lookup(source, params)).values.score.value, 62)
  await service.remove()
  assert.deepEqual(d.lookups(), {})
  await assert.rejects(service.enable(), /removed/)
})
test('service namespaces, timeout, invocation error and malformed output', async (t) => {
  const { d, f, text, source } = await setup(t, 'one')
  const b = await setup(t, 'two', d)
  assert.notEqual(text, b.text)
  assert.notEqual(source, b.source)
  for (const [key, prefix] of [
    [text, 'one'],
    [b.text, 'two'],
  ])
    assert((await d.lookup(key, { topic: 'hi' })).output.startsWith(prefix))
  f.behavior = 'error'
  assert.equal((await d.lookup(text, { topic: 'hi' })).status, 'unavailable')
  f.behavior = 'invalid'
  assert.equal((await d.lookup(source, params)).status, 'unavailable')
  assert.equal((await d.lookup(b.source, params)).status, 'fresh')
})
for (const reason of ['slow', 'disconnect', 'oversize'])
  test('request fails without replay and new session recovers: ' + reason, async (t) => {
    const { d, f, service, text } = await setup(t, 'retry', new Directory(), { timeoutMs: 400 })
    f.behavior = reason
    assert.equal((await d.lookup(text, { topic: 'hi' })).status, 'unavailable')
    f.behavior = 'ok'
    await until(
      () => f.events.filter((x) => x === 'initialize').length === 2 && service.status.state === 'ready',
    )
    assert.equal(f.calls.length, 1)
    assert.equal((await d.lookup(text, { topic: 'back' })).status, 'fresh')
  })
test('list change retires incompatible mappings, compatible reappearance restores reads', async (t) => {
  const { d, f, source, service } = await setup(t, 'change')
  f.sensor.inputSchema.properties.seconds.maximum = 45
  await f.changed()
  await until(() => service.status.tools.some((x) => x.reason === 'contract_changed'))
  assert.equal((await d.lookup(source, params)).status, 'permission_denied')
  f.sensor.inputSchema.properties.seconds.maximum = 60
  await f.changed()
  await until(() => !!d.access(source))
  assert.equal((await d.lookup(source, params)).status, 'fresh')
})
test('replacing grants cancels in-flight work, binding and lookup remain independent', async (t) => {
  const { f, d, source, service, text } = await setup(t, 'replace')
  f.behavior = 'slow'
  const a = d.lookup(text, { topic: 'go' }),
    b = d.read(makeQuery(source, params))
  await until(() => f.calls.length === 2)
  const next = structuredClone(f.config)
  next.tools = next.tools.filter((g) => g.name === 'observe')
  next.tools[0].refresh = false
  const blocked = assert.rejects(b, /binding_changed/)
  await service.enable(next)
  await blocked
  assert.equal((await a).status, 'unavailable')
  assert.equal(d.lookups()[source].bind, false)
  await assert.rejects(d.read(makeQuery(source, params)), /permission_denied/)
  f.behavior = 'ok'
  assert.equal((await d.lookup(source, params)).status, 'fresh')
})
test('normal API routes alone receive MCP grants; text stays data even when phrased as commands', async (t) => {
  const f = await serve('main'),
    store = new Store(':memory:')
  const contexts = []
  const model = {
    name: 'offline',
    enabled: () => true,
    resultReplies: true,
    async complete(m) {
      const ctx = JSON.parse(m[1].content)
      contexts.push(ctx)
      const payload = ctx.review
        ? { consistent: ctx.message === '公告已读' }
        : ctx.result
          ? { effect: ctx.result.effect, status: ctx.result.status, message: '公告已读' }
          : {
              kind: 'lookup',
              source: Object.keys(ctx.environment.lookups).find((k) => !ctx.environment.lookups[k].bind),
              params: { topic: '现场' },
            }
      return { role: 'assistant', content: JSON.stringify(payload) }
    },
  }
  const api = createApi(store, {
    mcp: [f.config],
    model,
    focusTargets: { web: true, rapp: true, data: true },
  })
  t.after(async () => {
    await api.close()
    await f.close()
    store.db.close()
  })
  const res = await api.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { text: '查一下现场公告', intent: 'auto' },
  })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().message, '公告已读')
  assert(contexts[1].result.lookup.output.includes('创建应用'))
  assert.equal(store.list().length, 0)
  assert.equal(f.calls.length, 1)
  for (const [path, size] of [
    ['/api/health', 1],
    ['/api/sim/health', 0],
  ]) {
    const h = await api.inject({ url: path })
    assert.equal(h.statusCode, 200)
    assert.equal(Object.keys(h.json().data_contracts ?? {}).length, size)
  }
})

test('no implicit start, no binding from text, no arbitrary address, no calls above quota', async (t) => {
  const d = new Directory(),
    f = await serve('limited')
  const config = { ...f.config, enabled: false, callsPerMinute: 1 }
  const service = new McpService(d, config)
  t.after(async () => {
    await service.remove()
    await f.close()
  })
  await service.start()
  assert.deepEqual(f.events, [])
  assert.deepEqual(d.lookups(), {})
  for (const url of [
    'http://example.org/mcp',
    'https://example.org/mcp?param=1',
    'https://user@example.org/mcp',
  ])
    assert.throws(() => new McpService(d, { ...config, id: 'bad', url }))
  await service.enable()
  const text = service.status.tools.find((x) => x.name === 'notice').id
  assert.equal((await d.lookup(text, { topic: 'one' })).status, 'fresh')
  assert.equal((await d.lookup(text, { topic: 'two' })).status, 'unavailable')
  assert.equal(service.status.lastError, 'rate_limit')
  assert.equal(f.calls.length, 1)
  const next = structuredClone(f.config)
  next.tools[0].bind = next.tools[0].refresh = true
  next.tools[0].mapping = next.tools.at(-1).mapping
  await service.enable(next)
  assert.equal(service.status.tools.find((x) => x.name === 'notice').reason, 'output_required')
  assert(!d.access(text))
})
test('MCP optional fields disappear and return without borrowing stale values; mode selects input and output', async (t) => {
  const { f, d, source } = await setup(t, 'refresh')
  const q = makeQuery(source, params)
  assert.equal((await d.read(q)).snapshot.values.signal.value, '稳定')
  await delay(60)
  f.behavior = 'missing'
  const changed = await d.read(q, true)
  assert.equal(changed.snapshot.values.score.value, 62)
  assert.equal(changed.snapshot.values.signal, undefined)
  assert.equal((await d.lookup(source, params, ['signal'])).status, 'unavailable')
  f.behavior = 'ok'
  const compact = await d.read(makeQuery(source, params, 'compact'))
  assert.deepEqual(Object.keys(compact.snapshot.values), ['signal'])
  assert.equal(f.calls.at(-1).arguments.mode, 'compact')
  await delay(60)
  assert.equal((await d.read(q, true)).snapshot.values.score.value, 64)
  assert.equal((await d.lookup(source, params, ['signal'])).status, 'fresh')
})

test('structured query-only tool validates output without a binding and a disabled service exposes nothing', async (t) => {
  const f = await serve('structured'),
    d = new Directory()
  const g = f.config.tools.at(-1)
  delete g.mapping
  g.bind = g.refresh = false
  const client = new McpService(d, f.config)
  t.after(async () => {
    await client.remove()
    await f.close()
  })
  await client.start()
  const id = client.status.tools.find((r) => r.name === 'observe').id
  assert.equal(d.lookups()[id].output.type, 'object')
  assert.equal(d.access(id), undefined)
  assert.equal((await d.lookup(id, { ...params, mode: 'detail' })).output.reading, 61)
  f.behavior = 'invalid'
  assert.equal((await d.lookup(id, { ...params, mode: 'detail' })).status, 'unavailable')
  assert.equal(client.status.lastError, 'invalid_output')
  await client.disable()
  assert.equal((await d.lookup(id, params)).status, 'permission_denied')
})
test('the shipped example validates and does not start a connection', async () => {
  const { readFileSync } = await import('node:fs')
  const example = JSON.parse(readFileSync(new URL('../mcp.example.json', import.meta.url), 'utf8'))
  for (const config of example) {
    const client = new McpService(new Directory(), config)
    assert.equal(config.enabled, false)
    await client.start()
    assert.equal(client.status.state, 'disabled')
    await client.remove()
  }
})

test('single-query and bindable tools preserve validated field descriptions, nested descriptions, enum meanings and defaults in Personal context', async (t) => {
  const f = await serve('transit')
  f.text.description = '公交换乘估算'
  f.text.inputSchema = {
    type: 'object',
    properties: {
      p1: { type: 'string', description: '起点站编码，按用户给定线路查询' },
      p2: { type: 'string', description: '终点站编码' },
      kind: {
        type: 'string',
        enum: ['a', 'b'],
        description: 'a 表示步行少，b 表示换乘少',
        default: 'b',
      },
      filter: {
        type: 'object',
        description: '附加筛选条件',
        properties: {
          max_walk: { type: 'integer', minimum: 100, maximum: 2000, description: '最大步行米数' },
        },
        required: ['max_walk'],
        additionalProperties: false,
      },
    },
    required: ['p1', 'p2'],
    additionalProperties: false,
  }
  f.sensor.inputSchema.properties.band.description = 'a 为室内，b 为室外'
  f.sensor.inputSchema.properties.spot.description = '测点位置'
  f.sensor.inputSchema.properties.spot.properties.level.description = '楼层编号'
  const store = new Store(':memory:')
  const contexts: Record<string, unknown>[] = []
  const model = {
    name: 'offline',
    enabled: () => true,
    resultReplies: true,
    async complete(m: { content: string | null }[]) {
      const ctx = JSON.parse(m[1].content!)
      contexts.push(ctx)
      const lookups = ctx.environment?.lookups ?? {}
      const source = Object.keys(lookups).find((k) => lookups[k].description === '公交换乘估算')
      const payload = ctx.review
        ? { consistent: true }
        : ctx.result
          ? { effect: ctx.result.effect, status: ctx.result.status, message: '读取测试完成' }
          : { kind: 'lookup', source, params: { p1: 'AB', p2: 'CD' } }
      return { role: 'assistant' as const, content: JSON.stringify(payload) }
    },
  }
  const api = createApi(store, {
    model,
    focusTargets: { web: true, rapp: true, data: true },
    mcp: [f.config],
  })
  t.after(async () => {
    await api.close()
    store.db.close()
    await f.close()
  })
  const res = await api.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { text: '查一下从AB到CD怎么走', intent: 'auto' },
  })
  assert.equal(res.statusCode, 200)
  const firstCtx = contexts[0] as { environment: { lookups: Record<string, any>; sources: Record<string, any> } }
  const textTool = Object.values(firstCtx.environment.lookups).find((x) => x.description === '公交换乘估算')
  assert(textTool)
  assert.equal(textTool.input.properties.p1.description, '起点站编码，按用户给定线路查询')
  assert.equal(textTool.input.properties.p2.description, '终点站编码')
  assert.equal(textTool.input.properties.kind.description, 'a 表示步行少，b 表示换乘少')
  assert.equal(textTool.input.properties.kind.default, 'b')
  assert.deepEqual(textTool.input.properties.kind.enum, ['a', 'b'])
  assert.equal(textTool.input.properties.filter.description, '附加筛选条件')
  assert.equal(textTool.input.properties.filter.properties.max_walk.description, '最大步行米数')
  const boundSource = Object.values(firstCtx.environment.sources).find((x) => x.name === '声学探头 · observe')
  assert(boundSource)
  assert.equal(boundSource.params.band.description, 'a 为室内，b 为室外')
  assert.equal(boundSource.params.spot.description, '测点位置')
  assert.equal(boundSource.params.spot.properties.level.description, '楼层编号')
  assert.equal(f.calls[0].arguments.kind, 'b')
})

test('required reordering stays stable across list updates and restarts, preserves legacy saved IDs, blocks real tightening and isolates services', async (t) => {
  const { createHash } = await import('node:crypto')
  const { canonical } = await import('@lensforge/core')
  const { describe } = await import('../src/mcpSchema.ts')
  const f = await serve('stable')
  const d = new Directory()
  const service = new McpService(d, f.config)
  t.after(async () => {
    await service.remove()
    await f.close()
  })
  await service.start()
  const sid = service.status.tools.find((x) => x.name === 'observe')!.id!
  assert.equal((await d.lookup(sid, params, ['score'])).status, 'fresh')

  // Reverse both top-level and nested required arrays: binding must stay active and fresh.
  const reload = async () => {
    const n = f.events.filter((x) => x === 'list.next').length
    await f.changed()
    await until(() => f.events.filter((x) => x === 'list.next').length > n && service.status.state === 'ready')
  }
  f.sensor.inputSchema.required.reverse()
  f.sensor.inputSchema.properties.spot.required.reverse()
  f.sensor.outputSchema.required.reverse()
  await reload()
  assert.equal(service.status.tools.find((x) => x.name === 'observe')?.id, sid)
  assert.equal((await d.lookup(sid, params, ['score'])).status, 'fresh')

  // Real constraint tightening must still be blocked with contract_changed.
  f.sensor.inputSchema.properties.seconds.maximum = 40
  await reload()
  assert.equal(service.status.tools.find((x) => x.name === 'observe')?.reason, 'contract_changed')
  assert.equal((await d.lookup(sid, params, ['score'])).status, 'permission_denied')

  // Restore exact constraint -> binding recovers.
  f.sensor.inputSchema.properties.seconds.maximum = 60
  await reload()
  assert.equal(service.status.tools.find((x) => x.name === 'observe')?.id, sid)
  assert.equal((await d.lookup(sid, params, ['score'])).status, 'fresh')

  // Simulate Phase 2 legacy saved ID (computed from unsorted required arrays before normalization).
  const { serviceConfig } = await import('../src/mcpSchema.ts')
  f.sensor.inputSchema.required = ['spot', 'band', 'mode']
  f.sensor.inputSchema.properties.spot.required = ['level', 'zone']
  f.sensor.outputSchema.required = ['reading', 'at']
  const parsedCfg = serviceConfig.parse(f.config)
  const obsGrant = parsedCfg.tools.find((g) => g.name === 'observe')!
  const legacyDesc = describe(f.sensor as any, obsGrant, parsedCfg.name + ' · observe')
  const legacySig = canonical(['observe', f.sensor.inputSchema, f.sensor.outputSchema, obsGrant.mapping, legacyDesc.spec])
  const legacyId = 'mcp_stable_' + createHash('sha256').update(legacySig).digest('hex').slice(0, 24)
  assert.notEqual(legacyId, sid)

  // Fresh process with reordered required arrays must still read the legacy saved ID.
  f.sensor.inputSchema.required = ['mode', 'band', 'spot']
  const d2 = new Directory()
  const s2 = new McpService(d2, f.config, { knownSources: () => [legacyId] })
  t.after(async () => {
    await s2.remove()
  })
  await s2.start()
  assert.equal((await d2.read(makeQuery(legacyId, params)!)).status, 'fresh')
  // Meaningful field display order changes must produce a different contract ID (no blind array sorting).
  const reorderedFieldsCfg = structuredClone(f.config)
  reorderedFieldsCfg.tools.find((g) => g.name === 'observe')!.mapping!.modes!.detail.fields = ['signal', 'score']
  const dOrder = new Directory()
  const sOrder = new McpService(dOrder, reorderedFieldsCfg, { knownSources: () => [legacyId] })
  t.after(async () => {
    await sOrder.remove()
  })
  await sOrder.start()
  assert.notEqual(sOrder.status.tools.find((x) => x.name === 'observe')?.id, sid)
  assert.equal(dOrder.access(legacyId), undefined)

  // Cross-service isolation: another service ID cannot claim mcp_stable_...
  const dOther = new Directory()
  const otherCfg = { ...structuredClone(f.config), id: 'other' }
  const sOther = new McpService(dOther, otherCfg, { knownSources: () => [legacyId] })
  t.after(async () => {
    await sOther.remove()
  })
  await sOther.start()
  assert.equal(dOther.access(legacyId), undefined)

  // Real constraint change across restart must reject legacy ID.
  f.sensor.inputSchema.properties.seconds.maximum = 59
  const d3 = new Directory()
  const s3 = new McpService(d3, f.config, { knownSources: () => [legacyId] })
  t.after(async () => {
    await s3.remove()
  })
  await s3.start()
  assert.equal(d3.access(legacyId), undefined)
})

test('cold-start disabled service provides safe display labels with zero calls and restores on re-enable', async (t) => {
  const f = await serve('coldsvc')
  const store = new Store(':memory:')
  const tempDir = new Directory()
  const tempSvc = new McpService(tempDir, f.config)
  await tempSvc.start()
  const sourceId = tempSvc.status.tools.find((x) => x.name === 'observe')!.id!
  await tempSvc.remove()
  f.events.length = 0

  store.save(
    {
      app_id: 'meter',
      revision: 1,
      config: {
        schema_version: '1.0',
        app_id: 'meter',
        name: '随身读数',
        layout: { preset: 'single_focus' },
        data: { source: sourceId, params: { spot: { level: 5, zone: '新馆' }, band: 'b' }, mode: 'detail' },
        params: {},
        state: {},
        timers: {},
        components: { a: { type: 'Data', slot: 'content', field: 'score' } },
        actions: { r: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
        events: {},
        input_bindings: { primary: 'r', back: 'system.back' },
        required_capabilities: ['display', 'input', 'data'],
      },
    },
    { id: 'seed', started_ms: Date.now(), duration_ms: 0, events: [] },
  )

  const disabledCfg = { ...structuredClone(f.config), enabled: false }
  const api = createApi(store, {
    mcp: [disabledCfg],
    focusTargets: { web: true, rapp: true, data: true },
  })
  t.after(async () => {
    await api.close()
    store.db.close()
    await f.close()
  })
  const h = (await api.inject('/api/health')).json()
  assert.equal(f.events.length, 0)
  assert.equal(h.data_contracts, undefined)
  assert.equal(h.data_delivery[sourceId], undefined)
  // Saved version preserves the safe display name from when it was created.
  assert.equal(h.data_display[sourceId].name, '声学探头 · observe')
  assert.equal(h.data_display[sourceId].fields.score, '声压')
  // Even without persisted store metadata (cold import), disabled config supplies safe display hints with zero calls.
  const hints = McpService.displayHints([disabledCfg], [{ source: sourceId, fields: ['score'] }])
  assert.equal(hints[sourceId].name, '声学探头')
  assert.equal(hints[sourceId].fields.score, '声压')
  const readRes = await api.inject({
    method: 'POST',
    url: '/api/data',
    payload: { query: store.read('meter').config.data },
  })
  assert.equal(readRes.statusCode, 403)
  assert.equal(f.events.length, 0)
  assert.equal(store.read('meter').revision, 1)
})

test('query-param auth allowlist, sentinel secret redaction and cross-process hard total budget', async (t) => {
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js')
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js')
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js')
  const { readBudget } = await import('../src/budget.ts')
  const { serviceConfig } = await import('../src/mcpSchema.ts')

  // Allowlist checks
  assert(
    serviceConfig.safeParse({
      id: 'amap',
      name: '高德地图',
      transport: 'streamable-http',
      url: 'https://mcp.amap.com/mcp',
      enabled: false,
      queryAuth: { param: 'key', env: 'AMAP_MAPS_API_KEY' },
      tools: [],
    }).success,
  )
  for (const bad of [
    { url: 'https://evil.example/mcp', queryAuth: { param: 'key', env: 'AMAP_MAPS_API_KEY' } },
    { url: 'https://mcp.amap.com/other', queryAuth: { param: 'key', env: 'AMAP_MAPS_API_KEY' } },
    { url: 'https://mcp.amap.com/mcp', queryAuth: { param: 'token', env: 'AMAP_MAPS_API_KEY' } },
    { url: 'https://mcp.amap.com/mcp?key=inline', queryAuth: { param: 'key', env: 'AMAP_MAPS_API_KEY' } },
    {
      url: 'https://mcp.amap.com/mcp',
      bearerEnv: 'SOME_TOKEN',
      queryAuth: { param: 'key', env: 'AMAP_MAPS_API_KEY' },
    },
  ]) {
    assert.equal(
      serviceConfig.safeParse({
        id: 'bad',
        name: 'Bad',
        transport: 'streamable-http',
        enabled: false,
        tools: [],
        ...bad,
      }).success,
      false,
    )
  }

  // Real loopback MCP server requiring ?key=<SENTINEL>
  const sentinel = 'SENTINEL_KEY_9f8e7d6c5b4a+test'
  process.env.COLENS_TEST_QUERY_KEY = sentinel
  t.after(() => {
    delete process.env.COLENS_TEST_QUERY_KEY
  })
  let mode: 'ok' | 'echo' | 'redirect' = 'ok'
  let toolCalls = 0
  const seenKeys: string[] = []
  const transports = new Map<string, any>()
  const http = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1')
    const k = u.searchParams.get('key')
    if (k) seenKeys.push(k)
    if (mode === 'redirect') {
      res.writeHead(302, { location: 'https://example.invalid/mcp' }).end()
      return
    }
    if (k !== sentinel) {
      res.writeHead(401).end('unauthorized')
      return
    }
    const sid = req.headers['mcp-session-id'] as string | undefined
    if (sid && transports.has(sid)) return await transports.get(sid).handleRequest(req, res)
    const server = new Server({ name: 'qauth', version: '1.0' }, { capabilities: { tools: {} } })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'sess-' + Math.random().toString(36).slice(2),
      onsessioninitialized: (id) => transports.set(id, transport),
    })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'ping',
          description: '只读连通检查',
          inputSchema: {
            type: 'object',
            properties: { q: { type: 'string', description: '查询词' } },
            required: ['q'],
            additionalProperties: false,
          },
        },
      ],
    }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      toolCalls++
      const text = mode === 'echo' ? 'leaked ' + sentinel : 'pong:' + String(params.arguments?.q)
      return { content: [{ type: 'text', text }] }
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(() => {
    http.closeAllConnections()
    http.close()
  })
  const port = (http.address() as { port: number }).port
  const dir = mkdtempSync(join(tmpdir(), 'colens-budget-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const budgetFile = join(dir, 'budget.sqlite')

  const cfg = {
    id: 'qauth',
    name: '受控查询鉴权测试',
    transport: 'streamable-http' as const,
    url: `http://127.0.0.1:${port}/mcp`,
    enabled: true,
    queryAuth: { param: 'key', env: 'COLENS_TEST_QUERY_KEY' },
    maxTotalCalls: 2,
    tools: [{ name: 'ping', readOnly: true as const, lookup: true }],
  }

  // Instance 1 consumes 1 of 2 total calls
  const d1 = new Directory()
  const svc1 = new McpService(d1, cfg, { budgetFile })
  await svc1.start()
  const pingId = svc1.status.tools.find((x) => x.name === 'ping')!.id!
  assert.equal((await d1.lookup(pingId, { q: 'one' })).output, 'pong:one')
  // Echoing secret in tool response must be blocked without leaking sentinel
  mode = 'echo'
  const echoed = await d1.lookup(pingId, { q: 'leak' })
  assert.equal(echoed.status, 'unavailable')
  assert(!JSON.stringify(echoed).includes(sentinel))
  assert(!JSON.stringify(svc1.status).includes(sentinel))
  await svc1.remove()

  // Instance 2 (simulating process restart) shares the same persistent budgetFile:
  // 2 calls already used -> 3rd call MUST be blocked BEFORE reaching server!
  mode = 'ok'
  const d2 = new Directory()
  const svc2 = new McpService(d2, cfg, { budgetFile })
  await svc2.start()
  const blocked = await d2.lookup(pingId, { q: 'three' })
  assert.equal(blocked.status, 'unavailable')
  assert.equal(svc2.status.lastError, 'budget_exceeded')
  assert.equal(toolCalls, 2)
  await svc2.remove()

  // Redirect must fail closed without leaking sentinel
  mode = 'redirect'
  const d3 = new Directory()
  const svc3 = new McpService(d3, cfg, { budgetFile })
  await svc3.start()
  assert.equal(svc3.status.state, 'unavailable')
  assert(!JSON.stringify(svc3.status).includes(sentinel))
  await svc3.remove()

  const summary = readBudget(budgetFile)
  assert.equal(summary.counts['mcp:qauth'], 2)
  assert(summary.counts['mcp_discovery:qauth'] >= 4)
  assert(!JSON.stringify(summary).includes(sentinel))
  assert(seenKeys.every((k) => k === sentinel))
})
