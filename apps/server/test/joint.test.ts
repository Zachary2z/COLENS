import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '@lensforge/core'
import { travel } from '@lensforge/core/fixtures'
import { Store } from '../src/store.ts'
import { createApi } from '../src/http.ts'

const rows = ['关窗', '锁柜', '还钥匙']
const goal = '每天闭馆要关窗、锁柜、还钥匙，我拿着一叠书经常会漏一步。'
const answer = {
  kind: 'answer',
  relation: 'switch',
  message: '可以在眼镜上一项项勾掉。',
  opportunity: {
    goal: 'S1',
    difficulty: 'S2',
    plan: {
      need: '闭馆核对',
      action: 'create',
      capabilities: ['list'],
      brief: '逐项勾选闭馆清单',
      benefit: '拿着书也能核对',
    },
  },
  invite: { operation: 'create' },
  assessment: { status: 'supported', purpose_match: false, missing: false },
}
const preview = {
  kind: 'build',
  scope: 'preview',
  destination: 'device',
  operation: 'create',
  brief: { items: rows },
  record_each: false,
}
function harness(t) {
  const store = new Store(':memory:'),
    contexts = [],
    queue = []
  const send = (x) => ({ role: 'assistant', content: JSON.stringify(x) })
  const model = {
    name: 'isolated',
    enabled: () => true,
    resultReplies: true,
    async complete(m) {
      const x = JSON.parse(m[1].content)
      contexts.push(x)
      if (x.result)
        return send({
          status: x.result.status,
          effect: x.result.effect,
          message: '离线回执',
        })
      if (x.new_id) {
        const c = structuredClone(travel.config)
        c.app_id = x.new_id
        c.state.bag.initial = rows.map((text, i) => ({
          id: 'i' + i,
          text,
          checked: false,
        }))
        return send({ kind: 'create', config: c })
      }
      if (x.review === 'comparison') {
        assert.deepEqual(x.visible_content[0].items, rows)
        assert(x.available_operations.includes('list.toggle'))
        assert(!x.available_operations.includes('list.reset'))
        return send({ consistent: true })
      }
      const next = queue.shift()
      if (!next) throw Error('no scripted decision')
      return send(typeof next === 'function' ? next(x) : next)
    },
  }
  const api = createApi(store, { model })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const post = async (path, payload, status = 200) => {
    const r = await api.inject({
      method: 'POST',
      url: '/api/' + path,
      payload,
    })
    assert.equal(r.statusCode, status, r.body)
    return r.json()
  }
  return {
    store,
    contexts,
    queue,
    post,
    check: () => post('proactive/check', { idle: true }),
    say: (text, ...actions) => {
      queue.push(...actions)
      return post('chat', { text, intent: 'auto' })
    },
  }
}
const response =
  (action) =>
  ({ opportunity: o }) => ({
    kind: 'suggestion',
    id: o.id,
    revision: o.revision,
    action,
  })
test('new topic retires the previous grant, one opportunity, chat try and explicit save use the actual preview only once', async (t) => {
  const s = harness(t)
  await s.say('做一个逐页阅读器，稿件稍后给。', {
    kind: 'build',
    scope: 'save',
    operation: 'create',
    material: 'missing',
  })
  assert(s.store.latest().pending_task)
  const r = await s.say(goal, answer)
  assert.equal(r.kind, 'answer', JSON.stringify(r.trace))
  assert.equal(r.pending_task, undefined)
  const card = (await s.check()).suggestion
  assert.equal(card.status, 'offered')
  const result = await s.say('先试试看。', response('try'))
  assert.equal(result.kind, 'answer', JSON.stringify(result.trace))
  const p = (await s.check()).suggestion
  assert.equal(p.id, card.id)
  assert.equal(p.status, 'preview')
  assert.equal(s.contexts.at(-1).result.isolated_preview, true)
  assert.equal(s.contexts.at(-1).result.effect, 'none')
  assert.equal(s.store.list().length, 0)
  const rt = createRuntime(p.preview.candidate, () => 0)
  assert.deepEqual(rt.dispatch('primary').state.checked.bag, ['i0'])
  const approval = {
    action: 'save',
    reference: 'presented',
    unconditional: true,
    unchanged: true,
  }
  const saved = await s.say('就把刚才试的那版保存吧。', response('accept'), approval)
  assert.equal(saved.kind, 'created', JSON.stringify(saved.trace))
  assert.deepEqual(saved.version, p.preview.candidate)
  await s.post('proactive/feedback', { action: 'accept', id: p.id, revision: p.revision }, 409)
  assert.equal(s.store.entries(saved.version.app_id).length, 1)
  assert.equal(s.store.list().length, 1)
})
test('rejected decision cannot consume user material, guessed excerpts fail, exact rows can preview without a successful previous task', async (t) => {
  const s = harness(t)
  const broken = await s.say(goal, { kind: 'build', operation: 'unknown' })
  assert.equal(broken.kind, 'clarify')
  await s.say('给我看下效果', {
    ...preview,
    materials: [{ ref: 'H1', speaker: 'user', quote: '虚构来源' }],
  })
  assert.equal(s.contexts.filter((x) => x.new_id).length, 0)
  const r = await s.say('内容用之前说的三项就行，先不保存。', preview)
  assert.equal(r.kind, 'answer', JSON.stringify(r.trace))
  const build = s.contexts.find((x) => x.new_id)
  assert.equal(build.commission.scope, 'preview')
  assert.deepEqual(build.commission.effective.citations, [{ ref: 'H1', speaker: 'user', quote: goal }])
  const { suggestion: p } = await s.check()
  assert.equal(p.status, 'preview')
  assert.equal((await s.say('先不要了。', response('reject'))).kind, 'cancelled')
  await s.post('proactive/feedback', { id: p.id, revision: p.revision, action: 'accept' }, 409)
  assert.equal(s.store.list().length, 0)
})
test('an unsuccessful user turn is citable but not consent, and an answer with no basis stays quiet', async (t) => {
  const s = harness(t)
  await s.say('晚霞为什么会是红色？', {
    kind: 'answer',
    message: '与光的散射有关。',
  })
  assert.equal((await s.check()).status, 'quiet')
  await s.say(goal, { kind: 'unknown' })
  const r = await s.say('用刚才的条目', {
    ...preview,
    destination: 'web',
    scope: 'save',
    materials: [{ ref: 'H2', speaker: 'user', quote: goal }],
  })
  assert.equal(r.kind, 'clarify')
  assert(r.pending_task)
  assert(!s.contexts.some((x) => x.new_id))
  assert.equal(s.store.list().length, 0)
})

test('final order follows the revision, each supplied span can only contribute once', async (t) => {
  const s = harness(t)
  const original = '锁柜之前要先关电脑。'
  await s.say(original, { kind: 'answer', message: '知道了。' })
  const materials = [{ ref: 'H1', speaker: 'user', quote: original }]
  const text = '末尾再加还钥匙，开头放关窗，去掉关电脑。先试用。'
  const result = await s.say(text, { ...preview, materials })
  assert.equal(result.kind, 'answer', JSON.stringify(result.trace))
  assert.deepEqual(
    (await s.check()).suggestion.preview.candidate.config.state.bag.initial.map((x) => x.text),
    rows,
  )
  assert.equal(s.store.list().length, 0)
  const { groundedItems } = await import('../src/material.ts')
  assert.equal(groundedItems(['甲', '乙', '甲乙'], ['甲乙']), false)
  assert.equal(groundedItems(['两', '两件'], ['两件和两']), true)
  assert.equal(groundedItems(['前后', '中间字'], ['前中间字后']), false)
})

test('review separates a moving viewport from inaccessible collection entries', async () => {
  const { runtimeEvidence } = await import('../src/effects.ts')
  const version = structuredClone(travel)
  version.config.state.bag.initial = ['甲', '乙', '丙', '丁', '戊', '己'].map((text, i) => ({
    text,
    id: 'x' + i,
    checked: false,
  }))
  const probe = runtimeEvidence(version).find((x) => x.navigation)
  assert(probe)
  const runtime = createRuntime(version, () => 0)
  for (const { count, focus } of probe.navigation) {
    const view = runtime.dispatch(probe.input).view
    const list = Object.values(view.slots).find((x) => x.type === 'List')
    assert.equal(list.position, count + 1)
    assert.deepEqual(
      focus[0].visible_ids,
      list.rows.map((x) => x.id),
    )
  }
  assert.equal(probe.navigation.at(-1).focus[0].title, '己')
})

test('goal assessment has one meaning at either level, conflicts cannot produce a card', async (t) => {
  const { assessment, opportunity, message } = answer
  for (const outer of [undefined, assessment, { status: 'unsupported' }]) {
    const s = harness(t)
    const r = await s.say(goal, {
      kind: 'answer',
      message,
      opportunity: { ...opportunity, assessment },
      assessment: outer,
    })
    assert.equal(r.kind, 'answer')
    assert.equal((await s.check()).status, outer?.status === 'unsupported' ? 'quiet' : 'offered')
    assert.equal(s.store.list().length, 0)
  }
})
