import { useEffect, useState } from 'react'
import type {
  AppVersion,
  DiscoveryState,
  ExecutionTrace,
  Frame,
  Health,
  Preference,
  PreferenceChange,
  RuntimeState,
  SimulationInput,
  Suggestion,
  SyncStatus,
  UserData,
  VersionEntry,
} from '@lensforge/core'
import type { DemoScenario } from '../demoLab'
import { formatTimeOfDay } from '../format'
import { DemoLabTab } from './DemoLabTab'

type DevDrawerProps = {
  open: boolean
  requestedTab?: 'trace' | 'detail' | 'demo'
  onClose?: () => void
  activeVersion: AppVersion | null
  displayedVersion: AppVersion | null
  displayedFrame: Frame | null
  activeSync: SyncStatus | undefined
  isIsolatedPreview: boolean
  pendingDiff?: VersionEntry['diff']
  versions: VersionEntry[]
  traces: ExecutionTrace[]
  records: UserData[]
  simulationBackendReady: boolean
  simulationMode: boolean
  simulationBusy: boolean
  scenarioLoadingId: DemoScenario['id'] | null
  activeScenarioId: DemoScenario['id'] | null
  simHasData: boolean
  discovery: DiscoveryState | null
  activeSuggestion: Suggestion | null
  lastCheckStatus: string
  idleBlocker: string | null
  preferences: Preference[]
  simNotice: string | null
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
  onRefreshSimulation: () => void
  onRefreshTraces: () => void
  onPreviewHistoryVersion: (version: AppVersion) => void
  onPreviewMigration: (targetVersion: AppVersion) => void
  onExitIsolated: () => void
  onResetLocalProgress: () => void
}

function renderDiffOp(op: VersionEntry['diff'][number], idx: number) {
  const value = 'value' in op ? JSON.stringify(op.value) : ''
  const cls = op.op === 'add' ? 'diff-add' : op.op === 'remove' ? 'diff-del' : 'diff-rep'
  const sign = op.op === 'add' ? '+' : op.op === 'remove' ? '-' : '~'
  return (
    <span key={idx} className={cls}>
      {sign} {op.op} {op.path}
      {value ? `: ${value}` : ''}
    </span>
  )
}

export function DevDrawer({
  open,
  requestedTab,
  onClose,
  activeVersion,
  displayedVersion,
  displayedFrame,
  activeSync,
  isIsolatedPreview,
  pendingDiff,
  versions,
  traces,
  records,
  simulationBackendReady,
  simulationMode,
  simulationBusy,
  scenarioLoadingId,
  activeScenarioId,
  simHasData,
  discovery,
  activeSuggestion,
  lastCheckStatus,
  idleBlocker,
  preferences,
  simNotice,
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
  onRefreshSimulation,
  onRefreshTraces,
  onPreviewHistoryVersion,
  onPreviewMigration,
  onExitIsolated,
  onResetLocalProgress,
}: DevDrawerProps) {
  const [tab, setTab] = useState<'trace' | 'detail' | 'sim'>('trace')
  // null = auto-follow latest trace (traces[0]); non-null = user explicitly pinned a historical trace.
  const [pinnedTraceId, setPinnedTraceId] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [copiedId, setCopiedId] = useState(false)

  useEffect(() => {
    if (!open || !requestedTab) return
    setTab(requestedTab === 'demo' ? 'sim' : requestedTab)
  }, [open, requestedTab])

  useEffect(() => {
    if (pinnedTraceId && !traces.some((t) => t.id === pinnedTraceId)) {
      setPinnedTraceId(null)
    }
  }, [traces, pinnedTraceId])

  if (!open) return null

  const latestTrace = traces[0] ?? null
  const pinnedTrace = pinnedTraceId ? (traces.find((t) => t.id === pinnedTraceId) ?? null) : null
  const activeTrace = pinnedTrace ?? latestTrace
  const isViewingHistory = Boolean(pinnedTrace && latestTrace && pinnedTrace.id !== latestTrace.id)
  const runtimeState: RuntimeState | null = displayedFrame?.state ?? null

  const copySchema = async () => {
    if (!displayedVersion) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(displayedVersion.config, null, 2))
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard unavailable in insecure context.
    }
  }

  const copyAppId = async () => {
    if (!displayedVersion) return
    try {
      await navigator.clipboard.writeText(displayedVersion.app_id)
      setCopiedId(true)
      window.setTimeout(() => setCopiedId(false), 1500)
    } catch {
      // Clipboard unavailable in insecure context.
    }
  }

  const shortAppId = displayedVersion
    ? displayedVersion.app_id.replace(/^app_/, '').slice(0, 8)
    : null

  return (
    <>
      <div className="dev-drawer-scrim" onClick={onClose} aria-hidden="true" />
      <aside className="dev-drawer" aria-label="开发者模式">
      <div className="dev-head">
        <div className="dev-head-title">
          <strong className="dev-head-name" title={displayedVersion ? `${displayedVersion.config.name} (${displayedVersion.app_id})` : 'standby'}>
            {displayedVersion ? displayedVersion.config.name : '待命中'}
          </strong>
          {displayedVersion ? (
            <span className="dev-head-ver tabular">
              v{displayedVersion.revision}
              {isIsolatedPreview ? ' · 预览' : ''}
            </span>
          ) : null}
          {shortAppId ? (
            <button
              type="button"
              className="dev-id-chip"
              title={`点击复制完整 ID: ${displayedVersion!.app_id}`}
              onClick={() => void copyAppId()}
            >
              {copiedId ? '已复制' : shortAppId}
            </button>
          ) : null}
        </div>
        <div className="dev-head-right">
          {activeTrace?.model ? (
            <span className="dev-model-tag" title={activeTrace.model}>
              {activeTrace.model}
            </span>
          ) : null}
          {onClose ? (
            <button
              type="button"
              className="dev-close-btn"
              onClick={onClose}
              aria-label="关闭开发者模式"
              title="关闭"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          ) : null}
        </div>
      </div>

      <div className="dev-tabs">
        <button
          type="button"
          className={`dev-tab ${tab === 'trace' ? 'active' : ''}`}
          onClick={() => setTab('trace')}
        >
          执行轨迹 ({traces.length})
        </button>
        <button
          type="button"
          className={`dev-tab ${tab === 'detail' ? 'active' : ''}`}
          onClick={() => setTab('detail')}
        >
          应用详情
        </button>
        <button
          type="button"
          className={`dev-tab ${tab === 'sim' ? 'active' : ''}`}
          onClick={() => setTab('sim')}
        >
          Demo Lab
          {simulationMode ? <span className="dev-tab-dot" aria-label="模拟环境已开启" /> : null}
        </button>
      </div>

      <div className="dev-body">
        {tab === 'trace' ? (
          <>
            <div className="dev-sec">
              <span>
                真实执行与同步记录{' '}
                {isViewingHistory ? (
                  <span style={{ color: '#f6c453' }}>· 查看历史轨迹（已固定）</span>
                ) : (
                  <span style={{ color: '#44ff66' }}>· 自动跟随最新</span>
                )}
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                {isViewingHistory ? (
                  <button type="button" className="dev-btn" onClick={() => setPinnedTraceId(null)}>
                    回到最新
                  </button>
                ) : null}
                <button type="button" className="dev-btn" onClick={onRefreshTraces}>
                  刷新
                </button>
              </div>
            </div>

            {traces.length === 0 ? (
              <div className="code-block">暂无服务端执行记录。</div>
            ) : (
              <>
                <div className="trace-picker">
                  {traces.slice(0, 8).map((tr, index) => {
                    const lastStep = tr.events[tr.events.length - 1]?.step ?? 'trace'
                    const allOk = tr.events.every((e) => e.ok)
                    const isLatest = index === 0
                    const isSelected = activeTrace?.id === tr.id
                    return (
                      <button
                        key={tr.id}
                        type="button"
                        className={`trace-item-btn ${isSelected ? 'active' : ''}`}
                        onClick={() => setPinnedTraceId(isLatest ? null : tr.id)}
                      >
                        <span>
                          {allOk ? '● ' : '▲ '}
                          {isLatest ? '[最新] ' : '[历史] '}
                          {formatTimeOfDay(tr.started_ms)} · {lastStep} ({tr.events.length} 步)
                        </span>
                        <span style={{ fontFamily: 'var(--font-mono)', color: '#44ff66' }}>
                          {tr.duration_ms}ms
                        </span>
                      </button>
                    )
                  })}
                </div>

                {activeTrace ? (
                  <>
                    <div className="dev-sec">
                      <span>
                        {isViewingHistory ? '历史轨迹' : '最新轨迹'} {activeTrace.id.slice(0, 12)}
                      </span>
                      <span>
                        总耗时 {activeTrace.duration_ms}ms
                        {activeTrace.model ? ` · ${activeTrace.model}` : ''}
                      </span>
                    </div>
                    <div>
                      {activeTrace.events.map((ev, idx) => (
                        <div key={idx} className={`trace-step ${ev.ok ? '' : 'fail'}`}>
                          <strong>
                            {idx + 1}. {ev.step} {ev.ok ? '✓' : '✗'}
                            {ev.role ? ` · ${ev.role}` : ''}
                            {ev.reason ? ` (${ev.reason})` : ''}
                          </strong>
                          <span className="ms">
                            {ev.duration_ms}ms · {formatTimeOfDay(ev.at_ms)}
                            {ev.model ? ` · ${ev.model}` : ''}
                          </span>
                          <div style={{ color: '#c9d2dc', marginTop: 2 }}>{ev.detail}</div>
                          {ev.issues && ev.issues.length > 0 ? (
                            <div className="code-block" style={{ marginTop: 6 }}>
                              {ev.issues
                                .map((iss) => `[${iss.layer}/${iss.code}] ${iss.path || '/'}: ${iss.message}`)
                                .join('\n')}
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </>
                ) : null}
              </>
            )}
          </>
        ) : tab === 'sim' ? (
          <DemoLabTab
            backendReady={simulationBackendReady}
            simulationMode={simulationMode}
            busy={simulationBusy}
            scenarioLoadingId={scenarioLoadingId}
            activeScenarioId={activeScenarioId}
            simHasData={simHasData}
            discovery={discovery}
            activeSuggestion={activeSuggestion}
            lastCheckStatus={lastCheckStatus}
            idleBlocker={idleBlocker}
            preferences={preferences}
            traces={traces}
            simNotice={simNotice}
            sportsReplay={sportsReplay}
            onLoadSportsReplay={onLoadSportsReplay}
            onToggleSportsReplayPlay={onToggleSportsReplayPlay}
            onResetSportsReplay={onResetSportsReplay}
            onSwitchMode={onSwitchMode}
            onLoadScenario={onLoadScenario}
            onFillPrompt={onFillPrompt}
            onSimulate={onSimulate}
            onAddPreference={onAddPreference}
            onCheckNow={onCheckNow}
            onRetryCheck={onRetryCheck}
            onRefresh={onRefreshSimulation}
          />
        ) : (
          <>
            {pendingDiff?.length ? (
              <details>
                <summary>待确认方案 · 原始 Diff</summary>
                <pre className="code-block">{JSON.stringify(pendingDiff, null, 2)}</pre>
              </details>
            ) : null}
            {!displayedVersion ? (
              <div className="code-block">当前未打开应用。请先从应用库或对话中选择一个应用。</div>
            ) : (
              <>
                <div className="dev-sec">
                  <span>版本历史与兼容迁移 ({versions.length})</span>
                  {activeVersion && !isIsolatedPreview ? (
                    <button type="button" className="dev-btn" onClick={onResetLocalProgress}>
                      重置本端进度
                    </button>
                  ) : null}
                </div>

                {versions.length === 0 ? (
                  <div className="code-block">暂无历史版本记录。</div>
                ) : (
                  versions.map((entry) => {
                    const isFormalActive = activeVersion?.revision === entry.version.revision
                    const isDisplayed = displayedVersion?.revision === entry.version.revision
                    const canMigrateFromDisplayed =
                      Boolean(displayedVersion) &&
                      entry.version.app_id === displayedVersion!.app_id &&
                      entry.version.revision > displayedVersion!.revision

                    return (
                      <div key={entry.version.revision} className="ver-row">
                        <div className="ver-row-head">
                          <strong>
                            v{entry.version.revision}
                            {isFormalActive ? ' · 正式版本' : ''}
                            {isIsolatedPreview && isDisplayed ? ' · 当前隔离预览' : ''}
                            {entry.trace_id === 'simulation.seed' ? (
                              <span className="obs-badge warn" style={{ marginLeft: 6 }}>
                                模拟预置
                              </span>
                            ) : null}
                          </strong>
                          <span style={{ color: '#8a939e', fontSize: 11 }}>
                            {formatTimeOfDay(entry.created_ms)}
                          </span>
                        </div>
                        {entry.diff.length > 0 ? (
                          <div className="code-block">{entry.diff.map(renderDiffOp)}</div>
                        ) : (
                          <div style={{ color: '#8a939e', fontSize: 11.5 }}>初始版本（无前置 Diff）</div>
                        )}
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {!isFormalActive && !(isIsolatedPreview && isDisplayed) ? (
                            <button
                              type="button"
                              className="dev-btn"
                              onClick={() => onPreviewHistoryVersion(entry.version)}
                            >
                              隔离试用 v{entry.version.revision}
                            </button>
                          ) : null}
                          {canMigrateFromDisplayed ? (
                            <button
                              type="button"
                              className="dev-btn"
                              onClick={() => onPreviewMigration(entry.version)}
                            >
                              隔离迁移至 v{entry.version.revision}
                            </button>
                          ) : null}
                          {isIsolatedPreview && isFormalActive ? (
                            <button type="button" className="dev-btn" onClick={onExitIsolated}>
                              返回正式 v{entry.version.revision}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    )
                  })
                )}

                <div className="dev-sec">
                  <span>
                    当前 Schema（layout: {displayedVersion.config.layout.preset}）
                  </span>
                  <button type="button" className="dev-btn" onClick={copySchema}>
                    {copied ? '已复制' : '复制 JSON'}
                  </button>
                </div>
                <div className="code-block">{JSON.stringify(displayedVersion.config, null, 2)}</div>

                <div className="dev-sec">
                  <span>Runtime 状态与同步对象</span>
                </div>
                <div className="code-block">
                  {JSON.stringify(
                    {
                      sync: isIsolatedPreview
                        ? { status: 'preview', app_id: displayedVersion.app_id }
                        : (activeSync ?? null),
                      state: runtimeState,
                      view_inputs: displayedFrame?.view.inputs ?? [],
                    },
                    null,
                    2,
                  )}
                </div>

                <div className="dev-sec">
                  <span>本端用户记录 ({records.length})</span>
                </div>
                <div className="code-block">
                  {records.length === 0
                    ? '暂无本端触发记录（完成一组或触发日志事件后写入）。'
                    : records
                        .slice(0, 12)
                        .map(
                          (r) =>
                            `${formatTimeOfDay(r.at_ms)} v${r.revision} ${r.event} ${JSON.stringify(r.payload)}`,
                        )
                        .join('\n')}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </aside>
    </>
  )
}
