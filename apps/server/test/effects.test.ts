import assert from 'node:assert/strict'
import test from 'node:test'
import { createRuntime, prepareVersion } from '@lensforge/core'
import { coffee, gallery, travel } from '@lensforge/core/fixtures'
import { validateCandidate, normalizeCreation, chat } from '../src/agent.ts'
import { trace, Store } from '../src/store.ts'
function gate(param = false) {
  const v = structuredClone(gallery)
  const c = v.config
  const bound = param ? { param: 'capacity' } : 6
  if (param) c.params.capacity = 6
  else delete c.params.capacity
  c.state.visitors.max = bound
  c.actions.enter.steps[0].value = 2
  c.actions.enter.steps.push({
    op: 'alert.show',
    message: '已满',
    auto_dismiss_ms: 2000,
    when: { key: 'visitors', op: 'eq', value: bound },
  })
  delete c.required_capabilities
  return prepareVersion(v).value
}
test('constant and parameter caps, re-entry after decrement, explicit replay, no silent edit normalization', () => {
  for (const param of [true, false]) {
    const v = gate(param)
    assert.equal(validateCandidate(v).issues.at(-1).code, 'repeated_completion')
    assert.equal(v.config.actions.enter.when, undefined)
    const fixed = normalizeCreation(v, trace()).value
    assert.ok(validateCandidate(fixed).ok)
    let now = 0
    const rt = createRuntime(fixed, () => now)
    rt.dispatch('primary')
    rt.dispatch('primary')
    assert.equal(rt.dispatch('primary').view.alert, '已满')
    now += 5000
    assert.equal(rt.dispatch('primary').view.alert, undefined)
    rt.dispatch('previous')
    assert.equal(rt.dispatch('primary').view.alert, '已满')
    const again = normalizeCreation(v, trace(), true).value
    assert.equal(again.config.actions.enter.when, undefined)
    assert.ok(validateCandidate(again, { replay: true }).ok)
  }
})
test('mixed use stays intact and requires clarification, independent replay and timer reset stay legal', () => {
  const v = gate()
  v.config.actions.enter.steps.push({ op: 'state.increment', key: 'groups', value: 1 })
  const changed = normalizeCreation(v, trace()).value
  assert.equal(changed.config.actions.enter.when, undefined)
  assert.ok(!validateCandidate(changed).ok)
  assert.ok(validateCandidate(coffee).ok)
  const clean = gate()
  clean.config.actions.group.steps = [{ op: 'alert.show', message: '重播', auto_dismiss_ms: 2000 }]
  assert.ok(validateCandidate(normalizeCreation(clean, trace()).value).ok)
})
test('boundary returns block later effects only when no cursor can reach them', () => {
  const v = structuredClone(travel)
  const a = v.config.actions.forward
  a.steps.push({ op: 'list.toggle', key: 'bag' })
  assert.ok(validateCandidate(v).ok)
  v.config.state.bag.initial.length = 1
  assert.equal(validateCandidate(v).issues.at(-1).code, 'blocked_effect')
  const c = structuredClone(coffee)
  c.config.state.steps.initial.length = 1
  assert.ok(validateCandidate(c).issues.some((i) => i.code === 'blocked_effect'))
  assert.ok(validateCandidate(coffee).ok)
})
test('offline decision double: incomplete markdown, grounded timing and ordinary timing discussion', async () => {
  const plan = {
    need: '排练提示',
    brief: '分段计时并显示内容',
    benefit: '减少分心',
    action: 'create',
    capabilities: ['steps', 'timer'],
  }
  async function run(text, message, offer = false, consistent = true) {
    const s = new Store(':memory:')
    try {
      return await chat(
        s,
        { text },
        {
          enabled: () => true,
          name: 'offline',
          async complete(m) {
            if (JSON.parse(m[1].content).result?.kind === 'discussion')
              return { role: 'assistant', content: JSON.stringify({ consistent }) }
            return {
              role: 'assistant',
              content: JSON.stringify({
                kind: 'answer',
                effect: consistent ? 'none' : 'claimed',
                message,
                ...(offer && {
                  assessment: { status: 'supported' },
                  opportunity: { goal: 'S1', difficulty: 'S2', plan },
                }),
              }),
            }
          },
        },
      )
    } finally {
      s.db.close()
    }
  }
  assert.equal((await run('怎么排练？', '两个方法：\n1. **通过', false, false)).kind, 'clarify')
  assert.equal((await run('怎么排练？', '可以用**计时器**。')).kind, 'answer')
  assert.equal((await run('怎么排练？', '比如用倒计时来控制节奏。')).kind, 'answer')
  assert.equal((await run('我要看乐谱，翻纸很费事', '我建议逐步计时。', true, false)).kind, 'clarify')
  assert.equal((await run('我要每段计时60秒，手动看表分心', '我建议逐步计时。', true)).kind, 'answer')
})
