import type { AppVersion, Version } from './contracts.js'
import type { ExecutionTrace, PersonalApi } from './studio.js'
import type { Review } from './update.js'
import type { TempCommand } from './personal.js'

export type PreferenceInput = { scope: string; key: string; value: string }
export type Preference = PreferenceInput & {
  id: string
  revision: number
  source: 'settings' | 'chat' | 'behavior'
  updated_ms: number
}
type PreferenceDraft =
  | { action: 'set'; data: PreferenceInput; id?: string; revision?: number }
  | { action: 'delete'; id: string; revision: number }
export type PreferenceChange = PreferenceDraft & { confirm: true }
export type MemoryReview = { id: string; expires_ms: number; change: PreferenceDraft }
export type DiscoverySettings = {
  repeats: number
  short_minutes: number
  history_days: number
  defer_hours: number
  reject_days: number
}
export const discoveryPresets: Record<'daily' | 'quick', DiscoverySettings> = {
  daily: { repeats: 3, short_minutes: 30, history_days: 7, defer_hours: 24, reject_days: 7 },
  quick: { repeats: 2, short_minutes: 30, history_days: 7, defer_hours: 24, reject_days: 7 },
}
export type HistoryInput = { at_ms: number; command: TempCommand }
export type DiscoveryReason =
  | 'busy'
  | 'no_candidate'
  | 'combination_pending'
  | 'model_quiet'
  | 'invalid_protocol'
  | 'invalid_evidence'
  | 'unsupported_capability'
  | 'purpose_mismatch'
  | 'ambiguous_target'
  | 'cooldown'
  | 'already_considered'
  | 'model_error'
  | 'validation_failed'
  | 'stale_version'
  | 'offered'
  | 'preview'
  | 'saved'
  | 'opened'
  | 'remembered'
  | 'rejected'
  | 'deferred'
export type DiscoveryDecision = {
  failure_code?: 'local_budget_exhausted' | 'internal_error' | 'model_unavailable'
  reason: DiscoveryReason
  at_ms: number
  source: 'goal' | 'behavior' | 'feedback'
  trace_id?: string
  retryable?: boolean
}
export type ObservedAction = { op: string; params: Record<string, number | string> }
export type DiscoveryCandidate = {
  sequence: string
  scope?: string
  count: number
  threshold: number
  window: string
  stable: ObservedAction[]
  eligible: boolean
  imported_events: number
  cooldown_until_ms?: number
}
export type SimulationSeed = {
  action: 'seed'
  preset?: 'daily' | 'quick'
  settings?: Partial<DiscoverySettings>
  now_ms?: number
  events?: HistoryInput[]
  preferences?: PreferenceInput[]
  apps?: AppVersion[]
  feedback?: { action: 'reject' | 'defer'; at_ms: number; sequence: string[]; scope?: string }[]
}
export type SimulationInput =
  | SimulationSeed
  | { action: 'reset' }
  | { action: 'advance'; minutes: number }
  | { action: 'configure'; preset?: keyof typeof discoveryPresets; settings?: Partial<DiscoverySettings> }
  | { action: 'import'; events: HistoryInput[] }
export type DiscoveryState = {
  simulation: boolean
  now_ms: number
  settings: DiscoverySettings
  evidence_count: number
  candidates?: DiscoveryCandidate[]
  recent?: (ObservedAction & {
    at_ms: number
    source: 'studio.chat' | 'studio.command' | 'studio.tool' | 'simulation.import'
  })[]
  cooldowns?: { action: 'reject' | 'defer' | 'accept'; until_ms: number; sequence?: string; scope?: string }[]
  last_decision?: DiscoveryDecision
}
export type Suggestion = {
  id: string
  revision: number
  status: 'offered' | 'preview'
  source: 'goal' | 'behavior'
  action: 'open' | 'modify' | 'create' | 'preference'
  evidence: string
  benefit: string
  brief: string
  expires_ms: number
  target?: Version & { name: string }
  preference?: PreferenceInput
  preview?: { candidate: AppVersion; diff: Review['diff']; trace: ExecutionTrace }
}
export type SuggestionInput = { id: string; revision: number } & (
  { action: 'try' | 'accept' | 'defer' | 'reject' } | { action: 'adjust'; text: string }
)
export type SuggestionResult = {
  status: 'quiet' | 'offered' | 'preview' | 'saved' | 'opened' | 'deferred' | 'rejected' | 'remembered'
  suggestion?: Suggestion
  version?: AppVersion
  preference?: Preference
  reason?: DiscoveryReason
  trace?: ExecutionTrace
}
export interface ProactiveApi extends PersonalApi {
  discovery(): Promise<DiscoveryState>
  check(input: { idle: boolean; retry?: boolean }): Promise<SuggestionResult>
  feedback(input: SuggestionInput): Promise<SuggestionResult>
  preferences(): Promise<Preference[]>
  preference(input: PreferenceChange | { review_id: string; accept: boolean }): Promise<Preference[]>
  simulate(input: SimulationInput): Promise<DiscoveryState>
}
