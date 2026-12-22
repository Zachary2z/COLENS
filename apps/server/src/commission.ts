import { delta, type Work } from './revisions.ts'
import {
  queryArguments,
  sourceId,
  dataSpec,
  dataCapacity,
  type QueryMode,
  type Capability,
  type ChatTurn,
} from '@lensforge/core'
import { z } from 'zod'
import { directory, toolCatalog } from './directory.ts'
import { sourceIds, dataCatalog, refreshAccess, dataDelivery, deliveryFacts } from './capabilities.ts'
import { subjectAnswer, type DataSource } from './dataGuard.ts'
import type { BuildTask } from './personal.ts'
import type { Store } from './store.ts'
import { preferences } from './memory.ts'

// The server owns the current turn. Legacy echoes are inert metadata.
const destination = z.enum(['device', 'web', 'both', 'unspecified'])
// Optional, non-executable questions. Only the current state selects a slot.
const question = z.string().trim().min(1).max(320)
export const dialogue = z.strictObject({
  subject: question.optional(),
  fields: question.optional(),
  proposal: question.optional(),
  web: question.optional(),
  retry: question.optional(),
  approval: question.optional(),
  material: question.optional(),
})
export const scopeFields = {
  dialogue: dialogue.optional(),
  destination: destination.optional(),
  exclude: z
    .array(z.enum(['device', 'web']))
    .max(2)
    .optional(),
  scope: z.enum(['save', 'preview', 'once', 'unspecified']).optional(),
  evidence: z.string().optional(),
  source: sourceId.optional(),
}
export const citation = z.strictObject({
  ref: z.string().min(1).max(16),
  speaker: z.enum(['user', 'answer']).default('user'),
  quote: z.string().trim().min(1).max(1200),
})
export const materials = z.array(citation).min(1).max(32).optional()
export const queryMode = sourceId
export const projectionFields = {
  params: queryArguments.optional(),
  range: queryMode.optional(),
  fields: z
    .array(
      z.union([
        z.string(),
        z.strictObject({ id: z.string(), quote: z.string().optional() }).transform((f) => f.id),
      ]),
    )
    .min(1)
    .max(dataCapacity)
    .optional(),
}
export type PendingChoiceOption = {
  ref: string
  label: string
  patch: Record<string, unknown>
  slot?: string
}
export const resumeDecision = z.strictObject({
  ...projectionFields,
  kind: z.literal('resume_builder'),
  query_ref: z.uuid().optional(),
  choice_ref: z.string().min(1).max(16).optional(),
  // An explicit fidelity flag on supplied items gives no permission to proceed.
  material: z.literal('verbatim').optional(),
  materials,
  items: z.array(z.string().trim().min(1)).min(1).max(32).optional(),
  resolutions: z
    .array(
      z.strictObject({
        ref: z.string(),
        action: z.enum(['withdraw', 'replace']),
        quote: z.string().min(1).optional(),
      }),
    )
    .min(1)
    .max(8)
    .optional(),
  task: z.enum(['current', 'previous']).optional(),
  revision: z.number().int().positive().optional(),
  changes: z.array(delta).min(1).max(8).optional(),
  ...scopeFields,
  relation: z.enum(['supply', 'correct', 'resume', 'retry', 'cancel', 'accept', 'pause']).optional(),
  subject: z.string().trim().min(1).max(80).optional(),
})
export type Resume = z.infer<typeof resumeDecision>
export type Scope = Pick<Resume, 'dialogue' | 'destination' | 'exclude' | 'scope' | 'source'>
export type IssueRef = { input: string; changes?: Resume['changes']; base: number; ref?: string }
export function unresolved(state: PendingBuild): IssueRef[] {
  return (
    state.unresolved ?? (state.conflict ? [{ ...state.conflict, ref: state.conflict.ref ?? state.id }] : [])
  )
}
export type PendingBuild = {
  id: string
  /** Stable task identity across turns/revisions of the same task. */
  taskId?: string
  /** Server-issued identity for the currently offered executable action/step. */
  grantId?: string
  /** Explicit execution permission state, decoupled from conversation history ordering. */
  grantStatus?: 'active' | 'revoked' | 'consumed'
  /** Turn IDs that displayed the current grant/candidate set (for seen_turn_id verification). */
  displayTurnIds?: string[]
  suspended?: PendingBuild
  conflict?: IssueRef
  unresolved?: IssueRef[]
  task?: BuildTask
  query?: DataSource
  expires?: number
  mode?: 'choice' | 'approval'
  work?: Work
  step?: 'proposal' | 'fields' | 'subject' | 'web' | 'retry' | 'approval' | 'material'
  subject?: string
  choices?: PendingChoiceOption[]
  choiceRef?: string
  choiceSlot?: string
  choiceExpires?: number
  web?: boolean
  // Snapshot of the actual offer, distinct from the initial user preference.
  offered?: {
    space: 'simulation' | 'library'
    destination?: Scope['destination']
    effect: 'preview' | 'save'
    button: string
  }
  another?: boolean
  origin?: string
  reviewRequired?: boolean
  defaultId?: string
  /** True only when explicitly paused, switched away, or superseded by another task (NOT on casual aside). */
  paused?: boolean
}
const CONSUMED_ACTIONS_KEY = 'consumed_actions'
const MAX_CONSUMED_ACTIONS = 128

export function isActionConsumed(store: Store, actionId?: string): boolean {
  if (!actionId) return false
  const list = store.meta<string[]>(CONSUMED_ACTIONS_KEY)
  return Array.isArray(list) && list.includes(actionId)
}
export function consumeAction(store: Store, actionId: string): boolean {
  const list = store.meta<string[]>(CONSUMED_ACTIONS_KEY) ?? []
  if (list.includes(actionId)) return false
  const next = list.length >= MAX_CONSUMED_ACTIONS ? [...list.slice(-(MAX_CONSUMED_ACTIONS - 1)), actionId] : [...list, actionId]
  store.putMeta(CONSUMED_ACTIONS_KEY, next)
  return true
}
/** Revoke current step execution grant (e.g. on casual aside) while keeping task material/candidates continuable. */
export function revokeDraftGrant(store: Store) {
  const state = store.meta<PendingBuild>('pending_build')
  if (!state) return
  if (state.grantStatus === 'revoked' && !state.offered && state.reviewRequired) return
  store.putMeta('pending_build', {
    ...state,
    grantStatus: 'revoked',
    offered: undefined,
    web: undefined,
    reviewRequired: true,
  })
}
/** Explicitly pause/retire the current draft (e.g. switch/pause/new task/open/tool). */
export function pauseDraft(store: Store) {
  const state = store.meta<PendingBuild>('pending_build')
  if (!state) return
  if (state.paused && state.grantStatus === 'revoked' && !state.offered) return
  store.putMeta('pending_build', {
    ...state,
    paused: true,
    grantStatus: 'revoked',
    offered: undefined,
    web: undefined,
    reviewRequired: true,
  })
}
export function markDraftGrantConsumed(store: Store, grantId?: string) {
  const state = store.meta<PendingBuild>('pending_build')
  if (!state) return
  if (grantId && state.grantId && state.grantId !== grantId) return
  store.putMeta('pending_build', {
    ...state,
    grantStatus: 'consumed',
    offered: undefined,
  })
}
/** Record that a rejection/re-display turn showed the same active grant/choices WITHOUT altering grantStatus, paused, id, or expires. */
export function noteDraftDisplayTurn(store: Store, turnId: string) {
  const state = store.meta<PendingBuild>('pending_build')
  if (!state) return
  const existing = state.displayTurnIds ?? [state.id]
  if (existing.includes(turnId)) return
  store.putMeta('pending_build', {
    ...state,
    displayTurnIds: [...existing.slice(-15), turnId],
  })
}
export function handoffState(store: Store, turn: ChatTurn) {
  const saved = store.meta<PendingBuild>('pending_build')
  return saved?.id === turn.id ? saved : undefined
}
export function draft(store: Store) {
  const state = store.meta<PendingBuild>('pending_build')
  if (!state) return
  const turn = store.receipt(state.id)
  if (!turn?.pending_task) return
  const expires = Math.min(state.expires ?? Infinity, turn.trace.started_ms + 900000)
  if (Date.now() < turn.trace.started_ms) return
  const target = turn.pending_task.target
  if (target && !store.list().some((x) => x.app_id === target.app_id && x.revision === target.revision))
    return
  const withinDeadline = Date.now() < expires
  const continuable = withinDeadline && !state.paused && state.grantStatus !== 'consumed'
  const grantActive =
    state.grantStatus !== undefined
      ? state.grantStatus === 'active' && !isActionConsumed(store, state.grantId)
      : store.currentTask(turn)
  const active = continuable && grantActive
  return {
    turn,
    state,
    taskId: state.taskId ?? state.id,
    expires,
    active,
    continuable,
  }
}
// A Data binding is singular. The list is a domain of choices, never a selection.
export function selection(source: DataSource) {
  const spec = dataSpec(source)
  if (!spec?.objects) return undefined
  return { required: 1, ids: spec.objects, values: Object.values(spec.objects).map((x) => x.label) }
}
export function capabilityCatalog(available: readonly Capability[], simulation: boolean) {
  const ids = sourceIds(available)
  const { local, lookup } = toolCatalog(available, ids)
  return {
    local,
    lookup,
    sources: Object.fromEntries(
      ids.map((k) => {
        const mode = simulation ? 'preview' : (dataDelivery(available, k) ?? 'web')
        const refresh = refreshAccess(available, k, simulation)
        return [
          k,
          {
            origin: directory(available)?.access(k)?.origin ?? 'api',
            bind: true,
            lookup: !!directory(available)?.access(k)?.lookup,
            execution: 'data.refresh',
            effect: 'read_only',
            delivery: mode,
            capabilities: deliveryFacts(mode, refresh),
            refresh,
            selection: selection(k),
            ...dataCatalog(k),
          },
        ]
      }),
    ),
  }
}
export function environment(
  available: readonly Capability[],
  store: Store,
  catalog = capabilityCatalog(available, store.simulation),
) {
  return {
    space: store.simulation ? 'simulation' : 'library',
    chat_delivery: false,
    direct_lookup: Object.keys(catalog.lookup).length > 0,
    lookups: catalog.lookup,
    sync: !store.simulation && !!('publicDataPush' in available && available.publicDataPush),
    sources: catalog.sources,
  }
}
export function subjectLabel(source: DataSource, id: string) {
  return dataSpec(source)?.objects?.[id]?.label ?? id
}
export function defaultObject(store: Store, source: DataSource, choice?: BuildTask['preference']) {
  if (!choice) return
  const row = preferences(store).find((p) => p.id === choice.id && p.revision === choice.revision)
  if (row) return subjectAnswer(source, row.value)
}
export function describeDraft(store: Store, ref: (id?: string) => string | undefined) {
  const d = draft(store)
  if (!d) return
  const { state, turn, active, continuable } = d
  const q = state.query
  const paused = state.suspended
  const choicesActive =
    continuable &&
    state.step === 'subject' &&
    !!state.choices?.length &&
    (state.choiceExpires === undefined || store.clock() < state.choiceExpires)
  return {
    previous: paused
      ? {
          original: paused.origin,
          revision: paused.work?.revision ?? 1,
          permission: 'none',
          subject: paused.subject,
          fields: paused.work?.fields,
        }
      : undefined,
    status: active ? 'active' : 'paused',
    continuable,
    ref: choicesActive ? (state.choiceRef ?? turn.id) : active ? turn.id : undefined,
    operation: turn.pending_task!.intent,
    target: ref(turn.pending_task!.target?.app_id),
    target_revision: turn.pending_task!.target?.revision,
    remaining_ms: Math.max(0, d.expires - Date.now()),
    original: state.origin ?? turn.pending_task!.request,
    request: turn.pending_task!.request,
    question: turn.message,
    step: state.step ?? 'material',
    choices: active ? turn.suggestions : undefined,
    candidates: choicesActive
      ? state.choices!.map(({ ref, label }) => ({ ref, label }))
      : undefined,
    choice_slot: choicesActive ? state.choiceSlot : undefined,
    source: q,
    subject: state.subject,
    params: state.work?.partial,
    revision: state.work?.revision ?? 1,
    fields: state.work?.fields,
    range: state.work?.range,
    defaulted: state.work?.defaulted,
    excluded_subjects: state.work?.excludedSubjects,
    retained: state.work?.keep,
    excluded: state.work?.excluded,
    changes: state.work?.history,
    dispositions: state.work?.dispositions,
    choice: state.mode,
    offered: active ? state.offered : undefined,
    destination: state.task?.destination,
    exclude: state.task?.exclude,
    scope: state.task?.scope,
    conflict: state.conflict,
    unresolved: unresolved(state),
    invitation:
      state.step === 'proposal'
        ? {
            operation: turn.pending_task!.intent,
            changes: state.work?.history.flatMap((h) => h.changes),
            effect: turn.pending_task!.target ? 'review_diff' : 'review_requirements',
            accepts: ['accept', 'correct', 'cancel'],
          }
        : undefined,
    permission: active && !state.conflict ? 'current_step_only' : 'none',
    review_required: !!state.reviewRequired || !active,
    previous_result: turn.kind,
  }
}
export function objectFromReply(source: DataSource, reply: Resume) {
  if (!reply.subject) return
  return subjectAnswer(source, reply.subject)
}
export function validScope(scope: Scope) {
  const { destination: d, exclude = [] } = scope
  return !(
    exclude.length === 2 ||
    (d === 'both' && exclude.length) ||
    (d && d !== 'unspecified' && d !== 'both' && exclude.includes(d))
  )
}
export const webChoice = '保存到网页并预览'
export const retryChoice = '按原要求重试'
export const approvalChoice = '确认按此方案保存'

export const previewChoice = '生成模拟预览'
