import {
  inputProjection,
  limits,
  type Frame,
  type Input,
  type SlotValue,
  type Snapshot,
} from '@lensforge/core/device'

// Split by the same Unicode code points counted by validate(). Never discard a suffix.
export function lines(text: string, limit: number, count: number) {
  const chars = [...text]
  if (chars.length > limit) throw Error('Display text exceeds validated capacity')
  const width = Math.ceil(limit / count)
  return Array.from({ length: count }, (_, i) => chars.slice(i * width, (i + 1) * width).join(''))
}

function clock(seconds: number) {
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60]
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600))
  return parts.map((x) => String(x).padStart(2, '0')).join(':')
}
const status = {
  Idle: '待开始',
  Running: '计时中',
  Paused: '已暂停',
  Finished: '计时结束',
}
export function present(v?: SlotValue) {
  if (!v) return []
  switch (v.type) {
    case 'Text':
      return [v.position + ' / ' + v.total, ...lines(v.title, limits.page, 3)]
    case 'Step':
      return [v.position + ' / ' + v.total, ...lines(v.title, limits.step, 2)]
    case 'List':
      return v.rows.map((row) => (row.id === v.id ? '>' : ' ') + (row.checked ? '[x]' : '[ ]') + row.text)
    case 'Data':
      return [v.label, v.display, v.time]
    case 'Metric':
      return [v.label, v.value + (v.max === undefined ? '' : ' / ' + v.max)]
    case 'Timer':
      return [v.label + '·' + status[v.status], clock(v.seconds)]
  }
}

// The displayed seconds are rounded up. Only the original cycle may
// provide a denominator when a running clock survives a parameter edit.
export function progress(slot?: SlotValue) {
  if (!slot) return
  if (slot.type === 'Text' || slot.type === 'Step') return slot.position / slot.total
  if (slot.type === 'Metric' && slot.max && slot.max > 0)
    return Math.max(0, Math.min(1, slot.value / slot.max))
  if (slot.type === 'Timer') {
    if (slot.status === 'Idle') return 1
    if (slot.status === 'Finished') return 0
    if (slot.cycle_ms && slot.cycle_ms > 0 && slot.cycle_ms >= slot.remaining_ms)
      return slot.remaining_ms / slot.cycle_ms
  }
}
export function focusRows(slot: SlotValue) {
  if (slot.type === 'Data') return [slot.label, slot.display, slot.time]
  if (slot.type === 'Metric')
    return [
      slot.label,
      String(slot.value),
      slot.max === undefined ? '' : '/ ' + slot.max + (slot.value >= slot.max ? ' · 已完成' : ''),
    ]
  if (slot.type === 'Timer') {
    return [slot.label, clock(slot.seconds), status[slot.status]]
  }
  return []
}

export type Command = Input | 'more' | 'menu' | 'open' | 'refresh' | 'earlier' | 'later'
export type Button = { action: Command; label: string } | undefined

// Text has no requestFocus(). Keep the clicked Back node alive as Enter.
export function libraryButtons(index: number, count: number, openSlot: number, online: boolean): Button[] {
  const buttons: Button[] = [
    index > 0 ? { action: 'earlier', label: '上一项' } : undefined,
    index + 1 < count ? { action: 'later', label: '下一项' } : undefined,
  ]
  buttons.splice(
    openSlot,
    0,
    count ? { action: 'open', label: '进入' } : online ? { action: 'refresh', label: '刷新' } : undefined,
  )
  return buttons
}

export function appButtons(snapshot: Snapshot, frame: Frame, more: boolean, now: number): Button[] {
  const { version, state } = snapshot
  const { view } = frame
  const config = version.config
  const controls = inputProjection(version, state, now)
  function button(input: Input): Button {
    const item = controls.find((c) => c.input === input)
    if (!item?.enabled || !view.inputs.includes(input)) return
    const label = item.label
    return { action: input, label }
  }
  const prev = button('previous'),
    next = button('next'),
    primary = button('primary')
  const back: Button = { action: 'back', label: '返回' }
  const expand: Button = { action: 'more', label: '更多 ›' }
  const close: Button = { action: 'menu', label: '收起' }
  // Prefer one-click forward navigation only for actual navigation bindings.
  const startsWith = (key: Input, op: string) => {
    const id = config.input_bindings[key]
    return id && config.actions[id].steps[0].op === op
  }
  const listNav =
    view.slots.right?.type === 'List' &&
    startsWith('next', 'content.next') &&
    startsWith('previous', 'content.previous')
  const stepNav = startsWith('next', 'step.next') && startsWith('previous', 'step.previous')
  const forward = listNav || stepNav
  // Keep Back in the same menu slot even if a timer changes action availability.
  if (more) return forward ? [prev, close, back] : [back, close, next]
  // Keep the last forward slot actionable without toggling data or exiting.
  if (listNav && prev) return next ? [expand, primary, next] : [prev, primary, expand]
  if (!config.input_bindings.next && config.input_bindings.previous) return [prev, primary, back]
  if (prev && next && primary) return forward ? [expand, primary, next] : [prev, primary, expand]
  if (prev && next) return [prev, back, next]
  if (prev) return [prev, primary, back]
  return [back, primary, next]
}
