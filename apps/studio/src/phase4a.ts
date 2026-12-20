import { createRuntime } from '@lensforge/core'
import type { AppSummary, AppVersion } from '@lensforge/core'
import { dataFields, dataSubject } from '@lensforge/core/runtime'
import { formatClock } from './format'
import { loadLocalSnapshot } from './storage'

export function isReadOnlyDataApp(version?: AppVersion | null): boolean {
  if (!version?.config.data) return false
  const comps = Object.values(version.config.components)
  return comps.length > 0 && comps.every((c) => c.type === 'Data')
}

/**
 * Generates an accurate consumer-facing description from actual app config, components,
 * and data bindings; falls back to neutral layout-level descriptions when config is unavailable.
 */
export function describeAppPurpose(layout?: AppSummary['layout'], version?: AppVersion): string {
  const config = version?.config
  if (config) {
    const comps = Object.values(config.components)
    const types = comps.map((c) => c.type)

    // 1. Read-only external data widgets (e.g. weather / sports / live feeds)
    if (config.data && types.includes('Data')) {
      const labels = comps
        .filter((c): c is Extract<(typeof comps)[number], { type: 'Data' }> => c.type === 'Data')
        .map((c) => dataFields[c.field]?.label)
        .filter((l): l is string => Boolean(l))
      const uniqueLabels = Array.from(new Set(labels))
      const subject = dataSubject(config.data)
      if (uniqueLabels.length === 1) {
        return `外部数据 · 查看${subject}${uniqueLabels[0]}，支持表冠刷新`
      }
      if (uniqueLabels.length >= 2) {
        return `外部数据 · 同屏查看${subject}${uniqueLabels.slice(0, 2).join('与')}，支持表冠刷新`
      }
      return `外部数据 · 查看${subject}动态信息，支持表冠刷新`
    }

    // 2. Single-focus apps by actual component type
    if (config.layout.preset === 'single_focus' && comps.length === 1) {
      const only = comps[0]
      if (only.type === 'Metric') {
        return only.show_max
          ? '单指标目标计数 · 适合抬头追踪进度与表冠记录'
          : '单指标计数 · 适合抬头查看与表冠记录'
      }
      if (only.type === 'Timer') {
        return '单屏倒计时 · 适合表冠控制开始、暂停与重置'
      }
      if (only.type === 'Text') {
        return '单屏阅读卡 · 适合抬头阅读要点与表冠翻页'
      }
    }

    // 3. Dual-metric apps by actual component pair
    if (config.layout.preset === 'dual_metric') {
      const hasMetric = types.includes('Metric')
      const hasTimer = types.includes('Timer')
      if (hasMetric && hasTimer) return '计数与倒计时看板 · 适合同屏记录与计时'
      if (hasMetric) return '双指标记录 · 适合同屏追踪两项数值'
      if (hasTimer) return '双路计时看板 · 适合同屏查看两段计时'
    }

    if (config.layout.preset === 'metric_list' || types.includes('List')) {
      return '清单进度卡 · 适合逐项核对、勾选与进度追踪'
    }
    if (config.layout.preset === 'step_card' || types.includes('Step')) {
      return '分段引导卡 · 适合按步骤推进与分段计时'
    }
  }

  // Neutral fallback when only layout summary is known (never assume single_focus is a pager card)
  const preset = config?.layout.preset ?? layout
  switch (preset) {
    case 'dual_metric':
      return '双栏看板应用 · 适合同屏查看两项信息'
    case 'step_card':
      return '分段引导卡 · 适合按步骤推进与计时'
    case 'single_focus':
      return '单屏聚焦应用 · 适合抬头查看核心信息'
    case 'metric_list':
      return '清单进度卡 · 适合逐项核对与进度追踪'
    default:
      return '个人眼镜应用 · 支持表冠操控'
  }
}

/**
 * Reads actual persisted localStorage snapshot for an app (read-only, never mutates storage)
 * to show honest preserved progress inside inline AppReuseCard.
 * Returns null for read-only data apps that have no user runtime progress.
 */
export function describeLocalProgress(
  appId: string,
  simulation = false,
  version?: AppVersion,
): string | null {
  const snap = loadLocalSnapshot(appId, simulation)
  const effectiveVersion = version ?? snap?.version
  if (isReadOnlyDataApp(effectiveVersion)) return null
  if (!snap) return '本端尚未开始'
  try {
    const rt = createRuntime(snap.version, () => Date.now(), snap)
    const { view } = rt.dispatch('tick')
    const parts: string[] = []
    for (const slot of Object.values(view.slots)) {
      if (!slot) continue
      if (slot.type === 'Metric') {
        parts.push(
          `${slot.label} ${slot.value}${slot.max !== undefined && slot.max > 0 ? `/${slot.max}` : ''}`,
        )
      } else if (slot.type === 'Timer' && slot.status !== 'Idle') {
        const st = slot.status === 'Running' ? '计时中' : slot.status === 'Paused' ? '已暂停' : '已结束'
        parts.push(`${formatClock(slot.seconds)} ${st}`)
      } else if (slot.type === 'Step') {
        parts.push(`第 ${slot.position}/${slot.total} 步`)
      } else if (slot.type === 'Text') {
        parts.push(`第 ${slot.position}/${slot.total} 页`)
      }
    }
    return parts.length > 0 ? `本端进度：${parts.join(' · ')}` : '本端尚未开始'
  } catch {
    return '本端已有本地快照'
  }
}
