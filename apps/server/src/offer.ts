import { interactionFacts } from './interactions.ts'
import { queryMode } from './commission.ts'
import { directory } from './directory.ts'
import { boundQuery, dataEvidence, dataSlots, type DataSource } from './dataGuard.ts'
import { dataDelivery, appOperations, sourceIds, sourceEnabled, layoutsFor } from './capabilities.ts'

import { randomUUID } from 'node:crypto'

import { z } from 'zod'
import {
  registry,
  dataSpec,
  sourceId,
  queryArguments,
  dataCapacity,
  querySelection,
  type AppVersion,
  type AppReference,
  type Capability,
  type Suggestion,
  type ExecutionTrace,
  type ObservedAction,
  type DiscoveryReason,
} from '@lensforge/core'
import { preferenceInput, preferences } from './memory.ts'
import { Store, event } from './store.ts'
import { config, day, normalize, cooling, diagnose } from './evidence.ts'

export function durations(v: AppVersion) {
  return Object.values(v.config.timers).flatMap(({ duration_source: s }) => {
    if (s.type === 'param') return [v.config.params[s.key]]
    const steps = v.config.state[s.steps_key]
    return steps.type === 'steps' ? steps.initial.map((x) => x.duration) : []
  })
}
// Only the server translates a need to registered display and bound action requirements.
type Feature = {
  label: string
  display?: keyof typeof registry.components
  any: typeof registry.operations
}
const features: Record<string, Feature> = {
  data: { label: '已注册只读数据，前台查看和手动刷新', display: 'Data', any: ['data.refresh'] },
  count: { label: '手动计数', display: 'Metric', any: ['state.increment'] },
  timer: {
    label: '倒计时',
    display: 'Timer',
    any: ['timer.start', 'timer.toggle'],
  },
  steps: {
    label: '逐步定时，每步必须有秒数，非静态阅读',
    display: 'Step',
    any: ['step.next'],
  },
  text: {
    label: '按材料分成静态页面，按键双向翻页。只读，内容顺序不表示需要计时',
    display: 'Text',
    any: ['content.next'],
  },
  list: {
    label: '可滚动列表，逐项勾选或撤销，进度保留，不支持批量或定时重置',
    display: 'List',
    any: ['list.toggle'],
  },
  alert: { label: '镜上文字提示', any: ['alert.show'] },
  storage: {
    label: '仅追加结构化状态日志，不能启动笔记或录入正文',
    any: ['log.append'],
  },
}
const phrase = z.string().trim().min(2).max(120)
export const planSchema = z.strictObject({
  need: phrase,
  brief: z.string().trim().min(3).max(500),
  benefit: phrase,
  action: z.enum(['open', 'modify', 'create', 'preference']),
  target: z.string().optional(),
  preference: preferenceInput.optional(),
  capabilities: z.array(z.string().min(1).max(32)).max(8),
})
// These schemas have fixed keys. Do not retain unknown properties or values.
export function protocolIssues(error: z.ZodError) {
  return error.issues
    .slice(0, 5)
    .map((i) => (i.path.join('.') || '$') + ' ' + i.code)
    .join(', ')
}
export const goalSchema = z.strictObject({
  goal: z.string(),
  difficulty: z.string(),
  plan: planSchema,
})
export type Plan = z.infer<typeof planSchema>
export function clauses(text: string): Record<string, string> {
  const parts = text
    .split(/[，,。！!？?；;\n]+/u)
    .map((x) => x.trim())
    .filter((x) => x.length >= 2)
  return Object.fromEntries(parts.map((part, i) => ['S' + (i + 1), part]))
}
function enabled(k: string, caps: readonly Capability[]) {
  if (!Object.hasOwn(features, k)) return false
  const f = features[k]
  return (
    (!f.display || caps.includes(registry.components[f.display].capability)) &&
    f.any.some((op) => registry.operationSpecs[op].anyOf.some((c) => caps.includes(c)))
  )
}
export function feasible(keys: string[], caps: readonly Capability[]) {
  if (
    !caps.includes('display') ||
    !caps.includes('input') ||
    !caps.includes('state') ||
    !keys.every((k) => enabled(k, caps))
  )
    return false
  if (keys.includes('data') && keys.some((k) => k !== 'data')) return false
  const required = [...new Set(keys.map((k) => features[k].display).filter(Boolean))]
  if (!required.length) return false
  return Object.values(layoutsFor(caps)).some((layout) => {
    const slots = Object.values(layout) as (keyof typeof registry.components)[][]
    // Fill all mandatory slots; the same slot cannot satisfy two requirements.
    const fill = (i: number, left: typeof required): boolean =>
      i === slots.length
        ? !left.length
        : slots[i].some(
            (type) =>
              caps.includes(registry.components[type].capability) &&
              fill(
                i + 1,
                left.filter((x) => x !== type),
              ),
          )
    return fill(0, required)
  })
}
export function profile(v: AppVersion) {
  const c = v.config,
    bound = new Set([...Object.values(c.input_bindings), ...Object.values(c.events)])
  const steps = Object.entries(c.actions)
    .filter(([id]) => bound.has(id))
    .flatMap(([, a]) => a.steps)
  const components = Object.values(c.components)
  return Object.keys(features).filter((k) => {
    const f = features[k]
    return steps.some(
      (s) =>
        f.any.includes(s.op) &&
        (!f.display ||
          components.some((x) => {
            if (x.type !== f.display) return false
            if (s.op === 'data.refresh') return x.type === 'Data' && !!c.data
            if (s.op === 'state.increment' || s.op === 'content.next' || s.op === 'list.toggle')
              return 'key' in x && x.key === s.key
            if (s.op === 'step.next') return x.type === 'Step' && x.steps_key === s.steps_key
            return 'timer_id' in s && x.type === 'Timer' && x.timer_id === s.timer_id
          })),
    )
  })
}
function origin(store: Store, first: ReturnType<Store['entries']>[number]) {
  const v = first.version
  const created =
    store.meta<string>('purpose:' + v.app_id) ??
    store.db
      .prepare(
        "SELECT json_extract(data,'$.request.text') text FROM turns WHERE json_extract(data,'$.trace.id')=? LIMIT 1",
      )
      .get(first.trace_id)?.text
  return String(created ?? '')
}
export function creationRequest(store: Store, id: string) {
  const first = store.entries(id).at(-1)
  return first ? origin(store, first) : ''
}
export function option(store: Store, v: AppVersion, ref: string, app: AppReference) {
  const first = store.entries(v.app_id).at(-1)!
  const created = origin(store, first)
  const interaction = interactionFacts(v)
  const operations = [
    ...new Set(
      interaction.bindings.flatMap((b) =>
        v.config.actions[v.config.input_bindings[b.input]!].steps.map((s) => s.op),
      ),
    ),
  ]
  const components = [...new Set(Object.values(v.config.components).map((x) => x.type))]
  return {
    ref,
    app,
    components,
    query: v.config.data,
    fields: dataSlots(v.config).map((c) => c.key),
    times: durations(v),
    targets: Object.values(v.config.components).flatMap((x) => {
      if (x.type !== 'Metric' || !x.show_max) return []
      const state = v.config.state[x.key]
      return state?.type === 'integer' && typeof state.max === 'object'
        ? [{ label: x.label, value: v.config.params[state.max.param] }]
        : []
    }),
    operations,
    interaction,
    capabilities: profile(v),
    origin: [first.version.config.name, String(created ?? '').slice(0, 140)].join(' · '),
  }
}
type AppOption = ReturnType<typeof option>
export function catalog(apps: AppOption[]) {
  return apps.map(
    ({
      ref,
      app,
      origin,
      capabilities,
      operations,
      interaction,
      components,
      times,
      targets,
      query,
      fields,
    }) => ({
      ...(query && { query, fields }),
      durations_sec: times,
      targets,
      ref,
      name: app.name,
      purpose: app.purpose,
      origin,
      capabilities,
      operations,
      interaction,
      components,
    }),
  )
}
export function planGuide(available: readonly Capability[]) {
  return (
    '应用动作只允许 ' +
    appOperations(available).join('、') +
    '。brief 只写能由这些动作完成的必要交互，分清用户的生活背景与需要系统实现的行为。' +
    '可用数据主题 ' +
    sourceIds(available)
      .flatMap((k) => dataSpec(k)?.topics ?? [k])
      .join('、') +
    '。持续数据应用仅从 environment.sources 选，按其字段、模式与使用端限制给出建议。单次查数不生成建议' +
    '。' +
    '建议卡不显示内部字段、操作名或引用编号。brief 写完整交互，benefit 讲实际好处，两者不重复。应用目录 durations_sec 和 targets 是当前时长和目标。仅用户明确参数或相应用途的稳定操作参数可作为新设置。span_ms 是观测间隔，绝不能当作计时时长。不要在需求中混入统计窗口。到期或达标文字提醒必须选 alert。分步仅手动切换，不支持自动连续执行。' +
    'plan={need:用途,brief:具体交互需求,benefit:收益,action:open或modify或create,capabilities:必要能力英文字符串数组}。同用途且满足时优先 open，同用途缺功能才 modify，均须附 target 应用ref。不同用途独立 create。只选解决困难所需的最少能力。手动顺序展示用 text，明确分步计时才选 steps 和 timer，时长缺失先问。翻页、列表、分步计时不能混排。进度自动保留，仅明确逐次留存才用 storage，不能代替自由记事。相邻行为不证明联动。禁止承诺感知、语音、后台推送或提前提醒。能力仅限 ' +
    Object.entries(features)
      .filter(([k]) => enabled(k, available))
      .map(([k, v]) => k + '=' + v.label)
      .join('，')
  )
}

export type Handoff = {
  material?: import('./material.ts').Material
  binding?: { source: DataSource; subject: string; fields: string[] }
  range?: Assessment['mode']
  adjustment?: string
  implementation: string
  purpose: string
  capabilities: { id: string; meaning: string }[]
  duration_sec?: number
  source: Suggestion['source']
  target?: string
}
export function handoff(o: Offer, adjust?: string): Handoff {
  return {
    ...((o.material?.mode === 'verbatim' || o.material?.mode === 'missing') && {
      material: o.material,
    }),
    range: o.range,
    binding: o.binding,
    adjustment: adjust,
    implementation: o.binding
      ? '仅使用已核对的只读查询和展示字段，前台刷新，不提供后台或提醒。'
      : needsLinkedInput(o)
        ? '同一次按键必须同时增加计数并启动计时。'
        : separateControls(o) && !adjust
          ? '重复行为仅证明两项功能经常一起使用。计数和启动计时分别绑定独立按键，均可单独操作。无需感知外部动作，不用一键同时触发。'
          : o.card.source === 'behavior'
            ? '行为证据仅支持手动操作，不存在外部感知触发。各功能优先使用独立按键。'
            : '只组合必要操作，默认手动输入。自动动作需有明确、可实现的触发条件。',
    purpose: o.purpose ?? o.card.brief,
    source: o.card.source,
    target: o.card.target?.name,
    capabilities: o.requirements.map((id) => ({
      id,
      meaning: features[id].label,
    })),
    duration_sec: o.duration,
  }
}
// An application can append state snapshots but cannot launch a temporary
// tool or collect free-form input. Check the promise as well as the labels.
// The wording of a generated summary is not evidence of a user request.
export const internalField = (s: string) =>
  /\b(?:[a-z]+(?:_[a-z]+)+|(?:timer|counter|note|alert|state|list)\.[a-z]+|(?:value|label|target)\s*=)/i.test(
    s,
  )
export const assessment = z.strictObject({
  missing: z.boolean().optional(),
  purpose_match: z.boolean().optional(),
  status: z.enum(['supported', 'unsupported', 'insufficient']),
  trigger: z.enum(['linked', 'independent']).optional(),
  data: z
    .strictObject({
      source: sourceId,
      params: queryArguments.optional(),
      fields: z.array(z.string()).min(1).max(dataCapacity),
      subject: z.string().optional(),
      quote: z.string().min(1).optional(),
      default_ref: z.int().nonnegative().optional(),
    })
    .optional(),
  data_use: z.enum(['web', 'device']).optional(),
  mode: queryMode.optional(),
  duration_sec: z.int().min(1).max(86400).optional(),
  timer: z.boolean().optional(),
  history: z.boolean().optional(),
  alert: z.boolean().optional(),
  static_reading: z.boolean().optional(),
  wording: z.strictObject({ brief: z.string().trim().min(3).max(500), benefit: phrase }).optional(),
})
export type Assessment = z.infer<typeof assessment>
export const reviewGuide =
  '有建议时必须附 assessment:{status:supported|unsupported|insufficient}。以下核对字段都放在 assessment 内。必需原文未提供附 missing:true。涉及已有应用时独立核对用途并附 purpose_match，名称或功能相似不等于同一用途。独立核实原话或行为能否支持完整承诺、用途、操作关系、数量及材料，不能以方案本身作证。越界能力为 unsupported；无依据、仅一次查数、虚构目标、未要求计时、冲突或缺条件为 insufficient。用户明确指定计时长度时附 duration_sec（最终整秒），行为时长须来自真实结构化记录，不得引用背景时间。按实际情况附 timer、history(逐次留存)、alert、static_reading 布尔值，组合操作附 trigger:linked|independent；观察顺序只支持独立操作，不支持自动感知。数据应用必须明确持续需求且附 data:{source:注册来源,fields:按展示顺序的字段ID数组,subject:用户指定的注册对象ID(缺失则省略，结构化来源改用 params 对象),default_ref:仅引用已确认默认值时为 preferences 与 preference_candidates 合并后的零基下标} 和 data_use:web|device 以及适用的 mode（选自对应来源的 modes，每种模式只能选其 fields）。行为方案的收益夸大时可附 wording:{brief,benefit}，只陈述有证据的手动操作，不改变原目标。'
export function unsupportedPromise(text: string, review: Assessment) {
  return !text.trim() || review.status === 'unsupported'
}
export function separateControls(o: Offer) {
  return o.trigger === 'independent' && o.requirements.includes('timer') && o.requirements.includes('count')
}
export function needsLinkedInput(o: Offer) {
  return o.trigger === 'linked' && o.requirements.includes('timer') && o.requirements.includes('count')
}
export type Offer = {
  card: Suggestion
  keys: string[]
  origin?: string
  proof?: number[]
  digest?: string
  integrity?: Pick<import('./technical.ts').Integrity, 'replay' | 'literalTokens'>
  purpose?: string
  trigger?: Assessment['trigger']
  binding?: { source: DataSource; subject: string; fields: string[] }
  range?: Assessment['mode']
  preferenceSource?: { id: string; revision: number }
  requirements: string[]
  context: string
  material?: import('./material.ts').Material
  duration?: number
}
export function current(store: Store) {
  const offer = store.meta<Offer>('active')
  if (!offer || !Array.isArray(offer.requirements) || offer.card.expires_ms <= store.behaviorNow()) return
  if (offer.origin && offer.card.status === 'offered' && store.recent(1)[0]?.id !== offer.origin) return
  return offer
}
export function finishOffer(store: Store, o: Offer, action: string) {
  const now = store.behaviorNow(),
    cfg = config(store)
  const duration = action === 'defer' ? (cfg.defer_hours * day) / 24 : cfg.reject_days * day
  store.db
    .prepare('INSERT INTO feedback VALUES(?,?,?,?,?)')
    .run(o.card.id, now, now + duration, action, JSON.stringify(o.keys))
  store.putMeta('active', null)
}
// A plan may paraphrase the navigation, but newly inferred static content
// needs an independently supplied sequence, in the same order.
export function propose(
  store: Store,
  p: Plan,
  apps: AppOption[],
  available: readonly Capability[],
  evidence: string,
  t: ExecutionTrace,
  source:
    | { origin: string; text: string }
    | { key: string; ids: number[]; scope: string; stable: ObservedAction[] },
  review?: Assessment,
  defaults: ReturnType<typeof preferences> = [],
) {
  const goal = 'origin' in source,
    kind = goal ? 'goal' : 'behavior'
  const reject = (reason: DiscoveryReason) => {
    diagnose(store, kind, reason, t)
    return undefined
  }
  const existing = current(store)
  if (
    (existing && !(goal && existing.origin && existing.card.status === 'offered')) ||
    store.pending().length
  )
    return reject('busy')
  if ((p.action === 'open' || p.action === 'modify') && review?.purpose_match === false)
    return reject('purpose_mismatch')
  if (review && unsupportedPromise(p.brief, review)) return reject('unsupported_capability')
  if (review?.status !== 'supported') return reject('invalid_evidence')
  if (review.wording) {
    if (!goal && p.action === 'create') p = { ...p, ...review.wording }
  }
  const context = goal ? source.text : JSON.stringify(source.stable)
  const times = goal
    ? []
    : source.stable.flatMap((x) =>
        x.op.startsWith('timer.') && typeof x.params.duration_sec === 'number' ? [x.params.duration_sec] : [],
      )
  const display = [p.need, p.brief, p.benefit].join('。')
  if (internalField(display)) {
    event(t, 'guard', 'plan · internal_field', false)
    return reject('invalid_protocol')
  }
  const dynamic = p.capabilities.includes('data')
  const checkedData = dynamic ? dataEvidence(review.data, defaults, review.mode) : undefined
  const bound = checkedData && 'source' in checkedData ? checkedData : undefined
  const defaultRow =
    dynamic && review.data?.default_ref !== undefined ? defaults[review.data.default_ref] : undefined
  if (
    defaultRow &&
    !preferences(store).some((p) => p.id === defaultRow.id && p.revision === defaultRow.revision)
  )
    return reject('invalid_evidence')
  if (dynamic) {
    if (!bound || !sourceEnabled(available, bound.source)) return reject('invalid_evidence')
    const query = boundQuery(bound.source, bound.subject, bound.mode)
    if (!query || directory(available)?.permits(query, 'bind') === false)
      return reject('unsupported_capability')
    if (
      !review.data_use ||
      (review.data_use !== 'web' && (store.simulation || dataDelivery(available, bound.source) !== 'dynamic'))
    )
      return reject('unsupported_capability')
  }
  const cited = apps.find((a) => a.ref === p.target)
  // Behavior durations are measurements. A goal is interpreted by Personal.
  if (
    !goal &&
    review.duration_sec &&
    !times.includes(review.duration_sec) &&
    !(p.action === 'open' && cited?.times.includes(review.duration_sec))
  )
    return reject('invalid_evidence')
  if (
    p.action !== 'preference' &&
    p.capabilities.includes('timer') &&
    !goal &&
    !times.length &&
    p.action === 'create'
  )
    return reject('invalid_evidence')
  if (p.action !== 'preference') {
    const retained = cited?.capabilities ?? []
    if (
      review.trigger === 'linked' &&
      (!goal || !p.capabilities.includes('timer') || !p.capabilities.includes('count'))
    )
      return reject('invalid_evidence')
    if (!feasible(p.capabilities, available) && !p.capabilities.includes('steps'))
      return reject('unsupported_capability')
    if (
      p.capabilities.includes('timer') &&
      !times.length &&
      !review.timer &&
      !review.duration_sec &&
      !retained.includes('timer')
    )
      return reject('invalid_evidence')
    if (
      review.static_reading &&
      goal &&
      !review.timer &&
      !review.duration_sec &&
      p.capabilities.length === 1 &&
      p.capabilities[0] === 'steps'
    ) {
      p = { ...p, capabilities: ['text'] }
      event(t, 'guard', '需求和原文仅涉及静态阅读，能力重判 steps → text')
    }
    if ((review.timer || p.capabilities.includes('steps')) && !p.capabilities.includes('timer'))
      return reject('invalid_evidence')
    if (review.alert && !p.capabilities.includes('alert')) {
      if (!p.capabilities.some((k) => k === 'timer' || k === 'count')) return reject('unsupported_capability')
      p = { ...p, capabilities: [...p.capabilities, 'alert'] }
    }
    if (p.capabilities.includes('storage') && !review.history && !retained.includes('storage'))
      return reject('unsupported_capability')
    if (review.history && !p.capabilities.includes('storage')) return reject('invalid_evidence')
  }
  const duration = p.capabilities.includes('timer')
    ? (review.duration_sec ?? (!goal && times.length === 1 ? times[0] : undefined))
    : undefined
  const requestedTime = duration
  const keys = [goal ? 'goal:' + normalize(evidence) : source.key]
  if (goal) keys.push('goal-purpose:' + normalize(evidence.split(' · ')[0]))
  // Never group two labelled tasks by capability alone. For anonymous history a
  // semantic need may also have been declined in a previous conversation.
  const need = 'need:' + normalize(p.need)
  if (!goal && !source.scope && cooling(store, [need])) return reject('cooldown')
  if (bound?.source)
    keys.push('data:' + JSON.stringify([bound.source, bound.subject, bound.mode, [...bound.fields].sort()]))
  if (cooling(store, keys)) return reject('cooldown')
  if (goal) keys.push(need)
  const target = apps.find((a) => a.ref === p.target)
  if (p.action === 'preference') {
    if (goal || !p.preference || p.target !== undefined || p.capabilities.length) {
      event(t, 'guard', 'plan.preference · incompatible_fields', false)
      return reject('invalid_protocol')
    }
    if (preferences(store).some((x) => x.key === p.preference!.key && x.scope === p.preference!.scope))
      return reject('already_considered')
  } else {
    if (p.preference || (p.action === 'create') !== (p.target === undefined)) {
      event(t, 'guard', 'plan.action · inconsistent_target_or_preference', false)
      return reject('invalid_protocol')
    }
    if (!feasible(p.capabilities, available)) return reject('unsupported_capability')
    const sameQuery = (a: AppOption) =>
      !dynamic ||
      !!(
        bound &&
        'source' in bound &&
        a.query &&
        a.query.source === bound.source &&
        querySelection(a.query).subject === bound.subject &&
        querySelection(a.query).mode === bound.mode
      )
    const fits = (a: AppOption) =>
      sameQuery(a) &&
      (!dynamic || !!bound?.fields?.every((k) => a.fields.some((x) => x === k))) &&
      p.capabilities.every((k) => a.capabilities.includes(k)) &&
      (!requestedTime || (a.times.length === 1 && a.times[0] === requestedTime))
    const related = apps.filter((a) =>
      dynamic ? sameQuery(a) : a === target || a.app.name === target?.app.name,
    )
    if (p.action === 'create' && dynamic && related.some(fits)) {
      const exact = related.filter(fits)
      if (exact.length !== 1) return reject('ambiguous_target')
      return reject('already_considered')
    }
    if (p.action === 'open' || p.action === 'modify') {
      if (!target) {
        event(t, 'guard', 'plan.target · unknown_reference', false)
        return reject('ambiguous_target')
      }
      if (store.read(target.app.app_id).revision !== target.app.revision) return reject('stale_version')
      if (!related.includes(target)) return reject('purpose_mismatch')
      if (related.filter((a) => a !== target && (a.app.name === target!.app.name || fits(a))).length)
        return reject('ambiguous_target')
      if (p.action === 'open' && !fits(target)) return reject('unsupported_capability')
      if (dynamic && p.action === 'modify' && fits(target)) return reject('already_considered')
      // The old and proposed layouts need not coexist. The reviewed candidate
      // must satisfy the proposed capabilities within the actual target layout.
      if (p.action === 'modify' && !!target.query !== dynamic) return reject('purpose_mismatch')
    }
  }
  const card: Suggestion = {
    id: randomUUID(),
    revision: 1,
    status: 'offered',
    source: kind,
    action: p.action,
    evidence: goal
      ? evidence
      : evidence.replace(
          /\b(timer|counter|note)\.(\w+)/g,
          (_, tool, op) =>
            (({ timer: '计时', counter: '计数', note: '记事' })[tool as string] ?? '工具') +
            ({
              start: '开始',
              add: '增加',
              append: '追加',
              resume: '继续',
              pause: '暂停',
            }[op as string] ?? '操作'),
        ),
    benefit: p.benefit,
    brief: duration && !goal ? p.brief + '（时长 ' + duration + ' 秒）' : p.brief,
    expires_ms: store.behaviorNow() + 1800000,
    ...(target && {
      target: {
        app_id: target.app.app_id,
        revision: target.app.revision,
        name: target.app.name,
      },
    }),
    ...(p.preference && { preference: p.preference }),
  }
  store.putMeta('active', {
    card,
    keys,
    material: review.missing ? { mode: 'missing' } : undefined,
    purpose: p.need,
    trigger: review.trigger,
    range: bound?.source ? bound.mode : undefined,
    binding: bound?.source
      ? { source: bound.source, subject: bound.subject, fields: bound.fields }
      : undefined,
    preferenceSource: defaultRow && { id: defaultRow.id, revision: defaultRow.revision },
    requirements: p.capabilities,
    context,
    duration: requestedTime,
    ...(goal ? { origin: source.origin } : { proof: source.ids }),
  } satisfies Offer)
  diagnose(store, kind, 'offered', t)
  return card
}
