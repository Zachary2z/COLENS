import { useEffect, useState } from 'react'
import { describeChange, type Change, type Summary } from '../changes'
import type { StudioApiClient } from '../api'

export type Check = Summary | null | undefined
export function useCheckedChange(
  client: StudioApiClient,
  change: Change | undefined,
  revision?: number,
): Check {
  const [result, setResult] = useState<{ key: Change; client: StudioApiClient; summary: Summary | null }>()
  useEffect(() => {
    if (!change || (revision !== undefined && revision !== change.base.revision)) return
    let live = true
    const finish = (summary: Summary | null) => {
      if (live) setResult({ key: change, client, summary })
    }
    client
      .readApp(change.base.app_id)
      .then((v) => finish(describeChange(v, change)))
      .catch(() => finish(null))
    return () => {
      live = false
    }
  }, [change, client, revision])
  if (!change || (revision !== undefined && revision !== change.base.revision)) return null
  return result?.key === change && result.client === client ? result.summary : undefined
}

export function ChangeSummary({ check }: { check: Check }) {
  return (
    <div className="change-summary" role="status">
      <div className="card-meta">
        {check
          ? '系统核对 · 本次修改'
          : check === null
            ? '无法核实当前版本与修改内容。请刷新并核对应用库后再操作。'
            : '正在核对当前版本…'}
      </div>
      {check && (
        <ul className="change-list">
          {check.lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
          {check.retained.length > 0 && <li className="change-kept">{check.retained.join('，')}。</li>}
        </ul>
      )}
    </div>
  )
}
