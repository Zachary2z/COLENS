import { directory } from './directory.ts'
import {
  requiresWebRuntime,
  dataSpec,
  dataOptions,
  dataCapacity,
  prepareVersion,
  type AppConfig,
  registry,
  limits,
  type Capability,
} from '@lensforge/core'

// Adding a registry entry alone cannot enable generation.
const web: Capability[] = ['display', 'input', 'state', 'timer', 'steps', 'storage', 'alert', 'text', 'list']
const rapp: Capability[] = ['display', 'input', 'state', 'timer', 'steps', 'storage', 'alert', 'text', 'list']
export function commonCapabilities(...targets: readonly (readonly Capability[])[]) {
  return registry.capabilities.filter((cap) => targets.every((target) => target.includes(cap)))
}
export const supported = commonCapabilities(web, rapp)

// Server-owned adapter attestations. Client requests cannot grant layout support.
export type FocusTargets = { web?: boolean; rapp?: boolean; data?: boolean }
// The deployer pins the accepted Studio build alongside the bundled B1 renderer.
// Neither a browser capability claim nor a schema version is host proof.
export function deploymentTargets(mode?: string, profile?: string): FocusTargets | undefined {
  if (mode === 'b1' && profile === 'studio-b1-data-v1') return { web: true, rapp: true, data: true }
  if (mode === 'b1' && profile === 'studio-b1-v1') return { web: true, rapp: true }
}
export function targetCapabilities(caps: readonly Capability[], targets?: FocusTargets) {
  const extended = targets?.data && targets.web && targets.rapp
  return Object.assign(commonCapabilities(extended ? [...supported, 'data'] : supported, caps), {
    focusReady: targets?.web === true && targets.rapp === true,
  })
}
export function focusReady(caps: readonly Capability[] & { focusReady?: boolean }) {
  return caps.focusReady === true
}
export function layoutsFor(caps: readonly Capability[]) {
  return focusReady(caps)
    ? registry.layouts
    : { ...registry.layouts, single_focus: { content: ['Text'] as const } }
}
function permitsReset(caps: readonly Capability[]) {
  return 'webReset' in caps && caps.webReset === true && caps.includes('state')
}
export function compatible(c: AppConfig, caps: readonly Capability[]) {
  if (!permitsReset(caps) && requiresWebRuntime(c)) return false
  if (c.data && (!sourceEnabled(caps, c.data.source) || directory(caps)?.permits(c.data, 'bind') === false))
    return false
  return (
    focusReady(caps) ||
    c.layout.preset !== 'single_focus' ||
    Object.values(c.components).every((x) => x.type === 'Text')
  )
}
export function prepareTarget(
  input: unknown,
  caps: readonly Capability[] = supported,
): ReturnType<typeof prepareVersion> {
  const v = prepareVersion(input, caps)
  if (v.ok && !compatible(v.value.config, caps))
    return {
      ok: false,
      issues: [
        {
          layer: 'capability',
          path: '/layout',
          code: 'focus_unavailable',
          message:
            requiresWebRuntime(v.value.config) && !permitsReset(caps)
              ? '当前目标不支持 state.reset'
              : v.value.config.data
                ? '当前目标未开放该数据源。'
                : '目标端尚未共同支持单指标或单计时。single_focus 只能使用 Text。',
        },
      ],
    }
  return v
}

export function appOperations(available: readonly Capability[]) {
  return registry.operations.filter(
    (op) =>
      (op !== 'state.reset' || permitsReset(available)) &&
      registry.operationSpecs[op].anyOf.some((cap) => available.includes(cap)),
  )
}

type DataTarget = { source: string; mode?: string }
export function describeCapabilities(available: readonly Capability[] = supported, target?: DataTarget) {
  const has = (cap: Capability) => available.includes(cap)
  if (!has('display') || !has('input') || !has('state')) return '目标端缺少基本能力，无法创建或修改应用。'
  const components = Object.entries(registry.components).filter(([, spec]) => has(spec.capability))
  const layouts = Object.entries(layoutsFor(available)).flatMap(([name, slots]) => {
    const pairs = Object.entries<readonly string[]>(slots).map(
      ([slot, types]) =>
        [slot, types.filter((t: string) => components.some(([type]) => type === t))] as const,
    )
    return pairs.every(([, types]) => types.length)
      ? [name + ' ' + pairs.map(([slot, types]) => slot + '=' + types.join('|')).join(',')]
      : []
  })
  const variables = Object.entries(registry.variables).filter(([, spec]) => has(spec.capability))
  const ops = appOperations(available)
  return [
    `state 值任选 ${variables.map(([type, s]) => `{type:"${type}",${s.fields}}`).join(' 或 ')}。集合 1～${limits.entries} 项，索引隐式，每项 id 唯一且稳定，修改和重排保留原状态键和条目 id，新增用新 id。`,
    'layout.preset 和必填槽位（每槽一个组件） ' + layouts.join('；'),
    'Metric 必填 label，所有组件必填 slot。Metric 默认引用整数。components 值任选 ' +
      components.map(([type, s]) => `{type:"${type}",slot,${s.fields}}`).join(' 或 '),
    `actions 值 {label:"短按钮名",when:可省略条件,steps:[操作]}。每个动作 1～${limits.actionSteps} 步。条件 {key:"整数状态ID",op:"lt|eq|gt|lte|gte"之一,value:整数或{param:"参数ID"}}。操作可选 when，每步读取最新值。目标与显示、上限、条件、提示共用参数。可用操作 ${ops.map((op) => `{op:"${op}",${registry.operationSpecs[op].fields}}`).join('，')}`,
    `input_bindings 的键 ${registry.inputs.filter((i) => i !== 'back').join('/')} 对应动作ID，primary 必填，省略 back。名称≤${limits.name}字，组件标签≤${limits.label}，按钮≤${limits.action}。`,
    has('data')
      ? dataGuide(available, target)
      : supported.every(has)
        ? '当前目标禁止 Data 和 data.refresh，不能使用动态数据。'
        : '',
    has('text') && `Text 显示 pages 当前页，按完整语义分页，每页≤${limits.page}字，勿省略关键内容。`,
    has('list') &&
      `List 显示 list，单项≤${limits.item}字，窗口最多${limits.visibleRows}行。primary 用 list.toggle 勾选或撤销当前项。metric_list 左侧 Metric 可直接引用右侧同一 list 的 key 并设 show_max:true，自动计算已勾数和总数，不另设计数器。`,
    (has('text') || has('list')) &&
      '多项内容必须将前进和后退分别映射到可用输入，用 content.next 和 content.previous 指向同一 key 逐项双向移动，边界停止。不要生成只有单页且按键无效果的应用。无计时需求省略 timers 和 events。',
    has('timer') &&
      `Timer 必填 label。timers 值 {duration_source:{type:"param",key:"时长参数名"}}${has('steps') ? ' 或 {duration_source:{type:"current_step",steps_key:"步骤集合ID"}}' : ''}。events 仅 ${registry.events.join(',')} 指向独立动作ID，不能再启动计时。`,
    has('steps') && `步骤标题≤${limits.step}字。`,
    has('storage') &&
      '用户明确要求结构化记录时必须加 log.append，只能追加已有状态，无法编辑笔记正文或调用临时工具。',
    has('alert') && `alert.show 替换后≤${limits.alert}字，param 只能引用 params。`,
  ]
    .filter(Boolean)
    .join('\n')
}

export function sourceIds(caps: readonly Capability[]) {
  return (directory(caps)?.ids() ?? Object.keys(registry.sources)).filter((id) => sourceEnabled(caps, id))
}
export function sourceEnabled(caps: readonly Capability[] & { nbaWeb?: boolean }, source: string) {
  if (!caps.includes('data') || !focusReady(caps)) return false
  const live = directory(caps)
  if (live) return !!live.access(source)?.bind
  // Standalone, no HTTP deployment. Only bundled drivers can be attested.
  const device = dataSpec(source)?.device
  return device === 'direct' || (device === 'snapshot' && caps.nbaWeb === true)
}
export function dataCatalog(source: string, target?: DataTarget) {
  const spec = dataSpec(source)!
  const fields = target ? (dataOptions(source, target.mode)?.fields ?? []) : Object.keys(spec.fields)
  const entries = Object.entries(spec.fields).filter(([id]) => fields.includes(id))
  return {
    name: spec.name,
    subject_key: spec.subjectKey,
    ...(!spec.subjectKey && { params: spec.input }),
    description: spec.description,
    ...(spec.modes && {
      default_mode: target ? undefined : spec.defaultMode,
      modes: Object.fromEntries(
        Object.entries(spec.modes).filter(([id]) => !target || id === (target.mode ?? spec.defaultMode)),
      ),
    }),
    valid_ms: spec.refresh.valid_ms,
    max_fields: dataCapacity,
    fields: entries.map(([, f]) => f.label),
    field_names: Object.fromEntries(entries.map(([id, f]) => [id, f.label])),
    metadata: Object.fromEntries(
      entries.map(([id, f]) => [
        id,
        {
          unit: f.unit,
          kind: f.kind,
          type: f.type,
          precision: f.precision,
          description: f.description,
          requires: f.requires,
          excludes: f.excludes,
        },
      ]),
    ),
  }
}
export function dataGuide(caps: readonly Capability[], target?: DataTarget) {
  const ids = sourceIds(caps).filter((id) => (!target || target.source === id) && sourceEnabled(caps, id))
  if (!ids.length) return ''
  return (
    ids
      .map((id) => {
        const spec = dataSpec(id)!,
          catalog = dataCatalog(id, target)
        const objects = spec.objects
          ? Object.entries(spec.objects)
              .map(([code, t]) => (code === t.label ? code : code + '=' + t.label))
              .join('、')
          : '按 params 约束填写结构化对象'
        const shape =
          '顶层 data={source:"' +
          id +
          '",' +
          (spec.subjectKey ?? 'params') +
          (spec.modes ? ',mode' : '') +
          '}。'
        return (
          spec.name +
          '（' +
          (spec.topics?.join('、') ?? spec.name) +
          '）' +
          shape +
          (spec.subjectKey ?? 'params') +
          ' 取 ' +
          objects +
          '。交付 ' +
          dataDelivery(caps, id) +
          '。' +
          JSON.stringify(catalog)
        )
      })
      .join('。') +
    '。modes 存在时仅可用所选模式的 fields。model 为当前模型估算，forecast 为预报区间，observation 为观测值。web 仅网页，snapshot 眼镜只显示同步时的快照，更新须重新同步，dynamic 眼镜可前台刷新' +
    '。仅受控只读应用，网页可手动刷新或可见时轮询。后台、推送或事件提醒不可用。缺必要参数先问，不猜。' +
    '按需一至两个不同字段，单项 single_focus.content，双项 dual_metric.left/right。组件仅 type:Data,slot,field。state 空对象，省略 timers、events、顶层 params。唯一动作 label 刷新，steps 仅 [{"op":"data.refresh"}]，primary 绑定。修改保留未涉及的查询、字段及位置。替换时用新字段占原槽位，不同时保留被替换项。'
  )
}

// Deployment facts are owned by the server, never by a model or chat payload.
export function dataDelivery(
  caps: readonly Capability[] & {
    dataRelay?: boolean
    nbaSnapshot?: boolean
    publicDataPush?: boolean
  },
  source: string,
) {
  if (!sourceEnabled(caps, source)) return undefined
  const live = directory(caps)
  if (live) return live.access(source)?.delivery
  if (dataSpec(source)?.device === 'direct') return caps.publicDataPush ? 'dynamic' : 'web'
  return caps.dataRelay ? 'dynamic' : caps.nbaSnapshot ? 'snapshot' : 'web'
}

// Applies to the concrete version, never to its identity or most recent push.
export function deliveryMode(c: AppConfig, caps: readonly Capability[]) {
  if (requiresWebRuntime(c) || !compatible(c, caps)) return 'web'
  return c.data ? (dataDelivery(caps, c.data.source) ?? 'web') : 'normal'
}

export type DeliveryCapabilities = {
  mode: 'web' | 'preview' | 'snapshot' | 'dynamic' | 'normal'
  web_only: boolean
  isolated_preview: boolean
  deliverable_to_glasses: boolean
  can_sync_to_glasses: boolean
  glasses_update: 'unavailable' | 'resync' | 'foreground_and_manual' | 'local_only'
  web_refresh?: { manual: boolean; foreground_seconds: number | null }
  glasses_refresh?: { manual: boolean; foreground_seconds: number | null }
}

// Single authoritative capability summary shared by Personal decisions, result explanations,
// and factual verification across web-only, isolated preview, snapshot, dynamic, and local apps.
export function deliveryFacts(
  mode: DeliveryCapabilities['mode'],
  refresh?: ReturnType<typeof refreshAccess>,
): DeliveryCapabilities {
  const webOnly = mode === 'web' || mode === 'preview'
  const deliverable = !webOnly
  const glassesUpdate: DeliveryCapabilities['glasses_update'] =
    mode === 'dynamic'
      ? 'foreground_and_manual'
      : mode === 'snapshot'
        ? 'resync'
        : mode === 'normal'
          ? 'local_only'
          : 'unavailable'
  return {
    mode,
    web_only: webOnly,
    isolated_preview: mode === 'preview',
    deliverable_to_glasses: deliverable,
    can_sync_to_glasses: deliverable,
    glasses_update: glassesUpdate,
    ...(refresh && {
      web_refresh: refresh.web,
      glasses_refresh: {
        manual: refresh.glasses.manual,
        foreground_seconds: refresh.glasses.foreground_seconds,
      },
    }),
  }
}

export function refreshAccess(
  caps: readonly Capability[],
  source: string,
  previewOnly: boolean,
  webOnly = false,
) {
  const mode = previewOnly ? 'preview' : webOnly ? 'web' : dataDelivery(caps, source)
  const policy = dataSpec(source)?.refresh
  const enabled = sourceEnabled(caps, source)
  const foreground = {
    manual: enabled,
    foreground_seconds: enabled && policy ? policy.interval_ms / 1000 : null,
  }
  return {
    web: foreground,
    glasses:
      mode === 'dynamic'
        ? { ...foreground, mode }
        : {
            mode,
            manual: false,
            foreground_seconds: null,
            update: mode === 'snapshot' ? 'resync' : 'unavailable',
          },
  }
}
