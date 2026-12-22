import { useEffect, useState } from 'react'
import {
  discoveryPresets,
  type DiscoveryState,
  type ExecutionTrace,
  type Health,
  type HistoryInput,
  type Preference,
  type PreferenceChange,
  type SimulationInput,
  type Suggestion,
} from '@lensforge/core'
import {
  DEMO_SCENARIOS,
  buildQuickHistoryEvents,
  describeDiscoveryReason,
  describeSettingsPreset,
  formatCooldownDuration,
  type DemoScenario,
  type DemoScenarioId,
  type QuickHistoryKind,
} from '../demoLab'
import { formatPreferenceScope, formatSimClock } from '../phase4b'

type DemoLabTabProps = {
  backendReady: boolean
  simulationMode: boolean
  busy?: boolean
  scenarioLoadingId: DemoScenarioId | null
  activeScenarioId: DemoScenarioId | null
  simHasData: boolean
  discovery: DiscoveryState | null
  activeSuggestion: Suggestion | null
  lastCheckStatus: string
  idleBlocker: string | null
  preferences: Preference[]
  traces: ExecutionTrace[]
  simNotice?: string | null
  sportsReplay?: {
    active: boolean
    state?: Health['nba_replay']
  }
  onLoadSportsReplay?: () => void
  onToggleSportsReplayPlay?: () => void
  onResetSportsReplay?: () => void
  onSwitchMode: (simulation: boolean) => void
  onLoadScenario: (scenario: DemoScenario) => void
  onFillPrompt: (text: string) => void
  onSimulate: (input: SimulationInput) => void
  onAddPreference: (change: PreferenceChange) => void
  onCheckNow: () => void
  onRetryCheck: () => void
  onRefresh: () => void
}

function ScenarioIcon({ id }: { id: DemoScenarioId }) {
  const common = {
    width: 14,
    height: 14,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  }
  if (id === 'fresh_user') {
    return (
      <svg {...common}>
        <path d="M8 2.5v11M2.5 8h11M4.3 4.3l7.4 7.4" />
      </svg>
    )
  }
  if (id === 'repeated_behavior') {
    return (
      <svg {...common}>
        <path d="M12.5 6.5A4.5 4.5 0 0 0 4 5M3.5 9.5A4.5 4.5 0 0 0 12 11" />
        <path d="M12.5 3.5v3h-3M3.5 12.5v-3h3" />
      </svg>
    )
  }
  if (id === 'personalized_pref') {
    return (
      <svg {...common}>
        <path d="M3 5h10M3 11h10" />
        <circle cx="6" cy="5" r="1.5" fill="#121518" />
        <circle cx="10.5" cy="11" r="1.5" fill="#121518" />
      </svg>
    )
  }
  if (id === 'existing_apps') {
    return (
      <svg {...common}>
        <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
        <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
        <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
        <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
      </svg>
    )
  }
  return (
    <svg {...common}>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M5.5 8h5" />
    </svg>
  )
}

function formatRecentSource(source: 'studio.chat' | 'studio.command' | 'studio.tool' | 'simulation.import'): string {
  if (source === 'simulation.import') return '模拟导入'
  if (source === 'studio.tool') return '工具卡操作'
  if (source === 'studio.command') return '现场卡片'
  return '现场对话'
}

export function DemoLabTab({
  backendReady,
  simulationMode,
  busy = false,
  scenarioLoadingId,
  activeScenarioId,
  simHasData,
  discovery,
  activeSuggestion,
  lastCheckStatus,
  idleBlocker,
  preferences,
  simNotice = null,
  sportsReplay,
  onLoadSportsReplay,
  onToggleSportsReplayPlay,
  onResetSportsReplay,
  onSwitchMode,
  onLoadScenario,
  onFillPrompt,
  onSimulate,
  onAddPreference,
  onCheckNow,
  onRetryCheck,
  onRefresh,
}: DemoLabTabProps) {
  const settings = discovery?.settings ?? discoveryPresets.daily
  const [selectedId, setSelectedId] = useState<DemoScenarioId | null>(
    activeScenarioId ?? (sportsReplay?.active ? null : 'fresh_user'),
  )
  const [pickerOpen, setPickerOpen] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [diagOpen, setDiagOpen] = useState(false)

  // Advanced settings form state
  const [repeats, setRepeats] = useState(String(settings.repeats))
  const [shortMin, setShortMin] = useState(String(settings.short_minutes))
  const [historyDays, setHistoryDays] = useState(String(settings.history_days))
  const [deferHours, setDeferHours] = useState(String(settings.defer_hours))
  const [rejectDays, setRejectDays] = useState(String(Number(settings.reject_days.toFixed(4))))

  const [quickKind, setQuickKind] = useState<QuickHistoryKind>('counter_timer_combo')
  const [quickCount, setQuickCount] = useState('2')
  const [importJson, setImportJson] = useState('')
  const [importError, setImportError] = useState<string | null>(null)

  const [prefScope, setPrefScope] = useState('*')
  const [prefKey, setPrefKey] = useState('')
  const [prefValue, setPrefValue] = useState('')

  useEffect(() => {
    if (activeScenarioId) {
      setSelectedId(activeScenarioId)
      setPickerOpen(false)
    }
  }, [activeScenarioId])

  useEffect(() => {
    if (sportsReplay?.active && !activeScenarioId) {
      setSelectedId(null)
    }
  }, [sportsReplay?.active, activeScenarioId])

  useEffect(() => {
    if (!simulationMode) {
      setPickerOpen(false)
    }
  }, [simulationMode])

  useEffect(() => {
    if (!discovery) return
    setRepeats(String(discovery.settings.repeats))
    setShortMin(String(discovery.settings.short_minutes))
    setHistoryDays(String(discovery.settings.history_days))
    setDeferHours(String(discovery.settings.defer_hours))
    setRejectDays(String(Number(discovery.settings.reject_days.toFixed(4))))
  }, [discovery])

  const hasLoadedScenario = simulationMode && Boolean(activeScenarioId)
  const activeScenario =
    DEMO_SCENARIOS.find((s) => s.id === activeScenarioId) ?? DEMO_SCENARIOS[0]
  const selectedScenario = selectedId ? (DEMO_SCENARIOS.find((s) => s.id === selectedId) ?? null) : null
  const isSelectedLoaded = Boolean(selectedScenario && simulationMode && activeScenarioId === selectedScenario.id)
  const isLoadingSelected = Boolean(selectedScenario && scenarioLoadingId === selectedScenario.id)
  const showScenarioPicker = !hasLoadedScenario || pickerOpen

  const simControlsDisabled = !backendReady || !simulationMode || busy
  const presetName = describeSettingsPreset(settings)
  const simNowMs = discovery?.now_ms ?? Date.now()
  const candidates = discovery?.candidates ?? []
  const recentActions = discovery?.recent ?? []
  const cooldowns = discovery?.cooldowns ?? []
  const lastDecision = discovery?.last_decision ?? null
  const activeCooldowns = cooldowns.filter((c) => c.until_ms > simNowMs)
  const primaryCandidate =
    [...candidates].sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1
      const aCombo = a.sequence.includes('→') ? 1 : 0
      const bCombo = b.sequence.includes('→') ? 1 : 0
      if (aCombo !== bCombo) return bCombo - aCombo
      return b.count - a.count
    })[0] ?? null
  const eligibleCount = candidates.filter((c) => c.eligible).length
  const liveActions = recentActions.filter((a) => a.source !== 'simulation.import')
  const liveActionCount = liveActions.length
  const importedActionCount = recentActions.filter((a) => a.source === 'simulation.import').length

  // Compute highlighted step index STRICTLY from real discovery data (op, order, scope, window, cooldown).
  // Returns -1 (neutral guide) whenever progress cannot be reliably inferred.
  const currentStepIndex = (() => {
    if (!hasLoadedScenario || !discovery) return -1
    if (activeScenario.id === 'repeated_behavior') {
      const comboCandidate = candidates.find((c) => c.sequence === 'counter.start → timer.start')
      if (
        (comboCandidate && comboCandidate.count >= comboCandidate.threshold) ||
        activeSuggestion?.source === 'behavior'
      ) {
        return 2
      }
      if (liveActions.length === 0) {
        return 0
      }
      const expectedScope = comboCandidate?.scope?.trim() || '训练组数'
      const lastLive = liveActions[liveActions.length - 1]
      const withinShortWindow = simNowMs - lastLive.at_ms <= settings.short_minutes * 60_000
      const liveLabel = typeof lastLive.params.label === 'string' ? lastLive.params.label.trim() : ''
      if (lastLive.op === 'counter.start' && liveLabel === expectedScope && withinShortWindow) {
        return 1
      }
      // Unrelated operation or out-of-order action: keep neutral guide rather than advancing wrongly
      return -1
    }
    if (activeScenario.id === 'reject_cooldown') {
      if (activeCooldowns.length > 0) {
        return lastDecision?.reason === 'cooldown' ? 1 : 0
      }
      if (eligibleCount > 0) {
        return 2
      }
      return -1
    }
    // Open-ended scenarios (01, 03, 04): keep neutral guide instead of assuming step completion
    return -1
  })()

  // Natural-language live status sentences strictly derived from real backend DiscoveryState
  const liveFeedbackLines = (() => {
    if (!simulationMode || !discovery) {
      return ['当前处于正式环境。选中任一情境并点击「开始体验此情境」，即可在独立模拟区演示。']
    }
    const lines: string[] = []
    if (activeCooldowns.length > 0) {
      const soonestMin = Math.max(1, Math.ceil((activeCooldowns[0].until_ms - simNowMs) / 60_000))
      lines.push(`此前已拒绝此类建议，目前处于冷却中（约剩余 ${soonestMin} 分钟），助手将保持安静。`)
    } else if (
      (cooldowns.length > 0 || lastDecision?.reason === 'cooldown') &&
      eligibleCount > 0
    ) {
      lines.push(
        `冷却已结束，且原有 ${discovery.evidence_count} 条行为记录仍在有效窗口内，已恢复判断资格。`,
      )
    } else if (primaryCandidate) {
      const remaining = Math.max(0, primaryCandidate.threshold - primaryCandidate.count)
      if (remaining > 0) {
        lines.push(
          `已记录 ${primaryCandidate.count} / ${primaryCandidate.threshold} 次相似操作${
            importedActionCount > 0 && liveActionCount === 0 ? '（来自模拟历史）' : ''
          }，再完成 ${remaining} 次即可达到发现门槛。`,
        )
      } else {
        lines.push(
          `已完成 ${primaryCandidate.count} / ${primaryCandidate.threshold} 次相似操作，已达到发现门槛。`,
        )
      }
    } else if (discovery.evidence_count === 0) {
      lines.push('当前尚无行为记录，可直接通过左侧对话开始体验。')
    } else {
      lines.push(`当前窗口内共有 ${discovery.evidence_count} 条行为记录。`)
    }

    if (idleBlocker) {
      lines.push(`当前正在忙碌（${idleBlocker}），非必要主动建议会等待空闲后再判断。`)
    } else if (activeSuggestion) {
      lines.push(
        activeSuggestion.status === 'preview'
          ? '已在右侧眼镜屏幕打开试用预览，满意后再确认保存。'
          : '左侧对话已展示一条主动建议，你可以试用、调整、暂缓或拒绝。',
      )
    } else if (
      activeScenario.id === 'repeated_behavior' &&
      currentStepIndex === -1 &&
      liveActionCount > 0
    ) {
      lines.push('检测到与当前训练组合无关的现场操作，未计入重复进度；可继续按下方步骤体验。')
    } else {
      lines.push('界面空闲，完成操作或触发判断时交由助手真实评估。')
    }
    return lines
  })()

  const handleGenerateQuickJson = () => {
    const anchor = discovery?.now_ms ?? Date.now()
    const events = buildQuickHistoryEvents(anchor, quickKind, Number(quickCount) || 2)
    setImportJson(JSON.stringify(events, null, 2))
    setImportError(null)
  }

  const handleImportSubmit = () => {
    setImportError(null)
    try {
      const parsed = JSON.parse(importJson)
      const events: HistoryInput[] | null = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray(parsed.events)
          ? parsed.events
          : null
      if (!events || events.length === 0) {
        setImportError('请提供非空的 JSON 事件数组（或包含 events 字段的对象）。')
        return
      }
      onSimulate({ action: 'import', events })
    } catch {
      setImportError('JSON 解析失败，请检查格式。')
    }
  }

  const handleAddSimPref = () => {
    const scope = prefScope.trim() || '*'
    const key = prefKey.trim()
    const value = prefValue.trim()
    if (!key || !value || simControlsDisabled) return
    onAddPreference({ action: 'set', data: { scope, key, value }, confirm: true })
    setPrefKey('')
    setPrefValue('')
  }

  const showOverwriteHint = simHasData && !isSelectedLoaded
  const replayState = sportsReplay?.state

  return (
    <div className="demo-lab">
      {onLoadSportsReplay ? (
        <div className="sim-guide-card" data-sports-replay-card="true">
          <div className="sim-guide-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span className="obs-badge warn">模拟赛事 · 非真实数据</span>
              <strong style={{ fontSize: 13 }}>模拟赛况回放</strong>
            </div>
            {sportsReplay?.active && replayState ? (
              <span className="obs-badge">
                第 {replayState.step + 1} / 7 步 · {replayState.playing ? '回放中' : '已暂停'}
              </span>
            ) : null}
          </div>
          <div className="sim-guide-story">
            演示赛前、比分推进、信号异常与终场状态（独立模拟数据）。
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {!sportsReplay?.active ? (
                <button
                type="button"
                className="btn-ghost"
                disabled={!backendReady || busy}
                onClick={onLoadSportsReplay}
              >
                载入模拟赛况
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={!backendReady || busy}
                  onClick={onToggleSportsReplayPlay}
                >
                  {replayState?.playing ? '暂停回放' : '开始回放'}
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={!backendReady || busy}
                  onClick={onResetSportsReplay}
                >
                  重置回放
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}

      {!backendReady ? (
        <div className="sim-await-box">
          <strong>模拟服务接口未启用</strong>
          <div>当前后端未返回模拟环境状态，待接口就绪后可加载演示情境。</div>
        </div>
      ) : null}

      {/* Top Bar: Compact Active Scenario Switcher when loaded, or Minimal Mode Strip before loading */}
      {hasLoadedScenario ? (
        <div className="lab-active-bar" data-compact-switcher="true">
          <div className="lab-active-id">
            <span className="scenario-live-dot" aria-hidden="true" />
            <span className="scenario-code">{activeScenario.code}</span>
            <strong className="lab-active-name">{activeScenario.title}</strong>
          </div>
          <div className="lab-active-actions">
            <button
              type="button"
              className="dev-btn"
              data-toggle-picker="true"
              aria-expanded={pickerOpen}
              disabled={!backendReady || busy}
              onClick={() => {
                setPickerOpen((open) => {
                  const next = !open
                  if (!next && activeScenarioId) setSelectedId(activeScenarioId)
                  return next
                })
              }}
            >
              {pickerOpen ? '收起列表 ▴' : '切换情境 ▾'}
            </button>
            <button
              type="button"
              className="dev-btn"
              disabled={!backendReady || busy}
              onClick={() => onSwitchMode(false)}
            >
              退出模拟
            </button>
          </div>
        </div>
      ) : !simulationMode ? (
        <div className="lab-env-strip">
          <div className="lab-env-left">
            <span className="lab-dot ok" aria-hidden="true" />
            <div>
              <div className="lab-env-label">正式使用模式</div>
              <div className="lab-env-sub">选择下方情境即可进入独立模拟演示</div>
            </div>
          </div>
          <button
            type="button"
            className="dev-btn"
            disabled={!backendReady || busy}
            onClick={() => onSwitchMode(true)}
          >
            进入模拟
          </button>
        </div>
      ) : null}

      {simNotice ? (
        <div className="lab-notice" role="status">
          {simNotice}
        </div>
      ) : null}

      {/* Expandable 5-Scenario Accordion Picker: zero duplicate titles, single primary CTA */}
      {showScenarioPicker ? (
        <div className={hasLoadedScenario ? 'lab-picker-drawer' : 'lab-layer'} data-scenario-picker="open">
          {!hasLoadedScenario ? <div className="lab-layer-label">选择演示情境</div> : null}
          <div className="scenario-selector" role="tablist" aria-label="五个预设情境">
            {DEMO_SCENARIOS.map((sc) => {
              const isSelected = selectedScenario?.id === sc.id
              const isRunning = simulationMode && activeScenarioId === sc.id
              return (
                <div
                  key={sc.id}
                  className={`scenario-accordion-item ${isSelected ? 'selected' : ''} ${isRunning ? 'running' : ''}`.trim()}
                  data-selected-scenario={isSelected ? sc.id : undefined}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`scenario-pill ${isSelected ? 'selected' : ''} ${isRunning ? 'running' : ''}`.trim()}
                    data-scenario-id={sc.id}
                    data-scenario-active={isRunning ? 'true' : 'false'}
                    onClick={() => setSelectedId((prev) => (prev === sc.id && !isRunning ? null : sc.id))}
                  >
                    <span className="scenario-pill-icon">
                      <ScenarioIcon id={sc.id} />
                    </span>
                    <span className="scenario-pill-main">
                      <span className="scenario-pill-title">
                        <span className="scenario-pill-num">{sc.code}</span>
                        {sc.title}
                      </span>
                      <span className="scenario-pill-tag">{sc.tagline}</span>
                    </span>
                    {isRunning ? <span className="lab-running-tag">当前</span> : null}
                  </button>

                  {isSelected ? (
                    <div className="scenario-accordion-body">
                      <p className="lab-story-text">{sc.story}</p>
                      <div className="lab-chip-row">
                        {sc.preparedChips.map((chip, i) => (
                          <span key={i} className="lab-soft-chip">
                            {chip}
                          </span>
                        ))}
                      </div>
                      <div className="lab-primary-row">
                        <button
                          type="button"
                          className="lab-primary-btn"
                          data-load-scenario-btn="true"
                          disabled={!backendReady || busy}
                          onClick={() => onLoadScenario(sc)}
                        >
                          {isLoadingSelected
                            ? '正在准备情境…'
                            : isSelectedLoaded
                              ? '重新开始此情境'
                              : '开始体验此情境'}
                        </button>
                        {hasLoadedScenario ? (
                          <button
                            type="button"
                            className="dev-btn"
                            disabled={busy}
                            onClick={() => {
                              if (activeScenarioId) setSelectedId(activeScenarioId)
                              setPickerOpen(false)
                            }}
                          >
                            取消
                          </button>
                        ) : null}
                      </div>
                      <div className="lab-quiet-hint">
                        {showOverwriteHint
                          ? '切换将替换模拟区数据，不影响正式环境；加载不调用模型。'
                          : '仅准备模拟历史数据，不自动调用模型。'}
                      </div>
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        </div>
      ) : null}

      {/* ACTIVE SCENARIO WORKSPACE: Compact Above-the-Fold View (Story + Live Progress + Next Step + Prompts) */}
      {hasLoadedScenario && !pickerOpen ? (
        <>
          {/* Compact Card 1: Initial Background + Dynamic Live Progress (zero static conflicts) */}
          <section
            className="lab-compact-card"
            aria-label="当前情境与实时进度"
            data-demo-feedback="true"
            data-active-scenario={activeScenario.id}
          >
            <p className="lab-bg-line">{activeScenario.story}</p>

            {primaryCandidate ? (
              <div className="lab-progress-row">
                <div className="lab-progress-meta">
                  <span>当前真实进度</span>
                  <strong>
                    {primaryCandidate.count} / {primaryCandidate.threshold}
                  </strong>
                </div>
                <div className="lab-progress-track">
                  <i
                    style={{
                      width: `${Math.min(100, Math.round((primaryCandidate.count / Math.max(1, primaryCandidate.threshold)) * 100))}%`,
                    }}
                  />
                </div>
              </div>
            ) : null}

            <ul className="lab-feedback-list">
              {liveFeedbackLines.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>

            {lastDecision ? (
              <div className="lab-last-decision">
                <div className="lab-last-head">
                  <span>最近一次历史判断</span>
                  <span>{formatSimClock(lastDecision.at_ms)}</span>
                </div>
                <div className="lab-last-text">{lastDecision.failure_code === 'local_budget_exhausted' ? '本次模型额度已用完'
                  : lastDecision.failure_code === 'internal_error' ? '建议处理异常'
                  : lastDecision.failure_code === 'model_unavailable' ? '模型未启用'
                  : describeDiscoveryReason(lastDecision.reason)}</div>
                {lastDecision.retryable ? (
                  <div style={{ marginTop: 6 }}>
                    <button
                      type="button"
                      className="dev-btn sim-active warn"
                      disabled={!backendReady || busy}
                      onClick={onRetryCheck}
                    >
                      手动重试判断
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="lab-inline-tools">
              <span className="lab-source-meta">
                模拟历史 {importedActionCount} · 现场操作 {liveActionCount}
              </span>
              <div className="lab-inline-links">
                <button
                  type="button"
                  className="lab-text-btn"
                  disabled={!backendReady || busy}
                  onClick={onRefresh}
                >
                  刷新
                </button>
                <button
                  type="button"
                  className="lab-text-btn"
                  disabled={!backendReady || busy}
                  onClick={() => onLoadScenario(activeScenario)}
                >
                  重开情境
                </button>
                <button
                  type="button"
                  className="lab-text-btn"
                  disabled={simControlsDisabled}
                  title="仅清空模拟区数据与模拟 HUD 进度，不影响正式环境"
                  onClick={() => onSimulate({ action: 'reset' })}
                >
                  清空模拟
                </button>
              </div>
            </div>
          </section>

          {/* Compact Card 2: Guided Next Step + Fill-Only Recommended Prompts */}
          <section className="lab-guide-card" aria-label="下一步操作引导">
            <div className="lab-guide-head">
              <span className="lab-layer-label" style={{ margin: 0 }}>
                下一步操作
              </span>
              <span className="lab-guide-sub">推荐输入仅填入，不自动发送</span>
            </div>

            <ol className="lab-step-list">
              {activeScenario.steps.map((step, idx) => (
                <li key={idx} className={idx === currentStepIndex ? 'is-current' : ''}>
                  <span className="lab-step-num">{idx + 1}</span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>

            {activeScenario.quickAdvanceMinutes ? (
              <div className="lab-quick-actions">
                <button
                  type="button"
                  className={`dev-btn ${activeCooldowns.length === 0 ? 'sim-active' : ''}`}
                  disabled={!backendReady || busy}
                  onClick={onCheckNow}
                >
                  请助手判断一次
                </button>
                <button
                  type="button"
                  className={`dev-btn ${activeCooldowns.length > 0 ? 'sim-active warn' : ''}`}
                  disabled={simControlsDisabled}
                  onClick={() =>
                    onSimulate({ action: 'advance', minutes: activeScenario.quickAdvanceMinutes! })
                  }
                >
                  推进模拟时间 +{activeScenario.quickAdvanceMinutes} 分钟
                </button>
              </div>
            ) : null}

            {activeScenario.prompts.length > 0 ? (
              <div className="prompt-list">
                {activeScenario.prompts.map((p, idx) => {
                  const highlight =
                    activeScenario.id === 'repeated_behavior' && idx === currentStepIndex
                  return (
                    <button
                      key={idx}
                      type="button"
                      className={`prompt-fill-btn ${highlight ? 'is-next' : ''}`.trim()}
                      onClick={() => onFillPrompt(p.text)}
                    >
                      <span className="prompt-fill-label">
                        {p.label}
                        {highlight ? ' · 下一步' : ''}
                      </span>
                      <span className="prompt-fill-text">“{p.text}”</span>
                    </button>
                  )
                })}
              </div>
            ) : null}
          </section>
        </>
      ) : null}

      {/* LAYER 5A: Collapsible Advanced Config (Collapsed by Default) */}
      <div className="lab-accordion">
        <button
          type="button"
          className="lab-accordion-head"
          aria-expanded={advancedOpen}
          data-accordion="advanced"
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          <span>高级配置</span>
          <span className="lab-chevron">{advancedOpen ? '收起 ▴' : '展开 ▾'}</span>
        </button>

        {advancedOpen ? (
          <div className="lab-accordion-body">
            {!simulationMode ? (
              <div className="sim-note">高级配置仅在模拟情境下可用，请先进入模拟或开始任一情境。</div>
            ) : null}

            {/* Threshold & Cooldown Config */}
            <div className="sim-card">
              <div className="dev-sec">
                <span>发现阈值、窗口与冷却</span>
                <span>{presetName}</span>
              </div>
              <div className="sim-seg">
                <button
                  type="button"
                  className={`dev-btn ${presetName === '日常预设' ? 'sim-active' : ''}`}
                  disabled={simControlsDisabled}
                  onClick={() => onSimulate({ action: 'configure', preset: 'daily' })}
                >
                  日常预设 (3次)
                </button>
                <button
                  type="button"
                  className={`dev-btn ${presetName === '快速演示' ? 'sim-active' : ''}`}
                  disabled={simControlsDisabled}
                  onClick={() => onSimulate({ action: 'configure', preset: 'quick' })}
                >
                  快速演示 (2次)
                </button>
              </div>
              <div className="sim-grid">
                <label className="sim-field">
                  <span>发现阈值(次)</span>
                  <input
                    type="number"
                    min={2}
                    max={20}
                    disabled={simControlsDisabled}
                    value={repeats}
                    onChange={(e) => setRepeats(e.target.value)}
                  />
                </label>
                <label className="sim-field">
                  <span>短窗口(分)</span>
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    disabled={simControlsDisabled}
                    value={shortMin}
                    onChange={(e) => setShortMin(e.target.value)}
                  />
                </label>
                <label className="sim-field">
                  <span>历史窗口(天)</span>
                  <input
                    type="number"
                    min={1}
                    max={30}
                    disabled={simControlsDisabled}
                    value={historyDays}
                    onChange={(e) => setHistoryDays(e.target.value)}
                  />
                </label>
                <label className="sim-field">
                  <span>暂缓冷却(时)</span>
                  <input
                    type="number"
                    min={0.1}
                    max={720}
                    step="0.25"
                    disabled={simControlsDisabled}
                    value={deferHours}
                    onChange={(e) => setDeferHours(e.target.value)}
                  />
                </label>
                <label className="sim-field">
                  <span>拒绝冷却(天)</span>
                  <input
                    type="number"
                    min={0.01}
                    max={90}
                    step="0.01"
                    disabled={simControlsDisabled}
                    value={rejectDays}
                    onChange={(e) => setRejectDays(e.target.value)}
                  />
                </label>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span className="sim-note">当前拒绝冷却约 {formatCooldownDuration(settings.reject_days)}</span>
                <button
                  type="button"
                  className="dev-btn"
                  disabled={simControlsDisabled}
                  onClick={() =>
                    onSimulate({
                      action: 'configure',
                      settings: {
                        repeats: Math.max(2, Math.min(20, Math.round(Number(repeats) || settings.repeats))),
                        short_minutes: Math.max(
                          1,
                          Math.min(1440, Math.round(Number(shortMin) || settings.short_minutes)),
                        ),
                        history_days: Math.max(
                          1,
                          Math.min(30, Math.round(Number(historyDays) || settings.history_days)),
                        ),
                        defer_hours: Math.max(0.01, Number(deferHours) || settings.defer_hours),
                        reject_days: Math.max(0.001, Number(rejectDays) || settings.reject_days),
                      },
                    })
                  }
                >
                  应用参数
                </button>
              </div>
            </div>

            {/* Simulated Clock Advance */}
            <div className="sim-card">
              <div className="dev-sec">
                <span>推进模拟时间</span>
                <span className="obs-val mono" style={{ fontSize: 11.5 }}>
                  {discovery ? formatSimClock(discovery.now_ms) : '—'}
                </span>
              </div>
              <div className="sim-seg">
                <button
                  type="button"
                  className="dev-btn"
                  disabled={simControlsDisabled}
                  onClick={() => onSimulate({ action: 'advance', minutes: 15 })}
                >
                  +15 分钟
                </button>
                <button
                  type="button"
                  className="dev-btn"
                  disabled={simControlsDisabled}
                  onClick={() => onSimulate({ action: 'advance', minutes: 60 })}
                >
                  +1 小时
                </button>
                <button
                  type="button"
                  className="dev-btn"
                  disabled={simControlsDisabled}
                  onClick={() => onSimulate({ action: 'advance', minutes: 1440 })}
                >
                  +1 天
                </button>
                <button
                  type="button"
                  className="dev-btn"
                  disabled={simControlsDisabled}
                  onClick={() => onSimulate({ action: 'advance', minutes: 10080 })}
                >
                  +7 天
                </button>
              </div>
              <div className="sim-note">仅推进模拟行为时钟，不加速真实倒计时，也不自动调用模型。</div>
            </div>

            {/* History Builder & JSON Import */}
            <div className="sim-card">
              <div className="dev-sec">
                <span>历史行为配置与导入</span>
                <span>不自动调用模型</span>
              </div>
              <div className="sim-pref-row">
                <select
                  className="sim-select"
                  disabled={simControlsDisabled}
                  value={quickKind}
                  onChange={(e) => setQuickKind(e.target.value as QuickHistoryKind)}
                >
                  <option value="counter_timer_combo">健身组数 → 10s 休息组合</option>
                  <option value="counter_note_combo">展品抽检：计数 → 记事（开发测试）</option>
                  <option value="note_repeat">重复记事（note.start）</option>
                </select>
                <input
                  className="sim-input"
                  type="number"
                  min={1}
                  max={10}
                  style={{ width: 52, flex: '0 0 auto' }}
                  disabled={simControlsDisabled}
                  value={quickCount}
                  onChange={(e) => setQuickCount(e.target.value)}
                  aria-label="重复次数"
                />
                <button
                  type="button"
                  className="dev-btn"
                  disabled={simControlsDisabled}
                  onClick={handleGenerateQuickJson}
                >
                  生成模板
                </button>
              </div>
              <textarea
                className="sim-textarea"
                rows={4}
                disabled={simControlsDisabled}
                placeholder='[{"at_ms": ..., "command": {"kind":"note","op":"start","text":"示例"}}]'
                value={importJson}
                onChange={(e) => setImportJson(e.target.value)}
              />
              {importError ? <div style={{ color: '#ff7b72', fontSize: 11 }}>{importError}</div> : null}
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="dev-btn"
                  disabled={simControlsDisabled || !importJson.trim()}
                  onClick={handleImportSubmit}
                >
                  导入历史
                </button>
              </div>
            </div>

            {/* Test Preferences */}
            <div className="sim-card">
              <div className="dev-sec">
                <span>模拟区偏好配置 ({preferences.length})</span>
              </div>
              <div className="sim-pref-row">
                <input
                  className="sim-input"
                  style={{ maxWidth: 64 }}
                  disabled={simControlsDisabled}
                  placeholder="范围 *"
                  value={prefScope}
                  onChange={(e) => setPrefScope(e.target.value)}
                />
                <input
                  className="sim-input"
                  disabled={simControlsDisabled}
                  placeholder="偏好项"
                  value={prefKey}
                  onChange={(e) => setPrefKey(e.target.value)}
                />
                <input
                  className="sim-input"
                  disabled={simControlsDisabled}
                  placeholder="偏好值"
                  value={prefValue}
                  onChange={(e) => setPrefValue(e.target.value)}
                />
                <button
                  type="button"
                  className="dev-btn"
                  disabled={simControlsDisabled || !prefKey.trim() || !prefValue.trim()}
                  onClick={handleAddSimPref}
                >
                  写入
                </button>
              </div>
              {preferences.length > 0 ? (
                <div className="code-block">
                  {preferences
                    .map(
                      (p) => `[${formatPreferenceScope(p.scope)}] ${p.key}: ${p.value} (${p.source} v${p.revision})`,
                    )
                    .join('\n')}
                </div>
              ) : null}
            </div>

            {/* Reset Simulation */}
            <div className="sim-card">
              <div className="dev-sec">
                <span>重置模拟环境</span>
                <button
                  type="button"
                  className="dev-btn"
                  disabled={simControlsDisabled}
                  onClick={() => onSimulate({ action: 'reset' })}
                >
                  立即重置
                </button>
              </div>
              <div className="sim-note">
                仅清空模拟区的历史记录、应用、偏好、冷却及模拟 HUD 进度，正式环境数据与进度不受影响。
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {/* LAYER 5B: Collapsible Developer Diagnostics (Collapsed by Default) */}
      <div className="lab-accordion">
        <button
          type="button"
          className="lab-accordion-head"
          aria-expanded={diagOpen}
          data-accordion="diagnostics"
          onClick={() => setDiagOpen((v) => !v)}
        >
          <span>开发者诊断</span>
          <span className="lab-chevron">{diagOpen ? '收起 ▴' : '展开 ▾'}</span>
        </button>

        {diagOpen ? (
          <div className="lab-accordion-body" data-demo-observation="true">
            <div className="sim-card">
              <div className="dev-sec">
                <span>接口原始诊断（/discovery）</span>
                <div className="sim-seg">
                  <button
                    type="button"
                    className="dev-btn"
                    disabled={!backendReady || busy}
                    onClick={onCheckNow}
                  >
                    判断一次
                  </button>
                  <button
                    type="button"
                    className="dev-btn"
                    disabled={!backendReady || busy}
                    onClick={onRefresh}
                  >
                    刷新
                  </button>
                </div>
              </div>

              <div className="obs-grid">
                <div className="obs-tile">
                  <span className="obs-label">evidence_count</span>
                  <strong className="obs-val">{discovery?.evidence_count ?? 0}</strong>
                  <span className="obs-sub">
                    {settings.short_minutes}m / {settings.history_days}d
                  </span>
                </div>
                <div className="obs-tile">
                  <span className="obs-label">repeats / cooldown</span>
                  <strong className="obs-val">{settings.repeats}</strong>
                  <span className="obs-sub">
                    defer {settings.defer_hours}h · reject {formatCooldownDuration(settings.reject_days)}
                  </span>
                </div>
                <div className="obs-tile">
                  <span className="obs-label">idle_gate</span>
                  <strong className={`obs-val ${idleBlocker ? 'warn' : 'ok'}`}>
                    {idleBlocker ? 'busy' : 'idle'}
                  </strong>
                  <span className="obs-sub">{idleBlocker ?? 'ready'}</span>
                </div>
                <div className="obs-tile">
                  <span className="obs-label">now_ms</span>
                  <strong className="obs-val mono">
                    {discovery ? formatSimClock(discovery.now_ms) : '—'}
                  </strong>
                  <span className="obs-sub">{lastCheckStatus}</span>
                </div>
              </div>

              <div className="obs-block">
                <div className="obs-row">
                  <span className="obs-key">candidates ({candidates.length})</span>
                  <span className="obs-val-inline">eligible: {eligibleCount}</span>
                </div>
                {candidates.length === 0 ? (
                  <div className="sim-note">[]</div>
                ) : (
                  <div className="obs-detail-box">
                    {candidates.map((c, idx) => {
                      const cooled = Boolean(c.cooldown_until_ms && c.cooldown_until_ms > simNowMs)
                      return (
                        <div key={`${c.sequence}-${idx}`} className="obs-cand-item">
                          <div className="obs-cand-row">
                            <span>
                              <strong>{c.sequence}</strong>{' '}
                              <span className="obs-mono">
                                {c.count}/{c.threshold}
                              </span>{' '}
                              <span style={{ color: '#8a939e' }}>
                                ({c.window} · imp:{c.imported_events})
                              </span>
                            </span>
                            <span className={`obs-badge ${cooled ? 'warn' : c.eligible ? 'ok' : 'muted'}`}>
                              {cooled ? 'cooldown' : c.eligible ? 'eligible' : 'pending'}
                            </span>
                          </div>
                          {c.stable.length > 0 ? (
                            <div className="obs-stable-line">
                              stable: {JSON.stringify(c.stable)}
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              <div className="obs-block">
                <div className="obs-row">
                  <span className="obs-key">last_decision</span>
                  <span className="obs-val-inline">
                    {lastDecision ? `${lastDecision.source} · ${lastDecision.reason}` : 'none'}
                  </span>
                </div>
                {lastDecision ? (
                  <div className="code-block">{JSON.stringify(lastDecision, null, 2)}</div>
                ) : null}
              </div>

              <div className="obs-block">
                <div className="obs-row">
                  <span className="obs-key">cooldowns ({activeCooldowns.length} active / {cooldowns.length})</span>
                </div>
                {cooldowns.length === 0 ? (
                  <div className="sim-note">[]</div>
                ) : (
                  <div className="obs-detail-box">
                    {cooldowns.map((c, idx) => {
                      const active = c.until_ms > simNowMs
                      return (
                        <div key={`${c.action}-${c.until_ms}-${idx}`} className="obs-cand-row">
                          <span>
                            [{c.action}] {c.sequence ?? '*'}
                            {c.scope ? ` · ${c.scope}` : ''}
                          </span>
                          <span className={`obs-badge ${active ? 'warn' : 'ok'}`}>
                            {active ? formatSimClock(c.until_ms) : 'expired'}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              <div className="obs-block">
                <div className="sim-diag-label">recent ({recentActions.length})</div>
                <div className="code-block">
                  {recentActions.length === 0
                    ? '[]'
                    : recentActions
                        .slice(0, 12)
                        .map(
                          (a) =>
                            `${formatSimClock(a.at_ms)} [${formatRecentSource(a.source)}] ${a.op}${
                              Object.keys(a.params).length > 0 ? ' ' + JSON.stringify(a.params) : ''
                            }`,
                        )
                        .join('\n')}
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
