import { progress } from './progress.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  tempCommands,
  type TempCommand,
  type TempToolAction,
  type TempToolState,
  type TempToolView,
  type ToolActionInput,
  type ChatTurn,
} from '@lensforge/core'
import { event, Problem, trace, type Store } from './store.ts'

type Kind = TempCommand['kind']
type State<K extends Kind> = Extract<TempToolState, { kind: K }>
type Command<K extends Kind> = Extract<TempCommand, { kind: K }>
const invalid = (message: string): never => {
  throw new Problem(409, message)
}

function timer(cmd: Command<'timer'>, now: number, old?: State<'timer'>): State<'timer'> {
  if (cmd.op === 'start')
    return {
      kind: 'timer',
      id: randomUUID(),
      revision: 1,
      updated_ms: now,
      label: cmd.label ?? '倒计时',
      duration_sec: cmd.duration_sec,
      status: 'Running',
      deadline_ms: now + cmd.duration_sec * 1000,
    }
  if (!old) return invalid('请先开始倒计时。')
  if (cmd.op === 'query') return old
  const base = {
    kind: old.kind,
    id: old.id,
    label: old.label,
    duration_sec: old.duration_sec,
    revision: old.revision + 1,
    updated_ms: now,
  }
  if (cmd.op === 'pause' && old.status === 'Running')
    return { ...base, status: 'Paused', remaining_ms: old.deadline_ms - now }
  if (cmd.op === 'resume' && old.status === 'Paused')
    return { ...base, status: 'Running', deadline_ms: now + old.remaining_ms }
  if (cmd.op === 'cancel' && (old.status === 'Running' || old.status === 'Paused'))
    return { ...base, status: 'Idle' }
  return invalid('当前倒计时状态不支持此操作，请刷新后重试。')
}
function counter(cmd: Command<'counter'>, now: number, old?: State<'counter'>): State<'counter'> {
  if (cmd.op === 'start')
    return {
      kind: 'counter',
      id: randomUUID(),
      revision: 1,
      updated_ms: now,
      label: cmd.label ?? '计数',
      value: cmd.value,
      ...(cmd.unit ? { unit: cmd.unit } : {}),
    }
  if (!old) return invalid('请先开始计数。')
  if (cmd.op === 'query') return old
  const value = cmd.op === 'set' ? cmd.value : old.value + cmd.delta
  if (value < 0 || value > 999999 || value === old.value)
    return invalid('计数未改变，请给出 0 到 999999 之间的新数值。')
  return { ...old, revision: old.revision + 1, updated_ms: now, value }
}
const noteLimit = 30
function note(cmd: Command<'note'>, now: number, old?: State<'note'>): State<'note'> {
  if (cmd.op === 'query') return old ?? invalid('请先新建一条记事。')
  const item = () => ({ id: randomUUID(), created_ms: now, text: cmd.text })
  if (cmd.op === 'start')
    return {
      kind: 'note',
      id: randomUUID(),
      revision: 1,
      updated_ms: now,
      title: cmd.title ?? '临时记事',
      items: [item()],
    }
  if (!old) return invalid('请先新建一条记事。')
  const items = [...old.items]
  if (cmd.op === 'append') {
    if (items.length >= noteLimit) return invalid('这份记事已有 30 条，请另开一份。')
    items.push(item())
  } else {
    const i = items.findIndex((x) => x.id === cmd.item_id)
    if (i < 0 || items[i].text === cmd.text) return invalid('请确认要纠正的条目和新内容。')
    items[i] = { ...items[i], text: cmd.text }
  }
  return { ...old, revision: old.revision + 1, updated_ms: now, items }
}

type Policy = {
  description: string
  effect: 'create' | 'change' | 'correct' | 'query'
  withdrawSession?: boolean
  available?: (s: TempToolState) => boolean
}
const query = { description: '只读查询', effect: 'query' } as const
const running = (s: TempToolState) => s.kind === 'timer' && s.status === 'Running'
const paused = (s: TempToolState) => s.kind === 'timer' && s.status === 'Paused'

function register<K extends Kind>(
  kind: K,
  prefix: string,
  policies: Record<Command<K>['op'], Policy>,
  run: (cmd: Command<K>, now: number, old?: State<K>) => State<K>,
) {
  const schema = tempCommands[kind]
  // Project each strict command variant separately. IDs and versions stay on the server.
  const actions = schema.options.flatMap((variant) => {
    const { kind: _kind, op: selector, ...args } = variant.shape
    const { id, revision, item_id, ...fields } = args as Record<string, z.ZodType>
    const binding = item_id ? 'item' : id ? 'target' : undefined
    const params = z.strictObject(fields)
    const json = z.toJSONSchema(params, { io: 'input' })
    const names: string[] = 'options' in selector ? selector.options : [selector.value]
    return names.map((op) => {
      const policy: Policy = policies[op as Command<K>['op']]
      const operation = kind + '.' + op
      const shape = z.strictObject({
        kind: z.literal('action'),
        operation: z.literal(operation),
        ...fields,
        ...(binding ? { [binding]: z.string().min(1).max(16) } : {}),
      })
      return {
        kind,
        op,
        operation,
        policy,
        binding,
        shape,
        guide: {
          operation,
          ...(binding && { binding }),
          effect: policy.effect,
          description: policy.description,
          fields: json.properties,
          required: json.required,
        },
      }
    })
  })
  return {
    kind,
    prefix,
    actions,
    execute(raw: unknown, now: number, old?: TempToolState) {
      const parsed = schema.safeParse(raw)
      if (!parsed.success || (old && old.kind !== kind))
        return invalid('工具类型或参数不匹配，请核对后重试。')
      return run(parsed.data as Command<K>, now, old as State<K> | undefined)
    },
  }
}
export const registry = {
  timer: register(
    'timer',
    'T',
    {
      start: { effect: 'create', description: '明确要求新倒计时，时长换算为整秒' },
      pause: { effect: 'change', description: '暂停运行中的计时', available: running },
      resume: { effect: 'change', description: '继续暂停中的计时', available: paused },
      cancel: {
        effect: 'change',
        withdrawSession: true,
        description: '取消未结束计时',
        available: (s) => running(s) || paused(s),
      },
      query,
    },
    timer,
  ),
  counter: register(
    'counter',
    'C',
    {
      start: { effect: 'create', description: '开始独立计数，未指定初值用 0' },
      add: { effect: 'change', description: '有符号非零增量，结果须在计数范围内' },
      set: { effect: 'correct', description: '纠正为给定总数' },
      query,
    },
    counter,
  ),
  note: register(
    'note',
    'N',
    {
      start: { effect: 'create', description: '开始一份记事并存入首条原文' },
      append: {
        effect: 'change',
        description: '给已有记事追加一条新内容，不用于纠正',
        available: (s) => s.kind === 'note' && s.items.length < noteLimit,
      },
      replace: {
        effect: 'correct',
        description: '按 item 纠正已有条目，text 为完整新内容，原内容冲突先澄清',
      },
      query,
    },
    note,
  ),
}
export const operations = Object.values(registry)
  .map((spec) => spec.actions)
  .flat()
export function currentTool(tool: TempToolState, now: number): TempToolState {
  if (tool.kind !== 'timer' || tool.status !== 'Running' || tool.deadline_ms > now) return tool
  const { deadline_ms, ...base } = tool
  return { ...base, status: 'Finished' }
}
export function toolView(tool: TempToolState, now: number): TempToolView {
  const state = currentTool(tool, now)
  const { id, revision } = state
  const actions: TempToolAction[] = []
  if (state.kind === 'timer') {
    if (state.status === 'Running')
      actions.push({ id: 'pause', label: '暂停', command: { kind: 'timer', op: 'pause', id, revision } })
    if (state.status === 'Paused')
      actions.push({ id: 'resume', label: '继续', command: { kind: 'timer', op: 'resume', id, revision } })
  } else if (state.kind === 'counter') {
    if (state.value < 999999)
      actions.push({
        id: 'add',
        label: '+1',
        primary: true,
        command: { kind: 'counter', op: 'add', id, revision, delta: 1 },
      })
    if (state.value > 0)
      actions.push({
        id: 'subtract',
        label: '−1',
        command: { kind: 'counter', op: 'add', id, revision, delta: -1 },
      })
  }
  return { ...state, actions }
}
function resultText(state: TempToolState, now: number) {
  if (state.kind === 'note') return '「' + state.title + '」共 ' + state.items.length + ' 条。'
  if (state.kind === 'counter') return state.label + '当前为 ' + state.value + (state.unit ?? '') + '。'
  if (state.status !== 'Running' && state.status !== 'Paused')
    return state.label + (state.status === 'Finished' ? '已结束。' : '已取消。')
  const remaining = state.status === 'Running' ? state.deadline_ms - now : state.remaining_ms
  return (
    state.label +
    (state.status === 'Running' ? '进行中' : '已暂停') +
    '，剩余 ' +
    Math.ceil(remaining / 1000) +
    ' 秒。'
  )
}

// In-place tool card button action: executes only an action genuinely offered by toolView(),
// updates tool state + event_log + trace atomically, and NEVER writes a chat turn or touches pending_build.
export function runToolAction(store: Store, input: ToolActionInput): TempToolView {
  const start = Date.now()
  return store.atomic(() => {
    const now = store.clock()
    const old = store.tool(input.id)
    if (!old || old.revision !== input.revision)
      return invalid('找不到当前版本的临时工具，请刷新后重试。')
    const view = toolView(old, now)
    const action = view.actions.find((a) => a.id === input.action_id)
    if (!action) return invalid('当前工具状态不支持此操作，请刷新后重试。')
    const command = action.command
    if (command.op === 'start' || command.op === 'query')
      return invalid('该入口仅支持工具卡内直接操作。')
    const spec = registry[command.kind]
    const resultName = command.kind + '.' + command.op
    const result = spec.execute(command, now, currentTool(old, now))
    store.putTool(result)
    const t = trace()
    t.outcome = 'tool_action'
    const summary =
      result.kind === 'note'
        ? {
            revision: result.revision,
            count: result.items.length,
            item_id: command.op === 'replace' ? command.item_id : result.items.at(-1)?.id,
          }
        : result
    const params =
      command.kind === 'note'
        ? {
            text_length: command.text.length,
            item_id: command.op === 'replace' ? command.item_id : undefined,
          }
        : command
    const effect = spec.actions.find((a) => a.op === command.op)!.policy.effect
    event(t, 'tool', resultName + ' · v' + result.revision, true, start)
    store.log(t)
    store.toolEvent(
      t.id,
      store.behaviorNow(),
      'studio.tool',
      result.kind,
      command.op,
      result.id,
      {
        ...params,
        effect,
        basis: 'tool_action',
        action_id: action.id,
        base_revision: old.revision,
      },
      summary,
    )
    return toolView(result, now)
  })
}

// One successful command, snapshot, event, trace and conversation turn commit together.
export function runTool(
  store: Store,
  base: ChatTurn,
  command: TempCommand,
  source: 'studio.command' | 'studio.chat',
) {
  const start = Date.now()
  const spec = registry[command.kind]
  const resultName = command.kind + '.' + command.op
  const trace = base.trace
  try {
    return store.atomic(() => {
      const now = store.clock()
      const old = command.op === 'start' ? undefined : store.tool(command.id)
      if (command.op !== 'start' && (!old || old.kind !== command.kind || old.revision !== command.revision))
        return invalid('找不到当前版本的临时工具，请刷新后选择。')
      progress('tool')
      const result = spec.execute(command, now, old && currentTool(old, now))
      if (command.op !== 'query') store.putTool(result)
      const summary =
        result.kind === 'note'
          ? {
              revision: result.revision,
              count: result.items.length,
              item_id:
                command.op === 'replace'
                  ? command.item_id
                  : command.op === 'query'
                    ? undefined
                    : result.items.at(-1)?.id,
            }
          : result
      // Note text is already stored in conversation and tool state. Keep only metadata in the event stream.
      const params =
        command.kind === 'note' && command.op !== 'query'
          ? {
              text_length: command.text.length,
              item_id: command.op === 'replace' ? command.item_id : undefined,
            }
          : command
      const effect = spec.actions.find((a) => a.op === command.op)!.policy.effect
      store.toolEvent(
        base.id,
        store.behaviorNow(),
        source,
        result.kind,
        command.op,
        result.id,
        {
          ...params,
          effect,
          basis: source === 'studio.command' ? 'direct_command' : 'structured_decision',
          ...(old && { base_revision: old.revision }),
        },
        summary,
      )
      event(trace, 'tool', resultName + ' · v' + result.revision, true, start)
      return store.record({ ...base, message: resultText(result, now), tools: [toolView(result, now)] })
    })
  } catch (e) {
    if (!(e instanceof Problem)) throw e
    event(trace, 'tool', resultName + ' · ' + e.message, false, start)
    return store.record({ ...base, kind: 'clarify' as const, message: e.message })
  }
}
