import { delta, type Work } from './revisions.ts'
import { sources, dataCapacity, type QueryMode, type Capability, type ChatTurn } from '@lensforge/core'
import { z } from 'zod'
import { dataCatalog, refreshAccess, dataDelivery, sourceEnabled } from './capabilities.ts'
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
  source: z.enum(Object.keys(sources) as [DataSource, ...DataSource[]]).optional(),
}
export const citation = z.strictObject({
  ref: z.string().min(1).max(16),
  speaker: z.enum(['user', 'answer']).default('user'),
  quote: z.string().trim().min(1).max(1200),
})
export const materials = z.array(citation).min(1).max(32).optional()
export const queryMode = z.enum(
  Object.values(sources).flatMap((s) => ('modes' in s ? Object.keys(s.modes) : [])) as [
    QueryMode,
    ...QueryMode[],
  ],
)
export const projectionFields = {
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
export const resumeDecision = z.strictObject({
  ...projectionFields,
  kind: z.literal('resume_builder'),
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
  return {
    turn,
    state,
    expires,
    active: Date.now() < expires && store.currentTask(turn),
  }
}
// A Data binding is singular. The list is a domain of choices, never a selection.
export function selection(source: DataSource) {
  const s = sources[source]
  return {
    required: 1,
    ids:
      'teams' in s
        ? Object.fromEntries(Object.entries(s.teams).map(([id, t]) => [id, { label: t.label, name: t.name }]))
        : Object.fromEntries(Object.keys(s.cities).map((id) => [id, { label: id }])),
    values: 'teams' in s ? Object.values(s.teams).map((x) => x.label) : Object.keys(s.cities),
  }
}
export function environment(available: readonly Capability[], store: Store) {
  return {
    space: store.simulation ? 'simulation' : 'library',
    chat_delivery: false,
    direct_lookup: false,
    sync: !store.simulation && !!('publicDataPush' in available && available.publicDataPush),
    sources: Object.fromEntries(
      (Object.keys(sources) as DataSource[])
        .filter((k) => sourceEnabled(available, k))
        .map((k) => [
          k,
          {
            delivery: store.simulation ? 'preview' : dataDelivery(available, k),
            refresh: refreshAccess(available, k, store.simulation),
            selection: selection(k),
            ...dataCatalog(k),
          },
        ]),
    ),
  }
}
export function subjectLabel(source: DataSource, id: string) {
  const s = sources[source]
  return 'teams' in s ? (s.teams[id as keyof typeof s.teams]?.label ?? id) : id
}
export function defaultObject(store: Store, source: DataSource, choice?: BuildTask['preference']) {
  if (!choice) return
  const row = preferences(store).find((p) => p.id === choice.id && p.revision === choice.revision)
  if (row) return subjectAnswer(source, row.value)
}
export function describeDraft(store: Store, ref: (id?: string) => string | undefined) {
  const d = draft(store)
  if (!d) return
  const { state, turn, active } = d
  const q = state.query
  const paused = state.suspended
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
    operation: turn.pending_task!.intent,
    target: ref(turn.pending_task!.target?.app_id),
    target_revision: turn.pending_task!.target?.revision,
    remaining_ms: Math.max(0, d.expires - Date.now()),
    original: state.origin ?? turn.pending_task!.request,
    request: turn.pending_task!.request,
    question: turn.message,
    step: state.step ?? 'material',
    choices: active ? turn.suggestions : undefined,
    source: q,
    subject: state.subject,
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
