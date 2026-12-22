import { sources, type DataNotice, type DataSlot, type DataResult } from './data.js'
import type { AppConfig, Component, Variable } from './schema.js'
export type { AppConfig, Component, Variable }

export const limits = {
  name: 20,
  label: 10,
  action: 8,
  alert: 28,
  step: 24,
  page: 60,
  item: 10,
  visibleRows: 3,
  entries: 32,
  actionSteps: 16,
} as const

const operations = {
  'data.refresh': { anyOf: ['data'], fields: '只读刷新，无参数' },
  'state.reset': { anyOf: ['state'], fields: 'key:整数状态ID，恢复配置初值，不清除历史' },
  'state.increment': { anyOf: ['state'], fields: 'key,value:非零整数' },
  'step.next': { anyOf: ['steps'], fields: 'steps_key' },
  'step.previous': { anyOf: ['steps'], fields: 'steps_key' },
  'timer.start': { anyOf: ['timer'], fields: 'timer_id' },
  'timer.toggle': { anyOf: ['timer'], fields: 'timer_id' },
  'timer.reset': { anyOf: ['timer'], fields: 'timer_id' },
  'content.next': { anyOf: ['text', 'list'], fields: 'key' },
  'content.previous': { anyOf: ['text', 'list'], fields: 'key' },
  'list.toggle': { anyOf: ['list'], fields: 'key' },
  'alert.show': { anyOf: ['alert'], fields: 'message,可选param对应一个{value}占位符' },
  'log.append': { anyOf: ['storage'], fields: 'event:事件ID,payload_keys:[状态ID]' },
} as const

export const registry = {
  limits,
  sources,
  components: {
    Data: { capability: 'data', fields: 'field:注册字段ID' },
    Metric: { capability: 'state', fields: 'key:状态ID,label,show_max?:布尔' },
    Timer: { capability: 'timer', fields: 'timer_id,label' },
    Step: { capability: 'steps', fields: 'steps_key' },
    Text: { capability: 'text', fields: 'key:pages状态ID' },
    List: { capability: 'list', fields: 'key:list状态ID' },
  },
  layouts: {
    dual_metric: { left: ['Metric', 'Timer', 'Data'], right: ['Metric', 'Timer', 'Data'] },
    single_focus: { content: ['Text', 'Metric', 'Timer', 'Data'] },
    metric_list: { left: ['Metric'], right: ['List'] },
    step_card: { content: ['Step'], timer: ['Timer'] },
  },
  inputs: ['primary', 'next', 'previous', 'back'],
  operations: Object.keys(operations) as (keyof typeof operations)[],
  operationSpecs: operations,
  variables: {
    integer: { capability: 'state', fields: 'initial:整数,min:整数,max:整数或{param:"上限参数名"}' },
    steps: { capability: 'steps', fields: 'initial:[{id,title,duration:正整数秒}]' },
    pages: { capability: 'text', fields: 'initial:[{id,text}]' },
    list: { capability: 'list', fields: 'initial:[{id,text,checked?:布尔}]' },
  },
  events: ['timer.<id>.finished'],
  reserved: {
    layouts: [],
    components: ['Progress', 'Action', 'Icon'],
  },
  capabilities: ['display', 'input', 'state', 'timer', 'steps', 'storage', 'alert', 'text', 'list', 'data'],
} as const
export type Capability = (typeof registry.capabilities)[number]
export type Input = keyof AppConfig['input_bindings']
export type Version = { app_id: string; revision: number }
export type AppVersion = Version & { config: AppConfig }
export type SyncStatus =
  | { status: 'preview'; app_id: string }
  | { status: 'saved' | 'pending'; target: Version }
  | { status: 'applied'; target: Version; proof: 'ack' | 'readback' }
  | { status: 'failed'; target: Version; error: string; lastApplied?: Version }
export interface ConfigTransport {
  load(app_id: string): Promise<unknown>
  report(status: SyncStatus): Promise<void>
}
export type TimerState =
  | { status: 'Running'; deadline_ms: number; cycle_ms?: number }
  | { status: 'Paused'; remaining_ms: number; cycle_ms?: number }
  | { status: 'Idle' | 'Finished' }
export type RuntimeState = Version & {
  values: Record<string, number>
  timers: Record<string, TimerState>
  checked?: Record<string, string[]>
  alert?: { message: string; until_ms: number; timer_id?: string; state_key?: string }
}
export type UserData = Version & { event: string; at_ms: number; payload: Record<string, number> }
export type Snapshot = { version: AppVersion; state: RuntimeState }
export interface SnapshotStore {
  read(app_id: string): Promise<Snapshot | null>
  write(snapshot: Snapshot): Promise<void>
}
// Scoped to one connected device. The Studio reads saved revisions and observed sync state separately.
export type AppSummary = Version & {
  delivery?: 'web' | 'snapshot' | 'dynamic' | 'normal'
  name: string
  layout: AppConfig['layout']['preset']
  sync: SyncStatus
}
export interface StudioApi {
  listApps(): Promise<AppSummary[]>
  readApp(app_id: string): Promise<AppVersion>
  sync(target: Version): Promise<SyncStatus>
}
export type SlotValue =
  | DataSlot
  | { type: 'Metric'; label: string; value: number; max?: number }
  | {
      type: 'Timer'
      label: string
      remaining_ms: number
      cycle_ms?: number
      seconds: number
      status: TimerState['status']
    }
  | { type: 'Step'; title: string; position: number; total: number }
  | { type: 'Text'; id: string; title: string; position: number; total: number }
  | {
      type: 'List'
      id: string
      title: string
      position: number
      total: number
      rows: { id: string; text: string; checked: boolean }[]
    }
export type HudView = Version & {
  name: string
  layout: AppConfig['layout']['preset']
  data?: {
    source_id?: string
    subject?: string
    city: string
    source: string
    status: DataResult['status']
    fetched_ms?: number
    notice?: DataNotice
  }
  slots: Partial<Record<Component['slot'], SlotValue>>
  inputs: Input[]
  input_labels: Partial<Record<Input, string>>
  alert?: string
}
export type Frame = { refresh?: true; view: HudView; state: RuntimeState; records: UserData[]; back: boolean }
export type Issue = {
  layer: 'schema' | 'reference' | 'layout' | 'logic' | 'capability' | 'simulation' | 'version'
  path: string
  code: string
  message: string
}
export type Result<T> = { ok: true; value: T } | { ok: false; issues: Issue[] }
