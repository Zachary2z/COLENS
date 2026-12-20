import { useState } from 'react'
import type { Suggestion, SuggestionInput } from '@lensforge/core'
import { ChangeSummary, type Check } from './ChangeSummary'
import {
  formatPreferenceScope,
  suggestionActionLabel,
  suggestionSourceMeta,
} from '../phase4b'

type ProactiveSuggestionCardProps = {
  changeCheck: Check
  suggestion: Suggestion
  simulation: boolean
  webOnly?: boolean
  busy?: boolean
  previewing?: boolean
  errorMessage?: string | null
  onFeedback: (input: SuggestionInput) => void
  onFocusPreview?: () => void
  onDismissError?: () => void
}

export function ProactiveSuggestionCard({
  changeCheck,
  suggestion,
  simulation, webOnly,
  busy = false,
  previewing = false,
  errorMessage = null,
  onFeedback,
  onFocusPreview,
  onDismissError,
}: ProactiveSuggestionCardProps) {
  const [showEvidence, setShowEvidence] = useState(false)
  const [adjustOpen, setAdjustOpen] = useState(false)
  const [adjustText, setAdjustText] = useState('')

  const source = suggestionSourceMeta(suggestion.source, simulation)
  const actionLabel = suggestionActionLabel(suggestion.action)
  const isPreview = suggestion.status === 'preview' && Boolean(suggestion.preview)
  const modifying = isPreview && suggestion.action === 'modify'
  const canAdjust =
    suggestion.action === 'create' || suggestion.action === 'modify' || suggestion.action === 'open'

  const derivedTitle = suggestion.target
    ? suggestion.target.name
    : suggestion.preview
      ? suggestion.preview.candidate.config.name
      : suggestion.preference
        ? `记住偏好：${suggestion.preference.key}`
        : suggestion.brief
  const showSummary = derivedTitle !== suggestion.brief

  const sendSimple = (action: 'try' | 'accept' | 'defer' | 'reject') => {
    onFeedback({ id: suggestion.id, revision: suggestion.revision, action })
  }

  const submitAdjust = () => {
    const trimmed = adjustText.trim()
    if (!trimmed || busy) return
    onFeedback({
      id: suggestion.id,
      revision: suggestion.revision,
      action: 'adjust',
      text: trimmed,
    })
    setAdjustText('')
    setAdjustOpen(false)
  }

  return (
    <section
      className={`proactive-card ${source.tone === 'sim' ? 'is-simulated' : ''} ${
        errorMessage ? 'is-warn' : ''
      }`.trim()}
      aria-label="主动建议"
      data-suggestion-id={suggestion.id}
      data-suggestion-revision={suggestion.revision}
      data-suggestion-status={suggestion.status}
      data-suggestion-action={suggestion.action}
      data-suggestion-source={suggestion.source}
    >
      <div className="proactive-head">
        <div className="proactive-title-row">
          <span className="proactive-spark" aria-hidden="true" />
          <span className="proactive-eyebrow">{actionLabel}</span>
          {isPreview ? <span className="soft-tag warn">试用预览中{webOnly && !simulation ? ' · 仅网页可用' : ''}</span> : null}
        </div>
        <span className={`source-pill tone-${source.tone}`}>{source.label}</span>
      </div>

      <div className="proactive-main">
        <div className="proactive-title">{derivedTitle}</div>
        {showSummary && !modifying ? <p className="proactive-summary">{suggestion.brief}</p> : null}

        {suggestion.preference ? (
          <div className="proactive-pref-chip">
            <span className="pref-scope-pill">{formatPreferenceScope(suggestion.preference.scope)}</span>
            <strong>{suggestion.preference.key}</strong>
            <span>{suggestion.preference.value}</span>
          </div>
        ) : null}

        {suggestion.benefit ? (
          <div className="proactive-benefit">
            <span>{suggestion.benefit}</span>
          </div>
        ) : null}
      </div>

      {modifying && <ChangeSummary check={changeCheck} />}

      {errorMessage ? (
        <div className="proactive-state-box error">
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
            <span>{errorMessage}</span>
            {onDismissError ? (
              <button
                type="button"
                className="evidence-toggle"
                onClick={onDismissError}
              >
                收起
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="proactive-evidence-wrap">
        <button
          type="button"
          className="evidence-toggle"
          aria-expanded={showEvidence}
          onClick={() => setShowEvidence((v) => !v)}
        >
          {showEvidence ? '收起推荐依据' : '查看推荐依据'}
        </button>
        {showEvidence ? (
          <div className="proactive-evidence">
            <div className="proactive-evidence-line">• {suggestion.evidence}</div>
          </div>
        ) : null}
      </div>

      {adjustOpen ? (
        <div className="proactive-adjust-row">
          <input
            className="pref-edit-input"
            value={adjustText}
            disabled={busy}
            placeholder="说明你想怎么调整，例如：每页字数再少一点、默认休息改成 60 秒…"
            onChange={(e) => setAdjustText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                e.stopPropagation()
                submitAdjust()
              }
            }}
          />
          <button
            type="button"
            className="btn-primary"
            style={{ padding: '6px 11px', fontSize: 12 }}
            disabled={busy || !adjustText.trim()}
            onClick={submitAdjust}
          >
            {busy ? '生成中…' : '按此重新生成'}
          </button>
          <button
            type="button"
            className="btn-ghost"
            style={{ padding: '6px 10px', fontSize: 12 }}
            disabled={busy}
            onClick={() => setAdjustOpen(false)}
          >
            取消
          </button>
        </div>
      ) : null}

      <div className="proactive-actions">
        {suggestion.action === 'open' ? (
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => sendSimple('accept')}
          >
            {busy ? '打开中…' : '打开已有应用'}
          </button>
        ) : suggestion.action === 'preference' ? (
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => sendSimple('accept')}
          >
            {busy ? '保存中…' : '确认记住'}
          </button>
        ) : isPreview ? (
          <>
            <button
              type="button"
              className="btn-primary"
              disabled={busy || (modifying && !changeCheck)}
              onClick={() => sendSimple('accept')}
            >
              {busy ? '保存中…' : '确认保存'}
            </button>
            {onFocusPreview ? (
              <button
                type="button"
                className="btn-ghost"
                disabled={busy}
                onClick={onFocusPreview}
              >
                {previewing ? '正在右侧试用' : '查看预览'}
              </button>
            ) : null}
          </>
        ) : (
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => sendSimple('try')}
          >
            {busy ? '准备预览…' : '试用预览'}
          </button>
        )}

        {canAdjust ? (
          <button
            type="button"
            className="btn-ghost"
            disabled={busy}
            onClick={() => setAdjustOpen((v) => !v)}
          >
            调整
          </button>
        ) : null}
        <div className="proactive-dismiss-group">
          <button
            type="button"
            className="btn-text-quiet"
            disabled={busy}
            onClick={() => sendSimple('defer')}
          >
            暂缓
          </button>
          <button
            type="button"
            className="btn-text-quiet"
            disabled={busy}
            onClick={() => sendSimple('reject')}
          >
            拒绝
          </button>
        </div>
      </div>
    </section>
  )
}
