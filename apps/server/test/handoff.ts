// Tests of downstream Builder behavior previously relied on implicit routing.
// Supply a separate scripted Personal decision; the original Builder queue,
// budgets, and assertions remain scoped to the role under test.
export function handoff(operation = 'create', destination = 'unspecified', changes = undefined, calls = {}) {
  return {
    name: 'offline-handoff',
    enabled: () => true,
    async complete(messages) {
      const checked = JSON.parse(messages[1].content).review && fixtureDecision(messages, false, calls)
      if (checked) return checked
      const c = JSON.parse(messages[1].content)
      const op =
        operation === 'selected'
          ? c.requested_operation !== 'auto'
            ? c.requested_operation
            : c.current.selected
              ? 'modify'
              : 'create'
          : operation
      return scripted(
        {
          role: 'assistant',
          content: JSON.stringify({
            kind: 'build',
            operation: op,
            ...calls.build,
            ...calls[op],
            ...(op === 'modify' ? { target: c.current.selected ?? c.apps[0]?.ref } : {}),
            scope: 'save',
            destination,
            ...(op === 'modify' && changes ? { changes } : {}),
            evidence: c.request,
          }),
        },
        calls,
      )
    },
  }
}

// Explicit offline semantic inputs. No parsing of the test utterance.
export function paramDecision(text, target, duration, ref = 'A1') {
  return {
    role: 'assistant',
    content: JSON.stringify({
      kind: 'build',
      operation: 'modify',
      target: ref,
      scope: 'save',
      evidence: text,
      adjustments: [
        ...(target != null ? [{ role: 'target', value: target }] : []),
        ...(duration != null ? [{ role: 'duration', value: duration }] : []),
      ],
    }),
  }
}
export function paramConsent(quote, ok = true) {
  return {
    role: 'assistant',
    content: JSON.stringify({
      action: ok ? 'edit' : 'none',
      quote,
      reference: 'presented',
      unconditional: true,
      unchanged: true,
    }),
  }
}
export function paramModel(...pairs) {
  return {
    name: 'offline-adjustment',
    enabled: () => true,
    async complete(messages) {
      const input = JSON.parse(messages[1].content)
      if (input.candidate) return fixtureDecision(messages, false)
      if (input.review === 'consent') return paramConsent(input.request)
      const [t, d, ref] = pairs.shift()
      return paramDecision(input.request, t, d, ref)
    },
  }
}

// Offline scenarios separate explicit UI choices, comparison, and primary decisions.
// Each test can inject disagreement, unavailability or a stale quotation.
export function fixtureDecision(messages, tools, calls = {}) {
  const input = JSON.parse(messages[1].content)
  if (input.review === 'comparison' && input.candidate) {
    if (tools) throw Error('candidate review must be read-only')
    calls.candidates ??= []
    calls.candidates.push(input)
    const bindings = Object.keys(input.candidate.input_bindings).filter((k) => k !== 'back')
    assert.deepEqual(
      input.samples.map((x) => x.input),
      bindings,
    )
    assert(input.samples.every((x) => x.view && Array.isArray(x.records)))
    if (input.operation === 'modify') assert.equal(input.prior.app_id, input.candidate.app_id)
    // Independently execute each advertised input. This is evidence of technical
    // fidelity only. Semantic disagreement is injected explicitly by callers.
    const version = prepareVersion({
      app_id: input.candidate.app_id,
      revision: input.samples[0]?.view.revision ?? 1,
      config: input.candidate,
    })
    assert(version.ok)
    const verdict = calls.verdicts?.shift() ?? {
      consistent: input.samples.every((sample) => {
        const rt = createRuntime(version.value, () => 0)
        const f = rt.dispatch(sample.input)
        const reopened = createRuntime(version.value, () => 0, rt.snapshot()).snapshot().state
        assert.equal(sample.from, 'fresh_snapshot')
        const expected = JSON.parse(JSON.stringify(f.view))
        if (input.candidate.data) {
          assert.equal(expected.data.status, 'unavailable')
          assert.equal(input.data_binding.simulation.network, 'not_requested')
          assert.deepEqual(input.data_binding.query, input.candidate.data)
          assert.equal(input.versions.candidate_app_revision, expected.revision)
          delete expected.data
          for (const [slot, x] of Object.entries(expected.slots)) {
            if (x.type !== 'Data') continue
            assert.equal(x.display, '—')
            assert.equal(x.time, '')
            assert(input.data_binding.display.some((field) => field.slot === slot && field.field === x.field))
            delete x.display
            delete x.time
          }
        }
        assert.deepEqual(sample.view, expected)
        assert.deepEqual(sample.records, JSON.parse(JSON.stringify(f.records)))
        assert.deepEqual(
          sample.after_input,
          JSON.parse(JSON.stringify({ values: f.state.values, checked: f.state.checked })),
        )
        assert.deepEqual(
          sample.after_reopen,
          JSON.parse(JSON.stringify({ values: reopened.values, checked: reopened.checked })),
        )
        return true
      }),
    }
    return { role: 'assistant', content: JSON.stringify(verdict) }
  }
  if (input.review === 'memory_context')
    return {
      role: 'assistant',
      content: JSON.stringify({
        refs: calls.scopes
          ? input.labels.flatMap(({ scope }, i) => (calls.scopes.includes(scope) ? [i] : []))
          : input.labels.map((_, i) => i),
      }),
    }
  if (!tools && !input.review && input.actions && ['create', 'modify'].includes(input.requested_operation)) {
    const op = input.requested_operation
    return scripted(
      {
        role: 'assistant',
        content: JSON.stringify({
          kind: 'build',
          operation: op,
          ...(op === 'modify' ? { target: input.current.selected ?? input.apps[0]?.ref } : {}),
          ...calls.build,
          destination: 'unspecified',
          scope: 'save',
          evidence: input.request,
        }),
      },
      calls,
      input,
    )
  }
  if (input.review !== 'brief') return
  if (tools) throw Error('review must not have tools')
  const verdict = calls.adjustmentConflict ?? 'none'
  delete calls.adjustmentConflict
  return {
    role: 'assistant',
    content: JSON.stringify({
      ...calls.audit,
      quote: input.request,
      effect: input.effect,
      conflict: verdict,
    }),
  }
}

// Test-only Builder repair fixture. Check both the rejected draft and the
// actual reachable rows of the supplied correction, not just its JSON.
import { createRuntime, prepareVersion } from '@lensforge/core'
import { materialIssue } from '../src/material.ts'
import assert from 'node:assert/strict'
export function repairedPages(raw, source, items) {
  const literal = { mode: 'verbatim', body: items.join('\n'), separate: true }
  let at = 0
  for (const item of items) {
    const i = source.indexOf(item, at)
    assert(i >= 0)
    at = i + item.length
  }
  const check = (config) => {
    const v = prepareVersion({ config, app_id: config.app_id, revision: 1 })
    assert.ok(v.ok, JSON.stringify(v.issues))
    return materialIssue(v.value, literal)
  }
  assert.equal(check(raw)?.code, 'material_mismatch')
  const config = structuredClone(raw)
  config.state.cards.initial.forEach((x, i) => (x.text = items[i]))
  assert.equal(check(config), undefined)
  return { config }
}
export function coversRows(fragment, rows) {
  const { config } = structuredClone(travel)
  config.state.bag.initial = rows.map((text, i) => ({ text, id: 'item' + i }))
  const v = prepareVersion({ ...travel, config })
  assert(v.ok)
  return !materialIssue(v.value, {
    mode: 'enumeration',
    agreed: fragment.split('、'),
    fragment,
    checklist: true,
  })
}
import { travel } from '@lensforge/core/fixtures'

// Encode the scenario's semantic input on the FIRST decision. No second
// opinion is silently supplied for ordinary chat, tools, or authorization.
export function scripted(reply, calls, input) {
  if (!reply?.content) return reply
  let d
  try {
    d = JSON.parse(reply.content)
  } catch {
    return reply
  }
  if (!d?.kind)
    return d?.opportunity
      ? { ...reply, content: JSON.stringify({ ...d, assessment: { status: 'supported', ...calls.offer } }) }
      : reply
  if (['action', 'memory', 'build', 'open_app'].includes(d.kind)) {
    if (d.kind === 'build') {
      if (input?.request && !d.evidence && !d.scope) {
        d.scope = 'save'
      }
      const a = calls.audit ?? {}
      if (a.items) d.brief = { ...d.brief, items: a.items }
      if (a.record_each) d.record_each = true
      if (a.missing) d.material = 'missing'
      if (calls.separate) d.separate = true
      if (calls.destination) {
        d.destination = calls.destination
        delete d.exclude
      }
      if (a.source && !d.environment) d.source = a.source
    }
    if (d.kind === 'action' && calls.audit?.note_result) d.payload ??= calls.audit.note_result
  }
  if (['answer', 'clarify'].includes(d.kind)) {
    if (d.opportunity) d.assessment ??= { status: 'supported', ...calls.offer }
  }
  calls.delivered ??= []
  calls.delivered.push(structuredClone(d))
  return { ...reply, content: JSON.stringify(d) }
}
