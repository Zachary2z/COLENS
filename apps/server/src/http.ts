import { observe } from './progress.ts'
import { relaySession, type RelayGrant } from './dataRelay.ts'
import { gameReplay } from './gameReplay.ts'
import { gamesClient, type nbaTransport } from './nba.ts'
import { readingKeys, dataSpec, type DataSnapshot, dataQueryKey, DataQuerySchema } from '@lensforge/core'
import { McpService } from './mcp.ts'
import type { McpConfig } from './mcpSchema.ts'
import { Directory } from './directory.ts'
import { dataClient } from './publicData.ts'
import Fastify, { type FastifyInstance } from 'fastify'
import { z } from 'zod'
import { chat, decide, type Model } from './agent.ts'
import { Problem, Store } from './store.ts'
import {
  deliveryMode,
  dataDelivery,
  supported,
  targetCapabilities,
  type FocusTargets,
  prepareTarget,
} from './capabilities.ts'
import { toolView, runToolAction } from './tools.ts'
import { TempCommandSchema, type Version, type Capability } from '@lensforge/core'

import { preferences, updatePreferences } from './memory.ts'
import { configure, discovery } from './evidence.ts'
import { check, respond } from './proactive.ts'
const id = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/)
type Options = {
  mcp?: readonly McpConfig[]
  budgetFile?: string
  register?: (directory: Directory) => void
  lookup?: readonly string[]
  nba?: ReturnType<typeof nbaTransport>
  focusTargets?: FocusTargets
  capabilities?: readonly Capability[]
  model?: Model
  personalModel?: Model
  builderModel?: Model
  device?: boolean
  relay?: ReturnType<typeof relaySession>
  webReset?: boolean
  nbaSnapshot?: boolean
  push?: (target: Version, delivery_id: string, snapshot?: DataSnapshot, relay?: RelayGrant) => Promise<void>
}
export function createApi(store: Store, options: Options = {}) {
  const available = targetCapabilities(options.capabilities ?? [...supported, 'data'], options.focusTargets)
  Object.assign(available, {
    webReset: !!options.webReset && !options.push && !options.device,
    publicDataPush: !!options.push,
  })
  const api = Fastify({ bodyLimit: 16 * 1024 })
  api.addHook('onRequest', async (req, res) => {
    if (
      !['localhost', '127.0.0.1'].includes(req.hostname) ||
      (req.headers.origin && !/^http:\/\/(localhost|127\.0\.0\.1):(5173|8787)$/.test(req.headers.origin))
    )
      throw new Problem(403, '仅支持本机 Studio')
    if (req.method === 'POST' && !req.headers['content-type']?.startsWith('application/json'))
      throw new Problem(415, '仅支持 JSON')
    res.header('Cache-Control', 'no-store')
  })
  api.setErrorHandler((e, _, res) => {
    const status =
      e instanceof Problem
        ? e.status
        : e instanceof z.ZodError
          ? 400
          : typeof e === 'object' && e && 'statusCode' in e
            ? Number(e.statusCode)
            : 500
    return res.code(status).send({
      error: 'request_' + status,
      message: e instanceof Problem ? e.message : status < 500 ? '请检查请求格式' : '请求未完成，请重试',
    })
  })
  const simulated = new Store(':memory:', store.clock, true)
  api.addHook('onClose', async () => {
    simulated.db.close()
  })
  api.register(async (scope) => routes(scope, store, options, available), {
    prefix: '/api',
  })
  api.register(
    async (scope) =>
      routes(
        scope,
        simulated,
        {
          nba: options.nba,
          model: options.model,
          personalModel: options.personalModel,
          builderModel: options.builderModel,
        },
        Object.assign([...available], {
          webReset: !!options.webReset,
          focusReady: available.focusReady,
        }),
      ),
    {
      prefix: '/api/sim',
    },
  )
  return api
}
function routes(api: FastifyInstance, store: Store, options: Options, available: readonly Capability[]) {
  const personal = options.personalModel ?? options.model,
    builder = options.builderModel ?? options.model
  const hasData = available.includes('data')
  const canSnapshot = !!(hasData && options.nba && options.nbaSnapshot && options.push)
  const relay = canSnapshot ? options.relay : undefined
  if (relay) api.addHook('onClose', async () => relay.close())
  let replay: ReturnType<typeof gameReplay> | undefined
  // Provider installation is the only place that couples transports to source IDs.
  function provision(sim?: typeof replay) {
    const registry = new Directory()
    registry.builtin(
      'open-meteo',
      dataClient(),
      options.push ? 'dynamic' : 'web',
      options.lookup?.includes('open-meteo'),
    )
    const games = sim?.read ?? (options.nba && gamesClient(options.nba))
    if (games)
      registry.builtin(
        'bdl-nba',
        (q, refresh) => {
          if (!('team' in q)) throw Error('invalid binding')
          return games(q, refresh)
        },
        relay ? 'dynamic' : canSnapshot ? 'snapshot' : 'web',
        !sim && options.lookup?.includes('bdl-nba'),
      )
    options.register?.(registry)
    return registry
  }
  let providers = provision()
  if (options.mcp?.length && !store.simulation) {
    const mcpOptions = {
      knownSources: () => store.dataSources(),
      budgetFile: options.budgetFile,
    }
    const services = options.mcp.map((config) => new McpService(providers, config, mcpOptions))
    api.addHook('onReady', async () => { await Promise.all(services.map(service => service.start())) })
    api.addHook('onClose', async () => { await Promise.all(services.map(service => service.remove())) })
  }
  Object.assign(available, { directory: providers })
  function changeSource(next?: ReturnType<typeof gameReplay>) {
    replay = next
    providers = provision(next)
    Object.assign(available, { directory: providers })
  }
  if (store.simulation) {
    api.post('/replay', async (req) => {
      writable()
      const input = z
        .union([
          z.strictObject({
            action: z.literal('load'),
            app: z.looseObject({
              config: z.looseObject({ data: z.looseObject({ source: z.literal('bdl-nba') }) }),
            }),
          }),
          z.strictObject({ action: z.enum(['start', 'pause', 'reset', 'exit']) }),
        ])
        .parse(req.body)
      if (input.action === 'exit') {
        if (replay) changeSource()
        return { ok: true }
      }
      if (!hasData) throw new Problem(403, '当前环境不支持数据应用')
      if (input.action === 'load') {
        const next = gameReplay(store.clock)
        const caps = Object.assign([...available], available, { directory: provision(next) })
        // Publish only after the complete seed has validated and committed.
        configure(store, { action: 'seed', apps: [input.app] }, caps)
        changeSource(next)
        return next.control('start')
      }
      if (!replay) throw new Problem(409, '请先载入模拟赛况')
      if (input.action === 'reset') changeSource(gameReplay(store.clock))
      return replay.control(input.action === 'reset' ? 'pause' : input.action)
    })
  }
  api.post('/data', async (req) => {
    if (!available.includes('data')) throw new Problem(403, '当前目标尚未启用外部数据')
    const { query, refresh, expectedReplay } = z
      .strictObject({
        query: DataQuerySchema,
        expectedReplay: store.simulation ? z.boolean().optional() : z.never().optional(),
        refresh: z.boolean().default(false),
      })
      .parse(req.body)
    const generation = providers
    const source = replay
    if (expectedReplay !== undefined && expectedReplay !== !!source)
      throw new Problem(409, '模拟赛况来源已切换，请重新载入')
    if (!providers.permits(query, 'bind')) throw new Problem(403, '该来源尚未开放')
    const result = await generation.read(query, refresh).catch((error: unknown) => {
      if (error instanceof Error && error.message === 'binding_changed')
        throw new Problem(409, '查询绑定已变化，请重新读取')
      throw error
    })
    if (generation !== providers || source !== replay) throw new Problem(409, '情境已变化，请重新读取')
    return result
  })
  api.get('/health', () => {
    const contracts = hasData ? providers.contracts() : {}
    const savedApps = hasData && !store.simulation ? store.savedDataApps() : []
    const fallbackDisplay =
      hasData && !store.simulation
        ? {
            ...McpService.displayHints(options.mcp ?? [], savedApps),
            ...store.dataDisplay(),
          }
        : {}
    const display = Object.fromEntries(
      Object.entries(fallbackDisplay).filter(([id]) => !Object.hasOwn(contracts, id) && !dataSpec(id)?.device),
    )
    return {
      ok: true,
      ...((personal?.exhausted?.() || builder?.exhausted?.()) && { model_exhausted: true }),
      model_enabled: !!(personal?.enabled() || builder?.enabled()),
      device_online: Date.now() - store.seen < 15000,
      data_delivery: hasData
        ? Object.fromEntries(
            [...providers.ids(), ...providers.aliasIds()]
              .filter((k) => providers.access(k)?.bind)
              .map((k) => [k, dataDelivery(available, k)]),
          )
        : {},
      ...(hasData && Object.keys(contracts).length && { data_contracts: contracts }),
      ...(hasData && Object.keys(display).length && { data_display: display }),
      nba_replay: replay?.control('status'),
    }
  })
  api.get('/apps', () =>
    store.list().map((item) => {
      const delivery = deliveryMode(store.read(item.app_id).config, available)
      return delivery === 'normal' ? item : { ...item, delivery }
    }),
  )
  api.get('/apps/:id', (req) => store.read(z.object({ id }).parse(req.params).id))
  api.get('/apps/:id/versions', (req) => store.entries(z.object({ id }).parse(req.params).id))
  api.get('/chat', () => store.history())
  api.get('/tools', () => {
    const now = store.clock()
    return store.tools().map((tool) => toolView(tool, now))
  })
  api.post('/tools/action', (req) => {
    const input = z
      .strictObject({
        id: z.uuid(),
        revision: z.int().positive(),
        action_id: z.string().trim().min(1).max(32),
      })
      .parse(req.body)
    return exclusive(async () => runToolAction(store, input))
  })
  api.get('/traces', () => store.traces())
  let generating = false,
    pushing = false
  function writable() {
    if (generating || pushing) throw new Problem(409, '上一条请求还在处理中')
  }
  async function exclusive<T>(run: () => Promise<T>) {
    writable()
    generating = true
    try {
      return await run()
    } finally {
      generating = false
    }
  }
  api.get('/discovery', () => discovery(store))
  api.get('/preferences', () => preferences(store))
  api.post('/preferences', (req) => {
    writable()
    return updatePreferences(store, req.body)
  })
  api.post('/simulation', { bodyLimit: 192 * 1024 }, (req) => {
    writable()
    const { action } = (req.body ?? {}) as { action?: string }
    const replacing = action === 'seed' || action === 'reset'
    const caps = replacing ? Object.assign([...available], available, { directory: provision() }) : available
    const result = configure(store, req.body, caps)
    if (replacing) changeSource()
    return result
  })
  api.post('/proactive/check', (req) => {
    const { idle, retry } = z
      .strictObject({ idle: z.boolean(), retry: z.boolean().optional() })
      .parse(req.body)
    if (!idle || generating || pushing) return { status: 'quiet', reason: 'busy' }
    return exclusive(() => check(store, idle, available, personal, retry))
  })
  api.post('/proactive/feedback', (req, reply) =>
    observe(req, reply, () => exclusive(() => respond(store, req.body, available, builder, personal))),
  )
  const chatSelection = z
    .strictObject({
      query_ref: z.uuid(),
      action_id: z.uuid().optional(),
      choice_ref: z.string().min(1).max(16).optional(),
      action: z
        .enum(['choice', 'approve', 'web', 'preview', 'proposal', 'lifetime', 'retry', 'cancel'])
        .optional(),
      revision: z.int().positive().optional(),
      target: z.strictObject({ app_id: id, revision: z.int().positive() }).optional(),
      turn_id: z.uuid().optional(),
    })
    .refine((s) =>
      s.action === undefined || s.action === 'choice'
        ? s.choice_ref !== undefined
        : s.choice_ref === undefined,
    )
  api.post('/chat', (req, reply) => {
    const input = z
      .strictObject({
        text: z.string().trim().min(1).max(1200),
        app_id: id.optional(),
        tool: TempCommandSchema.optional(),
        intent: z.enum(['auto', 'open', 'create', 'modify']).optional(),
        selection: chatSelection.optional(),
        seen_turn_id: z.uuid().nullish(),
      })
      .refine((v) => !v.tool || (!v.app_id && !v.selection && (!v.intent || v.intent === 'auto')))
      .refine((v) => !v.selection || !v.intent || v.intent === 'auto')
      .parse(req.body)
    return observe(req, reply, () => exclusive(() => chat(store, input, personal, available, builder)))
  })
  api.post('/confirm', (req) => {
    writable()
    const body = z.strictObject({ proposal_id: z.uuid(), accept: z.boolean() }).parse(req.body)
    return decide(store, body.proposal_id, body.accept, available)
  })
  api.post('/sync', async (req) => {
    if (store.simulation) throw new Problem(403, '模拟环境不能同步设备')
    const target = z.strictObject({ app_id: id, revision: z.int().positive() }).parse(req.body)
    if (pushing) throw new Problem(409, '设备正在安装，请稍候')
    const version = store.read(target.app_id)
    if (deliveryMode(version.config, available) === 'web')
      throw new Problem(409, '此版本仅支持 Web，无法同步到眼镜。')
    const query = version.config.data
    if (!prepareTarget(version, available).ok) throw new Problem(409, '当前版本未通过目标端校验，保留原版')
    const previous = store.delivery(target.app_id)
    if (previous?.sync.status === 'pending' && previous.ticket.target.revision === target.revision)
      return previous.sync
    const status = store.sync(target, !!(options.device || options.push))
    if (!options.push) return status
    pushing = true
    const ticket = store.delivery(target.app_id)!.ticket
    let ok = false
    try {
      let grant: RelayGrant | undefined
      let snapshot: DataSnapshot | undefined
      if (query && dataSpec(query.source)?.device === 'snapshot') {
        const result = await providers.read(query, true)
        snapshot = result.snapshot
        if (
          result.status !== 'fresh' ||
          !snapshot ||
          dataQueryKey(snapshot.query) !== dataQueryKey(query) ||
          Object.values(version.config.components).some(c => c.type === 'Data' && !readingKeys(snapshot!, c.field)) ||
          store.read(target.app_id).revision !== target.revision
        )
          throw Error('snapshot unavailable')
        if (relay)
          grant = await relay.issue(target, query, async (q) => {
            if (store.read(target.app_id).revision !== target.revision) throw Error('obsolete')
            return providers.read(q)
          })
      }
      if (!grant) await relay?.close()
      await options.push(target, ticket.delivery_id, snapshot, grant)
      ok = true
    } catch {
      ok = false
    } finally {
      if (!ok) await relay?.close()
      pushing = false
    }
    return store.ack(ticket.delivery_id, target, ok, 'readback')
  })
}
