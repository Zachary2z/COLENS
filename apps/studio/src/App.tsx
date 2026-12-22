import type {Progress} from './progress'
import { buildDataProjectionKey } from './dataProjectionKey'
import {
  beginToolAction,
  createEmptyToolBusyState,
  finishToolAction,
  isCurrentToolAction,
  mergeSingleTool,
  mergeToolList,
  type ToolBusyState,
} from './toolsState'
import { useCheckedChange } from './components/ChangeSummary'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRuntime, prepareVersion, receiveVersion } from '@lensforge/core'
import {
  dataQueryKey,
  readingStatus,
  isServerData,
  nextDataRefreshMs,
  projectData,
  type DataResult,
  type DataSnapshot,
} from '@lensforge/core/runtime'
import type {
  AppSummary,
  AppVersion,
  ChatInput,
  ChatTurn,
  DiscoveryState,
  ExecutionTrace,
  Frame,
  Health,
  Input,
  Issue,
  MemoryReview,
  Preference,
  PreferenceChange,
  ProactiveApi,
  Review,
  SimulationInput,
  Snapshot,
  Suggestion,
  SuggestionInput,
  SyncStatus,
  TempToolAction,
  TempToolView,
  UserData,
  VersionEntry,
} from '@lensforge/core'
import { ApiClientError, createApiClient, type StudioApiClient } from './api'
import { ChatPanel, type ChatFailure } from './components/ChatPanel'
import { DevDrawer } from './components/DevDrawer'
import { LibraryModal } from './components/LibraryModal'
import type { MemoryReviewResolution } from './components/PreferenceConfirmCard'
import { PreferenceModal } from './components/PreferenceModal'
import { ProactiveSuggestionCard } from './components/ProactiveSuggestionCard'
import {
  WebHud,
  type ConflictBannerInfo,
  type IsolatedBannerInfo,
  type StorageBannerInfo,
} from './components/WebHud'
import type { DemoScenario } from './demoLab'
import { deviceConnectionInfo, resolveDataSyncMode, syncBadgeInfo } from './format'
import {
  appendLocalRecords,
  clearAllSimulationStorage,
  clearLocalRecords,
  clearLocalSnapshot,
  loadActiveAppId,
  loadLocalSnapshot,
  readLocalRecords,
  readLocalSnapshot,
  saveActiveAppId,
  saveLocalRecords,
  saveLocalSnapshot,
} from './storage'

type RuntimeInstance = ReturnType<typeof createRuntime>

type IsolatedSession = {
  sessionId: number
  kind: 'proposal' | 'proactive' | 'history' | 'migration'
  proposalId?: string
  suggestionId?: string
  version: AppVersion
  runtime: RuntimeInstance
  frame: Frame
  tone?: 'warn' | 'error'
  bannerTitle: string
  bannerSubtitle: string
}

type MigrationConflict = {
  appId: string
  incomingRevision: number
  keptRevision: number
  message: string
}

type StorageWarning = {
  appId: string
  title: string
  detail: string
}

function findEarliestRunningTempTimerDeadline(tools: TempToolView[], nowMs: number): number | null {
  let earliest: number | null = null
  for (const t of tools) {
    if (t.kind === 'timer' && t.status === 'Running' && t.deadline_ms > nowMs) {
      if (earliest === null || t.deadline_ms < earliest) earliest = t.deadline_ms
    }
  }
  return earliest
}

function formatIssues(issues: Issue[]): string {
  return issues.map((i) => i.message).filter(Boolean).join('；') || '版本不兼容或存在冲突'
}

// Match only a unique new receipt for this exact operation. Clock proximity
// and a successful history fetch cannot establish that a write happened.
function newReceipt(turns: ChatTurn[], seen: Set<string>, request: ChatInput) {
  const matches = turns.filter(t =>
    !seen.has(t.id) && t.request.text === request.text &&
    (t.request.intent ?? 'auto') === (request.intent ?? 'auto') &&
    t.request.app_id === request.app_id &&
    t.request.seen_turn_id === request.seen_turn_id &&
    JSON.stringify(t.request.tool) === JSON.stringify(request.tool) &&
    JSON.stringify(t.request.selection) === JSON.stringify(request.selection))
  return matches.length === 1 ? matches[0] : undefined
}

function friendlyError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : ''
  if (
    !raw ||
    raw.includes('Unexpected end of JSON') ||
    raw.includes('Failed to fetch') ||
    raw.includes('NetworkError')
  ) {
    return fallback
  }
  return raw
}

export function App() {
  // Per-tab environment state: never stored globally in localStorage so other tabs stay untouched.
  const [simMode, setSimMode] = useState(false)
  const simModeRef = useRef(false)
  const clientRef = useRef<StudioApiClient>(createApiClient(false))
  const envEpochRef = useRef(0)

  // Read-only external data projection state (never persisted to RuntimeState, AppVersion, or UserData)
  const dataReqSeqRef = useRef(0)
  const dataAbortRef = useRef<AbortController | null>(null)
  const dataInFlightRef = useRef(false)
  const dataFailCountRef = useRef(0)
  const lastDataSnapshotRef = useRef<Record<string, DataSnapshot>>({})
  const [pageVisible, setPageVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
  )
  const [dataProjection, setDataProjection] = useState<{
    key: string
    blocked?: boolean
    loadingMode: 'none' | 'initial' | 'manual' | 'auto'
    result: DataResult | undefined
  } | null>(null)
  const [dataNowMs, setDataNowMs] = useState(() => Date.now())

  useEffect(() => {
    const onVis = () => setPageVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  const [health, setHealth] = useState<Health | null>(null)
  const [serverError, setServerError] = useState<string | null>(null)
  const [apps, setApps] = useState<AppSummary[]>([])
  const [latestTools, setLatestTools] = useState<TempToolView[]>([])
  const latestToolsRef = useRef<TempToolView[]>([])
  const toolWriteGenRef = useRef(0)
  const [busyToolIds, setBusyToolIds] = useState<Record<string, boolean>>({})
  const toolBusyRef = useRef<ToolBusyState>(createEmptyToolBusyState())
  const [tempTimerNowMs, setTempTimerNowMs] = useState(() => Date.now())
  const [history, setHistory] = useState<ChatTurn[]>([])
  const [traces, setTraces] = useState<ExecutionTrace[]>([])
  const [versions, setVersions] = useState<VersionEntry[]>([])

  // Active Runtime Session (persisted per app_id & environment in localStorage)
  const activeRuntimeRef = useRef<RuntimeInstance | null>(null)
  const [activeVersion, setActiveVersion] = useState<AppVersion | null>(null)
  const [activeFrame, setActiveFrame] = useState<Frame | null>(null)
  const [records, setRecords] = useState<UserData[]>([])
  const [localNotice, setLocalNotice] = useState<string | null>(null)

  // Isolated Preview Session (proposal / proactive / history / migration; never writes localStorage)
  const [isolated, setIsolated] = useState<IsolatedSession | null>(null)
  const isolatedSessionSeqRef = useRef(0)
  const [migrationConflict, setMigrationConflict] = useState<MigrationConflict | null>(null)
  const [storageWarning, setStorageWarning] = useState<StorageWarning | null>(null)

  // UI Controls (chat drafts strictly isolated between normal and simulation environments)
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null)
  const normalDraftRef = useRef('')
  const simDraftRef = useRef('')
  const [inputText, setInputText] = useState('')
  const handleInputChange = useCallback((val: string) => {
    setInputText(val)
    if (simModeRef.current) simDraftRef.current = val
    else normalDraftRef.current = val
  }, [])
  const [sending, setSending] = useState(false)
  const [progress,setProgress]=useState<Progress>({})
  const [trial,setTrial]=useState<{started:number;progress:Progress}>()
  const [pendingText, setPendingText] = useState<string | null>(null)
  const [sendingStartedMs, setSendingStartedMs] = useState<number | null>(null)
  const receiptsBeforeSend = useRef(new Set<string>())
  const [chatFailure, setChatFailure] = useState<ChatFailure | null>(null)
  const [decidingProposalId, setDecidingProposalId] = useState<string | null>(null)
  const [syncBusy, setSyncBusy] = useState(false)
  const [devOpen, setDevOpen] = useState(false)
  const [devTabRequest, setDevTabRequest] = useState<'trace' | 'detail' | 'demo' | undefined>(undefined)
  const [libOpen, setLibOpen] = useState(false)
  const [prefOpen, setPrefOpen] = useState(false)
  const [mobileView, setMobileView] = useState<'chat' | 'hud'>('chat')
  // Concept C2 progressive glasses workspace state (never modifies Core Runtime or Server contracts)
  const [hudOpen, setHudOpen] = useState(false)
  const [hudFocus, setHudFocus] = useState(false)
  const [showCrownControls, setShowCrownControls] = useState(false)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const moreMenuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!moreMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreMenuOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [moreMenuOpen])

  // Phase 4B State (strictly sourced from backend /api or /api/sim)
  const [phase4bReady, setPhase4bReady] = useState(false)
  const [discovery, setDiscovery] = useState<DiscoveryState | null>(null)
  const [activeSuggestion, setActiveSuggestion] = useState<Suggestion | null>(null)
  const [proactiveBusy, setProactiveBusy] = useState(false)
  const [proactiveError, setProactiveError] = useState<string | null>(null)
  const [lastCheckStatus, setLastCheckStatus] = useState<string>('idle')
  const [preferences, setPreferences] = useState<Preference[]>([])
  const [prefBusy, setPrefBusy] = useState(false)
  const [prefError, setPrefError] = useState<string | null>(null)
  const [memoryReviewStates, setMemoryReviewStates] = useState<Record<string, MemoryReviewResolution>>({})
  const [simBusy, setSimBusy] = useState(false)
  const [scenarioLoadingId, setScenarioLoadingId] = useState<DemoScenario['id'] | null>(null)
  const [simNotice, setSimNotice] = useState<string | null>(null)
  const [activeScenarioId, setActiveScenarioId] = useState<DemoScenario['id'] | null>(null)

  // Pending idle check flag (never polled on a timer; only runs on discrete events or busy->idle transition)
  const pendingCheckRef = useRef(false)
  // Mount only the preview requested by this conversation, never one from a prior space.
  const chatPreviewRef = useRef<{ epoch: number; trace: string; card?: string } | null>(null)
  const checkInFlightRef = useRef(false)

  const resetLatestTools = useCallback(() => {
    toolWriteGenRef.current = 0
    latestToolsRef.current = []
    setLatestTools([])
    setTempTimerNowMs(Date.now())
  }, [])

  const mergeLatestTools = useCallback((list: TempToolView[], startedGen: number) => {
    const preserveMissing = toolWriteGenRef.current > startedGen
    const { tools, advanced } = mergeToolList(latestToolsRef.current, list, preserveMissing)
    if (advanced) toolWriteGenRef.current += 1
    latestToolsRef.current = tools
    setLatestTools(tools)
    setTempTimerNowMs(Date.now())
  }, [])

  const mergeSingleLatestTool = useCallback((updated: TempToolView) => {
    const { tools, advanced } = mergeSingleTool(latestToolsRef.current, updated)
    if (advanced) toolWriteGenRef.current += 1
    latestToolsRef.current = tools
    setLatestTools(tools)
    setTempTimerNowMs(Date.now())
  }, [])

  const showNotice = useCallback((msg: string) => {
    const epoch = envEpochRef.current
    setLocalNotice(msg)
    window.setTimeout(() => {
      if (epoch !== envEpochRef.current) return
      setLocalNotice((prev) => (prev === msg ? null : prev))
    }, 3000)
  }, [])

  const refreshVersions = useCallback(async (appId: string, epoch = envEpochRef.current) => {
    try {
      const list = await clientRef.current.versions(appId)
      if (envEpochRef.current !== epoch) return
      setVersions(list)
    } catch {
      if (envEpochRef.current !== epoch) return
      setVersions([])
    }
  }, [])

  const refreshTraces = useCallback(async (epoch = envEpochRef.current) => {
    try {
      const list = await clientRef.current.traces()
      if (envEpochRef.current !== epoch) return
      setTraces(list)
    } catch {
      // Keep existing traces if request fails.
    }
  }, [])

  const mountActiveVersion = useCallback(
    (version: AppVersion, options?: { forceReset?: boolean; simulation?: boolean }): boolean => {
      const sim = options?.simulation ?? simModeRef.current
      const snapRes = options?.forceReset
        ? ({ ok: true, snapshot: undefined, source: 'none' } as const)
        : readLocalSnapshot(version.app_id, sim)
      const recRes = options?.forceReset
        ? { ok: true as const, records: [] as UserData[], source: 'none' as const }
        : readLocalRecords(version.app_id, sim)

      let initialSnapshot: Snapshot | undefined
      let skipSaveOnMount = false
      let nextWarning: StorageWarning | null = null

      if (!snapRes.ok) {
        // Protect corrupted/incompatible stored data: do not delete legacy data or silently overwrite on mount.
        skipSaveOnMount = true
        setMigrationConflict((curr) => (curr?.appId === version.app_id ? null : curr))
        const recErr = !recRes.ok ? `；${recRes.error}` : ''
        nextWarning = {
          appId: version.app_id,
          title: snapRes.source === 'legacy' ? '旧版快照损坏或不兼容' : '本端快照损坏或不兼容',
          detail: `${snapRes.error}${recErr}；已保留原存储数据未删除，当前以初始状态展示`,
        }
      } else if (snapRes.snapshot) {
        const existing = snapRes.snapshot
        const received = receiveVersion(version.app_id, version, existing)
        if (received.ok) {
          initialSnapshot = received.value
          setMigrationConflict((curr) => (curr?.appId === version.app_id ? null : curr))
        } else {
          // Protect existing progress: NEVER overwrite local snapshot with an empty state on conflict.
          const keptRt = createRuntime(existing.version, () => Date.now(), existing)
          const keptFrame = keptRt.dispatch('tick')
          activeRuntimeRef.current = keptRt
          saveActiveAppId(existing.version.app_id, sim)
          setActiveVersion(existing.version)
          setActiveFrame(keptFrame)
          setRecords(recRes.ok ? recRes.records : [])
          setStorageWarning(
            !recRes.ok
              ? {
                  appId: version.app_id,
                  title: recRes.source === 'legacy' ? '旧版记录损坏' : '本端记录损坏',
                  detail: `${recRes.error}；已保留原存储数据未删除`,
                }
              : null,
          )
          setMigrationConflict({
            appId: version.app_id,
            incomingRevision: version.revision,
            keptRevision: existing.version.revision,
            message: formatIssues(received.issues),
          })
          void refreshVersions(version.app_id)
          return false
        }
      } else {
        setMigrationConflict((curr) => (curr?.appId === version.app_id ? null : curr))
      }

      if (!nextWarning && !recRes.ok) {
        nextWarning = {
          appId: version.app_id,
          title: recRes.source === 'legacy' ? '旧版用户记录损坏' : '本端用户记录损坏',
          detail: `${recRes.error}；已保留原存储数据未删除，当前记录为空`,
        }
      }

      const rt = createRuntime(version, () => Date.now(), initialSnapshot)
      const frame = rt.dispatch('tick')
      activeRuntimeRef.current = rt
      if (!skipSaveOnMount) {
        saveLocalSnapshot(rt.snapshot(), sim)
      }
      if (recRes.ok && recRes.source === 'legacy' && recRes.records.length > 0 && !sim) {
        // Safely mirror validated legacy records into the new key without touching legacy storage.
        saveLocalRecords(version.app_id, recRes.records, false)
      }
      saveActiveAppId(version.app_id, sim)
      setActiveVersion(version)
      setActiveFrame(frame)
      setRecords(recRes.ok ? recRes.records : [])
      setStorageWarning(nextWarning)
      void refreshVersions(version.app_id)
      return true
    },
    [refreshVersions],
  )

  // Compute strict Studio idle gate per PHASE4B_HANDOFF.md
  const decidedProposalIds = useMemo(() => {
    const s = new Set<string>()
    for (const t of history) {
      if (t.decision_id) s.add(t.decision_id)
    }
    return s
  }, [history])

  const hasPendingProposal = useMemo(
    () => history.some((t) => t.kind === 'confirm' && t.proposal && !decidedProposalIds.has(t.proposal.id)),
    [history, decidedProposalIds],
  )

  const [invalidProposal, setInvalidProposal] = useState<string>()
  const latestProposal = history.at(-1)?.proposal
  const review = latestProposal && latestProposal.id !== invalidProposal && !decidedProposalIds.has(latestProposal.id) ? latestProposal.review : undefined
  const previewReview = useMemo(() => {
    const card = activeSuggestion
    if (card?.action === 'modify' && card.status === 'preview' && card.target && card.preview)
      return { base: card.target, candidate: card.preview.candidate, diff: card.preview.diff }
  }, [activeSuggestion])
  const proposalCheck = useCheckedChange(clientRef.current, review, apps.find(a => a.app_id === review?.base.app_id)?.revision)
  const changeCheck = useCheckedChange(clientRef.current, previewReview, apps.find(a => a.app_id === previewReview?.base.app_id)?.revision)

  const hasRunningHudTimer = useMemo(
    () => Boolean(activeFrame && Object.values(activeFrame.state.timers).some((t) => t.status === 'Running')),
    [activeFrame],
  )

  const nextRunningTempTimerDeadline = useMemo(
    () => findEarliestRunningTempTimerDeadline(latestTools, tempTimerNowMs),
    [latestTools, tempTimerNowMs],
  )
  const hasRunningTempTimer = nextRunningTempTimerDeadline !== null

  const idleBlocker = useMemo(() => {
    if (sending) return '正在发送对话请求'
    if (decidingProposalId) return '正在确认提案'
    if (proactiveBusy) return '正在处理建议反馈'
    if (prefBusy) return '正在保存偏好'
    if (simBusy) return '正在执行模拟调试'
    if (inputText.trim() !== '') return '输入框有草稿'
    if (libOpen || prefOpen) return '弹窗打开中'
    if (isolated) return '隔离预览进行中'
    if (hasPendingProposal) return '存在待确认应用修改'
    if (hasRunningHudTimer) return 'HUD 计时器运行中'
    if (hasRunningTempTimer) return '临时倒计时进行中'
    return null
  }, [
    sending,
    decidingProposalId,
    proactiveBusy,
    prefBusy,
    simBusy,
    inputText,
    libOpen,
    prefOpen,
    isolated,
    hasPendingProposal,
    hasRunningHudTimer,
    hasRunningTempTimer,
  ])

  const isStudioIdle = idleBlocker === null
  const idleContextRef = useRef({
    sending,
    decidingProposalId,
    proactiveBusy,
    prefBusy,
    simBusy,
    inputText,
    libOpen,
    prefOpen,
    isolated,
    hasPendingProposal,
  })
  idleContextRef.current = {
    sending,
    decidingProposalId,
    proactiveBusy,
    prefBusy,
    simBusy,
    inputText,
    libOpen,
    prefOpen,
    isolated,
    hasPendingProposal,
  }

  // Synchronous race-free idle check reading live refs (including freshly loaded tools & HUD timers).
  const getLiveIdleBlocker = useCallback((): string | null => {
    const c = idleContextRef.current
    if (c.sending) return '正在发送对话请求'
    if (c.decidingProposalId) return '正在确认提案'
    if (c.proactiveBusy) return '正在处理建议反馈'
    if (c.prefBusy) return '正在保存偏好'
    if (c.simBusy) return '正在执行模拟调试'
    if (c.inputText.trim() !== '') return '输入框有草稿'
    if (c.libOpen || c.prefOpen) return '弹窗打开中'
    if (c.isolated) return '隔离预览进行中'
    if (c.hasPendingProposal) return '存在待确认应用修改'
    const now = Date.now()
    const rt = activeRuntimeRef.current
    if (rt) {
      const timers = Object.values(rt.snapshot().state.timers)
      if (timers.some((t) => t.status === 'Running' && t.deadline_ms > now)) {
        return 'HUD 计时器运行中'
      }
    }
    if (findEarliestRunningTempTimerDeadline(latestToolsRef.current, now) !== null) {
      return '临时倒计时进行中'
    }
    return null
  }, [])

  // Single-shot timeout for natural expiry of the earliest running temporary timer (ZERO polling!).
  useEffect(() => {
    if (nextRunningTempTimerDeadline === null) return
    const epoch = envEpochRef.current
    const delayMs = Math.max(50, nextRunningTempTimerDeadline - Date.now() + 80)
    const id = window.setTimeout(async () => {
      if (envEpochRef.current !== epoch) return
      setTempTimerNowMs(Date.now())
      const toolsGen = toolWriteGenRef.current
      try {
        const list = await clientRef.current.listTools()
        if (envEpochRef.current !== epoch) return
        mergeLatestTools(list, toolsGen)
      } catch {
        // Keep local wall-clock expiry unblock even if transient network error occurs.
      }
    }, delayMs)
    return () => window.clearTimeout(id)
  }, [nextRunningTempTimerDeadline, mergeLatestTools])

  const mountProactivePreview = useCallback((suggestion: Suggestion) => {
    if (!suggestion.preview) return
    setLocalNotice(null)
    const candidate = suggestion.preview.candidate
    const sim = simModeRef.current
    const activeRt = activeRuntimeRef.current
    const sourceSnap =
      suggestion.action === 'modify'
        ? activeRt && activeRt.snapshot().version.app_id === candidate.app_id
          ? activeRt.snapshot()
          : loadLocalSnapshot(candidate.app_id, sim)
        : undefined

    let migrated: Snapshot | undefined
    let migrationError: string | null = null
    if (sourceSnap) {
      const res = receiveVersion(candidate.app_id, candidate, sourceSnap)
      if (res.ok) migrated = res.value
      else migrationError = formatIssues(res.issues)
    }

    const rt = createRuntime(candidate, () => Date.now(), migrated)
    const frame = rt.dispatch('tick')
    setIsolated({
      sessionId: ++isolatedSessionSeqRef.current,
      kind: 'proactive',
      suggestionId: suggestion.id,
      version: candidate,
      runtime: rt,
      frame,
      tone: migrationError ? 'error' : 'warn',
      bannerTitle: migrationError
        ? `正在预览（未能迁移进度）：${candidate.config.name}`
        : `正在预览：${candidate.config.name}`,
      bannerSubtitle: migrationError
        ? `迁移失败（${migrationError}），以初始状态试用，不影响当前进度`
        : '不影响当前运行的进度，确认后保存',
    })
    setMobileView('hud')
  }, [])

  const runProactiveCheck = useCallback(
    async (epoch = envEpochRef.current, options?: { retry?: boolean }) => {
      if (checkInFlightRef.current) return
      const blocker = getLiveIdleBlocker()
      if (blocker) {
        pendingCheckRef.current = true
        setLastCheckStatus(`deferred_busy (${blocker})`)
        return
      }
      checkInFlightRef.current = true
      try {
        const res = await clientRef.current.check(
          options?.retry ? { idle: true, retry: true } : { idle: true },
        )
        if (envEpochRef.current !== epoch) return
        setLastCheckStatus(res.reason ? `${res.status} (${res.reason})` : res.status)
        if ((res.status === 'offered' || res.status === 'preview') && res.suggestion) {
          setActiveSuggestion(res.suggestion)
          setProactiveError(null)
          const expected = chatPreviewRef.current
          if (expected?.epoch === epoch && res.suggestion.preview &&
            (res.suggestion.preview.trace.id === expected.trace || res.suggestion.id === expected.card)) {
            chatPreviewRef.current = null
            mountProactivePreview(res.suggestion)
          }
        } else if (res.status === 'quiet') {
          setActiveSuggestion(null)
        }
        try {
          const [disc, traceList] = await Promise.all([
            clientRef.current.discovery(),
            clientRef.current.traces(),
          ])
          if (envEpochRef.current !== epoch) return
          setDiscovery(disc)
          setTraces(traceList)
        } catch {
          // Non-fatal
        }
      } catch (err) {
        if (envEpochRef.current !== epoch) return
        if (err instanceof ApiClientError && err.status === 404) {
          setPhase4bReady(false)
          return
        }
        setLastCheckStatus(
          err instanceof ApiClientError && err.status === 503
            ? 'model_unavailable_503'
            : `error: ${friendlyError(err, '检查失败')}`,
        )
        // Per PHASE4B_HANDOFF: refresh discovery after check failure so last_decision.retryable is authoritative.
        try {
          const [disc, traceList] = await Promise.all([
            clientRef.current.discovery(),
            clientRef.current.traces(),
          ])
          if (envEpochRef.current !== epoch) return
          setDiscovery(disc)
          setTraces(traceList)
        } catch {
          // Ignore secondary refresh error
        }
      } finally {
        if (envEpochRef.current === epoch) checkInFlightRef.current = false
      }
    },
    [getLiveIdleBlocker, mountProactivePreview],
  )

  const handleManualCheck = useCallback(() => {
    const blocker = getLiveIdleBlocker()
    if (blocker) {
      pendingCheckRef.current = true
      setLastCheckStatus(`deferred_busy (${blocker})`)
      setSimNotice(`当前忙碌（${blocker}），已暂缓检查并登记延迟触发，不会在忙碌时强制展示建议`)
      return
    }
    void runProactiveCheck(envEpochRef.current)
  }, [getLiveIdleBlocker, runProactiveCheck])

  const handleRetryCheck = useCallback(() => {
    const blocker = getLiveIdleBlocker()
    if (blocker) {
      pendingCheckRef.current = true
      setLastCheckStatus(`deferred_busy (${blocker})`)
      setSimNotice(`当前忙碌（${blocker}），无法在忙碌状态下重试判断`)
      return
    }
    void runProactiveCheck(envEpochRef.current, { retry: true })
  }, [getLiveIdleBlocker, runProactiveCheck])

  // Flush a deferred check once Studio transitions back to idle (event-driven, never polled).
  useEffect(() => {
    if (isStudioIdle && pendingCheckRef.current && phase4bReady) {
      pendingCheckRef.current = false
      void runProactiveCheck(envEpochRef.current)
    }
  }, [isStudioIdle, phase4bReady, runProactiveCheck])

  const openAppById = useCallback(
    async (appId: string) => {
      const epoch = envEpochRef.current
      setIsolated(null)
      try {
        const ver = await clientRef.current.readApp(appId)
        if (envEpochRef.current !== epoch) return
        mountActiveVersion(ver)
      } catch (err) {
        if (envEpochRef.current !== epoch) return
        showNotice(err instanceof Error ? err.message : '读取应用失败')
      }
    },
    [mountActiveVersion, showNotice],
  )

  const loadEnvironment = useCallback(
    async (simulation: boolean, epoch: number, options?: { skipAutoCheck?: boolean }) => {
      const client = clientRef.current
      const toolsGen = toolWriteGenRef.current
      try {
        const [h, appList, chatList, traceList, toolList] = await Promise.all([
          client.health(),
          client.listApps(),
          client.history(),
          client.traces(),
          client.listTools(),
        ])
        if (envEpochRef.current !== epoch) return

        setHealth(h)
        setServerError(null)
        setApps(appList)
        setHistory(chatList)
        setTraces(traceList)
        mergeLatestTools(toolList, toolsGen)

        const savedId = loadActiveAppId(simulation)
        const targetId =
          savedId && appList.some((a) => a.app_id === savedId)
            ? savedId
            : appList.length > 0
              ? appList[0].app_id
              : null
        if (targetId) {
          const ver = await client.readApp(targetId)
          if (envEpochRef.current !== epoch) return
          mountActiveVersion(ver, { simulation })
        }

        // Probe Phase 4B endpoints gracefully (never breaks Phase 4A if server lacks 4B routes)
        try {
          const [disc, prefs] = await Promise.all([client.discovery(), client.preferences()])
          if (envEpochRef.current !== epoch) return
          setPhase4bReady(true)
          setDiscovery(disc)
          setPreferences(prefs)
          if (simulation || options?.skipAutoCheck) {
            // Never trigger model-bearing proactive check automatically on entering simulation or loading Demo Lab!
            pendingCheckRef.current = false
            setLastCheckStatus(simulation ? 'sim_ready' : 'idle')
          } else {
            // Normal mode initial check once on load ONLY if genuinely idle
            const decidedIds = new Set(chatList.map((t) => t.decision_id).filter(Boolean))
            const loadedPendingProposal = chatList.some(
              (t) => t.kind === 'confirm' && t.proposal && !decidedIds.has(t.proposal.id),
            )
            const blocker = loadedPendingProposal ? '存在待确认应用修改' : getLiveIdleBlocker()
            if (!blocker) {
              void runProactiveCheck(epoch)
            } else {
              pendingCheckRef.current = true
              setLastCheckStatus(`deferred_busy (${blocker})`)
            }
          }
        } catch (err) {
          if (envEpochRef.current !== epoch) return
          if (err instanceof ApiClientError && err.status === 404) {
            setPhase4bReady(false)
            setDiscovery(null)
            setPreferences([])
            setActiveSuggestion(null)
          } else throw err
        }
        return true
      } catch (err) {
        if (envEpochRef.current !== epoch) return
        setServerError(friendlyError(err, '无法连接本地服务，请先确认已启动 npm run dev:demo'))
      }
    },
    [mountActiveVersion, runProactiveCheck, getLiveIdleBlocker, mergeLatestTools],
  )

  const bootstrap = useCallback(() => {
    const epoch = envEpochRef.current
    return loadEnvironment(simModeRef.current, epoch)
  }, [loadEnvironment])

  useEffect(() => {
    void bootstrap()
  }, [bootstrap])

  // Replace the view only after a successful seed. Simulation-only storage
  // survives a mode switch but never a replacement of its backing database.
  const enterEnvironment = async (nextSim: boolean, replaceSimulation = false, scenario?: DemoScenario) => {
    if (replaceSimulation) {
      clearAllSimulationStorage()
      simDraftRef.current = ''
    }
    dataAbortRef.current?.abort()
    dataAbortRef.current = null
    dataReqSeqRef.current++
    dataInFlightRef.current = false
    lastDataSnapshotRef.current = {}
    setDataProjection(null)
    setHealth(null)
    setServerError(null)
    setHudFocus(false)
    setPrefOpen(false)
    setLibOpen(false)
    setLocalNotice(null)
    setInvalidProposal(undefined)
    setProgress({})
    chatPreviewRef.current = null
    checkInFlightRef.current = false
    receiptsBeforeSend.current = new Set()
    const epoch = ++envEpochRef.current
    simModeRef.current = nextSim
    clientRef.current = createApiClient(nextSim)
    setSimMode(nextSim)

    // Strictly isolate chat drafts: preserve normal draft; never leak simulation prompts into normal mode
    if (nextSim) {
      setInputText(simDraftRef.current)
    } else {
      simDraftRef.current = ''
      setInputText(normalDraftRef.current)
    }

    // Reset any in-flight busy flags from the old environment so mid-request switches never stay stuck
    setSending(false)
    setPendingText(null)
    setSendingStartedMs(null)
    setDecidingProposalId(null)
    setTrial(undefined)
    setProactiveBusy(false)
    setPrefBusy(false)
    setSyncBusy(false)
    toolBusyRef.current = createEmptyToolBusyState()
    setBusyToolIds({})

    // Discard old environment state & caches completely before reloading
    activeRuntimeRef.current = null
    setActiveVersion(null)
    setActiveFrame(null)
    setRecords([])
    setApps([])
    resetLatestTools()
    setHistory([])
    setTraces([])
    setVersions([])
    setIsolated(null)
    setMigrationConflict(null)
    setStorageWarning(null)
    setChatFailure(null)
    setActiveSuggestion(null)
    setProactiveError(null)
    setPreferences([])
    setPrefError(null)
    setDiscovery(null)
    setMemoryReviewStates({})
    setActiveScenarioId(scenario?.id ?? null)
    setSimNotice(null)
    setLastCheckStatus(nextSim ? 'sim_ready' : 'idle')
    pendingCheckRef.current = false
    return loadEnvironment(nextSim, epoch, { skipAutoCheck: true })
  }

  const changeEnvironment = async (
    nextSim: boolean,
    prepare?: () => Promise<unknown>,
    scenario?: DemoScenario,
    clear = false,
  ) => {
    if (simBusy) return
    setSimBusy(true)
    setScenarioLoadingId(scenario?.id ?? null)
    setSimNotice(null)
    try {
      if (prepare) await prepare()
      const ready = await enterEnvironment(nextSim, !!prepare && nextSim, scenario)
      if (!ready) {
        if (nextSim) setSimNotice('环境已切换，数据加载不完整，请刷新')
        return
      }
      if (scenario) setSimNotice(`情境「${scenario.title}」已准备就绪（未自动调用模型）`)
      if (clear) setSimNotice('已清空模拟区数据与模拟 HUD 进度（正式环境未受影响）')
      else if (nextSim && prepare) setDevOpen(false)
    } catch (err) {
      // No response may mean the simulation transaction already committed.
      if (simModeRef.current && !(err instanceof ApiClientError)) await enterEnvironment(true)
      const message = friendlyError(err, '切换结果未确认，请刷新')
      setSimNotice(message)
      showNotice(message)
    } finally {
      setSimBusy(false)
      setScenarioLoadingId(null)
    }
  }

  const handleSwitchEnvironment = (nextSim: boolean) => {
    if (nextSim === simModeRef.current) return
    void changeEnvironment(nextSim, nextSim ? undefined : () => clientRef.current.exitReplay())
  }

  // Refresh latest tool state (GET /api/tools) & health whenever window regains focus or visibility.
  useEffect(() => {
    const refreshOnFocus = async () => {
      if (simBusy) return
      if (document.visibilityState === 'hidden') return
      const epoch = envEpochRef.current
      const toolsGen = toolWriteGenRef.current
      try {
        const [h, toolList] = await Promise.all([
          clientRef.current.health(),
          clientRef.current.listTools(),
        ])
        if (envEpochRef.current !== epoch) return
        setHealth(h)
        mergeLatestTools(toolList, toolsGen)
      } catch {
        // Ignore transient focus refresh failure.
      }
    }
    window.addEventListener('focus', refreshOnFocus)
    document.addEventListener('visibilitychange', refreshOnFocus)
    return () => {
      window.removeEventListener('focus', refreshOnFocus)
      document.removeEventListener('visibilitychange', refreshOnFocus)
    }
  }, [mergeLatestTools, simBusy])

  // 250ms Runtime Clock Loop (active session + isolated preview session)
  useEffect(() => {
    const id = window.setInterval(() => {
      const rt = activeRuntimeRef.current
      const sim = simModeRef.current
      if (rt) {
        const prev = rt.snapshot()
        const frame = rt.dispatch('tick')
        const nextSnap = rt.snapshot()
        const changed =
          frame.records.length > 0 ||
          JSON.stringify(prev.state) !== JSON.stringify(nextSnap.state) ||
          activeFrame?.view.alert !== frame.view.alert
        if (changed) {
          saveLocalSnapshot(nextSnap, sim)
          if (frame.records.length > 0) {
            setRecords(appendLocalRecords(nextSnap.version.app_id, frame.records, sim))
          }
          setActiveFrame(frame)
        } else {
          const hasRunning = Object.values(nextSnap.state.timers).some((t) => t.status === 'Running')
          if (hasRunning) setActiveFrame(frame)
        }
      }

      setIsolated((curr) => {
        if (!curr) return null
        const frame = curr.runtime.dispatch('tick')
        return { ...curr, frame }
      })
    }, 250)
    return () => window.clearInterval(id)
  }, [activeFrame?.view.alert])

  // Poll apps & health every 2s whenever any app has pending sync status (normal mode only)
  const hasPendingSync = !simMode && apps.some((a) => a.sync.status === 'pending')
  useEffect(() => {
    if (!hasPendingSync) return
    const epoch = envEpochRef.current
    const id = window.setInterval(async () => {
      if (epoch !== envEpochRef.current) return
      try {
        const [h, list, traceList] = await Promise.all([
          clientRef.current.health(),
          clientRef.current.listApps(),
          clientRef.current.traces(),
        ])
        if (envEpochRef.current !== epoch) return
        setHealth(h)
        setApps(list)
        setTraces(traceList)
      } catch {
        // Keep polling quietly while pending.
      }
    }, 2000)
    return () => window.clearInterval(id)
  }, [hasPendingSync])

  const fetchExternalData = useCallback(
    async (
      version: AppVersion,
      refresh: boolean,
      isolatedSessionId: number | null,
      trigger: 'initial' | 'manual' | 'auto' = refresh ? 'manual' : 'initial',
    ) => {
      const query = version.config.data
      if (!query) return
      // Deduplicate concurrent manual or auto requests for the same active widget; allow new initial load on switch.
      if (trigger !== 'initial' && dataInFlightRef.current) return
      const sim = simModeRef.current
      const epoch = envEpochRef.current
      const queryKey = dataQueryKey(query)
      const space = sim ? (health?.nba_replay?.simulated ? 'replay' : 'sim') : 'prod'
      const cacheKey = `${space}:${queryKey}`
      const projKey = buildDataProjectionKey(space, version, isolatedSessionId)
      if (!projKey) return

      // Abort any superseded in-flight request (e.g. rapid query or app switch).
      if (dataAbortRef.current) {
        dataAbortRef.current.abort()
      }
      const controller = new AbortController()
      dataAbortRef.current = controller

      const reqSeq = ++dataReqSeqRef.current
      dataInFlightRef.current = true

      const existingCached = lastDataSnapshotRef.current[cacheKey]
      const effectiveMode: 'initial' | 'manual' | 'auto' =
        trigger === 'initial' && existingCached ? 'auto' : trigger

      setDataProjection((prev) => {
        const prevResult =
          prev && prev.key === projKey
            ? prev.result
            : existingCached
              ? ({ status: 'fresh', snapshot: existingCached } as DataResult)
              : undefined
        return {
          key: projKey,
          loadingMode: effectiveMode,
          result: prevResult,
        }
      })

      try {
        // A replay widget must never silently start a real lookup after leaving the replay.
        const expectedReplay = sim && query.source === 'bdl-nba'
          ? version.app_id === 'replay_game' || !!health?.nba_replay?.simulated
          : undefined
        const res = await clientRef.current.fetchData(query, refresh, controller.signal, expectedReplay)
        if (envEpochRef.current !== epoch || dataReqSeqRef.current !== reqSeq) return
        if (res.status === 'unavailable') delete lastDataSnapshotRef.current[cacheKey]
        if (res.snapshot) {
          lastDataSnapshotRef.current[cacheKey] = res.snapshot
        }
        const now = Date.now()
        const projectedStatus = readingStatus(query, res, now, Object.values(version.config.components).flatMap((c) => c.type === 'Data' ? [c.field] : []))
        dataFailCountRef.current = projectedStatus === 'fresh' ? 0 : dataFailCountRef.current + 1
        setDataNowMs(now)
        setDataProjection({ key: projKey, loadingMode: 'none', result: res })
        if (trigger === 'manual' && projectedStatus === 'fresh') showNotice('已更新')
      } catch (err) {
        if (controller.signal.aborted) return
        if (envEpochRef.current !== epoch || dataReqSeqRef.current !== reqSeq) return
        dataFailCountRef.current += 1
        const blocked = err instanceof ApiClientError && [400, 403, 409].includes(err.status)
        if (blocked) delete lastDataSnapshotRef.current[cacheKey]
        const cached = lastDataSnapshotRef.current[cacheKey]
        const fallback: DataResult = cached
          ? { status: 'stale', snapshot: cached }
          : { status: 'unavailable' }
        setDataNowMs(Date.now())
        setDataProjection({ key: projKey, loadingMode: 'none', result: fallback, blocked })
      } finally {
        if (dataReqSeqRef.current === reqSeq) {
          dataInFlightRef.current = false
          if (dataAbortRef.current === controller) dataAbortRef.current = null
        }
      }
    },
    [showNotice, health?.nba_replay?.simulated],
  )

  const handleDispatchInput = (input: Input) => {
    if (isolated) {
      const frame = isolated.runtime.dispatch(input)
      if (frame.back) {
        setIsolated(null)
        showNotice('已退出隔离预览')
        return
      }
      setIsolated((curr) => (curr ? { ...curr, frame } : null))
      if (frame.refresh && isolated.version.config.data) {
        void fetchExternalData(isolated.version, true, isolated.sessionId, 'manual')
      }
      return
    }

    const rt = activeRuntimeRef.current
    if (!rt) return
    const sim = simModeRef.current
    const frame = rt.dispatch(input)
    saveLocalSnapshot(rt.snapshot(), sim)
    setStorageWarning((curr) => (curr?.appId === frame.view.app_id ? null : curr))
    if (frame.records.length > 0) {
      setRecords(appendLocalRecords(frame.view.app_id, frame.records, sim))
    }
    if (frame.back) {
      activeRuntimeRef.current = null
      setActiveVersion(null)
      setActiveFrame(null)
      saveActiveAppId(null, sim)
      showNotice('已返回待命态，当前应用进度已保存')
      return
    }
    setActiveFrame(frame)
    if (frame.refresh && activeVersion?.config.data) {
      void fetchExternalData(activeVersion, true, null, 'manual')
    }
  }

  const refreshAllAfterMutation = async (epoch = envEpochRef.current) => {
    const client = clientRef.current
    const toolsGen = toolWriteGenRef.current
    const [h, list, hist, traceList, toolList] = await Promise.all([
      client.health(),
      client.listApps(),
      client.history(),
      client.traces(),
      client.listTools(),
    ])
    if (envEpochRef.current !== epoch) return
    setHealth(h)
    setApps(list)
    setHistory(hist)
    setTraces(traceList)
    mergeLatestTools(toolList, toolsGen)

    if (phase4bReady) {
      try {
        const [disc, prefs] = await Promise.all([client.discovery(), client.preferences()])
        if (envEpochRef.current !== epoch) return
        setDiscovery(disc)
        setPreferences(prefs)
      } catch {
        // Non-fatal
      }
    }
    return hist
  }

  const handleSendChat = async (payload: ChatInput) => {
    const trimmed = payload.text.trim()
    if (!trimmed || sending) return
    const epoch = envEpochRef.current
    const isStructuredTool = Boolean(payload.tool)
    // Per PHASE4A_HANDOFF: structured tool commands never carry app_id or non-auto intent.
    const latestVisibleTurnId = history.at(-1)?.id
    const requestPayload: ChatInput = isStructuredTool
      ? { text: trimmed, tool: payload.tool }
      : {
          ...payload,
          text: trimmed,
          ...(!payload.selection && payload.seen_turn_id === undefined
            ? { seen_turn_id: latestVisibleTurnId ?? null }
            : {}),
        }
    const seen = new Set(history.map(t => t.id))
    receiptsBeforeSend.current = seen
    const startedAt = Date.now()
    setProgress({})
    setSending(true)
    setPendingText(trimmed)
    setSendingStartedMs(startedAt)
    setChatFailure(null)
    if (!isStructuredTool) handleInputChange('')

    let shouldCheckProactive = false
    try {
      const turn = await clientRef.current.sendChat(requestPayload,(event)=>{
        if(envEpochRef.current===epoch)setProgress(prev=>({...prev,...event}))
      })
      if (envEpochRef.current !== epoch) return
      // Replace the transient preview and pending user bubble together, before
      // the remaining app, preference and history refresh requests finish.
      setHistory(prev => prev.some(item => item.id === turn.id) ? prev : [...prev, turn])
      setSendingStartedMs(null)
      setPendingText(null)
      setProgress({})
      setServerError(null)
      await refreshAllAfterMutation(epoch)
      if (envEpochRef.current !== epoch) return

      const feedback = turn.trace.events.slice().reverse().find(event =>
        event.reason === 'preview' || event.reason === 'rejected' || event.reason === 'deferred' || event.reason === 'saved')
      if (feedback) {
        chatPreviewRef.current = feedback.reason === 'preview'
          ? { epoch, trace: turn.trace.id, card: activeSuggestion?.id }
          : null
        if (isolated?.kind === 'proactive') setIsolated(null)
        setActiveSuggestion(null)
      }
      if (turn.kind === 'error' && !isStructuredTool) {
        handleInputChange(trimmed)
      }

      if ((turn.kind === 'created' || turn.kind === 'modified' || turn.kind === 'opened') && turn.version) {
        setIsolated(null)
        mountActiveVersion(turn.version)
      }

      if (turn.kind !== 'error' && turn.kind !== 'confirm') {
        shouldCheckProactive = true
      }
    } catch (err) {
      if (envEpochRef.current !== epoch) return
      setProgress({})
      const msg = friendlyError(err, '本次请求未完成，请先核对当前状态')
      const isUnknown = !(err instanceof ApiClientError && err.status >= 400 && err.status < 500)
      if (!isStructuredTool) handleInputChange(trimmed)
      try {
        const toolsGen = toolWriteGenRef.current
        const [h, list, hist, traceList, toolList] = await Promise.all([
          clientRef.current.health(),
          clientRef.current.listApps(),
          clientRef.current.history(),
          clientRef.current.traces(),
          clientRef.current.listTools(),
        ])
        if (envEpochRef.current !== epoch) return
        setHealth(h)
        setApps(list)
        setHistory(hist)
        setTraces(traceList)
        mergeLatestTools(toolList, toolsGen)
        setServerError(null)
        const recovered = isUnknown && newReceipt(hist, seen, requestPayload)
        if (recovered) {
          if (!isStructuredTool) handleInputChange('')
          if ((recovered.kind === 'created' || recovered.kind === 'modified' || recovered.kind === 'opened') && recovered.version) {
            setIsolated(null)
            mountActiveVersion(recovered.version)
          }
          showNotice('已恢复最新处理结果')
        } else {
          setChatFailure({ request: requestPayload, message: msg, at_ms: Date.now(), unknownResult: isUnknown })
        }
      } catch {
        if (envEpochRef.current !== epoch) return
        setChatFailure({ request: requestPayload, message: msg, at_ms: Date.now(), unknownResult: isUnknown })
        setServerError('无法连接本地服务，请先确认已启动 npm run dev:demo')
      }
    } finally {
      if (envEpochRef.current === epoch) {
        setSending(false)
        setPendingText(null)
        setSendingStartedMs(null)
        if (shouldCheckProactive) {
          // Defer proactive check until after React commits sending=false and normal reply is rendered.
          pendingCheckRef.current = true
        }
      }
    }
  }

  const handlePreviewProposal = (proposalId: string, review: Review) => {
    setLocalNotice(null)
    const candidate = review.candidate
    const sim = simModeRef.current
    const activeRt = activeRuntimeRef.current
    const sourceSnap =
      activeRt && activeVersion && activeVersion.app_id === candidate.app_id
        ? activeRt.snapshot()
        : loadLocalSnapshot(candidate.app_id, sim)

    let migrated: Snapshot | undefined
    let migrationError: string | null = null
    if (sourceSnap) {
      const res = receiveVersion(candidate.app_id, candidate, sourceSnap)
      if (res.ok) migrated = res.value
      else migrationError = formatIssues(res.issues)
    }

    const rt = createRuntime(candidate, () => Date.now(), migrated)
    const frame = rt.dispatch('tick')
    setIsolated({
      sessionId: ++isolatedSessionSeqRef.current,
      kind: 'proposal',
      proposalId,
      version: candidate,
      runtime: rt,
      frame,
      tone: migrationError ? 'error' : 'warn',
      bannerTitle: migrationError
        ? `隔离预览（未能迁移当前进度）：${candidate.config.name}`
        : '修改尚未应用',
      bannerSubtitle: migrationError
        ? `迁移失败（${migrationError}），当前仅以初始状态预览，后台正式进度不受影响`
        : sim
          ? '仅在模拟区预览，不影响原有进度'
          : sourceSnap
            ? '沿用当前进度，不影响原应用和眼镜'
            : '试用不会更改原应用，也不会同步到眼镜',
    })
    setMobileView('hud')
  }

  const handleDecideProposal = async (proposalId: string, accept: boolean) => {
    if (decidingProposalId || (accept && (proposalId !== latestProposal?.id || !proposalCheck))) return
    const epoch = envEpochRef.current
    setDecidingProposalId(proposalId)
    try {
      const turn = await clientRef.current.decide({ proposal_id: proposalId, accept })
      if (envEpochRef.current !== epoch) return
      await refreshAllAfterMutation(epoch)
      if (envEpochRef.current !== epoch) return
      if (accept && turn.version) {
        setIsolated(null)
        mountActiveVersion(turn.version)
      } else if (!accept && isolated?.proposalId === proposalId) {
        setIsolated(null)
      }
    } catch (err) {
      if (envEpochRef.current !== epoch) return
      if (err instanceof ApiClientError && err.status === 409) {
        setInvalidProposal(proposalId)
        if (isolated?.proposalId === proposalId) setIsolated(null)
        await refreshAllAfterMutation(epoch)
        if (envEpochRef.current !== epoch) return
      }
      showNotice(err instanceof Error ? err.message : '确认操作失败')
    } finally {
      if (envEpochRef.current === epoch) setDecidingProposalId(null)
    }
  }

  const handleProactiveFeedback = async (input: SuggestionInput) => {
    if (proactiveBusy) return
    const epoch = envEpochRef.current
    setProactiveBusy(true)
    setProactiveError(null)
    const preparing=input.action==='try'||input.action==='adjust'
    if(preparing)setTrial({started:Date.now(),progress:{}})
    try {
      const res = preparing?await clientRef.current.sendFeedback(input,event=>{
        if(envEpochRef.current===epoch)setTrial(prev=>prev && {...prev,progress:{...prev.progress,...event}})
      }):await clientRef.current.feedback(input)
      if (envEpochRef.current !== epoch) return
      setLastCheckStatus(res.status)

      if (res.status === 'preview' && res.suggestion) {
        setActiveSuggestion(res.suggestion)
        mountProactivePreview(res.suggestion)
        void refreshTraces(epoch)
        return
      }

      if (res.status === 'saved' && res.version) {
        setIsolated(null)
        setActiveSuggestion(null)
        await refreshAllAfterMutation(epoch)
        if (envEpochRef.current !== epoch) return
        mountActiveVersion(res.version)
        showNotice(simModeRef.current
          ? `「${res.version.config.name}」仅保存在模拟区`
          : resolveDataSyncMode(res.version, health) === 'web'
            ? `已保存「${res.version.config.name}」· 仅网页可用`
            : `已保存「${res.version.config.name}」至应用库`)
        return
      }

      if (res.status === 'opened' && res.version) {
        setIsolated(null)
        setActiveSuggestion(null)
        await refreshAllAfterMutation(epoch)
        if (envEpochRef.current !== epoch) return
        mountActiveVersion(res.version)
        showNotice(`已打开「${res.version.config.name}」，沿用本端进度`)
        return
      }

      if (res.status === 'remembered') {
        setActiveSuggestion(null)
        await refreshAllAfterMutation(epoch)
        if (envEpochRef.current !== epoch) return
        showNotice('已记住该个人偏好，不会追溯修改已有应用')
        return
      }

      // deferred / rejected / quiet
      if (isolated?.kind === 'proactive' && isolated.suggestionId === input.id) {
        setIsolated(null)
      }
      setActiveSuggestion(res.suggestion ?? null)
      await refreshAllAfterMutation(epoch)
      if (envEpochRef.current !== epoch) return
      if (res.status === 'deferred') showNotice('已暂缓该建议，稍后再提醒')
      if (res.status === 'rejected') showNotice('已拒绝该建议，冷却期内不再推荐')
    } catch (err) {
      if (envEpochRef.current !== epoch) return
      if(err instanceof ApiClientError && err.status===429) setHealth(h=>h&&({...h,model_enabled:false,model_exhausted:true}))
      const msg = friendlyError(err, '处理建议反馈失败，请重试')
      if (err instanceof ApiClientError && err.status === 409) {
        setProactiveError(`建议状态或目标版本已变化（${msg}），正在刷新最新状态。`)
        if (isolated?.kind === 'proactive' && isolated.suggestionId === input.id) {
          setIsolated(null)
        }
        await refreshAllAfterMutation(epoch)
        if (envEpochRef.current !== epoch) return
        setActiveSuggestion(null)
        pendingCheckRef.current = true
      } else {
        setProactiveError(msg)
      }
    } finally {
      if (envEpochRef.current === epoch) {
        setTrial(undefined)
        setProactiveBusy(false)
      }
    }
  }

  const handleSubmitPreferenceChange = async (change: PreferenceChange) => {
    if (prefBusy) return
    const epoch = envEpochRef.current
    setPrefBusy(true)
    setPrefError(null)
    try {
      const updated = await clientRef.current.preference(change)
      if (envEpochRef.current !== epoch) return
      setPreferences(updated)
      void refreshTraces(epoch)
      showNotice(change.action === 'delete' ? '已删除该偏好（不影响已有应用）' : '已保存个人偏好')
    } catch (err) {
      if (envEpochRef.current !== epoch) return
      const msg = friendlyError(err, '保存偏好失败')
      setPrefError(msg)
      if (err instanceof ApiClientError && err.status === 409) {
        try {
          const fresh = await clientRef.current.preferences()
          if (envEpochRef.current === epoch) setPreferences(fresh)
        } catch {
          // Ignore
        }
      }
    } finally {
      if (envEpochRef.current === epoch) setPrefBusy(false)
    }
  }

  const handleDecideMemoryReview = async (reviewId: string, accept: boolean) => {
    if (prefBusy) return
    const epoch = envEpochRef.current
    setPrefBusy(true)
    setPrefError(null)
    try {
      const updated = await clientRef.current.preference({ review_id: reviewId, accept })
      if (envEpochRef.current !== epoch) return
      setPreferences(updated)
      setMemoryReviewStates((prev) => ({
        ...prev,
        [reviewId]: accept ? 'accepted' : 'rejected',
      }))
      void refreshTraces(epoch)
      showNotice(accept ? '已确认记住偏好' : '已忽略该偏好候选')
      pendingCheckRef.current = true
    } catch (err) {
      if (envEpochRef.current !== epoch) return
      const msg = friendlyError(err, '处理偏好确认失败')
      if (err instanceof ApiClientError && err.status === 409) {
        setMemoryReviewStates((prev) => ({ ...prev, [reviewId]: 'expired' }))
        showNotice(`该偏好确认已过期或已处理（${msg}）`)
        try {
          const fresh = await clientRef.current.preferences()
          if (envEpochRef.current === epoch) setPreferences(fresh)
        } catch {
          // Ignore
        }
      } else {
        setPrefError(msg)
        showNotice(msg)
      }
    } finally {
      if (envEpochRef.current === epoch) setPrefBusy(false)
    }
  }

  const handleSimulate = async (input: SimulationInput) => {
    if (!simModeRef.current || simBusy) return
    if (input.action === 'reset' || input.action === 'seed') {
      return changeEnvironment(true, () => clientRef.current.simulate(input), undefined, input.action === 'reset')
    }
    const epoch = envEpochRef.current
    setSimBusy(true)
    setSimNotice(null)
    try {
      const disc = await clientRef.current.simulate(input)
      if (envEpochRef.current !== epoch) return
      setDiscovery(disc)

      await refreshAllAfterMutation(epoch)
      if (envEpochRef.current !== epoch) return
      // Never auto-trigger /proactive/check on simulation import/advance/configure to prevent accidental model calls.
      pendingCheckRef.current = false
      if (input.action === 'import') {
        setSimNotice(`已导入 ${input.events.length} 条模拟记录（当前共 ${disc.evidence_count} 条，未调用模型）`)
      } else if (input.action === 'advance') {
        setSimNotice(`模拟时间已推进 +${input.minutes} 分钟（未调用模型）`)
      } else if (input.action === 'configure') {
        setSimNotice('已更新模拟区发现阈值与冷却设置')
      }
    } catch (err) {
      if (envEpochRef.current !== epoch) return
      setSimNotice(`模拟操作未完成：${friendlyError(err, '请检查输入格式或环境状态')}`)
    } finally {
      if (envEpochRef.current === epoch) setSimBusy(false)
    }
  }

  const handleLoadScenario = (scenario: DemoScenario) =>
    changeEnvironment(true, () => createApiClient(true).simulate(scenario.buildSeed(Date.now())), scenario)

  const handleFillPrompt = useCallback(
    (text: string) => {
      // Strictly fills composer for current environment only; NEVER auto-sends.
      handleInputChange(text)
      setMobileView('chat')
      window.setTimeout(() => {
        composerInputRef.current?.focus()
      }, 0)
    },
    [handleInputChange],
  )

  const handleSyncTarget = async (target: { app_id: string; revision: number }) => {
    if (simModeRef.current) {
      showNotice('模拟环境已禁用设备同步，请切回正常使用后再同步至眼镜')
      return
    }
    const item = apps.find(a => a.app_id === target.app_id)
    const version = activeVersion?.app_id === target.app_id && activeVersion.revision === target.revision ? activeVersion : undefined
    if (!item || item.revision !== target.revision || resolveDataSyncMode(version, health, false, item) === 'web') return
    if (syncBusy) return
    const epoch = envEpochRef.current
    setSyncBusy(true)
    try {
      const status: SyncStatus = await clientRef.current.sync(target)
      if (envEpochRef.current !== epoch) return
      setApps((prev) => prev.map((a) => (a.app_id === target.app_id ? { ...a, sync: status } : a)))
      const [h, traceList] = await Promise.all([
        clientRef.current.health(),
        clientRef.current.traces(),
      ])
      if (envEpochRef.current !== epoch) return
      setHealth(h)
      setTraces(traceList)
      if (status.status === 'failed') {
        showNotice(`同步失败：${status.error}`)
      } else if (status.status === 'applied') {
        showNotice(`设备已应用第 ${status.target.revision} 版`)
      } else {
        showNotice('已提交同步请求，等待设备回执…')
      }
    } catch (err) {
      if (envEpochRef.current !== epoch) return
      const msg = err instanceof Error ? err.message : '同步请求失败'
      if (err instanceof ApiClientError && err.status === 409) {
        void refreshAllAfterMutation(epoch)
      }
      showNotice(msg)
    } finally {
      if (envEpochRef.current === epoch) setSyncBusy(false)
    }
  }

  // Developer Mode utilities: isolated historical version preview & migration (never writes localStorage)
  const handlePreviewHistoryVersion = (ver: AppVersion) => {
    setLocalNotice(null)
    const rt = createRuntime(ver, () => Date.now())
    const frame = rt.dispatch('tick')
    setIsolated({
      sessionId: ++isolatedSessionSeqRef.current,
      kind: 'history',
      version: ver,
      runtime: rt,
      frame,
      bannerTitle: `历史版本隔离预览：${ver.config.name}（第 ${ver.revision} 版）`,
      bannerSubtitle: '独立临时状态，不影响正式进度与记录',
    })
    setMobileView('hud')
  }

  const handlePreviewMigration = (targetVersion: AppVersion) => {
    setLocalNotice(null)
    const sourceSnap = isolated
      ? isolated.runtime.snapshot()
      : activeRuntimeRef.current
        ? activeRuntimeRef.current.snapshot()
        : undefined
    if (!sourceSnap) {
      showNotice('预览迁移失败：当前没有可迁移的运行状态')
      return
    }
    const migrated = receiveVersion(targetVersion.app_id, targetVersion, sourceSnap)
    if (!migrated.ok) {
      const reason = formatIssues(migrated.issues)
      showNotice(`预览迁移失败：${reason}`)
      return
    }
    const rt = createRuntime(targetVersion, () => Date.now(), migrated.value)
    const frame = rt.dispatch('tick')
    setIsolated({
      sessionId: ++isolatedSessionSeqRef.current,
      kind: 'migration',
      version: targetVersion,
      runtime: rt,
      frame,
      tone: 'warn',
      bannerTitle: `隔离迁移预览：${targetVersion.config.name}（第 ${targetVersion.revision} 版）`,
      bannerSubtitle: '已从当前预览状态迁移至独立环境，不覆盖正式进度与记录',
    })
    setMobileView('hud')
  }

  const handleRetryMigration = async () => {
    if (!migrationConflict) return
    const epoch = envEpochRef.current
    const targetAppId = migrationConflict.appId
    try {
      const [latest, list] = await Promise.all([
        clientRef.current.readApp(targetAppId),
        clientRef.current.listApps(),
      ])
      if (envEpochRef.current !== epoch) return
      setApps(list)
      const ok = mountActiveVersion(latest)
      if (ok) showNotice(`已成功迁移至第 ${latest.revision} 版`)
      else showNotice('版本冲突仍存在，已继续保留原运行状态')
    } catch (err) {
      if (envEpochRef.current !== epoch) return
      showNotice(friendlyError(err, '重试迁移失败，已保留原运行状态'))
    }
  }

  const handleResetLocalProgress = async () => {
    if (!activeVersion) return
    const ok = window.confirm(
      `确认重置「${activeVersion.config.name}」在当前${simMode ? '模拟环境' : '本端'}的运行进度与用户记录吗？此操作不会影响云端或眼镜端配置，但本端进度不可恢复。`,
    )
    if (!ok) return
    const epoch = envEpochRef.current
    const sim = simModeRef.current
    const appId = activeVersion.app_id
    clearLocalSnapshot(appId, sim)
    clearLocalRecords(appId, sim)
    setMigrationConflict((curr) => (curr?.appId === appId ? null : curr))
    setStorageWarning((curr) => (curr?.appId === appId ? null : curr))
    try {
      const latest = await clientRef.current.readApp(appId)
      if (envEpochRef.current !== epoch) return
      mountActiveVersion(latest, { forceReset: true, simulation: sim })
    } catch {
      if (envEpochRef.current !== epoch) return
      mountActiveVersion(activeVersion, { forceReset: true, simulation: sim })
    }
    showNotice('已重置本端运行进度与记录')
  }

  const handleToolAction = async (tool: TempToolView, action: TempToolAction) => {
    const started = beginToolAction(toolBusyRef.current, envEpochRef.current, tool.id)
    if (!started) return
    const { token } = started
    toolBusyRef.current = started.state
    setBusyToolIds(started.state.busy)
    try {
      const updated = await clientRef.current.toolAction({
        id: tool.id,
        revision: tool.revision,
        action_id: action.id,
      })
      if (!isCurrentToolAction(toolBusyRef.current, envEpochRef.current, token)) return
      mergeSingleLatestTool(updated)
      setServerError(null)
    } catch (err) {
      if (!isCurrentToolAction(toolBusyRef.current, envEpochRef.current, token)) return
      // Never blindly resend on version conflict or unknown network error; re-read authoritative tool state.
      try {
        const toolsGen = toolWriteGenRef.current
        const refreshed = await clientRef.current.listTools()
        if (!isCurrentToolAction(toolBusyRef.current, envEpochRef.current, token)) return
        mergeLatestTools(refreshed, toolsGen)
      } catch {
        if (!isCurrentToolAction(toolBusyRef.current, envEpochRef.current, token)) return
        // Keep existing state and notify user if server is unreachable.
      }
      if (!isCurrentToolAction(toolBusyRef.current, envEpochRef.current, token)) return
      showNotice(friendlyError(err, '工具状态已更新，请核对最新数值后再试'))
    } finally {
      const nextBusy = finishToolAction(toolBusyRef.current, envEpochRef.current, token)
      if (nextBusy !== toolBusyRef.current) {
        toolBusyRef.current = nextBusy
        setBusyToolIds(nextBusy.busy)
      }
    }
  }

  const handleOpenReferencedApp = (appId: string) => {
    if (sending) return
    void handleSendChat({ text: '打开', intent: 'open', app_id: appId })
  }

  const handleFocusModifyApp = (appId: string) => {
    void openAppById(appId)
    const target = apps.find((a) => a.app_id === appId)
    if (target) {
      handleInputChange(`调整「${target.name}」：`)
    }
  }

  // Collect unresolved, non-expired chat memory_review candidates for PreferenceModal
  const pendingMemoryReviews = useMemo<MemoryReview[]>(() => {
    const now = Date.now()
    const seen = new Set<string>()
    const list: MemoryReview[] = []
    for (let i = history.length - 1; i >= 0; i--) {
      const rev = history[i].memory_review
      if (!rev || seen.has(rev.id)) continue
      seen.add(rev.id)
      if (!memoryReviewStates[rev.id] && rev.expires_ms > now) {
        list.push(rev)
      }
    }
    return list
  }, [history, memoryReviewStates])

  // Render at most ONE proactive suggestion card, strictly gated by idle state (or active proactive preview)
  const isPreviewingActiveSuggestion = Boolean(
    activeSuggestion &&
      activeSuggestion.status === 'preview' &&
      isolated?.kind === 'proactive' &&
      isolated.suggestionId === activeSuggestion.id,
  )
  const shouldShowProactiveCard = Boolean(
    activeSuggestion && (isStudioIdle || isPreviewingActiveSuggestion),
  )

  const activeSummary = activeVersion ? (apps.find((a) => a.app_id === activeVersion.app_id) ?? null) : null
  const displayedVersion = isolated ? isolated.version : activeVersion
  const displayedFrame = isolated ? isolated.frame : activeFrame
  const displayedSync: SyncStatus | undefined = isolated
    ? { status: 'preview', app_id: isolated.version.app_id }
    : activeSummary?.revision === activeVersion?.revision ? activeSummary?.sync : undefined

  // External read-only data binding:
  // 1) Fetch on open/query/version switch (aborting superseded requests & clearing stale notices immediately)
  // 2) Silently auto-refresh while widget is in the foreground per shared source timing rules
  // 3) Re-project staleness on 30s local clock tick without extra network requests
  const displayedDataQuery = displayedVersion?.config.data
  const displayedQueryKey = displayedDataQuery ? dataQueryKey(displayedDataQuery) : null
  const isolatedSessionId = isolated?.sessionId ?? null
  const dataSpace = simMode ? (health?.nba_replay?.simulated ? 'replay' : 'sim') : 'prod'
  const dataProjKey = buildDataProjectionKey(dataSpace, displayedVersion, isolatedSessionId)

  useEffect(() => {
    // Never carry a previous app/query toast over to a newly selected app or target.
    setLocalNotice(null)
  }, [displayedVersion?.app_id, displayedVersion?.revision, displayedQueryKey])

  // Server-backed simulated sports replay in Demo Lab (uses /api/sim/replay + /api/sim/data + Core projection)
  const isSportsReplayActive = Boolean(simMode && health?.nba_replay?.simulated)

  const handleLoadSportsReplay = () =>
    changeEnvironment(true, async () => {
      const replaySeed = prepareVersion({
        app_id: 'replay_game',
        revision: 1,
        config: {
          schema_version: '1.0',
          app_id: 'replay_game',
          name: '模拟赛况',
          data: { source: 'bdl-nba', team: 'DEN', mode: 'latest' },
          layout: { preset: 'single_focus' },
          components: { score: { type: 'Data', slot: 'content', field: 'score' } },
          state: {},
          actions: { refresh: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
          input_bindings: { primary: 'refresh', back: 'system.back' },
        },
      })
      if (!replaySeed.ok) throw new Error('模拟赛况配置校验失败')
      await createApiClient(true).loadReplay(replaySeed.value)
      setMobileView('hud')
    })

  const controlReplay = async (action: 'start' | 'pause' | 'reset') => {
    const replay = clientRef.current.replay
    if (!simModeRef.current || !replay || simBusy) return
    const epoch = envEpochRef.current
    setSimBusy(true)
    try {
      const nextState = await replay(action)
      if (envEpochRef.current !== epoch) return
      setHealth((prev) => (prev ? { ...prev, nba_replay: nextState } : prev))
      if (action === 'reset') {
        lastDataSnapshotRef.current = {}
        setDataProjection(null)
        setLocalNotice(null)
      }
      if (action !== 'pause' && displayedVersion?.config.data?.source === 'bdl-nba') {
        void fetchExternalData(displayedVersion, false, isolatedSessionId, 'initial')
      }
    } catch (err) {
      if (envEpochRef.current === epoch) setSimNotice(friendlyError(err, '切换回放状态失败'))
    } finally {
      if (envEpochRef.current === epoch) setSimBusy(false)
    }
  }
  const handleToggleSportsReplayPlay = () => controlReplay(health?.nba_replay?.playing ? 'pause' : 'start')
  const handleResetSportsReplay = () => controlReplay('reset')

  useEffect(() => {
    if (!displayedVersion || !displayedVersion.config.data || !dataProjKey) {
      if (dataAbortRef.current) {
        dataAbortRef.current.abort()
        dataAbortRef.current = null
      }
      dataReqSeqRef.current += 1
      dataInFlightRef.current = false
      dataFailCountRef.current = 0
      setDataProjection(null)
      return
    }
    dataFailCountRef.current = 0
    void fetchExternalData(displayedVersion, false, isolatedSessionId, 'initial')
  }, [dataProjKey, displayedVersion, fetchExternalData, isolatedSessionId])

  const activeDataResult =
    dataProjKey && dataProjection?.key === dataProjKey ? dataProjection.result : undefined
  const activeDataLoadingMode =
    dataProjKey && dataProjection?.key === dataProjKey ? dataProjection.loadingMode : 'none'

  // Foreground auto-refresh: only active when HUD is expanded AND browser tab is visible (paused replay freezes auto-refresh).
  const isReplayPaused = Boolean(
    simMode &&
      displayedVersion?.config.data?.source === 'bdl-nba' &&
      health?.nba_replay?.simulated &&
      !health.nba_replay.playing,
  )
  const bindingBlocked = dataProjection?.key === dataProjKey && dataProjection?.blocked
  const isDataForeground = Boolean(
    !simBusy && hudOpen && pageVisible && displayedVersion?.config.data && dataProjKey && !isReplayPaused,
  )
  useEffect(() => {
    if (bindingBlocked || !isDataForeground || !displayedVersion?.config.data || activeDataLoadingMode !== 'none') return
    const delayMs = nextDataRefreshMs(
      displayedVersion.config.data,
      activeDataResult,
      Date.now(),
      dataFailCountRef.current,
    )
    if (!Number.isFinite(delayMs)) return
    const epoch = envEpochRef.current
    const timer = window.setTimeout(() => {
      if (envEpochRef.current !== epoch) return
      void fetchExternalData(displayedVersion, false, isolatedSessionId, 'auto')
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [bindingBlocked, isDataForeground, displayedVersion, activeDataResult, activeDataLoadingMode, fetchExternalData, isolatedSessionId])

  // Re-project staleness smoothly on local clock tick & immediately when returning to foreground.
  useEffect(() => {
    if (!dataProjKey) return
    if (isDataForeground) setDataNowMs(Date.now())
    const id = window.setInterval(() => setDataNowMs(Date.now()), 30000)
    return () => window.clearInterval(id)
  }, [dataProjKey, isDataForeground])

  const projectedView = useMemo(() => {
    if (!displayedFrame) return null
    if (!displayedVersion?.config.data) return displayedFrame.view
    return projectData(displayedFrame.view, displayedVersion.config, activeDataResult, dataNowMs)
  }, [displayedFrame, displayedVersion, activeDataResult, dataNowMs])

  // Auto-unfold the progressive glasses workspace whenever an app is mounted/updated or an isolated preview opens.
  const displayedKey = displayedVersion
    ? `${isolated ? 'iso' : 'act'}:${displayedVersion.app_id}:${displayedVersion.revision}`
    : null
  const prevDisplayedKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (displayedKey && displayedKey !== prevDisplayedKeyRef.current) {
      setHudOpen(true)
      setHudFocus(false)
    }
    if (!displayedKey) {
      setHudOpen(false)
      setHudFocus(false)
    }
    prevDisplayedKeyRef.current = displayedKey
  }, [displayedKey])

  const workspaceExpanded = Boolean(hudOpen && displayedVersion)
  const showReopenPill = Boolean(!hudOpen && displayedVersion)

  const displayedDataKind = resolveDataSyncMode(displayedVersion, health, simMode, isolated ? null : activeSummary)

  const deviceOnline = health?.device_online ?? false
  const modelEnabled = health?.model_enabled ?? false
  const connBadge = deviceConnectionInfo(deviceOnline, displayedSync)
  const displayedRelayAuth = Boolean(displayedVersion?.config.data && isServerData(displayedVersion.config.data))
  const syncBadge = syncBadgeInfo(displayedSync, deviceOnline, Boolean(isolated), {
    dataKind: displayedDataKind,
    needsRelayAuth: displayedRelayAuth,
    simulationMode: simMode,
  })

  const canApproveProposal = isolated?.kind === 'proposal' && proposalCheck &&
    latestProposal?.id === isolated.proposalId && review?.candidate === isolated.version
  const viewingPendingBase = !isolated && proposalCheck && review &&
    review.base.app_id === displayedVersion?.app_id && review.base.revision === displayedVersion.revision
  const canApprovePreview = isolated?.kind === 'proactive' && activeSuggestion?.status === 'preview' &&
    activeSuggestion.id === isolated.suggestionId && activeSuggestion.preview?.candidate === isolated.version &&
    (activeSuggestion.action !== 'modify' || Boolean(changeCheck))
  const isolatedBanner: IsolatedBannerInfo | null = isolated
    ? {
        title: isolated.bannerTitle,
        subtitle: isolated.bannerSubtitle,
        tone: isolated.tone,
        canConfirm: Boolean(canApproveProposal || canApprovePreview),
        onConfirm: canApproveProposal && isolated.proposalId
          ? () => void handleDecideProposal(isolated.proposalId!, true)
          : canApprovePreview && activeSuggestion
            ? () => void handleProactiveFeedback({
                id: activeSuggestion.id,
                revision: activeSuggestion.revision,
                action: 'accept',
              })
            : undefined,
        onExit: () => setIsolated(null),
      }
    : null

  const conflictBanner: ConflictBannerInfo | null =
    migrationConflict && !isolated && activeVersion?.app_id === migrationConflict.appId
      ? {
          title: `版本迁移失败（目标第 ${migrationConflict.incomingRevision} 版）`,
          detail: `${migrationConflict.message}；已保留第 ${migrationConflict.keptRevision} 版运行状态，未覆盖进度`,
          onRetry: () => void handleRetryMigration(),
          onDismiss: () => setMigrationConflict(null),
        }
      : null

  const storageBanner: StorageBannerInfo | null =
    storageWarning && !isolated && activeVersion?.app_id === storageWarning.appId
      ? {
          title: storageWarning.title,
          detail: storageWarning.detail,
          onReset: () => void handleResetLocalProgress(),
          onDismiss: () => setStorageWarning(null),
        }
      : null

  return (
    <div className={`app-shell ${simMode ? 'is-simulation' : ''}`.trim()}>
      {simMode ? (
        <div className="simulation-banner" role="status" aria-live="polite" data-simulation="true">
          <div className="simulation-banner-text">
            <span className="sim-dot" aria-hidden="true" />
            <strong>模拟情境运行中</strong>
            <span>独立数据与时钟 · 已禁用设备同步，不影响正式数据</span>
          </div>
          <div className="card-actions">
            {isSportsReplayActive && health?.nba_replay ? (
              <>
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ padding: '3px 10px', fontSize: 12 }}
                  disabled={simBusy}
                  onClick={() => void handleToggleSportsReplayPlay()}
                >
                  {health.nba_replay.playing ? '暂停回放' : '继续回放'}
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ padding: '3px 10px', fontSize: 12 }}
                  disabled={simBusy}
                  onClick={() => void handleResetSportsReplay()}
                >
                  重置回放
                </button>
              </>
            ) : null}
            <button
              type="button"
              className="btn-ghost"
              style={{ padding: '3px 10px', fontSize: 12 }}
              onClick={() => setDevOpen(true)}
            >
              调试面板
            </button>
            <button
              type="button"
              className="btn-ghost"
              style={{ padding: '3px 10px', fontSize: 12 }}
              disabled={simBusy}
              onClick={() => handleSwitchEnvironment(false)}
            >
              退出模拟
            </button>
          </div>
        </div>
      ) : null}

      {serverError ? (
        <div className="service-banner error">
          <span>本地服务异常：{serverError}</span>
          <button
            type="button"
            className="btn-ghost"
            style={{ padding: '3px 10px', fontSize: 12 }}
            onClick={() => void bootstrap()}
          >
            重新连接
          </button>
        </div>
      ) : null}

      <header className="topbar">
        <div className="brand-wrap">
          <button
            type="button"
            className="brand-home-btn"
            aria-label="COLENS 首页"
            onClick={() => {
              if (hudFocus) setHudFocus(false)
              else if (workspaceExpanded) {
                setHudOpen(false)
                setHudFocus(false)
              }
            }}
          >
            <svg className="brand-glyph" viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
              <rect x="2.5" y="7.5" width="15.5" height="15.5" rx="3.2" stroke="#EAECE9" strokeWidth="1.8" />
              <rect x="9.5" y="3.5" width="15.5" height="15.5" rx="3.2" fill="#0F1412" stroke="#39FF88" strokeWidth="1.7" />
              <circle cx="21" cy="7.5" r="1.6" fill="#39FF88" />
            </svg>
            <span className="brand-name">COLENS</span>
          </button>
        </div>

        <div className="top-right">
          {showReopenPill && displayedVersion ? (
            <button
              type="button"
              className="reopen-hud-btn"
              title={`展开 ${displayedVersion.config.name} v${displayedVersion.revision}`}
              aria-label={`展开正在运行的眼镜应用 ${displayedVersion.config.name}`}
              onClick={() => {
                setHudOpen(true)
                setHudFocus(false)
                setMobileView('hud')
              }}
            >
              <span className="reopen-dot" aria-hidden="true" />
              <span className="reopen-text">
                {isolated ? '正在预览' : displayedVersion.config.name} · 展开镜片
              </span>
            </button>
          ) : null}

          <nav className="nav-pills" aria-label="主要功能入口">
            <button type="button" className="pill-btn" onClick={() => setLibOpen(true)}>
              我的应用
              {apps.length > 0 ? <span className="count tabular">{apps.length}</span> : null}
            </button>
            <button type="button" className="pill-btn" onClick={() => setPrefOpen(true)}>
              偏好记忆
              {pendingMemoryReviews.length > 0 ? (
                <span className="count warn tabular">{pendingMemoryReviews.length}</span>
              ) : preferences.length > 0 ? (
                <span className="count tabular">{preferences.length}</span>
              ) : null}
            </button>
          </nav>

          <span className="topbar-sep" aria-hidden="true" />

          <div className="more-menu-wrap" ref={moreMenuRef}>
            <button
              type="button"
              className={`pill-btn more-trigger ${devOpen || moreMenuOpen ? 'active' : ''}`.trim()}
              aria-label="更多功能、开发者模式与 Demo Lab"
              aria-expanded={moreMenuOpen}
              onClick={() => setMoreMenuOpen((v) => !v)}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <circle cx="5" cy="12" r="1.5" />
                <circle cx="12" cy="12" r="1.5" />
                <circle cx="19" cy="12" r="1.5" />
              </svg>
            </button>
            <div className={`more-dropdown ${moreMenuOpen ? 'open' : ''}`.trim()} role="menu">
              <div className="menu-section-lbl">工程与透明性</div>
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setMoreMenuOpen(false)
                  setDevTabRequest('trace')
                  setDevOpen((v) => !v)
                }}
              >
                <span>{devOpen ? '关闭开发者模式' : '开发者模式'}</span>
                <span className="menu-item-hint">&lt;/&gt;</span>
              </button>
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setMoreMenuOpen(false)
                  setDevTabRequest('demo')
                  setDevOpen(true)
                }}
              >
                <span>Demo Lab · 模拟情境</span>
                <span className="menu-item-hint">{simMode ? '运行中' : 'Lab'}</span>
              </button>
              <button
                type="button"
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setMoreMenuOpen(false)
                  setShowCrownControls((v) => !v)
                }}
              >
                <span>表冠模拟按钮</span>
                <span className="menu-item-hint">{showCrownControls ? '已开启' : '默认隐藏'}</span>
              </button>
              <div className="menu-hr" />
              <div className="menu-section-lbl">硬件连接状态</div>
              <div className="menu-status-row">
                <span className={`menu-status-dot ${connBadge.tone === 'off' ? 'off' : 'on'}`} />
                <span>{connBadge.shortLabel}</span>
                {displayedVersion ? (
                  <span className="menu-item-hint">
                    {isolated ? '未保存预览' : simMode ? '模拟区预览' : syncBadge.syncLabel}
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </header>

      <div className="mobile-tabs">
        <button
          type="button"
          className={`m-tab ${mobileView === 'chat' ? 'active' : ''}`}
          onClick={() => setMobileView('chat')}
        >
          对话助手
        </button>
        <button
          type="button"
          className={`m-tab ${mobileView === 'hud' ? 'active' : ''}`}
          onClick={() => setMobileView('hud')}
        >
          眼镜预览
        </button>
        <button
          type="button"
          className="m-tab"
          style={{ flex: '0 0 auto' }}
          onClick={() => setLibOpen(true)}
        >
          应用库 ({apps.length})
        </button>
        <button
          type="button"
          className="m-tab"
          style={{ flex: '0 0 auto' }}
          onClick={() => setPrefOpen(true)}
        >
          偏好
          {pendingMemoryReviews.length > 0
            ? ` (${pendingMemoryReviews.length})`
            : preferences.length > 0
              ? ` (${preferences.length})`
              : ''}
        </button>
      </div>

      <main
        className={`workspace ${workspaceExpanded ? 'has-workspace' : ''} ${
          workspaceExpanded && hudFocus ? 'focus-hud' : ''
        }`.trim()}
        data-view={mobileView}
      >
        <ChatPanel
          key={envEpochRef.current}
          proposalCheck={proposalCheck}
          history={history}
          apps={apps}
          latestTools={latestTools}
          activeApp={activeSummary}
          activeAppId={activeVersion?.app_id ?? null}
          workspaceOpen={workspaceExpanded}
          deviceOnline={deviceOnline}
          health={health}
          simulationMode={simMode}
          modelEnabled={modelEnabled}
          modelExhausted={health?.model_exhausted}
          serverReachable={health !== null && !serverError}
          sending={sending}
          progress={sending?progress:trial?.progress}
          dataLoading={activeDataLoadingMode === 'initial' || activeDataLoadingMode === 'manual'}
          pendingText={pendingText}
          sendingStartedMs={sending?sendingStartedMs:trial?.started??null}
          chatFailure={chatFailure}
          decidingProposalId={decidingProposalId}
          memoryReviewStates={memoryReviewStates}
          reviewBusy={prefBusy}
          inputText={inputText}
          composerInputRef={composerInputRef}
          onInputChange={handleInputChange}
          onSend={(inp) => void handleSendChat(inp)}
          onDismissFailure={() => setChatFailure(null)}
          onVerifyChatState={async () => {
            const epoch = envEpochRef.current
            try {
              const seen = receiptsBeforeSend.current
              const hist = await refreshAllAfterMutation(envEpochRef.current)
              if (!hist || !chatFailure || receiptsBeforeSend.current !== seen) return
              const receipt = newReceipt(hist, seen, chatFailure.request)
              if (!receipt) {
                showNotice('尚未找到本次请求的唯一回执，未自动重发')
                return
              }
              setChatFailure(null)
              if (receipt.version && ['created', 'modified', 'opened'].includes(receipt.kind)) {
                setIsolated(null)
                mountActiveVersion(receipt.version)
              }
              showNotice('已核对本次处理结果')
            } catch {
              if (envEpochRef.current === epoch) showNotice('刷新失败，请确认本地服务是否在线')
            }
          }}
          onSelectApp={(id) => {
            setHudOpen(true)
            setHudFocus(false)
            void openAppById(id)
          }}
          onOpenReferencedApp={(id) => {
            setHudOpen(true)
            setHudFocus(false)
            handleOpenReferencedApp(id)
          }}
          onFocusModifyApp={handleFocusModifyApp}
          onToolAction={(tool, action) => void handleToolAction(tool, action)}
          busyToolIds={busyToolIds}
          onDecideMemoryReview={(reviewId, accept) => void handleDecideMemoryReview(reviewId, accept)}
          onClearContext={() => {
            activeRuntimeRef.current = null
            setActiveVersion(null)
            setActiveFrame(null)
            setHudOpen(false)
            setHudFocus(false)
            saveActiveAppId(null, simModeRef.current)
          }}
          onPreviewProposal={(pid, rev) => {
            setHudOpen(true)
            setHudFocus(false)
            handlePreviewProposal(pid, rev)
          }}
          onDecideProposal={(id, accept) => void handleDecideProposal(id, accept)}
          onSyncVersion={(ver) => void handleSyncTarget({ app_id: ver.app_id, revision: ver.revision })}
          onSyncTarget={(target) => void handleSyncTarget(target)}
          onShowHudMobile={() => {
            setHudOpen(true)
            setMobileView('hud')
          }}
          proactiveSlot={
            shouldShowProactiveCard && activeSuggestion ? (
              <ProactiveSuggestionCard
                changeCheck={changeCheck}
                suggestion={activeSuggestion}
                webOnly={resolveDataSyncMode(activeSuggestion.preview?.candidate,health,simMode)==='web'}
                simulation={discovery?.simulation ?? simMode}
                busy={proactiveBusy || sending}
                previewing={isPreviewingActiveSuggestion}
                errorMessage={proactiveError}
                onFeedback={(input) => void handleProactiveFeedback(input)}
                onFocusPreview={
                  activeSuggestion.preview
                    ? () => {
                        setHudOpen(true)
                        setHudFocus(false)
                        mountProactivePreview(activeSuggestion)
                      }
                    : undefined
                }
                onDismissError={() => setProactiveError(null)}
              />
            ) : null
          }
        />

        <WebHud
          view={projectedView}
          snapshot={displayedVersion && displayedFrame ? { version: displayedVersion, state: displayedFrame.state } : null}
          dataLoadingMode={activeDataLoadingMode}
          dataKind={displayedDataKind}
          isSimulatedData={Boolean(
            simMode && health?.nba_replay?.simulated && displayedVersion?.config.data?.source === 'bdl-nba',
          )}
          apps={apps}
          activeAppId={activeVersion?.app_id ?? null}
          sync={displayedSync}
          deviceOnline={deviceOnline}
          simulationMode={simMode}
          syncBusy={syncBusy}
          modalOpen={libOpen || prefOpen || !workspaceExpanded}
          hudFocus={hudFocus}
          showCrownControls={showCrownControls}
          changeStatus={canApproveProposal ? 'preview' : viewingPendingBase ? 'pending' : undefined}
          isolatedBanner={isolatedBanner}
          conflictBanner={conflictBanner}
          storageBanner={storageBanner}
          localNotice={localNotice}
          onSelectApp={(id) => void openAppById(id)}
          onDispatchInput={handleDispatchInput}
          onToggleFocus={() => setHudFocus((v) => !v)}
          onCollapse={() => {
            setHudOpen(false)
            setHudFocus(false)
            setMobileView('chat')
          }}
          onSync={() => {
            if (activeVersion && !isolated) {
              void handleSyncTarget({ app_id: activeVersion.app_id, revision: activeVersion.revision })
            }
          }}
        />

        <DevDrawer
          open={devOpen}
          requestedTab={devTabRequest}
          onClose={() => setDevOpen(false)}
          activeVersion={activeVersion}
          displayedVersion={displayedVersion}
          displayedFrame={displayedFrame}
          activeSync={activeSummary?.sync}
          isIsolatedPreview={Boolean(isolated)}
          pendingDiff={review?.diff ?? previewReview?.diff}
          versions={versions}
          traces={traces}
          records={records}
          simulationBackendReady={phase4bReady}
          simulationMode={simMode}
          simulationBusy={simBusy || proactiveBusy}
          scenarioLoadingId={scenarioLoadingId}
          activeScenarioId={activeScenarioId}
          simHasData={simMode && (apps.length > 0 || history.length > 0 || preferences.length > 0 || (discovery?.evidence_count ?? 0) > 0)}
          discovery={discovery}
          activeSuggestion={activeSuggestion}
          lastCheckStatus={lastCheckStatus}
          idleBlocker={idleBlocker}
          preferences={preferences}
          simNotice={simNotice}
          sportsReplay={{ active: isSportsReplayActive, state: health?.nba_replay }}
          onLoadSportsReplay={() => void handleLoadSportsReplay()}
          onToggleSportsReplayPlay={() => void handleToggleSportsReplayPlay()}
          onResetSportsReplay={() => void handleResetSportsReplay()}
          onSwitchMode={handleSwitchEnvironment}
          onLoadScenario={(sc) => void handleLoadScenario(sc)}
          onFillPrompt={handleFillPrompt}
          onSimulate={(input) => void handleSimulate(input)}
          onAddPreference={(change) => void handleSubmitPreferenceChange(change)}
          onCheckNow={handleManualCheck}
          onRetryCheck={handleRetryCheck}
          onRefreshSimulation={() => void refreshAllAfterMutation(envEpochRef.current)}
          onRefreshTraces={() => void refreshTraces(envEpochRef.current)}
          onPreviewHistoryVersion={(v) => {
            setHudOpen(true)
            setHudFocus(false)
            handlePreviewHistoryVersion(v)
          }}
          onPreviewMigration={(v) => {
            setHudOpen(true)
            setHudFocus(false)
            handlePreviewMigration(v)
          }}
          onExitIsolated={() => setIsolated(null)}
          onResetLocalProgress={() => void handleResetLocalProgress()}
        />
      </main>

      <LibraryModal
        open={libOpen}
        apps={apps}
        activeAppId={activeVersion?.app_id ?? null}
        activeVersion={activeVersion}
        deviceOnline={deviceOnline}
        health={health}
        simulationMode={simMode}
        syncBusy={syncBusy}
        onClose={() => setLibOpen(false)}
        onSelectApp={(id) => {
          setHudOpen(true)
          setHudFocus(false)
          void openAppById(id)
          setMobileView('hud')
        }}
        onSyncApp={(app) => void handleSyncTarget({ app_id: app.app_id, revision: app.revision })}
      />

      <PreferenceModal
        open={prefOpen}
        backendReady={phase4bReady}
        simulationActive={simMode}
        busy={prefBusy}
        errorMessage={prefError}
        preferences={preferences}
        pendingReviews={pendingMemoryReviews}
        onClose={() => setPrefOpen(false)}
        onSubmitChange={(change) => void handleSubmitPreferenceChange(change)}
        onDecideReview={(reviewId, accept) => void handleDecideMemoryReview(reviewId, accept)}
        onDismissError={() => setPrefError(null)}
      />
    </div>
  )
}
