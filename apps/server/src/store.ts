import type { PendingBuild } from './commission.ts'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import {
  dataSpec,
  type AppSummary,
  type AppVersion,
  type ChatTurn,
  type DataDisplay,
  type ExecutionTrace,
  type Review,
  type SyncStatus,
  type Version,
  type VersionEntry,
  type TempToolState,
} from '@lensforge/core'

export class Problem extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
export function trace(): ExecutionTrace {
  return {
    id: randomUUID(),
    started_ms: Date.now(),
    duration_ms: 0,
    events: [],
  }
}
export function event(
  t: ExecutionTrace,
  step: ExecutionTrace['events'][number]['step'],
  detail: string,
  ok = true,
  start = Date.now(),
  issues?: ExecutionTrace['events'][number]['issues'],
  role?: 'personal' | 'builder',
) {
  t.events.push({
    step,
    at_ms: start,
    duration_ms: Date.now() - start,
    detail,
    ok,
    ...(issues ? { issues } : {}),
    ...(role && { role, model: t.model }),
  })
  t.duration_ms = Date.now() - t.started_ms
}
type Ticket = { delivery_id: string; target: Version; expires: number }
export class Store {
  db: DatabaseSync
  seen = 0
  clock: () => number
  readonly simulation: boolean
  constructor(file: string, clock: () => number = Date.now, simulation = false) {
    this.simulation = simulation
    this.clock = clock
    this.db = new DatabaseSync(file)
    this.db.exec(`PRAGMA busy_timeout=3000;
 CREATE TABLE IF NOT EXISTS user_preferences(id TEXT PRIMARY KEY, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS memory_reviews(id TEXT PRIMARY KEY, data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS discovery(key TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS feedback(id TEXT PRIMARY KEY, at_ms INTEGER, until_ms INTEGER, action TEXT, keys_json TEXT);
 CREATE TABLE IF NOT EXISTS temp_tools(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS event_log(
   seq INTEGER PRIMARY KEY,turn_id TEXT NOT NULL,at_ms INTEGER NOT NULL,source TEXT NOT NULL,
   tool TEXT NOT NULL,operation TEXT NOT NULL,target_id TEXT,params TEXT NOT NULL,result TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS versions(app TEXT,revision INTEGER,data TEXT NOT NULL,PRIMARY KEY(app,revision));
 CREATE TABLE IF NOT EXISTS turns(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS builder_audit(trace_id TEXT,step INTEGER,output TEXT,changes TEXT,PRIMARY KEY(trace_id,step));
 CREATE TABLE IF NOT EXISTS traces(id TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS decisions(id TEXT PRIMARY KEY,turn_id TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS deliveries(app TEXT PRIMARY KEY,data TEXT NOT NULL,status TEXT NOT NULL,applied INTEGER);
 `)
  }
  meta<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT data FROM discovery WHERE key=?').get(key)
    return row ? JSON.parse(String(row.data)) : undefined
  }
  putMeta(key: string, value: unknown) {
    this.db.prepare('INSERT OR REPLACE INTO discovery VALUES(?,?)').run(key, JSON.stringify(value))
  }
  behaviorNow() {
    return this.clock() + (this.simulation ? (this.meta<number>('offset') ?? 0) : 0)
  }
  atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  entries(id: string): VersionEntry[] {
    return this.db
      .prepare('SELECT data FROM versions WHERE app=? ORDER BY revision DESC')
      .all(id)
      .map((r) => JSON.parse(String(r.data)))
  }
  read(id: string): AppVersion {
    const r = this.db.prepare('SELECT data FROM versions WHERE app=? ORDER BY revision DESC LIMIT 1').get(id)
    if (!r) throw new Problem(404, '找不到应用')
    return JSON.parse(String(r.data)).version
  }
  list(): AppSummary[] {
    return this.db
      .prepare('SELECT app,max(revision) AS revision FROM versions GROUP BY app ORDER BY max(rowid) DESC')
      .all()
      .map((r) => {
        const app_id = String(r.app),
          revision = Number(r.revision)
        const { config } = this.read(app_id)
        const d = this.delivery(app_id)
        const sync: SyncStatus =
          d && d.ticket.target.revision === revision
            ? d.sync
            : { status: 'saved', target: { app_id, revision } }
        return {
          app_id,
          revision,
          name: config.name,
          layout: config.layout.preset,
          sync,
        }
      })
  }
  save(version: AppVersion, t: ExecutionTrace, diff: Review['diff'] = []) {
    const { app_id, revision } = version
    const n = Number(this.db.prepare('SELECT max(revision) n FROM versions WHERE app=?').get(app_id)?.n ?? 0)
    if (revision !== n + 1) throw new Problem(409, '应用版本已变化，请重新读取')
    const entry: VersionEntry = {
      version,
      created_ms: Date.now(),
      diff,
      trace_id: t.id,
    }
    this.db.prepare('INSERT INTO versions VALUES(?,?,?)').run(app_id, revision, JSON.stringify(entry))
    const source = version.config.data?.source
    const spec = source ? dataSpec(source) : undefined
    if (source && spec) {
      const fields = Object.fromEntries(Object.entries(spec.fields).map(([k, f]) => [k, f.label]))
      this.putMeta('data_display:' + source, { name: spec.name, fields } satisfies DataDisplay)
    }
    event(t, 'save', app_id + ' v' + revision)
  }
  savedDataApps(): { source: string; fields: string[] }[] {
    const out: { source: string; fields: string[] }[] = []
    for (const item of this.list()) {
      const cfg = this.read(item.app_id).config
      if (!cfg.data) continue
      const fields = Object.values(cfg.components).flatMap((c) => (c.type === 'Data' ? [c.field] : []))
      out.push({ source: cfg.data.source, fields })
    }
    return out
  }
  dataSources(): string[] {
    const rows = this.db
      .prepare(
        "SELECT DISTINCT json_extract(data,'$.version.config.data.source') AS source FROM versions WHERE json_extract(data,'$.version.config.data.source') IS NOT NULL",
      )
      .all() as { source: string }[]
    return rows.map((r) => String(r.source)).filter(Boolean)
  }
  dataDisplay(): Record<string, DataDisplay> {
    const rows = this.db
      .prepare("SELECT key, data FROM discovery WHERE key LIKE 'data_display:%'")
      .all() as { key: string; data: string }[]
    const out: Record<string, DataDisplay> = {}
    for (const r of rows) {
      const id = String(r.key).slice('data_display:'.length)
      if (!id) continue
      try {
        const parsed = JSON.parse(String(r.data)) as DataDisplay
        if (parsed && typeof parsed.name === 'string' && parsed.fields && typeof parsed.fields === 'object') {
          out[id] = parsed
        }
      } catch {
        // Ignore malformed legacy metadata rows.
      }
    }
    return out
  }
  log(t: ExecutionTrace) {
    t.repairs = t.events.filter((e) => e.step === 'repair').length
    t.outcome ??= t.events.at(-1)?.reason
    this.db.prepare('INSERT INTO traces VALUES(?,?)').run(t.id, JSON.stringify(t))
  }
  // A receipt may be read while Personal is still composing. Fail closed:
  // a committed operation is always a system status until text is verified.
  // One writable head and one bounded, inert return point. Switching never
  // extends a deadline or transfers a grant, a button, or a web waiver.
  stage(state: PendingBuild, parent?: string) {
    const old = this.meta<PendingBuild>('pending_build')
    if (old && old.id !== parent && old.id !== state.id) {
      const { suspended, offered, web, mode, grantId, grantStatus, displayTurnIds, ...material } = old
      state.suspended = {
        ...material,
        paused: true,
        grantStatus: 'revoked',
        reviewRequired: true,
      }
    } else if (old?.id === parent && old?.suspended) state.suspended = old.suspended
    if (!state.taskId) {
      state.taskId = old && old.id === parent ? (old.taskId ?? old.id) : state.id
    }
    this.putMeta('pending_build', state)
  }
  record(turn: ChatTurn, keepUnrelated = false) {
    turn.message_source ??= 'system'
    if (
      !keepUnrelated &&
      !turn.pending_task &&
      !turn.decision_id &&
      ['created', 'modified', 'cancelled', 'confirm'].includes(turn.kind)
    ) {
      const paused = this.meta<PendingBuild>('pending_build')?.suspended
      this.db.prepare("DELETE FROM discovery WHERE key IN ('pending_build','lifecycle_choice')").run()
      if (paused) this.putMeta('pending_build', paused)
    }
    turn.trace.outcome = turn.kind
    this.log(turn.trace)
    this.db.prepare('INSERT INTO turns VALUES(?,?)').run(turn.id, JSON.stringify(turn))
    if (turn.proposal) {
      // Another candidate on this exact base supersedes the old review,
      // not the saved app or its immutable receipt.
      const base = turn.proposal.review.base
      this.db
        .prepare(
          `DELETE FROM decisions WHERE turn_id IN
       (SELECT id FROM turns WHERE json_extract(data,'$.proposal.review.base.app_id')=?
        AND json_extract(data,'$.proposal.review.base.revision')=?)`,
        )
        .run(base.app_id, base.revision)
      this.db.prepare('INSERT INTO decisions VALUES(?,?)').run(turn.proposal.id, turn.id)
    }
    return turn
  }
  attachReply(turn: ChatTurn) {
    // Never replace the execution payload, reinsert a row or extend a grant.
    this.atomic(() => {
      const changes = this.db
        .prepare(
          "UPDATE turns SET data=json_set(data,'$.message',?,'$.message_source',?,'$.trace',json(?)) WHERE id=? AND json_extract(data,'$.message_source')='system' AND json_extract(data,'$.trace.id')=?",
        )
        .run(
          turn.message,
          turn.message_source ?? 'system',
          JSON.stringify(turn.trace),
          turn.id,
          turn.trace.id,
        ).changes
      if (changes !== 1) throw new Error('stale reply')
      this.db.prepare('DELETE FROM discovery WHERE key=?').run('context:' + turn.id)
      this.db.prepare('UPDATE traces SET data=? WHERE id=?').run(JSON.stringify(turn.trace), turn.trace.id)
    })
  }
  receipt(turnId: string): ChatTurn | undefined {
    const r = this.db.prepare('SELECT data FROM turns WHERE id=?').get(turnId)
    return r ? JSON.parse(String(r.data)) : undefined
  }
  // Failures may carry a recoverable task but are never successful examples in model history.
  latest(): ChatTurn | undefined {
    const row = this.db.prepare('SELECT data FROM turns ORDER BY rowid DESC LIMIT 1').get()
    return row ? JSON.parse(String(row.data)) : undefined
  }
  currentTask(turn: ChatTurn) {
    if (!turn.pending_task) return false
    const target = turn.pending_task.target
    if (target && !this.list().some((a) => a.app_id === target.app_id && a.revision === target.revision))
      return false
    const state = this.meta<PendingBuild>('pending_build')
    if (state?.id === turn.id) {
      const expires = Math.min(state.expires ?? Infinity, turn.trace.started_ms + 900000)
      if (Date.now() < turn.trace.started_ms || Date.now() >= expires) return false
      if (state.paused) return false
      if (state.grantStatus !== undefined) return state.grantStatus === 'active'
      return this.currentTurn(turn)
    }
    if (!this.currentTurn(turn)) return false
    const legacy = this.meta<{ id: string; expires?: number }>('lifecycle_choice')
    if (legacy?.id === turn.id && legacy.expires !== undefined && Date.now() >= legacy.expires) return false
    return true
  }
  focus(key: 'version' | 'tools') {
    const row = this.db
      .prepare(
        "SELECT data FROM turns WHERE json_extract(data,?) IS NOT NULL AND json_extract(data,'$.kind')!='error' ORDER BY rowid DESC LIMIT 1",
      )
      .get(key === 'version' ? '$.version.app_id' : '$.tools[0].id')
    return row ? (JSON.parse(String(row.data)) as ChatTurn) : undefined
  }
  recent(limit: number, includeErrors = false): ChatTurn[] {
    return this.db
      .prepare(
        "SELECT data FROM turns WHERE ? OR json_extract(data,'$.kind')!='error' ORDER BY rowid DESC LIMIT ?",
      )
      .all(Number(includeErrors), limit)
      .reverse()
      .map((r) => JSON.parse(String(r.data)))
  }
  // Unlike model history, an intervening failed turn also ends spoken consent.
  currentTurn(turn: ChatTurn) {
    const age = Date.now() - turn.trace.started_ms
    return (
      age >= 0 &&
      age < 900000 &&
      this.db.prepare('SELECT id FROM turns ORDER BY rowid DESC LIMIT 1').get()?.id === turn.id
    )
  }
  lifecycle(turn: ChatTurn) {
    const state = this.meta<{
      id: string
      mode?: 'approval' | 'choice'
      expires?: number
    }>('pending_build')
    if (state?.id !== turn.id || turn.pending_task?.intent !== 'create') return
    const legacy = this.meta<typeof state>('lifecycle_choice')
    if (legacy?.id === state.id)
      return {
        ...state,
        mode: legacy.mode,
        expires: Math.min(legacy.expires ?? Infinity, state.expires ?? Infinity),
      }
    return state.mode ? state : undefined
  }
  confirmation(turn?: ChatTurn): 'create' | 'edit' | 'memory' | undefined {
    if (!turn) return
    const pending = this.lifecycle(turn)
    if (pending && this.currentTask(turn) && (pending.expires === undefined || pending.expires > Date.now()))
      return 'create'
    if (!this.currentTurn(turn)) return
    if (turn.memory_review) {
      const active = this.db
        .prepare("SELECT id FROM memory_reviews WHERE json_extract(data,'$.expires_ms')>? LIMIT 2")
        .all(this.clock())
      if (active.length === 1 && active[0].id === turn.memory_review.id) return 'memory'
    } else if (turn.proposal) {
      const reviews = this.pending()
      if (reviews.length === 1 && reviews[0].id === turn.id) return 'edit'
    }
  }
  pending() {
    const now = Date.now()
    return this.db
      .prepare(
        `SELECT t.data FROM decisions d JOIN turns t ON d.turn_id=t.id
        LEFT JOIN discovery r ON r.key='review:'||d.id
        WHERE json_extract(t.data,'$.trace.started_ms')>?
          AND coalesce(json_extract(r.data,'$.expires'),?)>?
        ORDER BY d.rowid DESC LIMIT 3`,
      )
      .all(now - 900000, now + 900000, now)
      .map((r) => JSON.parse(String(r.data)) as ChatTurn)
  }
  tool(id: string): TempToolState | undefined {
    const row = this.db.prepare('SELECT data FROM temp_tools WHERE id=?').get(id)
    return row ? JSON.parse(String(row.data)) : undefined
  }
  toolCounts() {
    const rows = this.db
      .prepare("SELECT json_extract(data,'$.kind') AS kind,count(*) AS n FROM temp_tools GROUP BY kind")
      .all()
    return new Map(rows.map((x) => [String(x.kind), Number(x.n)]))
  }
  toolStarted(id: string) {
    const row = this.db
      .prepare("SELECT at_ms FROM event_log WHERE target_id=? AND operation='start' ORDER BY seq LIMIT 1")
      .get(id)
    return row ? Number(row.at_ms) : undefined
  }
  turnOperation(turnId: string) {
    const row = this.db
      .prepare(
        "SELECT tool,operation,source,json_extract(result,'$.item_id') AS item FROM event_log WHERE turn_id=? LIMIT 1",
      )
      .get(turnId)
    return row
      ? {
          tool: String(row.tool),
          op: String(row.operation),
          source: String(row.source),
          ...(row.item && typeof row.item === 'string' ? { item: row.item } : {}),
        }
      : undefined
  }
  tools(limit = -1): TempToolState[] {
    return this.db
      .prepare('SELECT data FROM temp_tools ORDER BY rowid DESC LIMIT ?')
      .all(limit)
      .map((r) => JSON.parse(String(r.data)))
  }
  putTool(tool: TempToolState) {
    this.db
      .prepare('INSERT OR REPLACE INTO temp_tools(id,data) VALUES(?,?)')
      .run(tool.id, JSON.stringify(tool))
  }
  toolEvent(
    turnId: string,
    at: number,
    source: 'studio.command' | 'studio.chat' | 'studio.tool' | 'simulation.import',
    tool: string,
    op: string,
    id: string | null,
    params: unknown,
    result: unknown,
  ) {
    this.db
      .prepare(
        'INSERT INTO event_log(turn_id,at_ms,source,tool,operation,target_id,params,result) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(turnId, at, source, tool, op, id, JSON.stringify(params), JSON.stringify(result))
  }
  history(): ChatTurn[] {
    return this.db
      .prepare(
        `SELECT t.data, m.id AS review FROM turns t
        LEFT JOIN memory_reviews m ON m.id=json_extract(t.data,'$.memory_review.id') ORDER BY t.rowid`,
      )
      .all()
      .map((r) => {
        const turn: ChatTurn = JSON.parse(String(r.data))
        // Leave the audit receipt intact, but never advertise spent/expired actions on reload.
        if (turn.pending_task && !this.currentTask(turn)) {
          delete turn.pending_task
          delete turn.suggestions
          delete turn.option_items
        }
        if (turn.memory_review && (!r.review || turn.memory_review.expires_ms <= this.clock()))
          delete turn.memory_review
        return turn
      })
  }
  traces(): ExecutionTrace[] {
    return this.db
      .prepare('SELECT data FROM traces ORDER BY rowid DESC LIMIT 100')
      .all()
      .map((r) => JSON.parse(String(r.data)))
  }
  take(id: string): ChatTurn {
    const r = this.db
      .prepare('SELECT t.data FROM decisions d JOIN turns t ON t.id=d.turn_id WHERE d.id=?')
      .get(id)
    if (!r) {
      const previous = this.db
        .prepare("SELECT data FROM turns WHERE json_extract(data,'$.decision_id')=? LIMIT 1")
        .get(id)
      if (previous) {
        const done: ChatTurn = JSON.parse(String(previous.data))
        throw new Problem(
          409,
          done.version
            ? '这项修改已保存为 v' + done.version.revision + '，请在应用库查看。'
            : '这项修改已取消，未重复执行。',
        )
      }
      throw new Problem(409, '找不到这项修改，请刷新应用库核对当前版本。')
    }
    const turn: ChatTurn = JSON.parse(String(r.data))
    // A card click selects the exact proposal. A spoken acceptance also
    // requires currentTurn, checked separately by confirmation().
    const age = Date.now() - turn.trace.started_ms
    if (age < 0 || age >= 900000) throw new Problem(409, '这份修改已过期，请基于当前版本重新提出修改。')
    this.db.prepare('DELETE FROM decisions WHERE id=?').run(id)
    return turn
  }
  delivery(app_id: string) {
    const row = this.db.prepare('SELECT * FROM deliveries WHERE app=?').get(app_id)
    if (!row) return
    const ticket: Ticket = JSON.parse(String(row.data))
    const sync: SyncStatus = JSON.parse(String(row.status))
    if (sync.status === 'pending' && Date.now() > ticket.expires) {
      return {
        ticket,
        sync: this.finish(ticket, false, '设备回执超时，请重试'),
      }
    }
    return { ticket, sync }
  }
  sync(target: Version, enabled: boolean) {
    if (this.read(target.app_id).revision !== target.revision) throw new Problem(409, '请同步最新版本')
    const open = this.delivery(target.app_id)
    if (open?.sync.status === 'pending' && open.ticket.target.revision === target.revision) return open.sync
    const t = trace()
    const ticket: Ticket = {
      delivery_id: randomUUID(),
      target,
      expires: Date.now() + 90000,
    }
    const sync: SyncStatus = { target, status: 'pending' }
    this.db
      .prepare(
        'INSERT INTO deliveries(app,data,status) VALUES(?,?,?) ON CONFLICT(app) DO UPDATE SET data=excluded.data,status=excluded.status',
      )
      .run(target.app_id, JSON.stringify(ticket), JSON.stringify(sync))
    event(
      t,
      'sync',
      target.app_id + ' v' + target.revision + (enabled ? ' 等待设备拉取' : ' 设备服务未启用'),
      enabled,
    )
    this.log(t)
    return enabled ? sync : this.finish(ticket, false, '设备服务未启用')
  }
  current() {
    this.seen = Date.now()
    for (const r of this.db.prepare('SELECT app FROM deliveries ORDER BY rowid').all()) {
      const d = this.delivery(String(r.app))
      if (d?.sync.status !== 'pending') continue
      const version = this.read(String(r.app))
      if (version.revision === d.ticket.target.revision) return { delivery_id: d.ticket.delivery_id, version }
    }
    return null
  }
  ack(id: string, target: Version, ok: boolean, proof: 'ack' | 'readback' = 'ack') {
    const d = this.delivery(target.app_id)
    if (
      !d ||
      d.ticket.delivery_id !== id ||
      d.ticket.target.revision !== target.revision ||
      this.read(target.app_id).revision !== target.revision
    )
      throw new Problem(409, '回执与投递不匹配')
    if (proof === 'ack' || ok) this.seen = Date.now()
    if (
      (d.sync.status === 'applied' && ok) ||
      (d.sync.status === 'failed' && !ok && d.ticket.expires >= Date.now())
    )
      return d.sync
    if (d.sync.status !== 'pending') throw new Problem(409, '投递已结束')
    return this.finish(
      d.ticket,
      ok,
      proof === 'ack' ? '设备拒绝配置或保存失败' : '构建、推送或设备版本读回失败',
      proof,
    )
  }
  private finish(ticket: Ticket, ok: boolean, reason: string, proof: 'ack' | 'readback' = 'ack') {
    const { target } = ticket
    const { app_id, revision } = target
    const last = this.db.prepare('SELECT applied FROM deliveries WHERE app=?').get(app_id)?.applied
    const sync: SyncStatus = ok
      ? { target, status: 'applied', proof }
      : {
          target,
          status: 'failed',
          error: reason,
          ...(last ? { lastApplied: { app_id, revision: Number(last) } } : {}),
        }
    this.db
      .prepare('UPDATE deliveries SET status=?,applied=coalesce(?,applied) WHERE app=?')
      .run(JSON.stringify(sync), ok ? revision : null, app_id)
    const t = trace()
    t.started_ms = ticket.expires - 90000
    event(
      t,
      ok ? 'ack' : 'sync',
      app_id + ' v' + revision + ' ' + (ok ? '设备确认 ' + proof : reason),
      ok,
      t.started_ms,
    )
    this.log(t)
    return sync
  }
}
