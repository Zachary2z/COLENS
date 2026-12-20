import { requiresWebRuntime, inputProjection, migrate, type AppVersion } from '@lensforge/core'

const verbs = {
  'data.refresh': '刷新',
  'state.reset': '恢复初始计数',
  'state.increment': '计数',
  'timer.start': '启动计时',
  'timer.reset': '重置计时',
  'timer.toggle': '开始或暂停计时',
  'step.next': '下一步',
  'step.previous': '上一步',
  'content.next': '下一项',
  'content.previous': '上一项',
  'list.toggle': '勾选或撤销',
  'alert.show': '提醒',
  'log.append': '记录',
}

// The server has a configuration, never the browser's current snapshot.
export function interactionFacts(v: AppVersion) {
  const c = v.config
  const bindings = inputProjection(v, migrate(v), 0).map(({ input, label, labels, enabled }) => {
    const a = c.actions[c.input_bindings[input]!]
    return {
      input,
      label,
      labels,
      enabled_at_initial: enabled,
      when: a.when,
      effects: a.steps.map((s) => verbs[s.op]),
      conditions: a.steps.map((s) => s.when ?? null),
    }
  })
  return {
    bindings,
    web_only: requiresWebRuntime(c) || undefined,
    automatic: Object.entries(c.events).map(([event, id]) => ({
      event,
      effects: c.actions[id].steps.map((s) => verbs[s.op]),
    })),
    system: ['返回'],
    current_availability: 'unknown',
  }
}
