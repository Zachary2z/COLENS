import { dataSlots } from './dataGuard.ts'
import { progress } from './progress.ts'
import { impact, visibleContent } from './impact.ts'

import { fieldLabels, type Work } from './revisions.ts'
import { priorPair, contextManager } from './conversation.ts'
import { z } from 'zod'
import {
  fieldLabel,
  dataOptions,
  queryParams,
  dataSubject,
  type AppVersion,
  type Capability,
  type ChatTurn,
  type ExecutionTrace,
} from '@lensforge/core'
import type { Model } from './agent.ts'
import { draft, environment, selection, subjectLabel } from './commission.ts'
import { interactionFacts } from './interactions.ts'
import { dataDelivery, deliveryFacts, deliveryMode, refreshAccess } from './capabilities.ts'
import { invoke } from './inference.ts'
import { event, type Store } from './store.ts'
import { replyPrompt } from './prompts.ts'

// Request-local evidence, never an executable command or a source of consent.
const facts = new WeakMap<ExecutionTrace, Record<string, unknown>>()
export function rememberFacts(t: ExecutionTrace, patch: Record<string, unknown>) {
  facts.set(t, { ...facts.get(t), ...patch })
}

// An isolated trial cannot contribute writes or model prose to the chat receipt.
export function relayFailure(trial: ExecutionTrace, turn: ExecutionTrace) {
  const evidence = facts.get(trial)
  if (evidence)
    rememberFacts(turn, {
      validation: evidence.validation,
      query_difference: evidence.query_difference,
    })
}

function resultFacts(
  store: Store,
  t: ChatTurn,
  previous: ChatTurn | undefined,
  available: readonly Capability[],
) {
  const extra = facts.get(t.trace)
  const d = draft(store)
  const active = d?.turn.id === t.id ? d.state : undefined
  const paused = !active && t.kind === 'clarify' && d && !d.active ? d : undefined
  const preview = extra?.preview as AppVersion | undefined
  const version = t.version ?? t.proposal?.review.candidate ?? preview
  const config = version?.config
  const interaction = version && interactionFacts(version)
  const query = config?.data
  const previewOnly = !!preview || store.simulation
  const webOnly = !!extra?.webOnly || !!(config && deliveryMode(config, available) === 'web')
  const refresh = query && refreshAccess(available, query.source, previewOnly, webOnly)
  const resolvedMode = previewOnly
    ? ('preview' as const)
    : webOnly
      ? ('web' as const)
      : query
        ? (dataDelivery(available, query.source) ?? 'web')
        : config
          ? deliveryMode(config, available)
          : undefined
  const appCapabilities = resolvedMode ? deliveryFacts(resolvedMode, refresh) : undefined
  const saved = t.kind === 'created' || t.kind === 'modified'
  const tool = store.turnOperation(t.id)
  const effect =
    extra?.preference === 'changed'
      ? 'preference'
      : saved
        ? store.simulation
          ? 'simulation'
          : 'library'
        : tool && !['query', 'read', 'find', 'open'].includes(tool.op)
          ? 'tool'
          : 'none'
  const status = extra?.unknown
    ? 'unknown'
    : t.kind === 'error'
      ? 'failed'
      : preview || t.proposal || t.memory_review || active
        ? 'pending'
        : effect !== 'none' || tool || extra?.lookup || t.kind === 'opened'
          ? 'completed'
          : t.kind === 'cancelled'
            ? 'cancelled'
            : 'no_action'
  const review = t.proposal?.review
  const edits =
    review?.diff ??
    (t.kind === 'modified' && version
      ? store.entries(version.app_id).find((v) => v.version.revision === version.revision)?.diff
      : undefined)
  const changes = edits?.slice(0, 12).map(({ op, path, ...x }) => ({
    op,
    path,
    ...('value' in x && ['string', 'number', 'boolean'].includes(typeof x.value)
      ? { value: String(x.value).slice(0, 100) }
      : {}),
  }))
  const prior = t.decision_id && previous?.proposal?.id === t.decision_id ? previous.request.text : undefined
  const effective = active?.work ?? (extra?.effective as Work | undefined) ?? paused?.state.work
  const previousVersion =
    version && version.revision > 1
      ? store.entries(version.app_id).find((e) => e.version.revision === version.revision - 1)?.version
      : undefined
  const keys = (c: typeof config) => c && dataSlots(c).map((x) => x.key)
  const before = keys(previousVersion?.config) ?? effective?.initialFields ?? []
  const current = keys(config) ?? effective?.fields ?? []
  const labels = (keys: string[]) =>
    keys.map((k) => fieldLabel(query?.source ?? active?.query, k)).filter(Boolean)
  const projection =
    query || active?.query
      ? {
          before: labels(before),
          current: labels(current),
          removed: labels(before.filter((k) => !current.includes(k))),
          added: labels(current.filter((k) => !before.includes(k))),
          retained: labels(current.filter((k) => before.includes(k))),
          prior_object: previousVersion?.config.data && dataSubject(previousVersion.config.data),
        }
      : undefined
  return {
    environment: environment(available, store),
    request: t.request.text,
    prior,
    previous: tool ? undefined : priorPair(store, previous),
    effective,
    projection,
    conflict: active?.conflict,
    unresolved: active?.unresolved,
    related: version
      ? contextManager(store).history({ effective, projection, changes }, version.app_id, t.id).recent
      : undefined,
    task: t.pending_task?.request ?? extra?.request ?? paused?.turn.pending_task?.request,
    suspended: paused && { source: paused.state.query, permission: 'none' },
    result: {
      kind: t.kind,
      withheld: t.trace.events.find((e) => e.reason === 'cooldown' || e.reason === 'invalid_evidence')
        ?.reason,
      status,
      effect,
      space: store.simulation ? 'simulation' : 'library',
      synchronized: false,
      studio: { auto_preview_requested: saved, client_running: 'unconfirmed' },
      actions: interaction && {
        before: previousVersion && interactionFacts(previousVersion).bindings,
        current: interaction.bindings,
      },
      isolated_preview: !!preview,
      permittedNext: preview
        ? ['view_preview', 'accept', 'reject']
        : saved
          ? ['open_here']
          : review || t.memory_review
            ? ['approve', 'cancel']
            : (t.suggestions ?? []),
      delivery: resolvedMode ?? 'not_requested',
      ...(appCapabilities && { delivery_capabilities: appCapabilities }),
      lookup: extra?.lookup,
      operation: extra?.operation ?? tool?.op,
      base: extra?.base,
      app: config && {
        name: config.name,
        revision: version?.revision,
        candidate: !!review || !!preview,
        visible_content: version && visibleContent(version),
        changes,
        impact: previousVersion && version ? impact(previousVersion, version) : undefined,
        query: query && {
          source: query.source,
          refresh,
          object: dataSubject(query),
          params: queryParams(query),
          mode: 'mode' in query ? query.mode : undefined,
          fields: dataSlots(config).map((c) => fieldLabel(query.source, c.key)),
        },
        ...(refresh && { controls_scope: refresh.glasses.manual ? 'web_and_glasses' : 'web' }),
        ...(appCapabilities && { capabilities: appCapabilities }),
        controls: interaction?.bindings.map((x) => x.label),
        interaction,
        web_only: previewOnly || webOnly,
      },
      tools: t.tools?.map((x) =>
        x.kind === 'note'
          ? {
              kind: x.kind,
              title: x.title,
              count: x.items.length,
              changed: x.items.find((item) => item.id === tool?.item)?.text,
            }
          : x.kind === 'counter'
            ? { kind: x.kind, value: x.value, unit: x.unit, label: x.label }
            : {
                kind: x.kind,
                label: x.label,
                status: x.status,
                duration_sec: x.duration_sec,
                remaining_ms_at_receipt:
                  x.status === 'Paused'
                    ? x.remaining_ms
                    : x.status === 'Running'
                      ? Math.max(0, x.deadline_ms - store.clock())
                      : undefined,
              },
      ),
      apps: t.referenced_apps?.map((a) => a.name),
      preference: extra?.preference,
      change: t.memory_review?.change ?? extra?.change,
      validation: !saved ? extra?.validation : undefined,
      difference: extra?.validation && !saved ? extra.query_difference : undefined,
      // Never pass free-form Builder prose or traces as verified evidence.
      clarification: extra?.builderText,
      detail: extra?.builderText
        ? undefined
        : !saved && !t.tools && !review
          ? t.message.slice(0, 320)
          : undefined,
    },
    pending: active && {
      step: active.mode ?? active.step,
      params: active.work?.partial,
      query_options: active.query && dataOptions(active.query, active.work?.range),
      required_fields: active.work && fieldLabels(active.work, active.query),
      selection: active.query && active.step === 'subject' ? selection(active.query) : undefined,
      source: active.query,
      subject: active.query && active.subject ? subjectLabel(active.query, active.subject) : undefined,
      offer: active.offered,
    },
    options: t.suggestions,
    hasChoices: !!t.choices?.length,
  }
}

const spoken = z.strictObject({
  status: z.string(),
  effect: z.string(),
  message: z.string().trim().min(1).max(600),
})
// Only concrete bindings introduced by the server (resolved query, allowed
// alternatives, before/after projection) may need a factual comparison.
async function matchesProjection(
  model: Model,
  t: ChatTurn,
  input: ReturnType<typeof resultFacts>,
  message: string,
) {
  if (input.result.status === 'unknown') return false
  if (
    !input.result.lookup &&
    !input.projection &&
    !input.result.app?.query &&
    !input.pending?.source &&
    !input.result.app?.web_only &&
    !input.result.isolated_preview
  )
    return true
  progress('check')
  const out = await invoke(
    model,
    t.trace,
    'personal',
    '核对实际数据绑定与展示范围',
    [
      {
        role: 'system',
        content:
          '查询只依据 result.lookup 核对值、单位、时效、状态，缺失不猜。对照实际投影、可选对象、保存回执和 result.delivery_capabilities / result.app.capabilities / refresh 核实 message 的事实。严格区分四种交付能力：1) mode="web"（deliverable_to_glasses=false）仅本机网页可用，完全不能投递或同步到眼镜，若 message 声称可在眼镜查看、同步到眼镜或「眼镜上重新同步更新」，必须判 consistent=false；2) mode="preview"（isolated_preview=true）仅隔离预览、未保存到正式库且不能同步到眼镜，不得声称已保存或可同步；3) mode="snapshot"（glasses_update="resync"）可同步到眼镜但眼镜只显示同步快照，更新须重新同步，不能声称眼镜可按键或自动刷新；4) mode="dynamic"（glasses_update="foreground_and_manual"）才可在眼镜前台检查或手动刷新，且 foreground_seconds 仅为检查间隔。不能自行变更请求或执行，不能承诺超出可选范围。可以说明已移除字段。返回 JSON {"consistent":true} 或 {"consistent":false,"difference":"与证据冲突的具体事实"}。无法确认时省略 difference。',
      },
      {
        role: 'user',
        content: JSON.stringify({ ...input, review: 'comparison', message }),
      },
    ],
    false,
    AbortSignal.timeout(18000),
  )
  if (out.tool_calls?.length) return false
  const verdict = z
    .strictObject({
      consistent: z.boolean(),
      difference: z.string().trim().min(1).max(300).optional(),
    })
    .parse(JSON.parse(out.content ?? 'null'))
  return verdict.consistent ? !verdict.difference : (verdict.difference ?? false)
}
// Only a completed receipt enters this stage. There is no dispatcher, tool
// binding or Builder callback. One factual correction may be checked again. Failure leaves the same receipt.
export async function explain(
  store: Store,
  t: ChatTurn,
  previous: ChatTurn | undefined,
  model: Model | undefined,
  available: readonly Capability[],
) {
  const question = facts.get(t.trace)?.question as { step: string; text: string } | undefined
  if (
    facts.get(t.trace)?.unknown ||
    t.message_source === 'personal' ||
    t.request.tool ||
    t.request.intent === 'open' ||
    !model?.enabled() ||
    (!question && !model.resultReplies)
  )
    return t
  if (t.trace.events.some((e) => e.step === 'model' && e.role === 'personal' && !e.ok)) return t
  const original = store.receipt(t.id)
  if (!original) return t
  const result = structuredClone(original)
  let reason = '回复与回执不符'
  try {
    const input = resultFacts(store, t, previous, available)
    let correction: { draft: string; difference: string } | undefined
    for (let pass = 0; pass < 2 && model.enabled(); pass++) {
      let text: string
      if (question && !pass) text = question.text
      else {
        progress('reply')
        const response = await invoke(
          model,
          result.trace,
          'personal',
          pass ? 'Personal · 只读事实修正' : 'Personal · 只读结果回复',
          [
            { role: 'system', content: replyPrompt },
            { role: 'user', content: JSON.stringify({ ...input, correction }) },
          ],
          false,
          AbortSignal.timeout(18000),
        )
        const reply = spoken.safeParse(
          response.tool_calls?.length ? null : JSON.parse(response.content ?? 'null'),
        )
        if (!reply.success) {
          reason = '回复格式无效'
          break
        }
        text = reply.data.message
        if (reply.data.status !== input.result.status || reply.data.effect !== input.result.effect) {
          correction = {
            draft: text,
            difference: '状态或实际变化不符，以 result.status 与 result.effect 为准',
          }
          continue
        }
      }
      const verdict = await matchesProjection(model, result, input, text)
      if (verdict === true) {
        result.message_source = 'personal'
        result.message = text
        if (question) event(result.trace, 'decision', 'Personal 提问 · ' + question.step)
        break
      }
      if (typeof verdict !== 'string') break
      correction = { draft: text, difference: verdict }
    }
  } catch {
    reason = '结果回复不可用'
  }
  const ok = result.message_source === 'personal'
  event(result.trace, 'decision', ok ? 'Personal 结果正文' : '仅系统状态 · ' + reason, ok)
  try {
    store.attachReply(result)
    return result
  } catch {
    return original
  }
}
