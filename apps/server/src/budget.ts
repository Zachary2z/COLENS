// Cross-process persistent hard budget ledger backed by SQLite transactions.
// Stores sanitized bucket counts and event tags only; never secrets or raw payloads.
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type BudgetCheck = {
  ok: boolean
  count: number
  limit: number
}

export type BudgetSnapshot = {
  counts: Record<string, number>
  events: { seq: number; bucket: string; at_ms: number; detail: string }[]
}

function openLedger(file: string) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS budget_usage(
    bucket TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS budget_events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    bucket TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    detail TEXT NOT NULL
  );`)
  return db
}

export function reserveBudget(file: string, bucket: string, limit: number, detail: string): BudgetCheck {
  if (!Number.isSafeInteger(limit) || limit < 0) throw Error('invalid_budget_limit')
  const db = openLedger(file)
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = db.prepare('SELECT count FROM budget_usage WHERE bucket=?').get(bucket) as
        | { count: number }
        | undefined
      const current = row ? Number(row.count) : 0
      if (current >= limit) {
        db.exec('COMMIT')
        return { ok: false, count: current, limit }
      }
      const next = current + 1
      const now = Date.now()
      db.prepare('INSERT OR REPLACE INTO budget_usage VALUES(?,?,?)').run(bucket, next, now)
      db.prepare('INSERT INTO budget_events(bucket,at_ms,detail) VALUES(?,?,?)').run(
        bucket,
        now,
        detail.slice(0, 120),
      )
      db.exec('COMMIT')
      return { ok: true, count: next, limit }
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  } finally {
    db.close()
  }
}

export function recordBudgetEvent(file: string, bucket: string, detail: string): number {
  const db = openLedger(file)
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = db.prepare('SELECT count FROM budget_usage WHERE bucket=?').get(bucket) as
        | { count: number }
        | undefined
      const next = (row ? Number(row.count) : 0) + 1
      const now = Date.now()
      db.prepare('INSERT OR REPLACE INTO budget_usage VALUES(?,?,?)').run(bucket, next, now)
      db.prepare('INSERT INTO budget_events(bucket,at_ms,detail) VALUES(?,?,?)').run(
        bucket,
        now,
        detail.slice(0, 120),
      )
      db.exec('COMMIT')
      return next
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  } finally {
    db.close()
  }
}

export function readBudget(file: string): BudgetSnapshot {
  const db = openLedger(file)
  try {
    const rows = db.prepare('SELECT bucket, count FROM budget_usage ORDER BY bucket').all() as {
      bucket: string
      count: number
    }[]
    const events = db
      .prepare('SELECT seq, bucket, at_ms, detail FROM budget_events ORDER BY seq ASC')
      .all() as BudgetSnapshot['events']
    return {
      counts: Object.fromEntries(rows.map((r) => [r.bucket, Number(r.count)])),
      events,
    }
  } finally {
    db.close()
  }
}
