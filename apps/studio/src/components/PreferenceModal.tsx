import { useState } from 'react'
import type { MemoryReview, Preference, PreferenceChange } from '@lensforge/core'
import { formatTimeOfDay } from '../format'
import { formatPreferenceScope, preferenceSourceLabel } from '../phase4b'

type PreferenceModalProps = {
  open: boolean
  backendReady: boolean
  simulationActive: boolean
  busy?: boolean
  errorMessage?: string | null
  preferences: Preference[]
  pendingReviews: MemoryReview[]
  onClose: () => void
  onSubmitChange: (change: PreferenceChange) => void
  onDecideReview: (reviewId: string, accept: boolean) => void
  onDismissError?: () => void
}

export function PreferenceModal({
  open,
  backendReady,
  simulationActive,
  busy = false,
  errorMessage = null,
  preferences,
  pendingReviews,
  onClose,
  onSubmitChange,
  onDecideReview,
  onDismissError,
}: PreferenceModalProps) {
  const [addOpen, setAddOpen] = useState(false)
  const [newScope, setNewScope] = useState('*')
  const [newKey, setNewKey] = useState('')
  const [newValue, setNewValue] = useState('')

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editScope, setEditScope] = useState('*')
  const [editKey, setEditKey] = useState('')
  const [editValue, setEditValue] = useState('')

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  if (!open) return null

  const startEdit = (item: Preference) => {
    setConfirmDeleteId(null)
    setEditingId(item.id)
    setEditScope(item.scope)
    setEditKey(item.key)
    setEditValue(item.value)
  }

  const commitAdd = () => {
    const scope = newScope.trim() || '*'
    const key = newKey.trim()
    const value = newValue.trim()
    if (!key || !value || busy) return
    onSubmitChange({ action: 'set', data: { scope, key, value }, confirm: true })
    setNewScope('*')
    setNewKey('')
    setNewValue('')
    setAddOpen(false)
  }

  const commitEdit = (item: Preference) => {
    const scope = editScope.trim() || '*'
    const key = editKey.trim()
    const value = editValue.trim()
    if (!key || !value || busy) return
    onSubmitChange({
      action: 'set',
      data: { scope, key, value },
      id: item.id,
      revision: item.revision,
      confirm: true,
    })
    setEditingId(null)
  }

  return (
    <div
      className="modal-mask"
      role="dialog"
      aria-modal="true"
      aria-label="偏好与记忆"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="modal pref-modal">
        <div className="card-head">
          <div className="card-title">
            <h3>偏好与记忆</h3>
            {simulationActive ? <span className="soft-tag warn">模拟环境隔离空间</span> : null}
          </div>
          <div className="card-actions">
            {backendReady ? (
              <button
                type="button"
                className="btn-primary"
                style={{ padding: '5px 11px', fontSize: 12 }}
                disabled={busy}
                onClick={() => setAddOpen((v) => !v)}
              >
                {addOpen ? '收起新增' : '新增偏好'}
              </button>
            ) : null}
            <button type="button" className="btn-ghost" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>

        <div className="pref-rule-note">
          仅记住你确认过的长期偏好，不会修改已有应用；临时要求仅当次有效。
        </div>

        {errorMessage ? (
          <div className="proactive-state-box error">
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
              <span>{errorMessage}</span>
              {onDismissError ? (
                <button type="button" className="evidence-toggle" onClick={onDismissError}>
                  收起
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {!backendReady ? (
          <div className="pref-await-box">
            <strong>当前后端尚未启用 Phase 4B 偏好接口</strong>
            <p>
              未检测到 `/preferences` 接口响应；待服务端更新后即可直接同步真实待确认候选与已保存偏好。
            </p>
          </div>
        ) : null}

        {addOpen && backendReady ? (
          <section className="pref-row is-pending" aria-label="新增个人偏好">
            <div className="pref-row-meta">
              <span className="soft-tag warn">待确认新增</span>
              <span>确认后保存到当前{simulationActive ? '模拟环境' : '正式环境'}</span>
            </div>
            <div className="pref-form-grid">
              <input
                className="pref-edit-input"
                value={newScope}
                disabled={busy}
                placeholder="适用范围（* 表示全局，或填场景如：健身/讲解）"
                onChange={(e) => setNewScope(e.target.value)}
              />
              <input
                className="pref-edit-input"
                value={newKey}
                disabled={busy}
                placeholder="偏好项（例如：排版、组间休息）"
                onChange={(e) => setNewKey(e.target.value)}
              />
              <input
                className="pref-edit-input"
                value={newValue}
                disabled={busy}
                placeholder="具体内容（例如：每页少字、默认 60 秒）"
                onChange={(e) => setNewValue(e.target.value)}
              />
            </div>
            <div className="card-actions">
              <button
                type="button"
                className="btn-primary"
                style={{ padding: '5px 10px', fontSize: 12 }}
                disabled={busy || !newKey.trim() || !newValue.trim()}
                onClick={commitAdd}
              >
                确认记住
              </button>
              <button
                type="button"
                className="btn-ghost"
                style={{ padding: '5px 10px', fontSize: 12 }}
                disabled={busy}
                onClick={() => setAddOpen(false)}
              >
                取消
              </button>
            </div>
          </section>
        ) : null}

        {pendingReviews.length > 0 ? (
          <section className="pref-section" aria-label="待确认偏好">
            <div className="pref-section-head">
              <strong>待确认偏好（{pendingReviews.length}）</strong>
              <span className="soft-tag warn">尚未记住</span>
            </div>
            <div className="pref-list">
              {pendingReviews.map((review) => (
                <div key={review.id} className="pref-row is-pending">
                  <div className="pref-row-meta">
                    {review.change.action === 'set' ? (
                      <span className="pref-scope-pill">
                        {formatPreferenceScope(review.change.data.scope)}
                      </span>
                    ) : null}
                    <span>对话识别候选 · 尚未写入</span>
                  </div>
                  <div className="pref-row-content">
                    {review.change.action === 'set' ? (
                      <>
                        <strong>{review.change.data.key}：</strong>
                        <span>{review.change.data.value}</span>
                      </>
                    ) : (
                      <span>请求删除偏好（ID: {review.change.id.slice(0, 8)}）</span>
                    )}
                  </div>
                  <div className="card-actions">
                    <button
                      type="button"
                      className="btn-primary"
                      style={{ padding: '5px 10px', fontSize: 12 }}
                      disabled={busy}
                      onClick={() => onDecideReview(review.id, true)}
                    >
                      {review.change.action === 'delete' ? '确认删除' : '确认记住'}
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ padding: '5px 10px', fontSize: 12 }}
                      disabled={busy}
                      onClick={() => onDecideReview(review.id, false)}
                    >
                      忽略
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        <section className="pref-section" aria-label="已记住的偏好">
          <div className="pref-section-head">
            <strong>已记住的偏好（{preferences.length}）</strong>
          </div>

          {preferences.length === 0 ? (
            <div className="card-meta">
              {backendReady
                ? '目前还没有已确认保存的偏好。你可以点击上方「新增偏好」，或在对话出现偏好确认卡片时点击「确认记住」。'
                : '暂无已确认偏好。'}
            </div>
          ) : (
            <div className="pref-list">
              {preferences.map((item) => {
                const isEditing = editingId === item.id
                const isDeleting = confirmDeleteId === item.id
                return (
                  <div key={item.id} className="pref-row" data-pref-id={item.id} data-pref-rev={item.revision}>
                    <div className="pref-row-meta">
                      <span className="pref-scope-pill">{formatPreferenceScope(item.scope)}</span>
                      <span className="soft-tag">已确认记住</span>
                      <span>{preferenceSourceLabel(item.source)}</span>
                      <span>更新于 {formatTimeOfDay(item.updated_ms).slice(0, 5)}</span>
                    </div>

                    {isEditing ? (
                      <div className="pref-edit-wrap">
                        <div className="pref-form-grid">
                          <input
                            className="pref-edit-input"
                            value={editScope}
                            disabled={busy}
                            placeholder="适用范围（* 为全局）"
                            onChange={(e) => setEditScope(e.target.value)}
                          />
                          <input
                            className="pref-edit-input"
                            value={editKey}
                            disabled={busy}
                            placeholder="偏好项"
                            onChange={(e) => setEditKey(e.target.value)}
                          />
                          <input
                            className="pref-edit-input"
                            value={editValue}
                            disabled={busy}
                            placeholder="具体内容"
                            onChange={(e) => setEditValue(e.target.value)}
                          />
                        </div>
                        <div className="card-actions">
                          <button
                            type="button"
                            className="btn-primary"
                            style={{ padding: '5px 10px', fontSize: 12 }}
                            disabled={busy || !editKey.trim() || !editValue.trim()}
                            onClick={() => commitEdit(item)}
                          >
                            确认保存修改
                          </button>
                          <button
                            type="button"
                            className="btn-ghost"
                            style={{ padding: '5px 10px', fontSize: 12 }}
                            disabled={busy}
                            onClick={() => setEditingId(null)}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="pref-row-content">
                          <strong>{item.key}：</strong>
                          <span>{item.value}</span>
                        </div>
                        {isDeleting ? (
                          <div className="pref-delete-confirm">
                            <span>确认删除「{item.key}」吗？删除后不会追溯修改已有应用。</span>
                            <div className="card-actions">
                              <button
                                type="button"
                                className="btn-danger"
                                disabled={busy}
                                onClick={() => {
                                  onSubmitChange({
                                    action: 'delete',
                                    id: item.id,
                                    revision: item.revision,
                                    confirm: true,
                                  })
                                  setConfirmDeleteId(null)
                                }}
                              >
                                确认删除
                              </button>
                              <button
                                type="button"
                                className="btn-ghost"
                                style={{ padding: '5px 10px', fontSize: 12 }}
                                disabled={busy}
                                onClick={() => setConfirmDeleteId(null)}
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="card-actions">
                            <button
                              type="button"
                              className="btn-ghost"
                              style={{ padding: '5px 10px', fontSize: 12 }}
                              disabled={busy}
                              onClick={() => startEdit(item)}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="btn-ghost"
                              style={{ padding: '5px 10px', fontSize: 12 }}
                              disabled={busy}
                              onClick={() => setConfirmDeleteId(item.id)}
                            >
                              删除
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
