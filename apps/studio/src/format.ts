import type { AppSummary, AppVersion, Health, Input, SyncStatus, TimerState } from '@lensforge/core'
import { requiresWebRuntime, isServerData } from '@lensforge/core/runtime'

export function formatClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds))
  if (safe >= 3600) {
    const h = Math.floor(safe / 3600)
    const m = Math.floor((safe % 3600) / 60)
    const s = safe % 60
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function formatTimeOfDay(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
}

export function formatDateDivider(ms: number): string {
  const d = new Date(ms)
  const now = new Date()
  const dayStart = (dt: Date) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime()
  const diffDays = Math.round((dayStart(now) - dayStart(d)) / 86400000)
  const datePart = `${d.getMonth() + 1}月${d.getDate()}日`
  if (diffDays === 0) return `今天 · ${datePart}`
  if (diffDays === 1) return `昨天 · ${datePart}`
  if (d.getFullYear() === now.getFullYear()) return datePart
  return `${d.getFullYear()}年${datePart}`
}

export function formatGreetingByHour(now = new Date()): string {
  const h = now.getHours()
  if (h < 6) return '夜深了'
  if (h < 12) return '上午好'
  if (h < 18) return '下午好'
  return '晚上好'
}

export function dateKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

export function formatTimerStatus(status: TimerState['status']): string {
  switch (status) {
    case 'Running':
      return '计时中'
    case 'Paused':
      return '已暂停'
    case 'Finished':
      return '计时结束'
    default:
      return '待开始'
  }
}

export function defaultInputLabel(input: Input): string {
  switch (input) {
    case 'back':
      return '返回'
    case 'previous':
      return '上一步'
    case 'next':
      return '下一步'
    case 'primary':
      return '确认'
  }
}

export function orderedInputs(inputs: Input[]): Input[] {
  const order: Input[] = ['back', 'previous', 'primary', 'next']
  const set = new Set(inputs)
  return order.filter((i) => set.has(i))
}

export function deviceConnectionInfo(
  deviceOnline: boolean,
  sync?: SyncStatus,
): {
  label: string
  shortLabel: string
  tone: '' | 'off'
} {
  if (deviceOnline) {
    return { label: '近期收到设备信号', shortLabel: '近期有响应', tone: '' }
  }
  return {
    label: sync?.status === 'applied' ? '暂无新的设备信号，已同步记录仍有效' : '暂无近期设备信号',
    shortLabel: sync?.status === 'applied' ? '连接未确认' : '未检测到连接',
    tone: 'off',
  }
}

export type DataDeliveryMode = 'normal' | 'web' | 'snapshot' | 'dynamic'

/**
 * Use only matching versions. Previews may have no library record yet.
 * Missing sources or simulation mode stay conservatively restricted to Web-only.
 */
export function resolveDataSyncMode(
  version: AppVersion | null | undefined,
  health: Health | null | undefined,
  simulationMode = false,
  summary?: AppSummary | null,
): DataDeliveryMode {
  if (simulationMode || (version && requiresWebRuntime(version.config))) return 'web'
  if (
    summary?.delivery &&
    (!version || (summary.app_id === version.app_id && summary.revision === version.revision))
  )
    return summary.delivery
  const data = version?.config.data
  if (!data) return 'normal'
  if (!health) return 'web'
  if (health.data_delivery) {
    const mode = health.data_delivery[data.source]
    return mode ?? 'web'
  }
  // Old server without Health.data_delivery: conservatively disable server-keyed sources.
  return isServerData(data) ? 'web' : 'dynamic'
}

export function syncBadgeInfo(
  sync: SyncStatus | undefined,
  _deviceOnline: boolean,
  isIsolatedPreview: boolean,
  options?: {
    dataKind?: DataDeliveryMode
    needsRelayAuth?: boolean
    simulationMode?: boolean
  },
): {
  savedLabel: string
  syncLabel: string
  syncTone: '' | 'warn' | 'error' | 'off'
  buttonText: string
  canSync: boolean
} {
  const dataKind = options?.dataKind ?? 'normal'

  const preview = isIsolatedPreview || sync?.status === 'preview'
  if (options?.simulationMode) {
    return {
      savedLabel: preview ? '预览中' : '模拟区已保存',
      syncLabel: preview ? '仅在模拟区试用' : sync ? '仅保存在模拟区' : '模拟区 · 仅网页预览',
      syncTone: 'off',
      buttonText: '模拟区不可同步',
      canSync: false,
    }
  }
  if (preview) {
    return {
      savedLabel: '预览中',
      syncLabel: dataKind === 'web' ? '试用预览中 · 保存后仅网页可用' : '试用预览中 · 确认保存后可同步至眼镜',
      syncTone: 'off',
      buttonText: dataKind === 'web' ? '仅网页可用' : '待保存',
      canSync: false,
    }
  }
  if (dataKind === 'web') {
    return {
      savedLabel: sync && 'target' in sync ? `v${sync.target.revision} 已保存` : '已保存',
      syncLabel:
        sync && 'target' in sync ? `v${sync.target.revision} 已保存 · 仅网页可用` : '此版本仅网页可用',
      syncTone: 'off',
      buttonText: '仅网页可用',
      canSync: false,
    }
  }
  if (!sync) {
    return {
      savedLabel: '待选择应用',
      syncLabel: '尚未选择应用',
      syncTone: 'off',
      buttonText: dataKind === 'snapshot' ? '同步快照' : '同步到眼镜',
      canSync: false,
    }
  }

  const isSnapshot = dataKind === 'snapshot'
  const needsRelayAuth = options?.needsRelayAuth ?? false

  if (sync.status === 'applied') {
    const proofText = 'v' + sync.target.revision + (sync.proof === 'readback' ? ' 已读回' : ' 已回执')
    return {
      savedLabel: '已保存',
      syncLabel: isSnapshot
        ? `眼镜已同步静态快照（${proofText} · 重发以更新）`
        : dataKind === 'dynamic'
          ? needsRelayAuth
            ? `眼镜已同步（${proofText} · 前台自动更新，授权到期需重新同步）`
            : `眼镜已同步（${proofText} · 前台自动更新）`
          : `眼镜已同步（${proofText}）`,
      syncTone: '',
      buttonText: isSnapshot ? '重发快照' : '重新同步',
      canSync: true,
    }
  }
  if (sync.status === 'pending') {
    return {
      savedLabel: '已保存',
      syncLabel: isSnapshot ? '正在发送静态快照，等待设备回执…' : '正在同步到眼镜，等待设备回执…',
      syncTone: 'warn',
      buttonText: isSnapshot ? '发送中…' : '同步中…',
      canSync: false,
    }
  }
  if (sync.status === 'failed') {
    const kept = sync.lastApplied ? `，眼镜仍保留 v${sync.lastApplied.revision}` : ''
    return {
      savedLabel: `v${sync.target.revision} 已保存`,
      syncLabel: isSnapshot ? `快照同步失败：${sync.error}${kept}` : `同步失败：${sync.error}${kept}`,
      syncTone: 'error',
      buttonText: isSnapshot ? '重试快照' : '重试同步',
      canSync: true,
    }
  }
  const saved = 'v' + sync.target.revision + ' 已保存'
  return {
    savedLabel: '已保存',
    syncLabel: isSnapshot
      ? `${saved} · 眼镜快照需重新同步才会更新`
      : dataKind === 'dynamic'
        ? needsRelayAuth
          ? `${saved} · 同步后可前台刷新，授权到期需重新同步`
          : `${saved} · 同步后眼镜可在前台更新`
        : `${saved} · 尚未同步到眼镜`,
    syncTone: 'warn',
    buttonText: isSnapshot ? '同步快照' : '同步到眼镜',
    canSync: true,
  }
}
