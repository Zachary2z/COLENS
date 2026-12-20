// Minimal two-layout experiment. The network can supply data, never handlers.
type Step = { label: string; seconds: number }
export type Config =
  | { layout: 'dual_metric'; title: string; label: string; limit: number; rest: number }
  | { layout: 'step_card'; title: string; steps: Step[] }

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 14 && !/[\r\n]/.test(value)
}

function positive(value: unknown, limit = 3600): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= limit
}

export function parseConfig(json: string): Config {
  if (json.length > 4096) throw Error('size')
  const item = JSON.parse(json)
  if (!validText(item?.title)) throw Error('title')
  if (item.layout === 'dual_metric' && validText(item.label) && item.label.length <= 8 &&
      positive(item.limit, 99) && positive(item.rest)) {
    return { layout: item.layout, title: item.title, label: item.label, limit: item.limit, rest: item.rest }
  }
  if (item.layout === 'step_card' && Array.isArray(item.steps) && positive(item.steps.length, 9) &&
      item.steps.every((s: Step) => validText(s?.label) && positive(s.seconds))) {
    return { layout: item.layout, title: item.title, steps: item.steps.map((s: Step) => ({ label: s.label, seconds: s.seconds })) }
  }
  throw Error('invalid layout or parameters')
}

export type Progress = { index: number; seconds: number; deadline: number }

export function initial(config: Config, index = 0): Progress {
  return { index, seconds: config.layout === 'step_card' ? config.steps[index].seconds : 0, deadline: 0 }
}

export function restore(config: Config, saved: string | null): Progress {
  if (saved) {
    try {
      const p = JSON.parse(saved)
      const max = config.layout === 'step_card' ? config.steps.length - 1 : config.limit
      if (Number.isInteger(p.index) && p.index >= 0 && p.index <= max &&
          Number.isInteger(p.seconds) && p.seconds >= 0 && p.seconds <= 3600 &&
          Number.isSafeInteger(p.deadline) && p.deadline >= 0) {
        return { index: p.index, seconds: p.seconds, deadline: p.deadline }
      }
    } catch { /* Ignore an incomplete snapshot. */ }
  }
  return initial(config)
}

export function remaining(p: Progress, now: number): number {
  return p.deadline ? Math.max(0, Math.ceil((p.deadline - now) / 1000)) : p.seconds
}

export type Action = 'previous' | 'primary' | 'next' | 'reset'
export function act(c: Config, p: Progress, action: Action, now: number): Progress {
  if (action === 'reset') return initial(c)
  if (c.layout === 'dual_metric') {
    if (action !== 'primary' || p.index >= c.limit) return p
    const index = p.index + 1
    const seconds = index === c.limit ? 0 : c.rest
    return { index, seconds, deadline: seconds ? now + seconds * 1000 : 0 }
  }
  if (action === 'previous') return p.index ? initial(c, p.index - 1) : p
  if (action === 'next') {
    if (p.index + 1 >= c.steps.length) return p
    const next = initial(c, p.index + 1)
    return { ...next, deadline: now + next.seconds * 1000 }
  }
  const left = remaining(p, now)
  if (p.deadline && left) return { ...p, seconds: left, deadline: 0 }
  const seconds = left || c.steps[p.index].seconds
  return { ...p, seconds, deadline: now + seconds * 1000 }
}
