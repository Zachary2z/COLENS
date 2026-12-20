import type { HistoryInput, Preference, Suggestion } from '@lensforge/core'

export function suggestionSourceMeta(
  source: Suggestion['source'],
  simulation: boolean,
): { label: string; tone: 'real' | 'goal' | 'sim' } {
  if (simulation) {
    return {
      label: source === 'behavior' ? '模拟输入 · 行为发现' : '模拟输入 · 当前目标',
      tone: 'sim',
    }
  }
  if (source === 'behavior') return { label: '基于真实操作记录', tone: 'real' }
  return { label: '基于你的当前目标', tone: 'goal' }
}

export function suggestionActionLabel(action: Suggestion['action']): string {
  if (action === 'open') return '复用已有应用'
  if (action === 'modify') return '建议调整应用'
  if (action === 'preference') return '建议记住偏好'
  return '建议创建新应用'
}

export function preferenceSourceLabel(source: Preference['source']): string {
  if (source === 'settings') return '设置页保存'
  if (source === 'chat') return '对话确认记住'
  return '行为建议确认'
}

export function formatPreferenceScope(scope: string): string {
  return scope === '*' ? '全局通用' : scope
}

export function formatSimClock(ms: number): string {
  const d = new Date(ms)
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${month}-${day} ${hh}:${mm}:${ss}`
}

/**
 * Generates a valid past-timestamp simulated history payload anchored to `nowMs`
 * for the Developer Mode JSON import box (simulation mode only).
 */
export function buildSampleHistoryEvents(nowMs: number): HistoryInput[] {
  return [
    { at_ms: nowMs - 12 * 60_000, command: { kind: 'counter', op: 'start', value: 1, label: '训练组数', unit: '组' } },
    { at_ms: nowMs - 11 * 60_000, command: { kind: 'timer', op: 'start', duration_sec: 90, label: '组间休息' } },
    { at_ms: nowMs - 8 * 60_000, command: { kind: 'counter', op: 'start', value: 1, label: '训练组数', unit: '组' } },
    { at_ms: nowMs - 7 * 60_000, command: { kind: 'timer', op: 'start', duration_sec: 90, label: '组间休息' } },
    { at_ms: nowMs - 4 * 60_000, command: { kind: 'counter', op: 'start', value: 1, label: '训练组数', unit: '组' } },
    { at_ms: nowMs - 3 * 60_000, command: { kind: 'timer', op: 'start', duration_sec: 90, label: '组间休息' } },
  ]
}
