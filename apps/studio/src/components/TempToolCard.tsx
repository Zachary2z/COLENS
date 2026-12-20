import { useEffect, useState } from 'react'
import type { TempToolAction, TempToolView } from '@lensforge/core'
import { formatClock, formatTimeOfDay } from '../format'

type TempToolCardProps = {
  tool: TempToolView
  /** Only the latest card for a given tool.id ticks live and exposes interactive actions. */
  isLatest: boolean
  busy?: boolean
  onAction?: (tool: TempToolView, action: TempToolAction) => void
}

type TimerTool = Extract<TempToolView, { kind: 'timer' }>

function computeTimerDisplay(
  tool: TimerTool,
  isLatest: boolean,
  nowMs: number,
): {
  seconds: number
  ratio: number
  statusLabel: string
  tone: '' | 'warn' | 'neutral'
} {
  const totalMs = Math.max(1000, tool.duration_sec * 1000)
  if (!isLatest) {
    // Historical snapshot: never tick down live. Show frozen snapshot values cleanly.
    if (tool.status === 'Paused') {
      const rem = Math.max(0, tool.remaining_ms)
      return {
        seconds: Math.ceil(rem / 1000),
        ratio: Math.max(0, Math.min(100, Math.round((rem / totalMs) * 100))),
        statusLabel: '当时已暂停',
        tone: 'neutral',
      }
    }
    if (tool.status === 'Finished') {
      return { seconds: 0, ratio: 0, statusLabel: '当时已结束', tone: 'neutral' }
    }
    if (tool.status === 'Running') {
      // Historical Running snapshot: compute snapshot remaining at updated_ms (frozen, non-ticking).
      const frozenRem = Math.max(0, Math.min(totalMs, tool.deadline_ms - tool.updated_ms))
      return {
        seconds: Math.ceil(frozenRem / 1000),
        ratio: Math.max(0, Math.min(100, Math.round((frozenRem / totalMs) * 100))),
        statusLabel: '当时计时中',
        tone: 'neutral',
      }
    }
    return { seconds: 0, ratio: 0, statusLabel: '当时已取消', tone: 'neutral' }
  }

  if (tool.status === 'Idle') {
    return { seconds: 0, ratio: 0, statusLabel: '已取消', tone: 'neutral' }
  }
  if (tool.status === 'Finished') {
    return { seconds: 0, ratio: 0, statusLabel: '已结束', tone: 'warn' }
  }
  if (tool.status === 'Paused') {
    const rem = Math.max(0, tool.remaining_ms)
    return {
      seconds: Math.ceil(rem / 1000),
      ratio: Math.max(0, Math.min(100, Math.round((rem / totalMs) * 100))),
      statusLabel: '已暂停',
      tone: 'neutral',
    }
  }
  if (tool.status === 'Running') {
    // Running: deadline_ms - now, ceiling to seconds; reaching 0 shows 已结束 without emitting fake events.
    const rem = Math.max(0, tool.deadline_ms - nowMs)
    const done = rem === 0
    return {
      seconds: Math.ceil(rem / 1000),
      ratio: Math.max(0, Math.min(100, Math.round((rem / totalMs) * 100))),
      statusLabel: done ? '已结束' : '计时中',
      tone: done ? 'warn' : '',
    }
  }
  return { seconds: 0, ratio: 0, statusLabel: '已结束', tone: 'neutral' }
}

export function TempToolCard({ tool, isLatest, busy = false, onAction }: TempToolCardProps) {
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Display-only tick strictly for the LATEST card of a Running timer.
  const deadlineMs = tool.kind === 'timer' && tool.status === 'Running' ? tool.deadline_ms : 0
  const shouldTick = isLatest && tool.kind === 'timer' && tool.status === 'Running'
  useEffect(() => {
    if (!shouldTick) return
    setNowMs(Date.now())
    const id = window.setInterval(() => setNowMs(Date.now()), 250)
    return () => window.clearInterval(id)
  }, [shouldTick, deadlineMs])

  const kindLabel =
    tool.kind === 'timer' ? '临时倒计时' : tool.kind === 'counter' ? '临时计数' : '临时记事'
  const timerExpiredLocally =
    isLatest && tool.kind === 'timer' && tool.status === 'Running' && nowMs >= tool.deadline_ms
  const visibleActions = isLatest && !timerExpiredLocally ? tool.actions : []

  return (
    <div
      className={`temp-tool-card ${isLatest ? '' : 'is-history'}`.trim()}
      data-tool-kind={tool.kind}
      data-tool-id={tool.id}
      data-tool-revision={tool.revision}
      data-tool-latest={isLatest ? 'true' : 'false'}
    >
      <div className="temp-tool-head">
        <div className="temp-tool-title">
          <span>{tool.kind === 'note' ? tool.title : tool.label}</span>
          {!isLatest ? <span className="temp-tool-badge">历史状态</span> : null}
        </div>
        <span className="temp-tool-scope">
          {kindLabel}
        </span>
      </div>

      {tool.kind === 'timer' ? (
        (() => {
          const disp = computeTimerDisplay(tool, isLatest, nowMs)
          return (
            <div className="temp-tool-body">
              <div className="temp-metric-row">
                <span className={`temp-big-num ${disp.tone === 'warn' ? 'done' : ''}`}>
                  {formatClock(disp.seconds)}
                </span>
                <span className={`soft-tag ${disp.tone}`}>{disp.statusLabel}</span>
              </div>
              <div className="temp-progress">
                <i style={{ width: `${disp.ratio}%` }} />
              </div>
            </div>
          )
        })()
      ) : tool.kind === 'counter' ? (
        <div className="temp-tool-body">
          <div className="temp-metric-row">
            <span className="temp-big-num">
              {tool.value}
              {tool.unit ? <small className="temp-unit"> {tool.unit}</small> : null}
            </span>
            <span className="temp-tool-scope">
              更新于 {formatTimeOfDay(tool.updated_ms).slice(0, 5)}
            </span>
          </div>
        </div>
      ) : (
        <div className="temp-tool-body">
          {tool.items.length === 0 ? (
            <div className="card-meta">暂无记事条目</div>
          ) : (
            <ul className="temp-note-list">
              {tool.items.map((item) => (
                <li key={item.id}>
                  <span className="temp-note-bullet">•</span>
                  <span className="temp-note-text">{item.text}</span>
                  <span className="temp-note-time">{formatTimeOfDay(item.created_ms).slice(0, 5)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {isLatest && visibleActions.length > 0 && onAction ? (
        <div className="temp-tool-foot">
          <span className="temp-tool-hint">仅在对话内使用</span>
          <div className="card-actions">
            {visibleActions.map((act) => (
              <button
                key={act.id}
                type="button"
                className={act.primary ? 'btn-primary' : 'btn-ghost'}
                style={{ padding: '5px 10px', fontSize: 12 }}
                disabled={busy}
                onClick={() => onAction(tool, act)}
              >
                {act.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
