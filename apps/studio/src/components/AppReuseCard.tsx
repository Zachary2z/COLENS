import type { AppSummary, AppVersion, Health } from '@lensforge/core'
import { resolveDataSyncMode, syncBadgeInfo } from '../format'
import { describeAppPurpose, describeLocalProgress, isReadOnlyDataApp } from '../phase4a'
import { loadLocalSnapshot } from '../storage'

type AppReuseCardProps = {
  appId: string
  summary?: AppSummary
  version?: AppVersion
  nameOverride?: string
  purposeOverride?: string
  reason?: string
  badgeText?: string
  isActiveOnHud: boolean
  deviceOnline: boolean
  health?: Health | null
  simulationMode?: boolean
  busy?: boolean
  onOpen: (appId: string) => void
  onSync?: (target: { app_id: string; revision: number }) => void
  onFocusModify?: (appId: string) => void
}

export function AppReuseCard({
  appId,
  summary,
  version,
  nameOverride,
  purposeOverride,
  reason,
  badgeText,
  isActiveOnHud,
  deviceOnline,
  health = null,
  simulationMode = false,
  busy = false,
  onOpen,
  onSync,
  onFocusModify,
}: AppReuseCardProps) {
  const effectiveVersion = version ?? loadLocalSnapshot(appId, simulationMode)?.version
  const displayName = effectiveVersion?.config.name ?? summary?.name ?? nameOverride ?? appId
  const revision = version?.revision ?? summary?.revision
  const isHistoricalOpen = Boolean(version && summary && version.revision < summary.revision)
  const isReadOnlyData = isReadOnlyDataApp(effectiveVersion)
  const purpose = purposeOverride ?? describeAppPurpose(summary?.layout, effectiveVersion)
  const localProgress = describeLocalProgress(appId, simulationMode, effectiveVersion)

  return (
    <div className={`app-card reuse-card ${isActiveOnHud && !isHistoricalOpen ? 'is-active' : ''} ${isHistoricalOpen ? 'is-history' : ''}`.trim()}>
      <div className="card-head">
        <div className="card-title">
          <span className="reuse-hud-dot" aria-hidden="true" />
          <span>{displayName}</span>
          {isHistoricalOpen ? (
            <span className="soft-tag neutral">历史 v{version!.revision}（当前 v{summary!.revision}）</span>
          ) : badgeText ? (
            <span className="soft-tag">{badgeText}</span>
          ) : null}
        </div>
        {isActiveOnHud && !isHistoricalOpen ? <span className="soft-tag">运行中</span> : null}
      </div>

      <div className="card-meta">
        {purpose}
        {!simulationMode && resolveDataSyncMode(isHistoricalOpen ? version : effectiveVersion?.revision === summary?.revision ? effectiveVersion : undefined,health,false,summary)==='web' && ' · 仅网页可用'}
        {reason ? ` · ${reason}` : ''}
      </div>

      {localProgress ? (
        <div className="reuse-status-row">
          <span className="reuse-status-item">{localProgress}</span>
        </div>
      ) : null}

      <div className="card-actions">
        <button
          type="button"
          className={isActiveOnHud ? 'btn-ghost' : 'btn-primary'}
          disabled={busy}
          onClick={() => onOpen(appId)}
        >
          {isActiveOnHud ? '查看镜片' : isReadOnlyData ? '打开查看' : '打开应用'}
        </button>
        {onFocusModify && !isActiveOnHud ? (
          <button
            type="button"
            className="btn-ghost"
            disabled={busy}
            onClick={() => onFocusModify(appId)}
          >
            继续调整
          </button>
        ) : null}
      </div>
    </div>
  )
}
