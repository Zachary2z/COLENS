import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { MemoryReview, Preference, PreferenceChange } from '@lensforge/core'
import { Problem, Store } from './store.ts'

const label = z.string().trim().min(1).max(40)
export const preferenceInput = z.strictObject({
  scope: label,
  key: label,
  value: z.string().trim().min(1).max(160),
})
const identity = { id: z.uuid(), revision: z.int().positive() }
export const preferenceRequest = z.union([
  z.strictObject({ action: z.literal('set'), data: preferenceInput, confirm: z.literal(true) }),
  z.strictObject({ action: z.literal('set'), data: preferenceInput, confirm: z.literal(true), ...identity }),
  z.strictObject({ action: z.literal('delete'), confirm: z.literal(true), ...identity }),
  z.strictObject({ review_id: z.uuid(), accept: z.boolean() }),
])
export const memoryChoice = z.discriminatedUnion('action', [
  z.strictObject({ kind: z.literal('memory'), action: z.literal('list') }),
  z.strictObject({ kind: z.literal('memory'), action: z.literal('set'), data: preferenceInput }),
  z.strictObject({ kind: z.literal('memory'), action: z.literal('delete'), scope: label, key: label }),
])
export function preferences(store: Store): Preference[] {
  return store.db
    .prepare('SELECT data FROM user_preferences ORDER BY rowid DESC')
    .all()
    .map((r) => JSON.parse(String(r.data)))
}
// A confirmed value is context. Personal determines applicability and cites a row.
export const preferenceGuide =
  'preferences 是已确认的低优先级默认值。preference_candidates 是已确认的候选，不能只看字面是否完全一致，先核对当前用途和范围；不相关则忽略，可能适用但不确定或有冲突就询问，不替用户决定。当前明确要求优先，临时要求不改长期偏好。查询惯例时只回答相关的已确认值。缺证据请具体询问，不断言从未提供。偏好本身不授权操作。'

// Bind indices to the very same snapshot exposed to the model. Never send row IDs.
export function preferenceSnapshot(store: Store, personal = false, rows = preferences(store)) {
  const display = ({ scope, key, value }: Preference) => ({ scope, key, value })
  const defaults = rows
    .filter((x) => (personal || x.scope === '*') && rows.filter((y) => x.key === y.key).length === 1)
    .slice(0, 6)
  const hints = rows.length <= 6 ? rows.filter((x) => !defaults.includes(x)) : []
  return {
    rows: [...defaults, ...hints],
    context: {
      preferences: defaults.map(display),
      ...(hints.length ? { preference_candidates: hints.map(display) } : {}),
    },
  }
}
export function changeMemory(store: Store, change: PreferenceChange, source: Preference['source']) {
  const rows = preferences(store)
  const current = rows.find((p) => p.id === change.id)
  if (change.id && (!current || current.revision !== change.revision))
    throw new Problem(409, '偏好已变化，请刷新后确认')
  if (change.action === 'delete') {
    store.db.prepare('DELETE FROM user_preferences WHERE id=?').run(change.id)
    return
  }
  const data = preferenceInput.parse(change.data)
  if (rows.some((p) => p.scope === data.scope && p.key === data.key && p.id !== change.id))
    throw new Problem(409, '该偏好已存在，请按当前版本修改')
  const next: Preference = {
    ...data,
    id: current?.id ?? randomUUID(),
    revision: (current?.revision ?? 0) + 1,
    source,
    updated_ms: store.clock(),
  }
  store.db.prepare('INSERT OR REPLACE INTO user_preferences VALUES(?,?)').run(next.id, JSON.stringify(next))
  return next
}
export function memoryReply(store: Store, choice: z.infer<typeof memoryChoice>, text: string) {
  const rows = preferences(store)
  if (choice.action === 'list')
    return {
      message: rows.length
        ? rows.map((p) => p.scope + ' · ' + p.key + ' = ' + p.value).join('\n')
        : '还没有已确认的偏好。',
    }
  const { scope, key } = choice.action === 'set' ? choice.data : choice
  const current = rows.find((p) => p.scope === scope && p.key === key)
  if (!current && choice.action === 'delete') return { message: '没有找到这项偏好，请核对适用范围和名称。' }
  const ref = current ? { id: current.id, revision: current.revision } : undefined
  const change: MemoryReview['change'] =
    choice.action === 'delete' ? { action: 'delete', ...ref! } : { action: 'set', data: choice.data, ...ref }
  const review: MemoryReview = { id: randomUUID(), expires_ms: store.clock() + 900000, change }
  store.db.prepare('INSERT INTO memory_reviews VALUES(?,?)').run(review.id, JSON.stringify(review))
  const detail = choice.action === 'delete' ? '删除 ' + current!.value : '设为 ' + choice.data.value
  return {
    message: '请确认长期偏好「' + scope + ' · ' + key + '」' + detail + '。尚未更改。',
    memory_review: review,
  }
}
export function decideMemory(store: Store, id: string, accept: boolean) {
  const row = store.db.prepare('SELECT data FROM memory_reviews WHERE id=?').get(id)
  const review: MemoryReview | undefined = row && JSON.parse(String(row.data))
  if (!review || review.expires_ms <= store.clock()) throw new Problem(409, '偏好确认已处理或过期')
  if (accept) changeMemory(store, { ...review.change, confirm: true }, 'chat')
  store.db.prepare('DELETE FROM memory_reviews WHERE id=?').run(id)
}
export function updatePreferences(store: Store, body: unknown) {
  const request = preferenceRequest.parse(body)
  return store.atomic(() => {
    if ('review_id' in request) decideMemory(store, request.review_id, request.accept)
    else changeMemory(store, request, 'settings')
    return preferences(store)
  })
}

// Preference management turns remain in visible history, never as inferred defaults.
export function memoryTurn(turn: { trace: { events: { step: string; detail: string }[] } }) {
  return turn.trace.events.some((e) => e.step === 'decision' && e.detail === 'memory')
}
