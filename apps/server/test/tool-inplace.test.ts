import assert from 'node:assert/strict'
import test from 'node:test'
import { coffee } from '@lensforge/core/fixtures'
import { createApi } from '../src/http.ts'
import { Store, trace } from '../src/store.ts'
import { observations, discovery } from '../src/evidence.ts'

test('in-place POST /tools/action: counter 3->6, timer pause/resume, 0 turns/models, trustworthy observations, 409 conflicts, model-off, and Demo Lab isolation', async (t) => {
  let now = 1797900000000
  const store = new Store(':memory:', () => now)
  let modelCalls = 0
  let seenToolsInChat: any = null
  const personal = {
    name: 'offline-personal',
    enabled: () => true,
    async complete(messages: any[]) {
      modelCalls++
      const parsed = JSON.parse(messages.at(-1).content)
      seenToolsInChat = parsed.tools
      return { role: 'assistant' as const, content: JSON.stringify({ kind: 'answer', message: '看到最新数值' }) }
    },
  }
  const api = createApi(store, { personalModel: personal, builderModel: personal })
  t.after(async () => {
    await api.close()
    store.db.close()
  })

  // 1. Create two counters and one timer via /api/chat tool start
  const startA = (
    await api.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { text: '开始计数A', tool: { kind: 'counter', op: 'start', value: 3, label: '喝水' } },
    })
  ).json()
  assert.equal(startA.kind, 'answer')
  const toolA = startA.tools[0]
  assert.equal(toolA.value, 3)
  assert.equal(toolA.revision, 1)

  const startB = (
    await api.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { text: '开始计数B', tool: { kind: 'counter', op: 'start', value: 10, label: '深蹲' } },
    })
  ).json()
  const toolB = startB.tools[0]

  const startT = (
    await api.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { text: '开始倒计时', tool: { kind: 'timer', op: 'start', duration_sec: 90, label: '拉伸' } },
    })
  ).json()
  const timer0 = startT.tools[0]

  const turnsBefore = store.history().length
  const latestBefore = store.latest()?.id
  assert.equal(modelCalls, 0)

  // 2. Click +1 three times on counter A via POST /api/tools/action -> 3 -> 4 -> 5 -> 6
  let curA = toolA
  for (const expectedVal of [4, 5, 6]) {
    now += 1000
    const res = await api.inject({
      method: 'POST',
      url: '/api/tools/action',
      payload: { id: curA.id, revision: curA.revision, action_id: 'add' },
    })
    assert.equal(res.statusCode, 200, res.body)
    curA = res.json()
    assert.equal(curA.value, expectedVal)
    assert.equal(curA.revision, expectedVal - 2)
  }
  assert.equal(curA.value, 6)
  assert.equal(curA.revision, 4)

  // Zero new chat turns, store.latest() untouched, zero model calls, counter B untouched!
  assert.equal(store.history().length, turnsBefore)
  assert.equal(store.latest()?.id, latestBefore)
  assert.equal(modelCalls, 0)
  const listAfter = (await api.inject({ method: 'GET', url: '/api/tools' })).json()
  assert.equal(listAfter.find((x: any) => x.id === toolA.id).value, 6)
  assert.equal(listAfter.find((x: any) => x.id === toolB.id).value, 10)

  // 3. Trustworthy observations: 3 change events for counter A (source === 'studio.tool'), NOT treated as 3 creates!
  const obs = observations(store)
  const aAddObs = obs.filter((o) => o.instance === toolA.id && o.op === 'counter.add')
  assert.equal(aAddObs.length, 3)
  assert(aAddObs.every((o) => o.source === 'studio.tool' && o.created === false))
  const disc = discovery(store)
  assert(disc.recent?.some((r) => r.source === 'studio.tool' && r.op === 'counter.add'))

  // 4. Stale revision, duplicate replay, unauthorized action_id ('start'/'set'/'query') -> 409 & zero extra observations!
  const obsCountBeforeErr = observations(store).length
  for (const bad of [
    { id: curA.id, revision: 1, action_id: 'add' }, // stale revision
    { id: curA.id, revision: 3, action_id: 'add' }, // already consumed revision
    { id: curA.id, revision: curA.revision, action_id: 'start' }, // unauthorized action
    { id: curA.id, revision: curA.revision, action_id: 'set' }, // arbitrary set disallowed
    { id: curA.id, revision: curA.revision, action_id: 'query' }, // query disallowed
  ]) {
    const r = await api.inject({ method: 'POST', url: '/api/tools/action', payload: bad })
    assert.equal(r.statusCode, 409, JSON.stringify(bad))
  }
  assert.equal(observations(store).length, obsCountBeforeErr)
  assert.equal(store.history().length, turnsBefore)

  // 5. Timer pause & resume in-place (0 turns, 0 model calls)
  now += 5000
  const paused = (
    await api.inject({
      method: 'POST',
      url: '/api/tools/action',
      payload: { id: timer0.id, revision: timer0.revision, action_id: 'pause' },
    })
  ).json()
  assert.equal(paused.status, 'Paused')
  assert.equal(paused.revision, 2)
  assert.equal(store.history().length, turnsBefore)

  now += 2000
  const resumed = (
    await api.inject({
      method: 'POST',
      url: '/api/tools/action',
      payload: { id: paused.id, revision: paused.revision, action_id: 'resume' },
    })
  ).json()
  assert.equal(resumed.status, 'Running')
  assert.equal(resumed.revision, 3)
  assert.equal(store.history().length, turnsBefore)
  assert.equal(modelCalls, 0)

  // 6. Demo Lab isolation: normal space tool ID rejected in /api/sim/tools/action (409), sim tool works independently!
  const crossSpace = await api.inject({
    method: 'POST',
    url: '/api/sim/tools/action',
    payload: { id: curA.id, revision: curA.revision, action_id: 'add' },
  })
  assert.equal(crossSpace.statusCode, 409)
  const simStart = (
    await api.inject({
      method: 'POST',
      url: '/api/sim/chat',
      payload: { text: '模拟计数', tool: { kind: 'counter', op: 'start', value: 1 } },
    })
  ).json()
  const simTool = simStart.tools[0]
  const simInc = await api.inject({
    method: 'POST',
    url: '/api/sim/tools/action',
    payload: { id: simTool.id, revision: simTool.revision, action_id: 'add' },
  })
  assert.equal(simInc.statusCode, 200)
  assert.equal(simInc.json().value, 2)
  // Normal space counter A still 6
  assert.equal(store.tool(toolA.id)?.kind === 'counter' && (store.tool(toolA.id) as any).value, 6)

  // 7. Subsequent natural-language chat sees latest counter value (6) in Personal context!
  const chatRes = (
    await api.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { text: '我现在喝了几杯水？', intent: 'auto', seen_turn_id: latestBefore },
    })
  ).json()
  assert.equal(chatRes.kind, 'answer')
  assert.equal(seenToolsInChat?.some((x: any) => x.label === '喝水' && x.value === 6), true)
})

test('in-place POST /tools/action works when model is disabled', async (t) => {
  const store = new Store(':memory:')
  const offModel = { name: 'off', enabled: () => false, async complete() { throw new Error('should not call') } }
  const api = createApi(store, { personalModel: offModel, builderModel: offModel })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const started = (
    await api.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { text: '计数', tool: { kind: 'counter', op: 'start', value: 2 } },
    })
  ).json()
  const tool = started.tools[0]
  const res = await api.inject({
    method: 'POST',
    url: '/api/tools/action',
    payload: { id: tool.id, revision: tool.revision, action_id: 'add' },
  })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().value, 3)
  assert.equal(store.history().length, 1)
})

test('review cards (edit & memory): seen_turn_id checked for both cancel and accept across current/blank/older; original card stays submittable after rejection', async (t) => {
  const now = Date.now()
  for (const subject of ['edit', 'memory'] as const) {
    for (const action of ['cancel', 'accept'] as const) {
      for (const from of ['current', 'blank', 'older'] as const) {
        const store = new Store(':memory:', () => now)
        const personalQueue: any[] = []
        const builderQueue: any[] = []
        const model = (queue: any[]) => ({
          name: 'offline',
          enabled: () => true,
          async complete(messages: any[]) {
            let input: any = null
            try {
              input = JSON.parse(messages[1]?.content ?? '')
            } catch {
              input = null
            }
            if (input?.review === 'consent') {
              return {
                role: 'assistant' as const,
                content: JSON.stringify({
                  quote: input.request,
                  action: subject,
                  reference: 'presented',
                  unchanged: true,
                  unconditional: true,
                }),
              }
            }
            if (input?.review === 'comparison') {
              return { role: 'assistant' as const, content: JSON.stringify({ consistent: true }) }
            }
            if (input?.result) {
              return {
                role: 'assistant' as const,
                content: JSON.stringify({
                  status: input.result.status,
                  effect: input.result.effect,
                  message: input.result.detail ?? 'ok',
                }),
              }
            }
            const next = queue.shift()
            assert(next, `unexpected model call for ${subject}/${action}/${from}`)
            return next
          },
        })
        const api = createApi(store, { personalModel: model(personalQueue), builderModel: model(builderQueue) })
        t.after(async () => {
          await api.close()
          store.db.close()
        })
        const post = async (url: string, payload: any) =>
          (await api.inject({ method: 'POST', url, payload })).json()

        const { app_id, config } = coffee
        if (subject === 'edit') store.save(coffee, trace())

        personalQueue.push({ role: 'assistant', content: JSON.stringify({ kind: 'answer', message: '你好！' }) })
        const initial = await post('/api/chat', { text: '你好', seen_turn_id: null })

        if (subject === 'edit') {
          personalQueue.push({
            role: 'assistant',
            content: JSON.stringify({
              kind: 'build',
              operation: 'modify',
              target: 'A1',
              scope: 'save',
              evidence: '修改标题',
            }),
          })
          builderQueue.push(
            {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_app', arguments: JSON.stringify({ app_id }) } }],
            },
            { role: 'assistant', content: JSON.stringify({ kind: 'modify', message: '修改', config: { ...config, name: '慢慢来' } }) },
          )
        } else {
          personalQueue.push({
            role: 'assistant',
            content: JSON.stringify({ kind: 'memory', action: 'set', data: { scope: '绘图', key: '单位', value: '厘米' } }),
          })
        }
        const offer = await post(
          '/api/chat',
          subject === 'edit'
            ? { text: '修改标题', intent: 'modify', app_id, seen_turn_id: initial.id }
            : { text: '记住绘图单位默认用厘米。', intent: 'auto', seen_turn_id: initial.id },
        )
        assert.equal(offer.kind, subject === 'memory' ? 'answer' : 'confirm', `${subject} offer: ${JSON.stringify(offer.message)}`)
        const retained = () =>
          subject === 'edit'
            ? store.pending().length
            : (store.db.prepare('select count(*) as n from memory_reviews').get() as any).n
        assert.equal(retained(), 1)

        personalQueue.push({ role: 'assistant', content: JSON.stringify({ kind: 'resolve', subject, action }) })
        const res = await post('/api/chat', {
          text: action === 'cancel' ? '取消吧' : '确认吧',
          intent: 'auto',
          seen_turn_id: from === 'blank' ? null : from === 'older' ? initial.id : offer.id,
        })

        if (from === 'current') {
          assert.equal(retained(), 0, `${subject} ${action} ${from} should consume pending card`)
          if (action === 'accept') {
            if (subject === 'edit') assert.equal(store.read(app_id).revision, 2)
            else assert.equal((await (await api.inject({ method: 'GET', url: '/api/preferences' })).json()).length, 1)
          } else {
            if (subject === 'edit') assert.equal(store.read(app_id).revision, 1)
            else assert.equal((await (await api.inject({ method: 'GET', url: '/api/preferences' })).json()).length, 0)
          }
        } else {
          assert.equal(res.kind, 'clarify', `${subject} ${action} ${from} must reject`)
          assert(res.trace.events.some((e: any) => e.detail === 'stale_context'))
          assert.equal(retained(), 1, `${subject} ${action} ${from} must retain pending card`)
          // Original card MUST still be submittable!
          if (subject === 'edit') {
            const accepted = await post('/api/confirm', { proposal_id: offer.proposal.id, accept: true })
            assert.equal(accepted.kind, 'modified')
            assert.equal(store.read(app_id).revision, 2)
          } else {
            const accepted = await post('/api/preferences', { review_id: offer.memory_review.id, accept: true })
            assert.equal(Array.isArray(accepted), true)
            assert.equal(accepted.length, 1)
          }
        }
      }
    }
  }
})
