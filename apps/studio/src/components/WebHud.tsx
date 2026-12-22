import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { inputProjection, dataFace, dataSpec } from '@lensforge/core'
import { isServerData } from '@lensforge/core/runtime'
import type { AppSummary, HudView, Input, SlotValue, Snapshot, SyncStatus } from '@lensforge/core'
import { DeskScene } from './DeskScene'
import {
  defaultInputLabel,
  deviceConnectionInfo,
  formatClock,
  formatTimerStatus,
  orderedInputs,
  syncBadgeInfo,
  type DataDeliveryMode,
} from '../format'

export type IsolatedBannerInfo = {
  title: string
  subtitle: string
  tone?: 'warn' | 'error'
  canConfirm?: boolean
  onConfirm?: () => void
  onExit: () => void
}

export type ConflictBannerInfo = {
  title: string
  detail: string
  onRetry: () => void
  onDismiss: () => void
}

export type StorageBannerInfo = {
  title: string
  detail: string
  onReset?: () => void
  onDismiss: () => void
}

type DataLoadingMode = 'none' | 'initial' | 'manual' | 'auto'

type WebHudProps = {
  view: HudView | null
  snapshot?: Snapshot | null
  dataLoadingMode?: DataLoadingMode
  dataKind?: DataDeliveryMode
  isSimulatedData?: boolean
  apps: AppSummary[]
  activeAppId: string | null
  sync: SyncStatus | undefined
  deviceOnline: boolean
  simulationMode?: boolean
  syncBusy: boolean
  modalOpen: boolean
  hudFocus?: boolean
  showCrownControls?: boolean
  changeStatus?: 'pending' | 'preview'
  isolatedBanner: IsolatedBannerInfo | null
  conflictBanner: ConflictBannerInfo | null
  storageBanner?: StorageBannerInfo | null
  localNotice: string | null
  onSelectApp: (appId: string) => void
  onDispatchInput: (input: Input) => void
  onToggleFocus?: () => void
  onCollapse?: () => void
  onSync: () => void
}

// Reserve enough room for a 20-character title next to time or page context.
const TITLE_TIERS = [25, 22, 20, 18, 16, 14] as const
const BODY_TIERS = [20, 18, 16] as const
const STEP_TIERS = [20, 18, 16] as const

function FittedHudText({
  text,
  className,
  tiers,
  singleLine = false,
}: {
  text: string
  className: string
  tiers: readonly number[]
  singleLine?: boolean
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [tierIdx, setTierIdx] = useState(0)

  useLayoutEffect(() => {
    setTierIdx(0)
  }, [text])

  useLayoutEffect(() => {
    const el = ref.current
    if (!el || tierIdx >= tiers.length - 1) return
    const overflowsY = el.scrollHeight > el.clientHeight + 1
    const overflowsX = el.scrollWidth > el.clientWidth + 1
    if (singleLine ? overflowsX : overflowsY || overflowsX) {
      setTierIdx((prev) => Math.min(tiers.length - 1, prev + 1))
    }
  }, [text, tierIdx, tiers, singleLine])

  return (
    <div ref={ref} className={className} style={{ fontSize: `${tiers[tierIdx]}px` }}>
      {text}
    </div>
  )
}

function metricValueClass(value: number, max?: number, hero = false): string {
  const hasGoal = max !== undefined && max > 0
  const len = String(value).length + (hasGoal ? String(max).length + 2 : 0)
  const base = hero ? 'hud-hero-val' : 'hud-val'
  if (len >= 10) return `${base} dense`
  if (len >= 7) return `${base} compact`
  return base
}

function timerValueClass(clockText: string, hero = false, pausedOrIdle = false, extra = ''): string {
  const base = hero ? 'hud-hero-val timer' : 'hud-val'
  const sizeMod = clockText.length >= 9 ? 'dense' : clockText.length >= 7 ? 'compact' : ''
  return `${base} ${extra} ${sizeMod} ${pausedOrIdle ? 'paused' : ''}`.replace(/\s+/g, ' ').trim()
}

function timerProgressPercent(slot: Extract<SlotValue, { type: 'Timer' }>): number | null {
  if (slot.status === 'Idle') return 100
  if (slot.status === 'Finished') return 0
  const cycleMs = slot.cycle_ms
  if (typeof cycleMs !== 'number' || !Number.isFinite(cycleMs) || cycleMs <= 0) return null
  if (cycleMs < slot.remaining_ms) return null
  return Math.max(0, Math.min(100, Math.round((slot.remaining_ms / cycleMs) * 100)))
}

type HudButtonItem = {
  input: Input
  label: string
  disabled?: boolean
}

function DataReadings({ face }: { face: NonNullable<ReturnType<typeof dataFace>> }) {
  const single = face.readings.length === 1
  return (
    <div className="hud-readings" data-hud-component={single ? 'single-data' : 'dual-data'}>
      <div className="hud-readings-grid">
        {face.readings.map(({ label, value, unit }, index) => (
          <div className="hud-reading" key={index}>
            <span>{label}</span>
            <strong
              className={face.stale ? 'is-old' : ''}
              style={{ fontSize: single ? 54 : value.length >= 9 ? 28 : value.length >= 6 ? 36 : 44 }}
            >
              {value}{unit && <small>{unit}</small>}
            </strong>
          </div>
        ))}
      </div>
      <div className="hud-caption">{face.caption}</div>
    </div>
  )
}

/**
 * Derive actionable buttons & dynamic timer/data labels using pure Core advance() dry-run,
 * matching RayNeo rapp presentation.ts without duplicating business state machines.
 */
function resolveHudButtons(
  view: HudView | null,
  snapshot?: Snapshot | null,
  dataLoadingMode: DataLoadingMode = 'none',
): HudButtonItem[] {
  if (!view) return []
  const ordered = orderedInputs(view.inputs)
  if (!snapshot || snapshot.version.app_id !== view.app_id || snapshot.version.revision !== view.revision) {
    return ordered.map((inp) => ({
      input: inp,
      label: view.input_labels[inp] || defaultInputLabel(inp),
    }))
  }

  const { version, state } = snapshot
  const controls = inputProjection(version, state, Date.now())
  const items: HudButtonItem[] = []
  for (const input of ordered) {
    if (input === 'back') {
      items.push({ input, label: view.input_labels.back || defaultInputLabel(input) })
      continue
    }
    const item = controls.find((x) => x.input === input)
    if (!item?.enabled) continue
    const loading = item.refresh && dataLoadingMode === 'initial'
    items.push({ input, label: item.label, disabled: loading })
  }
  return items
}

/**
 * Shared single_focus renderer: Text, Metric, Timer, and Data strictly driven by Core SlotValue.
 */
function renderSingleFocusSlot(
  slot: SlotValue | undefined,
  barKey: string,
): ReactNode {
  if (!slot) {
    return (
      <div className="hud-single-wrap">
        <div className="hud-label dim">—</div>
      </div>
    )
  }
  if (slot.type === 'Metric') {
    const hasGoal = slot.max !== undefined && slot.max > 0
    const pct = hasGoal ? Math.max(0, Math.min(100, Math.round((slot.value / slot.max!) * 100))) : null
    const completed = hasGoal && slot.value >= slot.max!
    return (
      <div className="hud-single-wrap" data-hud-component="single-metric">
        <div className="hud-single-row">
          <div className={metricValueClass(slot.value, slot.max, true)}>
            {slot.value}
            {hasGoal ? <span className="suffix">/ {slot.max}</span> : null}
          </div>
          <div className="hud-single-side">
            <div className="hud-label">{slot.label}</div>
            {completed ? <div className="hud-label status-soft">已完成</div> : null}
          </div>
        </div>
        {pct !== null ? (
          <div className="hud-bar" key={barKey}>
            <i style={{ width: `${pct}%` }} />
          </div>
        ) : null}
      </div>
    )
  }
  if (slot.type === 'Timer') {
    const isPausedOrIdle = slot.status === 'Paused' || slot.status === 'Idle'
    const clockText = formatClock(slot.seconds)
    const pct = timerProgressPercent(slot)
    return (
      <div className="hud-single-wrap" data-hud-component="single-timer">
        <div className="hud-single-row">
          <div className={timerValueClass(clockText, true, isPausedOrIdle)}>{clockText}</div>
          <div className="hud-single-side">
            <div className="hud-label">{slot.label}</div>
            <div className={`hud-label ${isPausedOrIdle ? 'status-soft' : ''}`.trim()}>
              {formatTimerStatus(slot.status)}
            </div>
          </div>
        </div>
        {pct !== null ? (
          <div className="hud-bar" key={barKey}>
            <i style={{ width: `${pct}%` }} />
          </div>
        ) : null}
      </div>
    )
  }
  if (slot.type === 'Text') {
    const pct = slot.total > 0 ? Math.max(0, Math.min(100, Math.round((slot.position / slot.total) * 100))) : 0
    return (
      <div className="hud-single-wrap text-mode" data-hud-component="single-text">
        <FittedHudText text={slot.title} className="hud-focus-text" tiers={BODY_TIERS} />
        <div className="hud-bar" key={barKey}>
          <i style={{ width: `${pct}%` }} />
        </div>
      </div>
    )
  }
  return renderSlotBox(slot, '', barKey)
}

function renderSlotBox(
  slot: SlotValue | undefined,
  extraClass = '',
  barKey = '',
): ReactNode {
  if (!slot) {
    return (
      <div className={`hud-box ${extraClass}`.trim()}>
        <div className="hud-label dim">—</div>
      </div>
    )
  }
  if (slot.type === 'Metric') {
    const hasGoal = slot.max !== undefined && slot.max > 0
    const pct = hasGoal ? Math.max(0, Math.min(100, Math.round((slot.value / slot.max!) * 100))) : null
    return (
      <div className={`hud-box ${extraClass}`.trim()}>
        <div className="hud-label">{slot.label}</div>
        <div className={metricValueClass(slot.value, slot.max)}>
          {slot.value}
          {hasGoal ? <span className="suffix">/ {slot.max}</span> : null}
        </div>
        {pct !== null ? (
          <div className="hud-bar" key={barKey}>
            <i style={{ width: `${pct}%` }} />
          </div>
        ) : null}
      </div>
    )
  }
  if (slot.type === 'Timer') {
    const isPausedOrIdle = slot.status === 'Paused' || slot.status === 'Idle'
    const clockText = formatClock(slot.seconds)
    return (
      <div className={`hud-box ${extraClass}`.trim()}>
        <div className="hud-label">{slot.label}</div>
        <div className={timerValueClass(clockText, false, isPausedOrIdle)}>{clockText}</div>
        <div className={`hud-label ${isPausedOrIdle ? 'status-soft' : ''}`.trim()}>
          {formatTimerStatus(slot.status)}
        </div>
      </div>
    )
  }
  if (slot.type === 'Text') {
    return renderSingleFocusSlot(slot, barKey)
  }
  if (slot.type === 'List') {
    return (
      <div className={`hud-list-box ${extraClass}`.trim()}>
        {slot.rows.map((row) => {
          const isCurrent = row.id === slot.id
          return (
            <div
              key={row.id}
              className={`hud-list-row ${isCurrent ? 'active' : ''} ${row.checked ? 'checked' : ''}`.trim()}
            >
              <span className="hud-list-caret" aria-hidden="true">
                {isCurrent ? '▸' : ''}
              </span>
              <span className="hud-check-box" aria-hidden="true">
                {row.checked ? (
                  <svg viewBox="0 0 12 12" fill="none">
                    <path
                      d="M2 6.2L4.8 9L10 3"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="square"
                      strokeLinejoin="miter"
                    />
                  </svg>
                ) : null}
              </span>
              <span className="hud-list-row-text">{row.text}</span>
            </div>
          )
        })}
      </div>
    )
  }
  if (slot.type !== 'Step') return null
  return (
    <div className={`hud-box ${extraClass}`.trim()}>
      <FittedHudText text={slot.title} className="hud-step-title" tiers={STEP_TIERS} />
      <div className="hud-label">
        第 {slot.position} / {slot.total} 步
      </div>
    </div>
  )
}

export function WebHud({
  view,
  snapshot = null,
  dataLoadingMode = 'none',
  dataKind = 'normal',
  isSimulatedData = false,
  apps,
  activeAppId,
  sync,
  deviceOnline,
  simulationMode = false,
  syncBusy,
  modalOpen,
  hudFocus = false,
  showCrownControls = false,
  changeStatus,
  isolatedBanner,
  conflictBanner,
  storageBanner = null,
  localNotice,
  onSelectApp,
  onDispatchInput,
  onToggleFocus,
  onCollapse,
  onSync,
}: WebHudProps) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const fieldRef = useRef<HTMLDivElement | null>(null)
  const scalerRef = useRef<HTMLDivElement | null>(null)
  const [scale, setScale] = useState(1)
  const [focusedInput, setFocusedInput] = useState<Input | null>(null)
  const [passthrough, setPassthrough] = useState(false)
  const [crownTick, setCrownTick] = useState(2)

  useEffect(() => {
    const field = fieldRef.current
    if (!passthrough || !field) return

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    const reset = () => {
      field.style.removeProperty('--look-x')
      field.style.removeProperty('--look-y')
    }
    const move = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || reduced.matches) return
      const rect = field.getBoundingClientRect()
      if (!rect.width || !rect.height) return
      field.style.setProperty('--look-x', String(2 * (event.clientX - rect.left) / rect.width - 1))
      field.style.setProperty('--look-y', String(2 * (event.clientY - rect.top) / rect.height - 1))
    }
    field.addEventListener('pointermove', move)
    field.addEventListener('pointerleave', reset)
    field.addEventListener('pointercancel', reset)
    reduced.addEventListener('change', reset)
    return () => {
      field.removeEventListener('pointermove', move)
      field.removeEventListener('pointerleave', reset)
      field.removeEventListener('pointercancel', reset)
      reduced.removeEventListener('change', reset)
      reset()
    }
  }, [passthrough])

  const isInitialLoading = dataLoadingMode === 'initial'
  const face = view && dataFace(view, isSimulatedData ? 'simulation' : 'dynamic', dataLoadingMode)
  const buttons = useMemo(
    () => resolveHudButtons(view, snapshot, dataLoadingMode),
    [view, snapshot, dataLoadingMode],
  )
  // The 540px canvas leaves 390px for labels after four keys' padding, gaps and borders.
  const denseControls = buttons.reduce((n, btn) => n + [...btn.label].length, 0) > 19

  const pickFallbackInput = (list: HudButtonItem[]): Input | null => {
    const enabled = list.filter((b) => !b.disabled)
    if (!enabled.length) return null
    const order: Input[] = ['primary', 'previous', 'next', 'back']
    for (const candidate of order) {
      if (enabled.some((b) => b.input === candidate)) return candidate
    }
    return enabled[0].input
  }

  // Reset focus to primary when switching app/revision/layout.
  useEffect(() => {
    setFocusedInput(pickFallbackInput(buttons))
  }, [view?.app_id, view?.revision, view?.layout])

  // Restore focus to primary (刷新) once an initial empty data fetch finishes.
  const prevInitialLoadingRef = useRef(isInitialLoading)
  useEffect(() => {
    if (
      prevInitialLoadingRef.current &&
      !isInitialLoading &&
      buttons.some((b) => b.input === 'primary' && !b.disabled)
    ) {
      setFocusedInput('primary')
    }
    prevInitialLoadingRef.current = isInitialLoading
  }, [isInitialLoading, buttons])

  // Keep focus strictly on a currently actionable button when boundary actions appear/disappear.
  useEffect(() => {
    const enabled = buttons.filter((b) => !b.disabled)
    if (!enabled.length) {
      setFocusedInput(null)
      return
    }
    if (!focusedInput || !enabled.some((b) => b.input === focusedInput)) {
      setFocusedInput(pickFallbackInput(buttons))
    }
  }, [buttons, focusedInput])

  const focusIdx = useMemo(() => {
    if (!buttons.length) return 0
    const idx = focusedInput ? buttons.findIndex((b) => b.input === focusedInput && !b.disabled) : -1
    return idx >= 0 ? idx : 0
  }, [buttons, focusedInput])

  useEffect(() => {
    const el = scalerRef.current
    if (!el) return
    const update = () => {
      const width = el.getBoundingClientRect().width
      if (width > 0) setScale(width / 540)
    }
    update()
    const obs = new ResizeObserver(update)
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  const moveCrown = (delta: number) => {
    if (!buttons.length) return
    let nextIdx = focusIdx
    while (true) {
      const candidate = nextIdx + delta
      if (candidate < 0 || candidate >= buttons.length) break
      nextIdx = candidate
      if (!buttons[nextIdx].disabled) {
        setFocusedInput(buttons[nextIdx].input)
        setCrownTick((prev) => (prev + delta + 5) % 5)
        break
      }
    }
  }

  const pressCrown = () => {
    if (!buttons.length) return
    const target = buttons[focusIdx] ?? buttons.find((b) => !b.disabled)
    if (target && !target.disabled) onDispatchInput(target.input)
  }

  useEffect(() => {
    const isFormField = (el: Element | null): boolean => {
      if (!el) return false
      return Boolean(el.closest('input, textarea, select, [contenteditable="true"]'))
    }
    const isInteractiveEl = (el: Element | null): boolean => {
      if (!el) return false
      return Boolean(
        el.closest('input, textarea, select, button, a, [contenteditable="true"], [role="dialog"]'),
      )
    }
    const isOutsideHudZone = (el: Element | null): boolean => {
      if (!el) return false
      return Boolean(el.closest('.chat-col, .dev-drawer, .topbar, .mobile-tabs, [role="dialog"]'))
    }
    const isNeutralRoot = (el: Element | null): boolean =>
      el === null || el === document.body || el === document.documentElement

    const onKeyDown = (e: KeyboardEvent) => {
      if (!view || modalOpen) return
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey) {
        return
      }
      if (document.querySelector('[role="dialog"]')) return

      const targetEl = e.target instanceof Element ? e.target : null
      const activeEl = document.activeElement instanceof Element ? document.activeElement : null

      if (isOutsideHudZone(targetEl) || isOutsideHudZone(activeEl)) return
      if (isFormField(targetEl) || isFormField(activeEl)) return

      const inStage =
        (targetEl !== null && Boolean(stageRef.current?.contains(targetEl))) ||
        (activeEl !== null && Boolean(stageRef.current?.contains(activeEl)))
      const inNeutral = isNeutralRoot(targetEl) && isNeutralRoot(activeEl)
      if (!inStage && !inNeutral) return

      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        moveCrown(-1)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        moveCrown(1)
      } else if (e.key === 'Enter') {
        // Never hijack Enter when any button/link/interactive element is targeted or focused.
        if (isInteractiveEl(targetEl) || isInteractiveEl(activeEl)) return
        e.preventDefault()
        pressCrown()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  const isIsolated = isolatedBanner !== null
  const needsRelayAuth = Boolean(snapshot?.version.config.data && isServerData(snapshot.version.config.data))
  const badge = syncBadgeInfo(sync, deviceOnline, isIsolated, {
    dataKind,
    needsRelayAuth,
    simulationMode,
  })
  const conn = deviceConnectionInfo(deviceOnline, sync)
  const syncReady = deviceOnline && badge.canSync && !syncBusy && !simulationMode

  // Determine top-right HUD header metadata strictly from HudView (layout & slot types only)
  const stepSlot = view?.layout === 'step_card' && view.slots.content?.type === 'Step' ? view.slots.content : null
  const timerSlot = view?.layout === 'step_card' && view.slots.timer?.type === 'Timer' ? view.slots.timer : null
  const textSlot = view?.layout === 'single_focus' && view.slots.content?.type === 'Text' ? view.slots.content : null
  const singleMetric =
    view?.layout === 'single_focus' && view.slots.content?.type === 'Metric' ? view.slots.content : null
  const listSlot = view?.layout === 'metric_list' && view.slots.right?.type === 'List' ? view.slots.right : null
  const leftMetric = view?.layout === 'metric_list' && view.slots.left?.type === 'Metric' ? view.slots.left : null
  const pagedSlot = stepSlot ?? textSlot ?? listSlot

  const runningTimer =
    view &&
    Object.values(view.slots).some((slot) => slot?.type === 'Timer' && slot.status === 'Running')
  const finishedTimer =
    view &&
    Object.values(view.slots).some((slot) => slot?.type === 'Timer' && slot.status === 'Finished')

  const stageTagText = !view
    ? '眼镜待命'
    : isIsolated
      ? `隔离预览：${view.name}`
      : runningTimer
        ? '正在计时'
        : finishedTimer
          ? '计时结束'
          : (leftMetric && leftMetric.max !== undefined && leftMetric.max > 0 && leftMetric.value >= leftMetric.max) ||
              (singleMetric &&
                singleMetric.max !== undefined &&
                singleMetric.max > 0 &&
                singleMetric.value >= singleMetric.max)
            ? '已完成'
            : textSlot
              ? `第 ${textSlot.position}/${textSlot.total} 页`
              : '网页预览'

  return (
    <section className="stage-col">
      <div className="stage-card" ref={stageRef}>
        {conflictBanner ? (
          <div className="preview-banner error" role="alert">
            <span>
              <strong>{conflictBanner.title}</strong> · {conflictBanner.detail}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="btn-primary"
                style={{ padding: '4px 10px', fontSize: 11.5 }}
                onClick={conflictBanner.onRetry}
              >
                重试迁移
              </button>
              <button
                type="button"
                className="btn-ghost"
                style={{ padding: '4px 9px', fontSize: 11.5 }}
                onClick={conflictBanner.onDismiss}
              >
                保留旧状态
              </button>
            </div>
          </div>
        ) : null}

        {storageBanner ? (
          <div className="preview-banner error" role="alert" data-storage-warning="true">
            <span>
              <strong>{storageBanner.title}</strong> · {storageBanner.detail}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              {storageBanner.onReset ? (
                <button
                  type="button"
                  className="btn-primary"
                  style={{ padding: '4px 10px', fontSize: 11.5 }}
                  onClick={storageBanner.onReset}
                >
                  重置本端进度
                </button>
              ) : null}
              <button
                type="button"
                className="btn-ghost"
                style={{ padding: '4px 9px', fontSize: 11.5 }}
                onClick={storageBanner.onDismiss}
              >
                我知道了
              </button>
            </div>
          </div>
        ) : null}

        {isolatedBanner ? (
          <div className={`preview-banner ${isolatedBanner.tone === 'error' ? 'error' : ''}`.trim()}>
            <span>
              <strong>{isolatedBanner.title}</strong>
              {isolatedBanner.subtitle ? ` · ${isolatedBanner.subtitle}` : ''}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              {isolatedBanner.canConfirm && isolatedBanner.onConfirm ? (
                <button
                  type="button"
                  className="btn-primary"
                  style={{ padding: '4px 10px', fontSize: 11.5 }}
                  onClick={isolatedBanner.onConfirm}
                >
                  确认应用
                </button>
              ) : null}
              <button
                type="button"
                className="btn-ghost"
                style={{ padding: '4px 9px', fontSize: 11.5 }}
                onClick={isolatedBanner.onExit}
              >
                返回原应用
              </button>
            </div>
          </div>
        ) : null}

        <div className="ws-header">
          <div className="ws-title-group">
            {apps.length > 1 && !isIsolated ? (
              <select
                className="app-switcher ws-app-select"
                aria-label="切换眼镜应用"
                title={view?.name ?? '切换眼镜应用'}
                value={activeAppId ?? ''}
                onChange={(e) => {
                  const v = e.target.value
                  if (v) onSelectApp(v)
                }}
              >
                {apps.map((item) => (
                  <option key={item.app_id} value={item.app_id}>
                    {item.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="ws-app-name" title={view?.name ?? '眼镜预览'}>
                {view ? view.name : '眼镜待命'}
              </span>
            )}
            <span className={`ws-app-ver tabular ${isIsolated || changeStatus ? 'warn' : ''}`.trim()} role="status">
              {view && changeStatus
                ? `v${view.revision} ${changeStatus === 'preview' ? '试预览中' : '预览中 · 有待应用修改'}`
                : stageTagText}
            </span>
          </div>
          <div className="ws-controls">
            <button
              type="button"
              className={`ws-ctrl-btn ${passthrough ? 'active' : ''}`.trim()}
              aria-pressed={passthrough}
              onClick={() => setPassthrough((v) => !v)}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
              <span>透视</span>
            </button>
            {onToggleFocus ? (
              <button
                type="button"
                className={`ws-ctrl-btn ${hudFocus ? 'active' : ''}`.trim()}
                onClick={onToggleFocus}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M15 3h6v6" />
                  <path d="M9 21H3v-6" />
                  <path d="M21 3l-7 7" />
                  <path d="M3 21l7-7" />
                </svg>
                <span>{hudFocus ? '返回对话' : '专注'}</span>
              </button>
            ) : null}
            {onCollapse ? (
              <button type="button" className="ws-ctrl-btn" onClick={onCollapse} aria-label="收起镜片">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
                <span>收起</span>
              </button>
            ) : null}
          </div>
        </div>

        <div ref={fieldRef} className={`ws-stage-body ${passthrough ? 'passthrough' : ''}`.trim()}>
        <DeskScene />
        <div
          className="hud-bezel eyewear-frame"
          tabIndex={0}
          aria-label="眼镜 HUD 模拟区，点击后可用左右方向键和回车操控表冠"
          onMouseDown={(e) => {
            // Allow clicking non-button area of HUD bezel to focus HUD for keyboard Crown control.
            if (!(e.target instanceof Element && e.target.closest('button'))) {
              e.currentTarget.focus({ preventScroll: true })
            }
          }}
        >
          <div className="hud-scaler" ref={scalerRef}>
            <div className="hud-canvas" style={{ transform: `scale(${scale})` }}>
              {view?.alert || localNotice ? (
                <div className="hud-toast">{view?.alert ?? localNotice}</div>
              ) : null}

              {!view ? (
                <>
                  <div className="hud-top">
                    <span className="hud-title-text">COLENS</span>
                    <span className="sub">{deviceOnline ? conn.shortLabel : '网页预览待命'}</span>
                  </div>
                  <div className="hud-standby">
                    <div style={{ fontSize: 22, fontWeight: 500 }}>眼镜已就绪</div>
                    <div className="hud-label">在左侧对话创建或从应用库打开一个小工具</div>
                  </div>
                  <div className="hud-foot" />
                </>
              ) : (
                <>
                  <div className="hud-top">
                    <FittedHudText
                      key={face?.context}
                      text={view.name}
                      className="hud-title-text"
                      tiers={TITLE_TIERS}
                      singleLine
                    />
                    {listSlot ? (
                      <span className="sub hud-context">第 {listSlot.position} 项</span>
                    ) : pagedSlot ? (
                      <span className="sub strong">
                        {String(pagedSlot.position).padStart(2, '0')} / {String(pagedSlot.total).padStart(2, '0')}
                      </span>
                    ) : face ? (
                      <span className="sub hud-context" title={view.data?.notice?.detail}>
                        {face.context}
                      </span>
                    ) : isIsolated ? <span className="sub">试用预览</span> : null}
                  </div>

                  {face ? <DataReadings face={face} /> : view.layout === 'dual_metric' ? (() => {
                    const leftRunning = view.slots.left?.type === 'Timer' && view.slots.left.status === 'Running'
                    const rightRunning = view.slots.right?.type === 'Timer' && view.slots.right.status === 'Running'
                    const leftDim = rightRunning && !leftRunning ? 'secondary-dim' : ''
                    const rightDim = leftRunning && !rightRunning ? 'secondary-dim' : ''
                    return (
                      <div className="hud-mid dual-clean">
                        {renderSlotBox(view.slots.left, leftDim, `${view.app_id}:dual:left`)}
                        <div className="hud-vsep" aria-hidden="true" />
                        {renderSlotBox(view.slots.right, rightDim, `${view.app_id}:dual:right`)}
                      </div>
                    )
                  })() : view.layout === 'single_focus' ? (
                    <div className="hud-mid single-clean">
                      {renderSingleFocusSlot(view.slots.content, `${view.app_id}:single`)}
                    </div>
                  ) : view.layout === 'metric_list' ? (
                    <div className="hud-mid metric-list-clean">
                      {renderSlotBox(view.slots.left, 'hud-metric-side', `${view.app_id}:list:left`)}
                      <div className="hud-vsep" aria-hidden="true" />
                      {renderSlotBox(view.slots.right, '', `${view.app_id}:list:right`)}
                    </div>
                  ) : (
                    <div className="hud-mid step-clean">
                      <div className="hud-step-wrap">
                        <div className="hud-step-grid">
                          <FittedHudText
                            text={stepSlot ? stepSlot.title : view.name}
                            className="hud-step-title"
                            tiers={STEP_TIERS}
                          />
                          {timerSlot ? (
                            <>
                              <div className="hud-vsep" aria-hidden="true" />
                              <div className="hud-step-timer-col">
                                <div className={`hud-label ${timerSlot.status === 'Paused' || timerSlot.status === 'Idle' ? 'status-soft' : ''}`.trim()}>
                                  {formatTimerStatus(timerSlot.status)}
                                </div>
                                <div
                                  className={timerValueClass(
                                    formatClock(timerSlot.seconds),
                                    false,
                                    timerSlot.status === 'Paused' || timerSlot.status === 'Idle',
                                    'step-clock',
                                  )}
                                >
                                  {formatClock(timerSlot.seconds)}
                                </div>
                              </div>
                            </>
                          ) : null}
                        </div>
                        {stepSlot ? (
                          <div className="hud-bar" key={`${view.app_id}:step`}>
                            <i style={{ width: `${Math.round((stepSlot.position / stepSlot.total) * 100)}%` }} />
                          </div>
                        ) : null}
                      </div>
                    </div>
                  )}

                  <div className={denseControls ? 'hud-foot dense' : 'hud-foot'}>
                    {buttons.map((btn, idx) => {
                      const isCompactBack = btn.input === 'back' && buttons.length >= 4
                      return (
                        <button
                          key={btn.input}
                          type="button"
                          disabled={btn.disabled}
                          className={`hud-btn ${isCompactBack ? 'back-compact' : ''} ${focusIdx === idx && !btn.disabled ? 'focused' : ''}`.trim()}
                          onClick={() => {
                            if (btn.disabled) return
                            setFocusedInput(btn.input)
                            onDispatchInput(btn.input)
                          }}
                        >
                          {btn.label}
                        </button>
                      )
                    })}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        {view && (
          <div className="hud-interaction-hint">
            {passthrough ? '光学透视模式 · 模拟 532nm 绿光悬浮于暗调视场' : '← → 选择，回车确认，也可直接点击按键'}
          </div>
        )}
        {showCrownControls ? (
          <div className="crown-bar">
            <div className="crown-controls">
              <button type="button" className="crown-btn" disabled={!view} onClick={() => moveCrown(-1)}>
                左旋
              </button>
              <div className="crown-ticks" aria-hidden="true">
                {[0, 1, 2, 3, 4].map((t) => (
                  <span key={t} className={`crown-tick ${t === crownTick ? 'lit' : ''}`.trim()} />
                ))}
              </div>
              <button type="button" className="crown-btn primary" disabled={!view} onClick={pressCrown}>
                按下确认
              </button>
              <button type="button" className="crown-btn" disabled={!view} onClick={() => moveCrown(1)}>
                右旋
              </button>
            </div>
          </div>
        ) : null}
        </div>

        {view?.data ? (() => {
          const dataSubjectText = view.data.subject ?? ''
          const dataNoticeText = view.data.notice?.detail ?? view.data.notice?.label ?? ''
          const leftAttrib = [dataSubjectText, dataNoticeText].filter(Boolean).join(' · ')
          const providerLink = !isSimulatedData && view.data.source_id ? dataSpec(view.data.source_id)?.attribution : undefined
          const sourceAvailable = isSimulatedData || !view.data.source_id || !!dataSpec(view.data.source_id)
          return (
            <div
              className="hud-data-attrib"
              data-data-status={view.data.status}
              {...(view.data.notice ? { 'data-data-notice': view.data.notice.code } : {})}
            >
              <span>
                {leftAttrib}
              </span>
              <span>
                {isSimulatedData ? (
                  '虚构样本 · 非真实数据（仅用于模拟回放验证）'
                ) : !sourceAvailable ? (
                  `数据来源 ${view.data.source} · 来源暂未启用或已停用`
                ) : (
                  <>
                    数据来源{' '}
                    {providerLink ? (
                      <>
                        <a href={providerLink.url} target="_blank" rel="noreferrer">
                          {view.data.source}
                        </a>
                        {providerLink.license}
                      </>
                    ) : (
                      view.data.source
                    )}{' '}
                    ·{' '}
                    {providerLink?.note ?? '北京时间'}
                  </>
                )}
              </span>
            </div>
          )
        })() : null}

        <div className="ws-footer">
          <div className="sync-states">
            <span className={`sync-dot ${badge.syncTone}`}>
              <i />
              {badge.syncLabel}
            </span>
            {!simulationMode && <span className={`sync-dot ${conn.tone}`} title={conn.label}>
              <i />
              {conn.shortLabel}
            </span>}
          </div>
          <button
            type="button"
            className={syncReady ? 'sync-link-btn is-ready' : 'sync-link-btn'}
            disabled={simulationMode || !badge.canSync || syncBusy}
            onClick={onSync}
          >
            {simulationMode ? '模拟区不可同步' : syncBusy ? '同步中…' : badge.buttonText}
            {syncReady && <span aria-hidden="true">↗</span>}
          </button>
        </div>
      </div>
    </section>
  )
}
