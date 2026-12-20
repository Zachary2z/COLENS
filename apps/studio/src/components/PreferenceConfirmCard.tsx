import type { MemoryReview } from '@lensforge/core'
import { formatPreferenceScope } from '../phase4b'

export type MemoryReviewResolution = 'accepted' | 'rejected' | 'expired'

type PreferenceConfirmCardProps = {
  review: MemoryReview
  resolution?: MemoryReviewResolution
  busy?: boolean
  onDecide: (reviewId: string, accept: boolean) => void
}

export function PreferenceConfirmCard({
  review,
  resolution,
  busy = false,
  onDecide,
}: PreferenceConfirmCardProps) {
  const isExpired = !resolution && Date.now() > review.expires_ms
  const effectiveRes: MemoryReviewResolution | undefined = resolution ?? (isExpired ? 'expired' : undefined)
  const isDelete = review.change.action === 'delete'

  return (
    <div
      className={`pref-confirm-card ${effectiveRes ? 'status-temporary' : 'status-pending'}`}
      data-review-id={review.id}
      data-review-state={effectiveRes ?? 'pending'}
    >
      <div className="pref-confirm-head">
        <div className="pref-confirm-title">
          {effectiveRes === 'accepted' ? (
            <span className="soft-tag">{isDelete ? '已确认删除' : '已确认记住'}</span>
          ) : effectiveRes === 'rejected' ? (
            <span className="soft-tag neutral">已忽略（未保存）</span>
          ) : effectiveRes === 'expired' ? (
            <span className="soft-tag neutral">确认已过期</span>
          ) : (
            <span className="soft-tag warn">
              {isDelete ? '待你确认删除偏好' : '待你确认偏好（尚未记住）'}
            </span>
          )}
          {review.change.action === 'set' ? (
            <span className="pref-scope-pill">{formatPreferenceScope(review.change.data.scope)}</span>
          ) : null}
        </div>
        <span className="temp-tool-scope">对话中识别的长期偏好候选</span>
      </div>

      <div className="pref-confirm-body">
        {review.change.action === 'set' ? (
          <>
            <strong>{review.change.data.key}：</strong>
            <span>{review.change.data.value}</span>
          </>
        ) : (
          <span>确认删除已保存偏好（ID: {review.change.id.slice(0, 8)}，第 {review.change.revision} 版）</span>
        )}
      </div>

      <div className="pref-confirm-foot">
        <span className="temp-tool-hint">
          {effectiveRes === 'accepted'
            ? '已更新到「偏好与记忆」，不会追溯改动已有应用'
            : effectiveRes
              ? '未修改已保存的个人偏好'
              : '未经你确认不会长期记住；确认后仅用于后续建议与新建参考'}
        </span>

        {!effectiveRes ? (
          <div className="card-actions">
            <button
              type="button"
              className={isDelete ? 'btn-danger' : 'btn-primary'}
              style={{ padding: '5px 10px', fontSize: 12 }}
              disabled={busy}
              onClick={() => onDecide(review.id, true)}
            >
              {isDelete ? '确认删除' : '确认记住'}
            </button>
            <button
              type="button"
              className="btn-ghost"
              style={{ padding: '5px 10px', fontSize: 12 }}
              disabled={busy}
              onClick={() => onDecide(review.id, false)}
            >
              {isDelete ? '取消' : '暂不记住'}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
