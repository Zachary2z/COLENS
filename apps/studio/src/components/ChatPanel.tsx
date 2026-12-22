import {stages,type Progress} from '../progress'
import { ChangeSummary, type Check } from './ChangeSummary'
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type {
  AppSummary,
  AppVersion,
  ChatInput,
  ChatOption,
  ChatSelection,
  ChatTurn,
  Health,
  Review,
  TempToolAction,
  TempToolView,
} from '@lensforge/core'
import { dateKey, formatDateDivider, formatGreetingByHour, resolveDataSyncMode, syncBadgeInfo } from '../format'
import { AppReuseCard } from './AppReuseCard'
import { PreferenceConfirmCard, type MemoryReviewResolution } from './PreferenceConfirmCard'
import { TempToolCard } from './TempToolCard'

function searchText(text: string) {
  return text.split(/\*\*([^*\n]+)\*\*/g).map((part, i) =>
    i % 2 ? <strong key={i}>{part}</strong> : part,
  )
}

export type ChatFailure = {
  request: ChatInput
  message: string
  at_ms: number
  unknownResult?: boolean
}

type ChatPanelProps = {
  proposalCheck: Check
  history: ChatTurn[]
  apps: AppSummary[]
  latestTools: TempToolView[]
  activeApp: AppSummary | null
  activeAppId: string | null
  workspaceOpen?: boolean
  deviceOnline: boolean
  health?: Health | null
  simulationMode?: boolean
  modelEnabled: boolean
  modelExhausted?: boolean
  serverReachable: boolean
  sending: boolean
  dataLoading: boolean
  progress?:Progress
  pendingText: string | null
  sendingStartedMs: number | null
  chatFailure: ChatFailure | null
  decidingProposalId: string | null
  memoryReviewStates: Record<string, MemoryReviewResolution>
  reviewBusy?: boolean
  inputText: string
  composerInputRef?: RefObject<HTMLTextAreaElement | null>
  proactiveSlot?: ReactNode
  preferenceSlot?: ReactNode
  onInputChange: (val: string) => void
  onSend: (input: ChatInput) => void
  onDismissFailure: () => void
  onVerifyChatState?: () => void
  onSelectApp: (appId: string) => void
  onOpenReferencedApp: (appId: string) => void
  onFocusModifyApp: (appId: string) => void
  onToolAction: (tool: TempToolView, action: TempToolAction) => void
  busyToolIds?: Record<string, boolean>
  onDecideMemoryReview: (reviewId: string, accept: boolean) => void
  onClearContext: () => void
  onPreviewProposal: (proposalId: string, review: Review) => void
  onDecideProposal: (proposalId: string, accept: boolean) => void
  onSyncVersion: (version: AppVersion) => void
  onSyncTarget: (target: { app_id: string; revision: number }) => void
  onShowHudMobile: () => void
}

const STARTERS: { title: string; tag: string; prompt: string; intent: ChatInput['intent'] }[] = [
  {
    title: '倒计时 90 秒',
    tag: '临时工具',
    prompt: '帮我临时倒计时 90 秒',
    intent: 'auto',
  },
  {
    title: '出门检查清单',
    tag: '清单勾选',
    prompt: '帮我做一个出门检查清单，列出钥匙、工牌、充电宝和雨伞，支持切换勾选和查看已完成进度',
    intent: 'create',
  },
  {
    title: '3 页演讲提词器',
    tag: '抬头提词',
    prompt: '帮我做一个演讲提词器，分三页展示开场、演示要点和收尾，支持表冠上下翻页',
    intent: 'create',
  },
]

export function ChatPanel({
  proposalCheck,
  history,
  apps,
  latestTools,
  activeApp,
  activeAppId,
  workspaceOpen = false,
  deviceOnline,
  health = null,
  simulationMode = false,
  modelEnabled,
  modelExhausted,
  serverReachable,
  sending,
  dataLoading,
  progress,
  pendingText,
  sendingStartedMs,
  chatFailure,
  decidingProposalId,
  memoryReviewStates,
  reviewBusy = false,
  inputText,
  composerInputRef,
  proactiveSlot,
  preferenceSlot,
  onInputChange,
  onSend,
  onDismissFailure,
  onVerifyChatState,
  onSelectApp,
  onOpenReferencedApp,
  onFocusModifyApp,
  onToolAction,
  busyToolIds,
  onDecideMemoryReview,
  onClearContext,
  onPreviewProposal,
  onDecideProposal,
  onSyncVersion,
  onSyncTarget,
  onShowHudMobile,
}: ChatPanelProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const followEnd = useRef(true)
  const composingRef = useRef(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [heroFocused, setHeroFocused] = useState(false)
  const stageLabel = progress?.stage ? stages[progress.stage] : '正在发送'

  useEffect(() => {
    if (!sendingStartedMs) {
      setElapsedSec(0)
      return
    }
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - sendingStartedMs) / 1000)))
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [sending, sendingStartedMs])

  useLayoutEffect(() => {
    if (sendingStartedMs) followEnd.current = true
  }, [sendingStartedMs])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && followEnd.current) el.scrollTop = el.scrollHeight
  }, [history.length, sending, sendingStartedMs, progress?.summary, progress?.draft, chatFailure?.at_ms])

  // Build map of proposal_id -> decision outcome from persisted history.
  const decidedMap = new Map<string, 'accepted' | 'cancelled'>()
  for (const t of history) {
    if (t.decision_id) {
      decidedMap.set(t.decision_id, t.kind === 'cancelled' ? 'cancelled' : 'accepted')
    }
  }

  const appSummaryMap = new Map<string, AppSummary>()
  for (const a of apps) appSummaryMap.set(a.app_id, a)

  const latestToolsMap = new Map<string, TempToolView>()
  for (const t of latestTools) latestToolsMap.set(t.id, t)

  // Track the single latest card occurrence per tool.id across the continuous timeline.
  const lastToolOccurrence = new Map<string, string>()
  for (const turn of history) {
    if (!turn.tools) continue
    for (const tool of turn.tools) {
      lastToolOccurrence.set(tool.id, `${turn.id}:${tool.id}`)
    }
  }

  // Any active tool from GET /api/tools not yet present in loaded history.
  const orphanTools = latestTools.filter((t) => !lastToolOccurrence.has(t.id))
  const latestTurn = history.length > 0 ? history[history.length - 1] : undefined
  const latestTurnId = latestTurn?.id
  const latestPendingTask = latestTurn?.pending_task
  const [boundSelection, setBoundSelection] = useState<{
    selection: ChatSelection
    boundText: string
    turnId: string
    appId?: string
    simMode: boolean
  } | null>(null)
  const prevEnvRef = useRef({
    appId: activeApp?.app_id,
    turnId: latestTurnId,
    simMode: Boolean(simulationMode),
  })

  // Switching app context, candidate group (latest turn), or Demo Lab invalidates any clicked
  // option binding and clears unedited bound text so a stale selection can never silently
  // downgrade into an executable plain-text submit.
  useEffect(() => {
    const prev = prevEnvRef.current
    const nextSim = Boolean(simulationMode)
    const appChanged = prev.appId !== activeApp?.app_id
    const turnChanged = prev.turnId !== latestTurnId
    const simChanged = prev.simMode !== nextSim
    prevEnvRef.current = { appId: activeApp?.app_id, turnId: latestTurnId, simMode: nextSim }
    if (!appChanged && !turnChanged && !simChanged) return
    if (!boundSelection) return
    const shouldClearText = !simChanged && inputText === boundSelection.boundText
    setBoundSelection(null)
    if (shouldClearText) onInputChange('')
  }, [activeApp?.app_id, latestTurnId, simulationMode, boundSelection, inputText, onInputChange])

  const handleUserInputChange = (val: string) => {
    // Any manual edit immediately detaches structured selection identity; even editing back to
    // the same label text sends natural language to Personal rather than replaying a button click.
    if (boundSelection) setBoundSelection(null)
    onInputChange(val)
  }

  const handleSubmit = () => {
    const text = inputText.trim()
    if (!text || sending) return
    const activeSelection =
      boundSelection &&
      boundSelection.boundText === text &&
      boundSelection.turnId === latestTurnId &&
      boundSelection.appId === activeApp?.app_id &&
      boundSelection.simMode === Boolean(simulationMode)
        ? boundSelection.selection
        : undefined
    setBoundSelection(null)
    onSend({
      text,
      ...(activeApp ? { app_id: activeApp.app_id } : {}),
      intent: 'auto',
      ...(activeSelection ? { selection: activeSelection } : {}),
    })
  }

  const showOnboarding =
    history.length === 0 && orphanTools.length === 0 && !sending && !chatFailure && !proactiveSlot
  const greeting = formatGreetingByHour()

  // Auto-grow multiline textarea smoothly up to a capped scrollable height (hero: 180px, docked: 144px).
  useLayoutEffect(() => {
    const el = composerInputRef?.current
    if (!el) return
    el.style.height = 'auto'
    const maxH = showOnboarding ? 180 : 144
    const nextH = Math.min(el.scrollHeight, maxH)
    el.style.height = `${nextH}px`
    el.style.overflowY = el.scrollHeight > maxH ? 'auto' : 'hidden'
  }, [inputText, showOnboarding, composerInputRef])

  return (
    <section className={`chat-col ${showOnboarding ? 'is-hero' : ''}`.trim()}>
      <div className="chat-scroll" ref={scrollRef} onScroll={({currentTarget: el}) => {
        followEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
      }}>
        {showOnboarding ? (
          <div className={`onboard-hero ${heroFocused ? 'input-focused' : ''}`.trim()}>
            <div className="optical-emblem">
              <svg className="glasses-svg" viewBox="0 0 136 42" fill="none" aria-hidden="true">
                <path d="M2 17 L14 15" stroke="rgba(255,255,255,0.34)" strokeWidth="1.3" strokeLinecap="round" />
                <path d="M122 15 L134 17" stroke="rgba(255,255,255,0.34)" strokeWidth="1.3" strokeLinecap="round" />
                <rect x="14" y="6" width="46" height="29" rx="9.5" stroke="rgba(255,255,255,0.68)" strokeWidth="1.4" />
                <rect x="76" y="6" width="46" height="29" rx="9.5" stroke="rgba(255,255,255,0.68)" strokeWidth="1.4" />
                <path d="M60 17.5 C64 14, 72 14, 76 17.5" stroke="rgba(255,255,255,0.68)" strokeWidth="1.4" />
                <g className="optics-trace">
                  <line x1="25" y1="18.5" x2="45" y2="18.5" stroke="#44FF66" strokeWidth="1.6" strokeLinecap="round" />
                  <line x1="25" y1="23.5" x2="37" y2="23.5" stroke="rgba(68,255,102,0.52)" strokeWidth="1.3" strokeLinecap="round" />
                  <line x1="87" y1="18.5" x2="107" y2="18.5" stroke="#44FF66" strokeWidth="1.6" strokeLinecap="round" />
                  <line x1="87" y1="23.5" x2="99" y2="23.5" stroke="rgba(68,255,102,0.52)" strokeWidth="1.3" strokeLinecap="round" />
                </g>
              </svg>
              <span className="emblem-tag">RAYNEO LITE · PERSONAL AGENT</span>
            </div>

            <h1 className="hero-greeting">
              {greeting}，<strong>我能帮你做点什么？</strong>
            </h1>

            <div className="hero-composer-shell">
              <label htmlFor="hero-composer-input" className="sr-only">
                输入你的需求
              </label>
              <textarea
                id="hero-composer-input"
                ref={composerInputRef}
                className="composer-textarea"
                rows={2}
                value={inputText}
                disabled={sending || !serverReachable}
                placeholder={
                  !serverReachable
                    ? '本地服务未连接…'
                    : '描述你想在眼镜上用的小工具，或直接开始对话…'
                }
                onFocus={() => setHeroFocused(true)}
                onBlur={() => setHeroFocused(false)}
                onChange={(e) => handleUserInputChange(e.target.value)}
                onCompositionStart={() => {
                  composingRef.current = true
                }}
                onCompositionEnd={() => {
                  composingRef.current = false
                }}
                onKeyDown={(e) => {
                  if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                    return
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    e.stopPropagation()
                    handleSubmit()
                  }
                }}
              />
              <div className="hero-composer-foot">
                <span className="composer-hint">
                  {!modelEnabled && serverReachable
                    ? modelExhausted ? '本次额度已用完 · 可操作已有应用' : '模型离线 · 可操作已有应用'
                    : 'Enter 发送 · Shift+Enter 换行'}
                </span>
                <button
                  type="button"
                  className="btn-primary hero-send-btn"
                  disabled={sending || !serverReachable || !inputText.trim()}
                  onClick={handleSubmit}
                >
                  {sending ? '等待中' : (
                    <>
                      <span>开始</span>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M5 12h14" />
                        <path d="m12 5 7 7-7 7" />
                      </svg>
                    </>
                  )}
                </button>
              </div>
            </div>

            <div className="starter-row" aria-label="推荐起步示例">
              {STARTERS.map((s) => (
                <button
                  key={s.title}
                  type="button"
                  className="starter-chip"
                  disabled={sending || !serverReachable}
                  onClick={() => onSend({ text: s.prompt, intent: s.intent })}
                >
                  <span>{s.title}</span>
                  <span className="starter-chip-tag">{s.tag}</span>
                </button>
              ))}
            </div>

            {apps.length > 0 ? (
              <div className="greeting-resume-row">
                <span>已有 {apps.length} 个已保存应用</span>
                <button
                  type="button"
                  className="inline-resume-btn"
                  onClick={() => {
                    onSelectApp(apps[0].app_id)
                    onShowHudMobile()
                  }}
                >
                  继续使用「{apps[0].name}」 →
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="chat-inner">
            <div className="session-timeline-head">
              <span>
                {greeting}，
                {activeApp
                  ? `当前已打开「${activeApp.name}」，可继续微调或聊其他需求。`
                  : '可直接问问题、使用临时工具，或打开与创建眼镜应用。'}
              </span>
            </div>

            {history.map((turn, idx) => {
              const showDate = idx === 0 || dateKey(turn.at_ms) !== dateKey(history[idx - 1].at_ms)
              const isLatestTurn = idx === history.length - 1
              const decided = turn.proposal ? decidedMap.get(turn.proposal.id) : undefined
              const isDeciding = Boolean(turn.proposal && decidingProposalId === turn.proposal.id)
              const turnTools = turn.tools ?? []
              const searched = turn.trace?.events.some(
                e => e.step === 'model' && e.ok && (e.usage?.search_count ?? 0) > 0,
              )
              // Per PHASE4A_HANDOFF: do not duplicate referenced_apps when turn.kind === 'opened'.
              const turnAppRefs = turn.kind === 'opened' ? [] : (turn.referenced_apps ?? [])
              const toSelection = (option: ChatOption): ChatSelection => ({
                query_ref: option.query_ref,
                ...(option.action_id !== undefined ? { action_id: option.action_id } : {}),
                ...(option.choice_ref !== undefined ? { choice_ref: option.choice_ref } : {}),
                ...(option.action !== undefined ? { action: option.action } : {}),
                ...(option.revision !== undefined ? { revision: option.revision } : {}),
                ...(option.target !== undefined ? { target: option.target } : {}),
                ...(option.turn_id !== undefined ? { turn_id: option.turn_id } : {}),
              })
              const fillEditableReply = (text: string, option?: ChatOption) => {
                setBoundSelection(
                  option
                    ? {
                        selection: toSelection(option),
                        boundText: text.trim(),
                        turnId: turn.id,
                        appId: activeApp?.app_id,
                        simMode: Boolean(simulationMode),
                      }
                    : null,
                )
                onInputChange(text)
                window.setTimeout(() => composerInputRef?.current?.focus(), 0)
              }

              return (
                <Fragment key={turn.id}>
                  {showDate ? <div className="date-divider">{formatDateDivider(turn.at_ms)}</div> : null}

                  <div className="msg user">
                    <div className="bubble">{turn.request.text}</div>
                  </div>

                  <div className="msg ai">
                    {turn.message_source === 'personal' && turn.message.trim() ? (
                      <>
                        <div className="msg-agent-head">
                          <span className="agent-dot" aria-hidden="true" />
                          <span>COLENS</span>
                          {searched && <span>· 已联网搜索</span>}
                        </div>
                        <div className="bubble">
                          {searched ? searchText(turn.message) : turn.message}
                        </div>
                      </>
                    ) : turn.message && (!turn.message_source || (!turnTools.length && !turn.proposal && !turn.memory_review && !turn.version)) ? (
                      <div className="card-meta" role="status">{turn.message}</div>
                    ) : null}

                    {/* Official Phase 4A Inline Temporary Tool Cards (latest-only live state & actions) */}
                    {turnTools.map((tool) => {
                      const occKey = `${turn.id}:${tool.id}`
                      const isLatest = lastToolOccurrence.get(tool.id) === occKey
                      const displayTool = isLatest ? (latestToolsMap.get(tool.id) ?? tool) : tool
                      return (
                        <TempToolCard
                          key={occKey}
                          tool={displayTool}
                          isLatest={isLatest}
                          busy={Boolean(busyToolIds?.[tool.id])}
                          onAction={onToolAction}
                        />
                      )
                    })}

                    {/* Phase 4B In-Chat Preference Confirmation Card (turn.memory_review) */}
                    {turn.memory_review ? (
                      <PreferenceConfirmCard
                        review={turn.memory_review}
                        resolution={memoryReviewStates[turn.memory_review.id]}
                        busy={reviewBusy}
                        onDecide={onDecideMemoryReview}
                      />
                    ) : null}

                    {/* Official Phase 4A Referenced / Reused App Cards */}
                    {turnAppRefs.map((ref) => {
                      const summary = appSummaryMap.get(ref.app_id)
                      return (
                        <AppReuseCard
                          key={`${turn.id}-ref-${ref.app_id}`}
                          appId={ref.app_id}
                          summary={summary}
                          nameOverride={ref.name}
                          purposeOverride={ref.purpose}
                          reason={ref.reason}
                          isActiveOnHud={activeAppId === ref.app_id}
                          deviceOnline={deviceOnline}
                          health={health}
                          simulationMode={simulationMode}
                          busy={sending}
                          onOpen={(id) => {
                            onOpenReferencedApp(id)
                            onShowHudMobile()
                          }}
                          onFocusModify={onFocusModifyApp}
                          onSync={onSyncTarget}
                        />
                      )
                    })}

                    {/* Opened Existing App -> Reuse Card preserving local progress */}
                    {turn.kind === 'opened' && turn.version ? (
                      <AppReuseCard
                        appId={turn.version.app_id}
                        summary={appSummaryMap.get(turn.version.app_id)}
                        version={turn.version}
                        badgeText={`已打开 · 第 ${turn.version.revision} 版`}
                        isActiveOnHud={activeAppId === turn.version.app_id}
                        deviceOnline={deviceOnline}
                        health={health}
                        simulationMode={simulationMode}
                        busy={sending}
                        onOpen={(id) => {
                          onSelectApp(id)
                          onShowHudMobile()
                        }}
                        onFocusModify={onFocusModifyApp}
                        onSync={onSyncTarget}
                      />
                    ) : null}

                    {/* Created / Modified Saved App Card (clean single-row artifact; sync lives in HUD footer & Library) */}
                    {(turn.kind === 'created' || turn.kind === 'modified') && turn.version ? (() => {
                      const ver = turn.version!
                      const summary = appSummaryMap.get(ver.app_id)
                      const latestRev = summary?.revision
                      const isHistorical = Boolean(latestRev && ver.revision < latestRev)
                      const isRunning = !isHistorical && activeAppId === ver.app_id
                      const preset = ver.config.layout.preset
                      return (
                        <div
                          className={`artifact-pill-card ${isHistorical ? 'is-history' : ''} ${
                            isRunning ? 'is-active' : ''
                          }`.trim()}
                          data-app-id={ver.app_id}
                          data-revision={ver.revision}
                          data-historical={isHistorical ? 'true' : 'false'}
                        >
                          <button
                            type="button"
                            className="artifact-pill-main"
                            title={isHistorical ? `${ver.config.name} v${ver.revision}` : ver.config.name}
                            onClick={() => {
                              onSelectApp(ver.app_id)
                              onShowHudMobile()
                            }}
                          >
                            <div className="artifact-glyph" aria-hidden="true">
                              {preset === 'dual_metric' ? (
                                <svg width="24" height="14" viewBox="0 0 24 14" fill="none">
                                  <rect x="1" y="3" width="8" height="3" rx="1" fill="#44FF66" />
                                  <rect x="1" y="8" width="6" height="1.5" rx="0.75" fill="rgba(68,255,102,0.4)" />
                                  <line x1="12" y1="2" x2="12" y2="12" stroke="rgba(68,255,102,0.28)" strokeWidth="1" />
                                  <rect x="15" y="3" width="8" height="3" rx="1" fill="#44FF66" />
                                  <rect x="15" y="8" width="5" height="1.5" rx="0.75" fill="rgba(68,255,102,0.4)" />
                                </svg>
                              ) : preset === 'metric_list' ? (
                                <svg width="24" height="14" viewBox="0 0 24 14" fill="none">
                                  <rect x="1" y="4" width="6" height="4" rx="1" fill="#44FF66" />
                                  <line x1="9.5" y1="2" x2="9.5" y2="12" stroke="rgba(68,255,102,0.28)" strokeWidth="1" />
                                  <rect x="12" y="2.5" width="11" height="2" rx="1" fill="#44FF66" />
                                  <rect x="12" y="6" width="9" height="1.5" rx="0.75" fill="rgba(68,255,102,0.4)" />
                                  <rect x="12" y="9.5" width="8" height="1.5" rx="0.75" fill="rgba(68,255,102,0.3)" />
                                </svg>
                              ) : preset === 'single_focus' ? (
                                <svg width="24" height="14" viewBox="0 0 24 14" fill="none">
                                  <rect x="4" y="3" width="16" height="4" rx="1.2" fill="#44FF66" />
                                  <rect x="2" y="10" width="20" height="1.5" rx="0.75" fill="rgba(68,255,102,0.32)" />
                                  <rect x="2" y="10" width="11" height="1.5" rx="0.75" fill="#44FF66" />
                                </svg>
                              ) : (
                                <svg width="24" height="14" viewBox="0 0 24 14" fill="none">
                                  <rect x="1" y="2.5" width="11" height="2.5" rx="1" fill="#44FF66" />
                                  <rect x="16" y="2.5" width="7" height="3.5" rx="1" fill="#44FF66" />
                                  <rect x="1" y="10" width="22" height="1.5" rx="0.75" fill="rgba(68,255,102,0.28)" />
                                  <rect x="1" y="10" width="13" height="1.5" rx="0.75" fill="#44FF66" />
                                </svg>
                              )}
                            </div>
                            <div className="artifact-meta">
                              <div className="artifact-name">
                                <span>{ver.config.name}</span>
                                {isHistorical ? (
                                  <span className="artifact-ver tabular">v{ver.revision}</span>
                                ) : null}
                              </div>
                              <div className="artifact-sub">
                                {isHistorical
                                  ? `已有新版 v${latestRev}`
                                  : simulationMode
                                    ? turn.kind === 'modified'
                                      ? '已在模拟区更新'
                                      : '模拟区预览 · 不会同步到眼镜'
                                    : resolveDataSyncMode(ver,health,simulationMode,summary)==='web'
                                      ? '已保存 · 仅网页可用'
                                      : summary?.sync?.status === 'applied'
                                      ? turn.kind === 'modified'
                                        ? '已更新并同步到眼镜'
                                        : '已保存并同步到眼镜'
                                      : turn.kind === 'modified'
                                        ? '修改已保存 · 可打开查看进度'
                                        : '已保存 · 可在网页预览'}
                              </div>
                            </div>
                            <span className={`artifact-state-tag ${isRunning && workspaceOpen ? 'is-live' : ''}`.trim()}>
                              {isHistorical ? (
                                `历史 v${ver.revision}`
                              ) : isRunning && workspaceOpen ? (
                                <>
                                  <span className="artifact-live-dot" aria-hidden="true" />
                                  运行中
                                </>
                              ) : isRunning ? (
                                '查看镜片'
                              ) : (
                                '打开'
                              )}
                            </span>
                          </button>
                        </div>
                      )
                    })() : null}

                    {/* Clarify Choices: active only on latest turn; never re-submit stale cards */}
                    {turn.kind === 'clarify' && turn.choices && turn.choices.length > 0 ? (
                      <div className={`app-card ${!isLatestTurn ? 'muted' : ''}`.trim()}>
                        <div className="card-head">
                          <div className="card-title">
                            请选择你想操作的应用
                            {!isLatestTurn ? <span className="soft-tag neutral">已失效</span> : null}
                          </div>
                        </div>
                        <div className="clarify-list">
                          {turn.choices.map((choice) => {
                            const label = appSummaryMap.get(choice.app_id)?.name ?? choice.app_id
                            const origIntent = turn.request.intent
                            return (
                              <div key={`${choice.app_id}-${choice.revision}`} className="clarify-row">
                                <span className="clarify-name">{label}</span>
                                <div className="card-actions">
                                  {origIntent !== 'modify' ? (
                                    <button
                                      type="button"
                                      className="btn-primary"
                                      style={{ padding: '5px 10px', fontSize: 12 }}
                                      disabled={sending || !isLatestTurn}
                                      onClick={() => {
                                        onSend({ text: '打开', intent: 'open', app_id: choice.app_id })
                                        onShowHudMobile()
                                      }}
                                    >
                                      打开应用
                                    </button>
                                  ) : null}
                                  {origIntent !== 'open' ? (
                                    <button
                                      type="button"
                                      className="btn-ghost"
                                      style={{ padding: '5px 10px', fontSize: 12 }}
                                      disabled={sending || !isLatestTurn}
                                      onClick={() =>
                                        onSend({
                                          text: turn.request.text,
                                          intent: 'modify',
                                          app_id: choice.app_id,
                                        })
                                      }
                                    >
                                      修改此应用
                                    </button>
                                  ) : null}
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    ) : null}

                    {/* Active Next-Step Actions: prefer structured option_items over plain suggestions */}
                    {(turn.kind === 'clarify' ||
                      turn.kind === 'unsupported' ||
                      turn.kind === 'answer' ||
                      turn.kind === 'error') &&
                    isLatestTurn &&
                    ((turn.option_items && turn.option_items.length > 0) ||
                      (turn.suggestions && turn.suggestions.length > 0)) ? (() => {
                      const structuredItems = (turn.option_items ?? []).filter(
                        (item) => !(turn.kind === 'error' && turn.pending_task && item.action === 'retry'),
                      )
                      const structuredLabels = new Set((turn.option_items ?? []).map((item) => item.label))
                      const fallbackSuggestions = (turn.suggestions ?? []).filter(
                        (sug) =>
                          !structuredLabels.has(sug) &&
                          !(turn.kind === 'error' && turn.pending_task && sug === '按原要求重试'),
                      )
                      if (structuredItems.length === 0 && fallbackSuggestions.length === 0) return null
                      return (
                        <div className="card-actions">
                          {structuredItems.map((item, itemIdx) => (
                            <button
                              key={`opt:${itemIdx}:${item.action ?? 'choice'}:${item.action_id ?? item.choice_ref ?? item.label}`}
                              type="button"
                              className="btn-ghost"
                              disabled={sending}
                              onClick={() => fillEditableReply(item.label, item)}
                            >
                              {item.label}
                            </button>
                          ))}
                          {fallbackSuggestions.map((sug, sugIdx) => (
                            <button
                              key={`sug:${sugIdx}:${sug}`}
                              type="button"
                              className="btn-ghost"
                              disabled={sending}
                              onClick={() => fillEditableReply(sug)}
                            >
                              {sug}
                            </button>
                          ))}
                        </div>
                      )
                    })() : null}

                    {/* Proposal Confirmation Card (invalidated if superseded by newer version or turn) */}
                    {turn.kind === 'confirm' && turn.proposal ? (() => {
                      const prop = turn.proposal
                      const currentRev = appSummaryMap.get(prop.review.candidate.app_id)?.revision
                      const isSuperseded = Boolean(
                        !decided &&
                          (!isLatestTurn || (currentRev !== undefined && currentRev >= prop.review.candidate.revision)),
                      )
                      const isLocked = Boolean(decided) || isSuperseded || isDeciding
                      return (
                        <div className={`app-card confirm ${decided || isSuperseded ? 'muted' : ''}`}>
                          <div className="card-head">
                            <div className="card-title">
                              确认更新：{prop.review.candidate.config.name}
                              {!simulationMode && resolveDataSyncMode(prop.review.candidate,health)==='web' && ' · 仅网页可用'}
                              {decided ? (
                                <span className="soft-tag neutral">
                                  {decided === 'accepted' ? '已确认应用' : '已取消'}
                                </span>
                              ) : isSuperseded ? (
                                <span className="soft-tag neutral">已失效</span>
                              ) : (
                                <span className="soft-tag warn">待确认</span>
                              )}
                            </div>
                          </div>
                          {isSuperseded ? (
                            <div className="card-meta">方案已失效，请基于当前版本重新调整。</div>
                          ) : !decided ? <ChangeSummary check={proposalCheck} /> : null}
                          <div className="card-actions">
                            <button
                              type="button"
                              className="btn-ghost"
                              disabled={isLocked || !proposalCheck}
                              onClick={() => onPreviewProposal(prop.id, prop.review)}
                            >
                              试用效果
                            </button>
                            <button
                              type="button"
                              className="btn-primary"
                              disabled={isLocked || !proposalCheck}
                              onClick={() => onDecideProposal(prop.id, true)}
                            >
                              {isDeciding ? '正在提交…' : '确认应用'}
                            </button>
                            <button
                              type="button"
                              className="btn-ghost"
                              disabled={isLocked}
                              onClick={() => onDecideProposal(prop.id, false)}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      )
                    })() : null}

                    {turn.kind === 'error' && isLatestTurn && turn.pending_task ? (() => {
                      const retryOption = turn.option_items?.find((item) => item.action === 'retry')
                      if (!retryOption) return null
                      return (
                        <div className="card-actions">
                          <button
                            type="button"
                            className="btn-primary"
                            disabled={sending}
                            onClick={() =>
                              onSend({
                                text: retryOption.label,
                                intent: 'auto',
                                selection: toSelection(retryOption),
                                ...(turn.pending_task?.target ? { app_id: turn.pending_task.target.app_id } : {}),
                              })
                            }
                          >
                            {retryOption.label}
                          </button>
                        </div>
                      )
                    })() : null}
                  </div>
                </Fragment>
              )
            })}

            {/* Active tools from GET /api/tools not present in loaded history */}
            {orphanTools.length > 0 ? (
              <div className="msg ai">
                {orphanTools.map((tool) => (
                  <TempToolCard
                    key={`live-${tool.id}`}
                    tool={tool}
                    isLatest
                    busy={Boolean(busyToolIds?.[tool.id])}
                    onAction={onToolAction}
                  />
                ))}
              </div>
            ) : null}

            {/* Genuine Loading State while waiting for backend/model */}
            {sendingStartedMs ? (
              <>
                {sending && pendingText && <div className="msg user"><div className="bubble">{pendingText}</div></div>}
                <div className="msg ai">
                  {progress?.draft ? (
                    <>
                      <div className="msg-agent-head" role="status">
                        <span className="thinking-spinner" aria-hidden="true" />
                        <span>COLENS · {progress.stage === 'search' ? '联网查询中' : '正在生成'}</span>
                      </div>
                      <div className="bubble" aria-busy="true">
                        {progress.stage === 'search' ? searchText(progress.draft) : progress.draft}
                      </div>
                    </>
                  ) : progress?.summary ? (
                    <details
                      key={sendingStartedMs}
                      className="thinking-summary"
                      onToggle={({ currentTarget }) => {
                        if (currentTarget.open) currentTarget.scrollIntoView({ block: 'nearest' })
                      }}
                    >
                      <summary className="thinking-line" aria-label={progress.stage === 'search' ? stageLabel + ' · 查看思考摘要' : 'thinking · 查看思考摘要'}>
                        <span className="thinking-spinner" aria-hidden="true" />
                        {progress.stage === 'search' ? stageLabel : 'thinking'}
                        <svg className="thinking-chevron" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                          <path d="m4 2 4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </summary>
                      <div className="thinking-body">
                        <div className="thinking-stage tabular" role="status">{stageLabel} · {elapsedSec}s</div>
                        <div className="thinking-text">{progress.summary}</div>
                      </div>
                    </details>
                  ) : (
                    <span className="thinking-line" role="status">
                      <span className="thinking-spinner" aria-hidden="true" />
                      {stageLabel}
                    </span>
                  )}
                </div>
              </>
            ) : null}
            {dataLoading && !sendingStartedMs && (
              <div className="card-meta" role="status">正在读取小组件数据…</div>
            )}
            {/* Single-request failure / unknown-result card (manual verify or retry only) */}
            {chatFailure && !sending ? (
              <div className="msg ai">
                <div className="app-card error">
                  <div className="card-head">
                    <div className="card-title">
                      {chatFailure.unknownResult ? '连接中断，结果尚未确认' : '本次请求未完成'}
                      <span className="soft-tag warn">
                        {chatFailure.unknownResult ? '状态待核对' : '服务在线'}
                      </span>
                    </div>
                  </div>
                  <div className="card-meta">{chatFailure.message}</div>
                  <div className="card-meta">
                    {chatFailure.request.tool
                      ? '已重新读取最新工具状态；如需继续操作，请在最新工具卡片上点击或重试。'
                      : chatFailure.unknownResult
                        ? '已重新拉取当前记录，暂无法确认服务端是否已完成处理；请先核对上方消息再决定是否重发。'
                        : '仍可打开已有应用和操作 HUD。输入已保留，连接恢复后可手动重试。'}
                  </div>
                  <div className="card-actions">
                    {chatFailure.unknownResult && onVerifyChatState ? (
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={sending || !serverReachable}
                        onClick={onVerifyChatState}
                      >
                        重新核对状态
                      </button>
                    ) : !chatFailure.request.tool && !chatFailure.unknownResult ? (
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={sending || !serverReachable}
                        onClick={() => onSend(chatFailure.request)}
                      >
                        手动重试
                      </button>
                    ) : null}
                    {!chatFailure.request.tool ? (
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => {
                          setBoundSelection(null)
                          onInputChange(chatFailure.request.text)
                          window.setTimeout(() => composerInputRef?.current?.focus(), 0)
                        }}
                      >
                        填回输入框
                      </button>
                    ) : null}
                    <button type="button" className="btn-ghost" onClick={onDismissFailure}>
                      收起提示
                    </button>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>

      {!showOnboarding ? (
        <>
          <div className="phase4b-slot" aria-label="主动建议与偏好入口">
            {proactiveSlot}
            {preferenceSlot}
          </div>

          <div className="composer-wrap">
            <div className="composer-inner">
              <div className="context-row">
                {activeApp ? (
                  <div className="context-anchor">
                    <span className="context-live-dot" aria-hidden="true" />
                    <span>{activeApp.name}</span>
                    <button type="button" aria-label="取消绑定当前应用" title="取消绑定当前应用" onClick={onClearContext}>
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                        <path d="M18 6 6 18" />
                        <path d="m6 6 12 12" />
                      </svg>
                    </button>
                  </div>
                ) : (
                  <span className="model-hint">直接输入需求即可开始</span>
                )}
                {latestPendingTask ? (
                  <span className="model-hint">
                    等待补充细节以继续{latestPendingTask.intent === 'create' ? '创建' : '修改'}
                  </span>
                ) : !modelEnabled ? (
                  <span className="model-hint">{modelExhausted ? '本次额度已用完' : '模型离线'} · 可操作已有应用</span>
                ) : null}
              </div>
              <div className="composer">
                <textarea
                  ref={composerInputRef}
                  className="composer-textarea docked"
                  rows={1}
                  value={inputText}
                  disabled={sending || !serverReachable}
                  placeholder={
                    !serverReachable
                      ? '本地服务未连接…'
                      : activeApp
                        ? `继续调整「${activeApp.name}」，或输入新需求…`
                        : '输入需求或直接开始对话…'
                  }
                  onChange={(e) => handleUserInputChange(e.target.value)}
                  onCompositionStart={() => {
                    composingRef.current = true
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false
                  }}
                  onKeyDown={(e) => {
                    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                      return
                    }
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      e.stopPropagation()
                      handleSubmit()
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-primary"
                  disabled={sending || !serverReachable || !inputText.trim()}
                  onClick={handleSubmit}
                >
                  {sending ? '等待中' : '发送'}
                </button>
              </div>
            </div>
          </div>
        </>
      ) : null}
    </section>
  )
}
