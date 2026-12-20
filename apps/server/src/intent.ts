import type { TempCommand, TempNoteItem, TempToolState } from '@lensforge/core'

export type ToolEntry = {
  ref: string
  state: TempToolState
  total: number
  started?: number
  items: { ref: string; position: number; item: TempNoteItem }[]
}

// Legacy note row coordinates only. Numerical tool arguments never go through this decoder.
function rowNumber(s: string) {
  if (/^\d+(?:\.\d+)?$/.test(s)) return Number(s)
  if (!/^[零一二两三四五六七八九十百千万]+$/.test(s)) return NaN
  const digits = '零一二三四五六七八九'
  let n = 0,
    d = 0
  for (const ch of s.replaceAll('两', '二')) {
    const digit = digits.indexOf(ch)
    if (digit >= 0) d = d * 10 + digit
    else if (ch === '万') {
      n = (n + d) * 10000
      d = 0
    } else {
      n += (d || 1) * ({ 十: 10, 百: 100, 千: 1000 }[ch] ?? NaN)
      d = 0
    }
  }
  return n + d
}

export function resolveTarget(
  entry: ToolEntry,
  all: ToolEntry[],
  order?: 'oldest' | 'newest',
  linked?: string,
  label?: string,
) {
  if (linked && entry.ref !== linked) return false
  const group = all.filter((e) => e.state.kind === entry.state.kind)
  if (label && (entry.state.kind === 'note' ? entry.state.title : entry.state.label) !== label) return false
  // The selected ref is already bound to a unique object in this turn.
  if (!order) return true
  if (entry.total !== group.length || group.some((x) => x.started === undefined)) return false
  const times = group.map((x) => x.started!)
  const t = order === 'newest' ? Math.max(...times) : Math.min(...times)
  return entry.started === t && times.filter((x) => x === t).length === 1
}

export type NoteSpan = { anchor?: string; before: string; after: string; whole?: boolean; selector?: string }
function replacement(
  raw: string,
  value: string,
  slot: ToolEntry['items'][number],
  entry: ToolEntry,
  position?: string | number,
  span?: NoteSpan,
) {
  const old = slot.item.text
  // The directory exposes both an opaque item reference and its one-based
  // position. A numeric coordinate must agree with the bound snapshot.
  if (typeof position === 'number') {
    if (position !== slot.position) return false
  } else if (position && rowNumber(position.replace(/^第/, '').replace(/[条项个]$/, '')) !== slot.position)
    return false
  if (!value.trim() || old === value) return false
  if (!span)
    return (
      (!!position || (raw.includes(old) && entry.items.filter((x) => x.item.text === old).length === 1)) &&
      raw.includes(value)
    )
  const { before, after, selector, whole, anchor } = span
  if (!raw.includes(after) || !before || !after) return false
  const parts = old.split(before)
  if (parts.length !== 2) return false
  const key = anchor ?? before
  if (!raw.includes(key) || !old.includes(key)) return false
  if (!position && entry.items.filter((x) => x.item.text.includes(key)).length !== 1) return false
  if (whole)
    return (
      !anchor &&
      !!selector &&
      selector !== before &&
      selector.includes(before) &&
      raw.includes(selector) &&
      value === after
    )
  // A local edit must identify a unique anchor and a unique old span in this row.
  if (anchor && old.split(anchor).length !== 2) return false
  return parts.join(after) === value
}

export function checkNote(
  request: string,
  cmd: Extract<TempCommand, { kind: 'note' }>,
  opts: {
    entry?: ToolEntry
    slot?: ToolEntry['items'][number]
    position?: string | number
    span?: NoteSpan
    material?: string
  },
) {
  const { entry, slot, position, span, material } = opts
  if (cmd.op !== 'query') {
    if (cmd.op === 'replace') {
      if (!entry || !slot || !replacement(request, cmd.text, slot, entry, position, span))
        return { reason: 'item_conflict', message: '条目引用、原文与替换结果不一致。' }
    } else if (!(material ?? request).includes(cmd.text))
      return { reason: 'note_content_conflict', message: '记事正文与选定原文不一致。' }
  }
}
