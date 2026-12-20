import type { AppReference, TempCommand, TempToolView } from './personal.js'
import type { AppVersion, Issue, StudioApi, Version } from './contracts.js'
import type { Review } from './update.js'

export type TraceEvent = {
  role?: 'personal' | 'builder'
  enable_thinking?: boolean
  reasoning_effort?: string
  thinking_budget?: number
  returned_model?: string
  finish_reason?: string
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    reasoning_tokens?: number
    cached_tokens?: number
  }
  model?: string
  reason?: import('./proactive.js').DiscoveryReason
  step:
    | 'model'
    | 'read_app'
    | 'validate_and_simulate_app'
    | 'repair'
    | 'guard'
    | 'save'
    | 'sync'
    | 'ack'
    | 'decision'
    | 'tool'
    | 'find_apps'
  at_ms: number
  duration_ms: number
  ok: boolean
  detail: string
  issues?: Issue[]
}
export type ExecutionTrace = {
  repairs?: number
  outcome?: string
  id: string
  started_ms: number
  duration_ms: number
  model?: string
  events: TraceEvent[]
}
export type ChatInput = {
  text: string
  tool?: TempCommand
  app_id?: string
  intent?: 'auto' | 'create' | 'modify' | 'open'
}
export type Decision = { proposal_id: string; accept: boolean }
export type ChatTurn = {
  id: string
  at_ms: number
  request: ChatInput
  kind:
    | 'answer'
    | 'clarify'
    | 'unsupported'
    | 'opened'
    | 'created'
    | 'modified'
    | 'confirm'
    | 'cancelled'
    | 'error'
  message: string
  /** Only Personal-authored text is attributed to the assistant. Absent on legacy turns. */
  message_source?: 'personal' | 'system'
  suggestions?: string[]
  memory_review?: import('./proactive.js').MemoryReview
  pending_task?: { intent: 'create' | 'modify'; request: string; target?: Version }
  tools?: TempToolView[]
  referenced_apps?: AppReference[]
  choices?: Version[]
  version?: AppVersion
  decision_id?: string
  proposal?: { id: string; review: Review }
  trace: ExecutionTrace
}
export type VersionEntry = { version: AppVersion; created_ms: number; diff: Review['diff']; trace_id: string }
export type Health = {
  ok: true
  model_enabled: boolean
  model_exhausted?: boolean
  device_online: boolean
  data_delivery?: Partial<Record<import('./data.js').DataQuery['source'], 'web' | 'snapshot' | 'dynamic'>>
  nba_replay?: { simulated: true; playing: boolean; step: number; step_ms: number }
}
export type ApiError = { error: string; message: string }
export interface ProductApi extends StudioApi {
  health(): Promise<Health>
  chat(input: ChatInput): Promise<ChatTurn>
  decide(input: Decision): Promise<ChatTurn>
  history(): Promise<ChatTurn[]>
  versions(app_id: string): Promise<VersionEntry[]>
  traces(): Promise<ExecutionTrace[]>
}

export interface PersonalApi extends ProductApi {
  listTools(): Promise<TempToolView[]>
}
