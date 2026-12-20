import type { AppSummary, AppVersion, Health } from '@lensforge/core'
import { isServerData } from '@lensforge/core/runtime'
import { deviceConnectionInfo, resolveDataSyncMode, syncBadgeInfo } from '../format'
import { loadLocalSnapshot } from '../storage'

type LibraryModalProps = {
  open: boolean
  apps: AppSummary[]
  activeAppId: string | null
  activeVersion?: AppVersion | null
  deviceOnline: boolean
  health?: Health | null
  simulationMode?: boolean
  syncBusy?: boolean
  onClose: () => void
  onSelectApp: (appId: string) => void
  onSyncApp: (app: AppSummary) => void
}

function renderComponentGlyph(type: string | undefined) {
  if (type === 'Timer') {
    return (
      <svg width="26" height="22" viewBox="0 0 26 22" fill="none">
        <circle cx="13" cy="11" r="7.5" stroke="rgba(68,255,102,0.3)" strokeWidth="2" />
        <path d="M13 3.5 A7.5 7.5 0 1 1 6.5 14.8" stroke="#44FF66" strokeWidth="2" strokeLinecap="round" />
        <path d="M13 7.5 V11 L15.5 12.5" stroke="#44FF66" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    )
  }
  if (type === 'Data') {
    return (
      <svg width="34" height="22" viewBox="0 0 34 22" fill="none">
        <path d="M3 15 L9 10 L14 13 L21 6 L26 9 L31 4" stroke="#44FF66" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="31" cy="4" r="2" fill="#44FF66" />
        <rect x="3" y="18.5" width="18" height="2" rx="1" fill="rgba(68,255,102,0.35)" />
      </svg>
    )
  }
  if (type === 'Text') {
    return (
      <div className="mini-skel-lines" style={{ width: '100%' }}>
        <i style={{ width: '88%' }} />
        <i className="dim" style={{ width: '72%' }} />
        <i className="dim" style={{ width: '54%' }} />
      </div>
    )
  }
  return (
    <div className="mini-skel-counter">
      <span className="mini-skel-num" />
      <span className="mini-skel-bar" style={{ width: 42 }} />
    </div>
  )
}

function renderLibraryMiniPreview(layout: AppSummary['layout'], version?: AppVersion | null) {
  const comps = version ? Object.values(version.config.components) : []
  const bySlot = new Map(comps.map((c) => [c.slot, c]))

  if (layout === 'dual_metric') {
    const leftType = bySlot.get('left')?.type ?? 'Metric'
    const rightType = bySlot.get('right')?.type ?? 'Timer'
    return (
      <div className="mini-skel-dual">
        <div className="mini-skel-cell">{renderComponentGlyph(leftType)}</div>
        <span className="mini-skel-sep" />
        <div className="mini-skel-cell">{renderComponentGlyph(rightType)}</div>
      </div>
    )
  }

  if (layout === 'metric_list') {
    return (
      <div className="mini-skel-list">
        <div className="mini-skel-cell" style={{ width: 44 }}>{renderComponentGlyph(bySlot.get('left')?.type ?? 'Metric')}</div>
        <span className="mini-skel-sep" />
        <div className="mini-skel-checklist">
          <div className="mini-check-row"><span className="mini-check-box on" /><i /></div>
          <div className="mini-check-row"><span className="mini-check-box" /><i className="dim" /></div>
          <div className="mini-check-row"><span className="mini-check-box" /><i className="dim" /></div>
        </div>
      </div>
    )
  }

  if (layout === 'single_focus') {
    const contentType = bySlot.get('content')?.type ?? 'Text'
    return (
      <div className="mini-skel-single">
        {renderComponentGlyph(contentType)}
        {contentType === 'Text' ? <span className="mini-skel-bar" /> : null}
      </div>
    )
  }

  // step_card
  return (
    <div className="mini-skel-step">
      <div className="mini-skel-step-top">
        <div className="mini-skel-step-lines">
          <span className="mini-skel-title" />
          <span className="mini-skel-sub" />
        </div>
        <span className="mini-skel-sep" style={{ height: 18 }} />
        {renderComponentGlyph('Timer')}
      </div>
      <span className="mini-skel-bar" />
    </div>
  )
}

export function LibraryModal({
  open,
  apps,
  activeAppId,
  activeVersion = null,
  deviceOnline,
  health = null,
  simulationMode = false,
  syncBusy = false,
  onClose,
  onSelectApp,
  onSyncApp,
}: LibraryModalProps) {
  if (!open) return null

  return (
    <div
      className="modal-mask"
      role="dialog"
      aria-modal="true"
      aria-label="我的眼镜应用"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="modal">
        <div className="card-head">
          <div>
            <h3>我的应用</h3>
            <div className="card-meta" style={{ marginTop: 3 }}>
              {simulationMode ? '模拟区 · 仅网页预览' : deviceOnline ? deviceConnectionInfo(deviceOnline).label : '未连接眼镜 · 当前仅网页预览'}
            </div>
          </div>
          <button type="button" className="btn-ghost" onClick={onClose} aria-label="关闭">
            关闭
          </button>
        </div>

        {apps.length === 0 ? (
          <div className="card-meta">还没有保存的应用，在左侧对话告诉我你想做什么即可创建。</div>
        ) : (
          <div className="lib-grid">
            {apps.map((item) => {
              const localVer = loadLocalSnapshot(item.app_id, simulationMode)?.version
              const itemVersion = [activeVersion,localVer].find(v => v?.app_id === item.app_id && v.revision === item.revision)
              const kind = resolveDataSyncMode(itemVersion, health, simulationMode, item)
              const needsRelayAuth = Boolean(itemVersion?.config.data && isServerData(itemVersion.config.data))
              const badge = syncBadgeInfo(item.sync, deviceOnline, false, {
                dataKind: kind,
                needsRelayAuth,
                simulationMode,
              })
              const isCurrent = activeAppId === item.app_id
              return (
                <div key={item.app_id} className={`lib-card ${isCurrent ? 'is-current' : ''}`.trim()}>
                  <div className="mini-hud" aria-hidden="true">
                    {renderLibraryMiniPreview(item.layout, itemVersion)}
                  </div>
                  <div className="card-head">
                    <div className="card-title">{item.name}</div>
                    {isCurrent ? <span className="soft-tag">运行中</span> : null}
                  </div>
                  <div className="card-meta">{badge.syncLabel}</div>
                  <div className="card-actions">
                    <button
                      type="button"
                      className={isCurrent ? 'btn-ghost' : 'btn-primary'}
                      onClick={() => {
                        onSelectApp(item.app_id)
                        onClose()
                      }}
                    >
                      {isCurrent ? '查看镜片' : '打开预览'}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={simulationMode || !badge.canSync || syncBusy}
                      onClick={() => onSyncApp(item)}
                    >
                      {simulationMode ? '模拟区不可同步' : syncBusy ? '同步中…' : badge.buttonText}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
