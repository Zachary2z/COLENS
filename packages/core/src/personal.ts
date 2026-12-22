import { z } from 'zod'
import type { TimerState, Version } from './contracts.js'

// Chat-only commands. They are not AppConfig operations or device capabilities.
const label = z.string().trim().min(1).max(40)
const text = z.string().trim().min(1).max(400)
const target = { id: z.uuid(), revision: z.int().positive() }
const count = z.int().min(0).max(999999)
const timer = { kind: z.literal('timer') }
const counter = { kind: z.literal('counter') }
const note = { kind: z.literal('note') }
export const tempCommands = {
  timer: z.union([
    z.strictObject({
      ...timer,
      op: z.literal('start'),
      duration_sec: z.int().min(1).max(86400),
      label: label.optional(),
    }),
    z.strictObject({ ...timer, ...target, op: z.enum(['pause', 'resume', 'query', 'cancel']) }),
  ]),
  counter: z.union([
    z.strictObject({
      ...counter,
      op: z.literal('start'),
      value: count,
      label: label.optional(),
      unit: label.max(8).optional(),
    }),
    z.strictObject({ ...counter, ...target, op: z.literal('add'), delta: z.int().min(-999999).max(999999) }),
    z.strictObject({ ...counter, ...target, op: z.literal('set'), value: count }),
    z.strictObject({ ...counter, ...target, op: z.literal('query') }),
  ]),
  note: z.union([
    z.strictObject({ ...note, op: z.literal('start'), title: label.optional(), text }),
    z.strictObject({ ...note, ...target, op: z.literal('append'), text }),
    z.strictObject({ ...note, ...target, op: z.literal('replace'), item_id: z.uuid(), text }),
    z.strictObject({ ...note, ...target, op: z.literal('query') }),
  ]),
}
export const TempCommandSchema = z.union([tempCommands.timer, tempCommands.counter, tempCommands.note])
export type TempCommand = z.infer<typeof TempCommandSchema>
export const ToolActionInputSchema = z.strictObject({
  id: z.uuid(),
  revision: z.int().positive(),
  action_id: z.string().trim().min(1).max(32),
})
export type ToolActionInput = z.infer<typeof ToolActionInputSchema>
export type TempToolAction = { id: string; label: string; primary?: boolean; command: TempCommand }
export type TempNoteItem = { id: string; text: string; created_ms: number }
type ToolIdentity = { id: string; revision: number; updated_ms: number }
export type TempToolState = ToolIdentity &
  (
    | ({ kind: 'timer'; label: string; duration_sec: number } & TimerState)
    | { kind: 'counter'; label: string; value: number; unit?: string }
    | { kind: 'note'; title: string; items: TempNoteItem[] }
  )
export type TempToolView = TempToolState & { actions: TempToolAction[] }
export type AppReference = Version & { name: string; purpose: string; reason?: string }
