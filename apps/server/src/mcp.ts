// One trusted endpoint and SDK session per service. No URL, auth or transport in model data.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  ListToolsResultSchema,
  ToolListChangedNotificationSchema,
  CallToolResultSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import type { DataDisplay, DataParams, DataSnapshot } from '@lensforge/core'
import { AMAP_ROUTE_SOURCE_ID, amapDrivingDisplayHint, attachAmapAdapters } from './amap.ts'
import { recordBudgetEvent, reserveBudget } from './budget.ts'
import type { Directory } from './directory.ts'
import { contractId, describe, matchesLegacyContractId, serviceConfig, type McpConfig } from './mcpSchema.ts'

type Config = ReturnType<typeof serviceConfig.parse>
type Info = { name: string; id?: string; reason?: string }
export type GrantRights = { lookup: boolean; bind: boolean; refresh: boolean }
export type McpBridge = {
  serviceId: string
  serviceName: string
  tools: readonly Tool[]
  hasGrant: (toolName: string) => boolean
  toolRights: (toolName: string) => GrantRights | undefined
  sourceRights: (sourceId: string) => GrantRights | undefined
  callTool: (toolName: string, args: DataParams) => Promise<unknown>
}
export type McpServiceOptions = {
  knownSources?: () => readonly string[]
  budgetFile?: string
  maxTotalCalls?: number
  onReady?: (bridge: McpBridge) => (() => void) | void
}
const owners = new WeakMap<Directory, Set<string>>()

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text
  for (const s of secrets) {
    if (!s) continue
    out = out.split(s).join('[REDACTED]')
    const encoded = encodeURIComponent(s)
    if (encoded !== s) out = out.split(encoded).join('[REDACTED]')
  }
  return out
}
function sanitizeError(err: unknown, secrets: readonly string[], authHref?: string, cleanHref?: string) {
  const raw = err instanceof Error ? err.message : String(err)
  const scrubbed = authHref && cleanHref ? raw.split(authHref).join(cleanHref) : raw
  return new Error(redactSecrets(scrubbed, secrets))
}
function session(cfg: Config) {
  const url = new URL(cfg.url)
  const bearer = cfg.bearerEnv ? process.env[cfg.bearerEnv]?.trim() : undefined
  if (cfg.bearerEnv && (!bearer || !/^[-A-Za-z0-9._~+/]+=*$/.test(bearer))) throw Error('missing_auth')
  const querySecret = cfg.queryAuth ? process.env[cfg.queryAuth.env]?.trim() : undefined
  if (cfg.queryAuth && (!querySecret || !/^[A-Za-z0-9._~+/=-]{4,256}$/.test(querySecret)))
    throw Error('missing_auth')
  const secrets = [bearer, querySecret].filter((x): x is string => !!x)
  const client = new Client({ name: 'colens', version: '1.0' })
  const controller = new AbortController()
  // Pass only the clean, secret-free URL to the SDK transport; inject query auth right before fetch.
  const transport = new StreamableHTTPClientTransport(url, {
    reconnectionOptions: {
      maxRetries: 1,
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
    },
    requestInit: { redirect: 'error' },
    async fetch(input, init) {
      if (String(input) !== url.href) throw Error('unexpected_endpoint')
      const headers = new Headers(init?.headers)
      if (bearer) headers.set('Authorization', 'Bearer ' + bearer)
      const target = new URL(url.href)
      if (cfg.queryAuth && querySecret) target.searchParams.set(cfg.queryAuth.param, querySecret)
      const signals: AbortSignal[] = []
      if (init?.signal) signals.push(init.signal)
      if (init?.method !== 'DELETE') signals.push(controller.signal)
      // The independent GET stream can stay open after the handshake.
      const handshake = new AbortController()
      const stream = init?.method === 'GET'
      const timeout = stream ? setTimeout(() => handshake.abort(), cfg.timeoutMs) : undefined
      signals.push(stream ? handshake.signal : AbortSignal.timeout(cfg.timeoutMs))
      let r: Response
      try {
        r = await fetch(target, {
          ...init,
          headers,
          redirect: 'error',
          credentials: 'omit',
          signal: AbortSignal.any(signals),
        })
      } catch (err) {
        throw sanitizeError(err, secrets, target.href, url.href)
      } finally {
        clearTimeout(timeout)
      }
      if (!r.body) return new Response(null, { status: r.status, headers: r.headers })
      let n = 0
      const body = r.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, c) {
            n += chunk.byteLength
            if (n > cfg.maxBytes) throw Error('response_limit')
            c.enqueue(chunk)
          },
        }),
      )
      return new Response(body, { status: r.status, headers: r.headers })
    },
  })
  return {
    client,
    transport,
    controller,
    guard(value: unknown) {
      const raw = JSON.stringify(value)
      if (
        Buffer.byteLength(raw) > cfg.maxBytes ||
        secrets.some((s) => raw.includes(s) || raw.includes(encodeURIComponent(s)))
      )
        throw Error('unsafe_response')
    },
  }
}
type Session = ReturnType<typeof session>
export class McpService {
  private directory: Directory
  private cfg: Config
  private opts: McpServiceOptions
  private active?: Session
  private scope = new AbortController()
  private seen = new Map<string, string>()
  private calls: number[] = []
  private totalCalls = 0
  private removed = false
  private epoch = 0
  private rows: Info[] = []
  private grantedExecutors = new Map<string, (args: DataParams) => Promise<unknown>>()
  private grantedRights = new Map<string, GrantRights>()
  private detachAdapter?: () => void
  private lastError?: string
  private state = 'disabled'
  private recovery?: NodeJS.Timeout
  constructor(directory: Directory, config: McpConfig, options: McpServiceOptions = {}) {
    this.directory = directory
    this.cfg = serviceConfig.parse(config)
    this.opts = options
    const ids = owners.get(directory) ?? new Set()
    if (ids.has(this.cfg.id)) throw Error('duplicate_service')
    ids.add(this.cfg.id)
    owners.set(directory, ids)
  }
  // Display-only hints derived strictly from static local config without network calls.
  static displayHints(
    configs: readonly McpConfig[],
    savedApps: readonly { source: string; fields: string[] }[],
  ): Record<string, DataDisplay> {
    const out: Record<string, DataDisplay> = {}
    for (const raw of configs) {
      const parsed = serviceConfig.safeParse(raw)
      if (!parsed.success) continue
      const cfg = parsed.data
      const prefix = 'mcp_' + cfg.id + '_'
      const mapped = cfg.tools.filter((t) => t.mapping)
      for (const app of savedApps) {
        if (cfg.adapter === 'amap' && app.source === AMAP_ROUTE_SOURCE_ID) {
          out[app.source] = { ...amapDrivingDisplayHint }
          continue
        }
        if (!app.source.startsWith(prefix)) continue
        const candidates = mapped.filter((t) =>
          app.fields.every((f) => Object.hasOwn(t.mapping!.fields, f)),
        )
        const pool = candidates.length ? candidates : mapped
        const fields: Record<string, string> = {}
        for (const f of app.fields) {
          const labels = [
            ...new Set(
              pool
                .map((t) => t.mapping?.fields[f]?.label)
                .filter((x): x is string => typeof x === 'string' && !!x.trim()),
            ),
          ]
          if (labels.length === 1) fields[f] = labels[0]
        }
        out[app.source] = {
          name: cfg.name,
          fields: { ...out[app.source]?.fields, ...fields },
        }
      }
    }
    return out
  }
  get status() {
    return {
      state: this.state,
      lastError: this.lastError,
      protocol: this.active?.transport.protocolVersion,
      tools: structuredClone(this.rows),
    }
  }
  start() {
    return this.cfg.enabled ? this.enable() : Promise.resolve()
  }
  private withdraw() {
    this.scope.abort()
    this.grantedExecutors.clear()
    this.grantedRights.clear()
    if (this.detachAdapter) {
      const fn = this.detachAdapter
      this.detachAdapter = undefined
      fn()
    }
    for (const row of this.rows) if (row.id) this.directory.remove(row.id)
    this.rows = []
    this.scope = new AbortController()
  }
  private async stop() {
    clearTimeout(this.recovery)
    this.recovery = undefined
    const old = this.active
    this.active = undefined
    this.withdraw()
    if (!old) return
    old.controller.abort()
    await old.transport.terminateSession().catch(() => {})
    await old.client.close().catch(() => {})
  }
  async disable() {
    this.epoch++
    this.state = 'disabled'
    await this.stop()
  }
  async remove() {
    if (this.removed) return
    this.removed = true
    owners.get(this.directory)?.delete(this.cfg.id)
    await this.disable()
  }
  async enable(config?: McpConfig) {
    if (this.removed) throw Error('removed')
    if (config) {
      const next = serviceConfig.parse(config)
      if (next.id !== this.cfg.id || next.url !== this.cfg.url) throw Error('new_service_required')
      this.cfg = next
    }
    const generation = ++this.epoch
    this.state = 'connecting'
    this.lastError = undefined
    await this.stop()
    if (this.epoch !== generation) return
    try {
      const s = (this.active = session(this.cfg))
      s.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        if (s === this.active && s.client.getServerCapabilities()?.tools?.listChanged) await this.discover(s)
      })
      await s.client.connect(s.transport, { signal: s.controller.signal, timeout: this.cfg.timeoutMs })
      if (this.opts.budgetFile)
        recordBudgetEvent(this.opts.budgetFile, 'mcp_discovery:' + this.cfg.id, 'initialize')
      if (!s.client.getServerCapabilities()?.tools) throw Error('no_tools')
      await this.discover(s)
    } catch {
      if (this.epoch === generation) {
        this.lastError = 'initialization'
        this.state = 'unavailable'
        await this.stop()
      }
    }
  }
  private async discover(s: Session) {
    if (s !== this.active) return
    this.withdraw()
    const { signal } = this.scope
    this.state = 'discovering'
    try {
      const found = new Map<string, Tool>()
      let cursor: string | undefined
      const pages = new Set<string>()
      do {
        // Fetch protocol pages without compiling arbitrary remote output schemas.
        const page = await s.client.request(
          { method: 'tools/list', params: { cursor } },
          ListToolsResultSchema,
          { signal, timeout: this.cfg.timeoutMs },
        )
        if (this.opts.budgetFile)
          recordBudgetEvent(this.opts.budgetFile, 'mcp_discovery:' + this.cfg.id, 'tools/list')
        s.guard(page)
        for (const tool of page.tools) {
          if (found.has(tool.name) || found.size >= 256) throw Error('invalid_list')
          found.set(tool.name, tool)
        }
        cursor = page.nextCursor
        if (cursor && (pages.has(cursor) || pages.size >= 16)) throw Error('invalid_cursor')
        if (cursor) pages.add(cursor)
      } while (cursor)
      if (signal.aborted) return
      const discovered = [...found.values()]
      this.rows = discovered.map((tool) => this.publish(s, signal, tool))
      const bridge: McpBridge = {
        serviceId: this.cfg.id,
        serviceName: this.cfg.name,
        tools: discovered,
        hasGrant: (toolName) => this.grantedExecutors.has(toolName),
        toolRights: (toolName) => {
          const r = this.grantedRights.get(toolName)
          return r ? { ...r } : undefined
        },
        sourceRights: (sourceId) => {
          const g = this.cfg.sources.find((s) => s.id === sourceId)
          return g ? { lookup: g.lookup, bind: g.bind, refresh: g.refresh } : undefined
        },
        callTool: async (toolName, args) => {
          const fn = this.grantedExecutors.get(toolName)
          if (!fn) throw Error('tool_not_granted')
          return fn(args)
        },
      }
      const cleanups: (() => void)[] = []
      if (this.cfg.adapter === 'amap') cleanups.push(attachAmapAdapters(this.directory, bridge))
      const customCleanup = this.opts.onReady?.(bridge)
      if (typeof customCleanup === 'function') cleanups.push(customCleanup)
      if (cleanups.length) {
        this.detachAdapter = () => {
          for (const fn of cleanups) fn()
        }
      }
      this.state = 'ready'
    } catch {
      if (!signal.aborted) {
        this.lastError = 'discovery'
        this.state = 'unavailable'
        await this.stop()
      }
    }
  }
  private publish(s: Session, signal: AbortSignal, tool: Tool): Info {
    const name = tool.name
    const g = this.cfg.tools.find((r) => r.name === name)
    if (!g || !(g.lookup || (g.bind && g.refresh))) return { name, reason: 'not_granted' }
    try {
      const desc = describe(tool, g, this.cfg.name + ' · ' + name, Boolean(this.cfg.adapter))
      const id = contractId(this.cfg.id, name, tool.inputSchema, tool.outputSchema, g.mapping, desc.spec)
      if (this.seen.has(name) && this.seen.get(name) !== id) return { name, reason: 'contract_changed' }
      if (this.directory.has(id)) return { name, reason: 'duplicate_id' }
      const hardLimit = this.opts.maxTotalCalls ?? this.cfg.maxTotalCalls
      const execute = async (args: DataParams) => {
        signal.throwIfAborted()
        const params = desc.input.parse(args)
        const now = Date.now()
        this.calls = this.calls.filter((t) => t > now - 60000)
        if (this.calls.length >= this.cfg.callsPerMinute) {
          this.lastError = 'rate_limit'
          throw Error('rate_limit')
        }
        if (hardLimit !== undefined) {
          if (this.opts.budgetFile) {
            const check = reserveBudget(this.opts.budgetFile, 'mcp:' + this.cfg.id, hardLimit, 'tools/call:' + name)
            if (!check.ok) {
              this.lastError = 'budget_exceeded'
              throw Error('budget_exceeded')
            }
          } else {
            if (this.totalCalls >= hardLimit) {
              this.lastError = 'budget_exceeded'
              throw Error('budget_exceeded')
            }
            this.totalCalls++
          }
        }
        this.calls.push(now)
        const response = await s.client
          .callTool({ name, arguments: params }, CallToolResultSchema, {
            signal,
            timeout: this.cfg.timeoutMs,
          })
          .catch((e) => {
            // Never retry a tools/call. Re-establish the session for future requests only.
            if (!signal.aborted && !this.recovery) {
              this.lastError = 'transport_or_protocol'
              this.recovery = setTimeout(() => {
                this.recovery = undefined
                if (s === this.active && !signal.aborted) void this.enable()
              }, 100)
              this.recovery.unref()
            }
            throw e
          })
        signal.throwIfAborted()
        const result = CallToolResultSchema.parse(response)
        s.guard(result)
        if (result.isError) {
          this.lastError = 'tool_error'
          throw Error('tool_error')
        }
        if (desc.output) {
          const structured = desc.output.safeParse(result.structuredContent)
          if (!structured.success) {
            this.lastError = 'invalid_output'
            throw Error('invalid_output')
          }
          return structured.data
        }
        if (result.content.some((x) => x.type !== 'text')) throw Error('unsupported_content')
        return result.content.map((x) => (x.type === 'text' ? x.text : '')).join('\n')
      }
      this.grantedExecutors.set(name, execute)
      this.grantedRights.set(name, { lookup: g.lookup, bind: g.bind, refresh: g.refresh })
      if (!g.expose) {
        this.seen.set(name, id)
        return { name, id }
      }
      const map = g.mapping
      if (desc.spec && map) {
        this.directory.register(
          {
            id,
            origin: 'mcp',
            spec: desc.spec,
            async load(args, mode) {
              const result = await execute(map.modeParam ? { ...args, [map.modeParam]: mode } : args)
              if (typeof result === 'string') throw Error('missing_structured_result')
              const fetched_ms = Date.now()
              const time_ms = map.timeKey ? result[map.timeKey] : fetched_ms
              if (typeof time_ms !== 'number') throw Error('missing_timestamp')
              const values: DataSnapshot['values'] = {}
              for (const [key, f] of Object.entries(map.fields)) {
                const value = result[f.key ?? key]
                if (typeof value === 'number' || typeof value === 'string') values[key] = { value, time_ms }
              }
              return { values, fetched_ms }
            },
          },
          { lookup: g.lookup, bind: g.bind, refresh: g.refresh },
        )
        for (const candidateId of this.opts.knownSources?.() ?? []) {
          if (
            candidateId !== id &&
            !this.directory.has(candidateId) &&
            matchesLegacyContractId(
              candidateId,
              this.cfg.id,
              name,
              tool.inputSchema,
              tool.outputSchema,
              g.mapping,
              desc.spec,
            )
          ) {
            this.directory.alias(candidateId, id)
          }
        }
      } else {
        this.directory.registerTool(
          {
            id,
            origin: 'mcp',
            name: desc.name,
            description: desc.description,
            input: desc.input,
            output: desc.output,
            execute,
          },
          g.lookup,
        )
      }
      this.seen.set(name, id)
      return { name, id }
    } catch (error) {
      return {
        name,
        reason: error instanceof Error && error.constructor === Error ? error.message : 'invalid_contract',
      }
    }
  }
}
