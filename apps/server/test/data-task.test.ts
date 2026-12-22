import { gameReplay } from '../src/gameReplay.ts'
import { fixtureDecision, scripted } from './handoff.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime, projectData } from '@lensforge/core'
import { createApi } from '../src/http.ts'
import { Store, trace } from '../src/store.ts'

const basic = {
  kind: 'build',
  operation: 'create',
  destination: 'unspecified',
  scope: 'save',
}
const build = { ...basic, source: 'bdl-nba' }
const basicDevice = { ...basic, destination: 'device' }
const temp = { id: 'temperature_2m', quote: '气温' },
  hu = { id: 'relative_humidity_2m', quote: '湿度' },
  speed = { id: 'wind_speed_10m', quote: '风速' }
const weather = (...fields) => ({ ...basic, source: 'open-meteo', fields })
const score = { ...build, fields: [{ id: 'score', quote: '比分' }] },
  scoreDevice = { ...score, destination: 'device' }
const wind = weather(speed),
  pairFields = weather(temp, speed),
  windDevice = { ...wind, destination: 'device' }
const device = { ...build, destination: 'device' }
const supply = (subject, scope) => ({
  scope,
  kind: 'resume_builder',
  relation: 'supply',
  subject,
})
const clickOpt = async (s, r, label?: string) => {
  const opt = label ? r.option_items?.find((o) => o.label === label) : r.option_items?.[0]
  if (opt) {
    const { label: _l, ...selection } = opt
    return s.send('chat', { intent: 'auto', text: opt.label, selection })
  }
  return s.chat(label ?? r.suggestions[0])
}
const approve = async (s, r) => {
  assert.equal(r.kind, 'clarify')
  assert.deepEqual(s.store.list(), [])
  return clickOpt(s, r)
}
const answer = (message) => ({ kind: 'answer', message })
const nba = { source: 'bdl-nba', team: 'PHI', mode: 'latest' }
const city = { source: 'open-meteo', city: '深圳' }
function draft(data = nba, fields = ['matchup', 'score']) {
  const pair = fields.length === 2
  return {
    kind: 'create',
    message: '候选',
    config: {
      schema_version: '1.0',
      app_id: 'viewer',
      name: '随身信息',
      data,
      layout: { preset: pair ? 'dual_metric' : 'single_focus' },
      components: Object.fromEntries(
        fields.map((field, i) => [
          'item' + i,
          {
            type: 'Data',
            slot: pair ? ['left', 'right'][i] : 'content',
            field,
          },
        ]),
      ),
      state: {},
      actions: { fetch: { label: '刷新', steps: [{ op: 'data.refresh' }] } },
      input_bindings: { primary: 'fetch' },
    },
  }
}
// Offline decisions only. Fastify, both SQLite stores, guards and Core are real.
function setup(t, personal, output = draft(), sim = false, compose = undefined, reviewVerdict = false, nbaTransport = undefined) {
  let nextReview,
    consistent = true
  const store = new Store(':memory:'),
    calls = []
  const model = (role) => ({
    name: 'offline-' + role,
    enabled: () => true,
    resultReplies: !!compose,
    async complete(m, tools, report, signal) {
      const checked = personal[0]?.effect ? undefined : fixtureDecision(m, tools, calls)
      if (checked) return checked
      const body = JSON.parse(m[1].content)
      calls.push({
        role,
        body,
        system: m[0].content,
        continuation:
          m.length > 2 && m.at(-1).content?.startsWith('{') ? JSON.parse(m.at(-1).content) : undefined,
      })
      if (body.review === 'comparison' && body.pending && 'questionVerdict' in calls) {
        assert.equal(tools, false)
        assert.equal(store.db.isTransaction, false)
        return { role: 'assistant', content: JSON.stringify({ consistent: calls.questionVerdict }) }
      }
      if (body.review === 'comparison' && compose && !('consistent' in (personal[0] ?? {}))) {
        assert.equal(tools, false)
        assert.equal(store.db.isTransaction, false)
        return { role: 'assistant', content: JSON.stringify({ consistent: reviewVerdict }) }
      }
      if (body.review === 'consent' && nextReview) {
        const action = nextReview
        nextReview = undefined
        assert.equal(tools, false)
        return {
          role: 'assistant',
          content: JSON.stringify({
            quote: body.request,
            action,
            unchanged: true,
            unconditional: true,
            reference: 'presented',
          }),
        }
      }
      if (body.result && !body.review) {
        const data = await compose({ store, body, tools, signal, role })
        return { role: 'assistant', content: JSON.stringify(data) }
      }
      let response = role === 'builder' ? output : personal.shift()
      if (role === 'personal' && response?.kind) {
        if (response.kind === 'answer' && calls.drafts?.shift())
          response = { ...response, draft: 'collect', source: calls.recoverySource }
        response = JSON.parse(scripted({ content: JSON.stringify(response) }, calls).content)
      }
      assert(response)
      return { role: 'assistant', content: JSON.stringify(response) }
    },
  })
  const api = createApi(store, {
    focusTargets: { web: true, rapp: true, data: true },
    nba: nbaTransport ?? (async () => {
      throw Error('unexpected upstream')
    }),
    personalModel: model('personal'),
    builderModel: model('builder'),
  })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  const send = async (path, payload, status = 200) => {
    const r = await api.inject({
      method: payload ? 'POST' : 'GET',
      url: (sim ? '/api/sim/' : '/api/') + path,
      payload,
    })
    assert.equal(r.statusCode, status, r.body.slice(0, 180))
    return r.json()
  }
  return {
    store,
    calls,
    send,
    reviewNext(action) {
      nextReview = action
    },
    chat: (text, app_id) => send('chat', { intent: 'auto', text, app_id }),
  }
}
const installed = { ...answer('已经装好了。'), effect: 'claimed' }
const request = '我想要一个NBA小组件放到我眼镜上'
test('Demo Lab: faulty answer retains commission; one team reply bypasses false receipt, opens v1 only', async (t) => {
  const s = setup(
    t,
    [answer('你好'), answer('不能装第三方插件。你要哪支球队？'), installed, supply('76人')],
    draft(),
    true,
    undefined,
    false,
    gameReplay().transport,
  )
  s.calls.drafts = [undefined, 'collect']
  s.calls.recoverySource = nba.source
  // Start with an empty library. Supply only the upstream fixture, no seeded replay app.
  assert.equal((await s.send('health')).nba_replay, undefined)
  await s.chat('你好')
  const ask = await s.chat(request)
  assert.equal(ask.kind, 'clarify')
  assert.match(ask.message, /球队/)
  assert.equal(ask.pending_task.request, request)
  assert.deepEqual(await s.send('apps'), [])
  const claimTurn = await s.chat('我想要76人的')
  assert.deepEqual(await s.send('apps'), [])
  assert.equal(claimTurn.kind, 'clarify')
  const done = await s.chat('我想要76人的')
  assert.equal(done.kind, 'created', JSON.stringify(done.trace))
  assert.match(done.message, /模拟.*未同步/)
  assert(!done.pending_task)
  assert.deepEqual(
    s.calls.map((c) => c.role),
    ['personal', 'personal', 'personal', 'personal', 'builder'],
  )
  const input = s.calls.at(-1).body
  assert(input.request.includes(request) && input.request.includes('我想要76人的'))
  assert.equal(input.data_request.subject, 'PHI')
  assert.equal(input.data_request.required_fields, undefined)
  assert(['matchup', 'score'].every((id) => input.data_request.available_fields.includes(id)))
  assert.deepEqual(
    Object.values(done.version.config.components).map((c) => c.field),
    ['matchup', 'score'],
  )
  assert.match(s.calls[1].body.delivery, /不能投递/)
  assert.match(s.calls[1].system, /NBA/)
  const id = done.version.app_id
  const saved = await s.send('apps/' + id)
  assert.deepEqual(saved.config.data, nba)
  const runtime = createRuntime(saved, Date.now)
  const f = runtime.dispatch('primary')
  assert(f.refresh)
  const upstream = await s.send('data', { query: nba })
  assert.match(projectData(f.view, saved.config, upstream, Date.now()).slots.left.display, /PHI/)
  await s.send('sync', { app_id: id, revision: 1 }, 403)
  await s.chat('我想要76人的')
  assert.equal(s.calls.filter((c) => c.role === 'builder').length, 1)
  assert.equal((await s.send('apps')).length, 1)
  assert.equal((await s.send('apps/' + id + '/versions')).length, 1)
  assert.deepEqual(s.store.list(), [])
})
test('a viewing feature is not a read-only conversation; no extra lifetime question', async (t) => {
  const s = setup(t, [{ ...build, subject: '76人' }])
  const result = await s.chat('我想要个NBA数据查看应用，然后我想看76人的比赛')
  assert.equal(result.kind, 'created')
  assert.match(result.message, /仅支持 Web/)
  assert.deepEqual(
    s.calls.map((c) => c.role),
    ['personal', 'builder'],
  )
  assert.deepEqual(s.store.read(result.version.app_id).config.data, nba)
  assert.equal(s.store.list().length, 1)
})
test('registered city binds to previous request, preserves explicit field and latest correction', async (t) => {
  for (const [text, reply] of [
    ['我需要一个天气小组件，只看风速', '深圳'],
    ['请创建一个天气应用，北京或广州，只看风速', '改成深圳'],
  ]) {
    const s = setup(
      t,
      [wind, reply === '深圳' ? supply('深圳', 'save') : { ...supply('深圳'), relation: 'correct' }],
      draft(city, ['wind_speed_10m']),
    )
    const ask = await s.chat(text)
    assert.match(ask.message, /城市/)
    assert.equal(ask.pending_task.request, text)
    assert.equal(s.store.list().length, 0)
    const step = await s.chat(reply)
    const done = reply === '深圳' ? step : await approve(s, step)
    assert.equal(done.kind, 'created', JSON.stringify(done.trace))
    const cfg = s.store.read(done.version.app_id).config
    assert.deepEqual(cfg.data, city)
    assert.deepEqual(
      Object.values(cfg.components).map((x) => x.field),
      ['wind_speed_10m'],
    )
    assert.equal(s.calls.at(-1).body.data_request.suggested_defaults, undefined)
  }
})
test('model build alone cannot authorize queries, capability questions, quotes, deferral or prior objects', async (t) => {
  for (const text of [
    '查一下76人的比分',
    '能不能做一个NBA查看应用？',
    '他说“我想要个NBA数据查看应用”',
    '我想要一个之前的NBA应用',
    '我想要一个天气小组件，先不要创建',
    '我只想了解天气小组件',
    '我想要一个NBA小组件，只用一次不要保存',
  ]) {
    const s = setup(t, [{ kind: 'clarify', message: '仅查看还是保存？' }])
    await s.chat(text)
    assert.equal(s.store.list().length, 0, text)
    assert(!s.calls.some((x) => x.role === 'builder'), text)
  }
})
test('pending object is not lifetime consent; ignore stale, cancelled, unrelated and generic replies', async (t) => {
  for (const mode of ['取消', '过期', '换话题', '确认', '引用', '只读']) {
    const s = setup(t, [build, ...(mode === '换话题' ? [answer('你好')] : []), { kind: 'resume_builder' }])
    const ask = await s.chat(request)
    assert.equal(ask.kind, 'clarify')
    if (mode === '取消') assert.equal((await clickOpt(s, ask, '取消')).kind, 'cancelled')
    if (mode === '过期') {
      ask.trace.started_ms -= 901000
      s.store.db.prepare('UPDATE turns SET data=? WHERE id=?').run(JSON.stringify(ask), ask.id)
    }
    if (mode === '换话题') await s.chat('你好')
    await s.chat({ 确认: '确认', 引用: '“76人”', 只读: '只查76人的比分' }[mode] ?? '76人')
    assert.deepEqual(s.store.list(), [], mode)
    assert(!s.calls.some((x) => x.role === 'builder'), mode)
  }
})
test('reject substituted subject, source or unavailable query even on resumption', async (t) => {
  for (const out of [
    draft({ ...nba, team: 'PHX' }),
    draft(city, ['temperature_2m']),
    draft(nba, ['score']),
  ]) {
    const s = setup(t, [{ ...build, fields: [{ id: 'matchup', quote: '对阵' }] }, supply('76人')], out, true)
    await s.chat('我需要一个NBA小组件，显示对阵')
    const result = await s.chat('76人')
    assert.notEqual(result.kind, 'created')
    assert.deepEqual(await s.send('apps'), [])
    assert(s.calls.some((c) => c.role === 'builder'))
  }
})
test('target revision change invalidates pending edit before model dispatch', async (t) => {
  const s = setup(t, [
    { ...build, subject: '76人' },
    { ...build, operation: 'modify', target: 'A1', subject: null },
  ])
  const v = (await s.chat('请创建一个NBA小组件，关注76人')).version
  const ask = await s.chat('把球队改成湖人或骑士', v.app_id)
  assert.deepEqual(ask.pending_task.target, { app_id: v.app_id, revision: 1 })
  s.store.save({ ...v, revision: 2 }, trace())
  const count = s.calls.length
  const result = await s.chat('骑士', v.app_id)
  assert.equal(result.kind, 'clarify')
  assert.equal(s.calls.length, count)
  assert.deepEqual(s.store.read(v.app_id).config, v.config)
  assert.equal(s.store.entries(v.app_id).length, 2)
})

test('acknowledgement carries only the original request and deadline, never a new authorization', async (t) => {
  const s = setup(
    t,
    [answer('看哪支球队？'), { kind: 'resume_builder', relation: 'accept' }, supply('76人')],
    draft(),
    true,
  )
  s.calls.drafts = ['collect']
  s.calls.recoverySource = nba.source
  const ask = await s.chat(request)
  const repeated = await s.chat('确认')
  assert.deepEqual(repeated.pending_task, ask.pending_task)
  assert.equal(s.calls.length, 2)
  assert.deepEqual(await s.send('apps'), [])
  const done = await s.chat('76人')
  assert.equal(done.kind, 'created')
  assert.equal(s.calls.at(-1).body.request, request + '\n用户补充：76人')
  assert.equal((await s.send('apps')).length, 1)
})
test('a replayable preview does not allow unsupported live alerts', async (t) => {
  const s = setup(t, [{ kind: 'unsupported', message: '当前没有这项能力。' }], draft(), true)
  const r = await s.chat('我需要一个NBA小组件，76人进球时后台提醒我')
  assert.equal(r.kind, 'unsupported')
  assert.deepEqual(await s.send('apps'), [])
})

const resume = { kind: 'resume_builder' }
const claim = { ...answer('已经为你创建了应用。'), effect: 'claimed' }
test('full reply via Personal carries one attested object, including a misreported receipt', async (t) => {
  for (const reply of [resume, { ...resume, subject: '76人' }, claim, supply('76人')]) {
    const s = setup(t, [answer('缺少插件'), reply, supply('76人')], draft(), true)
    s.calls.drafts = ['collect']
    s.calls.recoverySource = nba.source
    const a = await s.chat(request)
    assert.equal(a.pending_task.request, request)
    let b = await s.chat('我想看76人的比赛')
    if (!reply.relation) {
      assert.deepEqual(await s.send('apps'), [])
      assert(!s.calls.some((c) => c.role === 'builder'))
      b = await s.chat('76人')
    }
    assert.equal(b.kind, 'created', JSON.stringify(b))
    assert.deepEqual(b.version.config.data, nba)
    assert.deepEqual(
      s.calls.map((c) => c.role),
      ['personal', 'personal', ...(!reply.relation ? ['personal'] : []), 'builder'],
    )
    assert.equal(s.calls[1].body.pending_task.request, request)
    assert.equal(s.calls.at(-1).body.data_request.subject, 'PHI')
    assert.equal((await s.send('apps/' + b.version.app_id + '/versions')).length, 1)
    assert.equal(s.store.list().length, 0)
  }
  const w = setup(t, [wind, supply('深圳')], draft(city, ['wind_speed_10m']))
  await w.chat('我想要一个天气小组件，只看风速')
  const v = await approve(w, await w.chat('我想看深圳那边的情况'))
  assert.deepEqual(v.version.config.data, city)
  assert.equal(v.version.config.components.item0.field, 'wind_speed_10m')
})
test('a quoted object must agree; only a current positive reply supplies a missing subject', async (t) => {
  const s = setup(t, [build, { ...resume, subject: '湖人' }, supply('76人', 'save')])
  await s.chat('我想要一个NBA小组件')
  const invalid = await s.chat('我想看76人的比赛')
  assert.ok(invalid.pending_task)
  assert.equal(s.store.list().length, 0)
  assert.equal((await s.chat('76人')).kind, 'created')
  for (const text of [
    '我只查一次76人的比分',
    '我不想看76人的比赛',
    '他说他想看76人的比赛',
    '我想看“76人”的比赛',
    '如果我想看76人的比赛呢？',
  ]) {
    const x = setup(t, [build, resume], draft(), true)
    await x.chat(request)
    await x.chat(text)
    assert.deepEqual(await x.send('apps'), [], text)
    assert(!x.calls.some((c) => c.role === 'builder'), text)
  }
})
test('false success for complete commission still needs verified Builder result', async (t) => {
  const s = setup(t, [{ ...claim, subject: '76人', effect: 'claimed' }])
  s.calls.drafts = ['collect']
  s.calls.recoverySource = nba.source
  const initial = await s.chat('我想要个NBA数据查看应用，然后我想看76人的比赛')
  assert.deepEqual(s.store.list(), [])
  assert.equal(initial.kind, 'unsupported')
  const r = await clickOpt(s, initial)
  assert.equal(r.kind, 'created')
  assert.ok(initial.trace.events.some((e) => e.detail === 'unverified_result'))
  assert.equal(s.store.entries(r.version.app_id).length, 1)
  assert.equal(s.calls.length, 2)
})
test('check destination before building and bind Web consent to the exact combined request', async (t) => {
  const s = setup(t, [
    device,
    supply('76人'),
    { ...resume, relation: 'accept' },
    { quote: '确认', action: 'none', reference: 'unclear', unchanged: false, unconditional: false },
  ])
  await s.chat(request)
  const w = await s.chat('我想看76人的比赛')
  assert.equal(w.kind, 'unsupported')
  assert.match(w.message, /网页.*眼镜/)
  assert.equal(s.calls.length, 2)
  assert.ok(!s.calls.some((x) => x.role === 'builder'))
  assert.equal(s.store.list().length, 0)
  const previous = s.store.meta('pending_build')
  const repeated = await s.chat('确认')
  assert.deepEqual(repeated.pending_task, w.pending_task)
  assert.equal(s.store.meta('pending_build').expires, previous.expires)
  const done = await clickOpt(s, repeated)
  assert.equal(done.kind, 'created')
  assert.deepEqual(done.version.config.data, nba)
  assert.equal(s.calls.at(-1).body.request, w.pending_task.request)
  assert(!(await s.send('chat')).some((turn) => turn.pending_task))
  assert.equal(s.store.receipt(w.id).pending_task.request, w.pending_task.request)
  assert.match(s.calls.at(-1).body.delivery, /网页/)
  await clickOpt(s, w)
  assert.equal(s.store.entries(done.version.app_id).length, 1)
  assert.equal(s.calls.filter((c) => c.role === 'builder').length, 1)
})
test('decline, change, or timeout never accepts a pending Web alternative', async (t) => {
  for (const action of ['取消', '同意保存到网页，但改成湖人', '过期']) {
    const s = setup(t, [{ ...device, subject: '76人' }, resume])
    const web = await s.chat('请创建一个在眼镜上看76人比分的应用')
    assert.equal(web.kind, 'unsupported')
    assert.deepEqual(
      s.calls.map((c) => c.role),
      ['personal'],
    )
    if (action === '过期') {
      s.store.putMeta('pending_build', {
        ...s.store.meta('pending_build'),
        expires: Date.now() - 1,
      })
      assert.notEqual((await s.send('proactive/check', { idle: true })).reason, 'busy')
    } else {
      assert.equal((await s.send('proactive/check', { idle: true })).reason, 'busy')
      await s.chat(action)
    }
    await s.chat(web.suggestions[0])
    assert(!s.calls.some((c) => c.role === 'builder'))
    assert.deepEqual(s.store.list(), [])
  }
})
test('validation exhaustion preserves full task and original expiry; explicit retry consumes it once', async (t) => {
  const wrong = draft({ ...nba, team: 'BOS' }, ['score'])
  const s = setup(t, [score, supply('76人'), resume], wrong)
  const a = await s.chat('我需要一个NBA小组件，只显示比分')
  const b = await approve(s, await s.chat('我想看76人的比赛'))
  assert.equal(b.kind, 'error')
  assert.equal(b.trace.repairs, 1)
  assert(b.trace.events.some((e) => e.detail.includes('停止重复修复')))
  assert.match(b.message, /查询.*没有保存新应用/)
  assert.doesNotMatch(b.message, /保留原应用/)
  assert.equal(s.store.list().length, 0)
  assert.equal(s.store.meta('pending_build').expires, a.trace.started_ms + 900000)
  const old = s.calls.at(-1).body
  Object.assign(wrong, draft(nba, ['score']))
  const ok = await clickOpt(s, b)
  assert.equal(ok.kind, 'created', JSON.stringify(ok))
  assert.deepEqual(s.calls.at(-1).body.data_request, old.data_request)
  assert.equal(s.calls.at(-1).body.request, old.request)
  assert(old.request.includes('只显示比分') && old.request.includes('76人'))
  assert.equal(ok.version.config.components.item0.field, 'score')
  assert.equal(s.store.entries(ok.version.app_id).length, 1)
  await clickOpt(s, b)
  assert.equal(s.calls.filter((c) => c.role === 'builder').length, 3)
  assert.equal(s.store.list().length, 1)
})
test('lost post-commit return recovers stored receipt, rolled back save does not claim success', async (t) => {
  const s = setup(t, [{ ...build, subject: '76人' }])
  const atomic = s.store.atomic.bind(s.store)
  let lost = true
  s.store.atomic = (fn) => {
    const value = atomic(fn)
    if (lost && value.kind === 'created') {
      lost = false
      throw Error('lost after commit')
    }
    return value
  }
  const result = await s.chat('请创建一个NBA小组件，关注76人')
  assert.equal(result.kind, 'created')
  assert.equal(result.id, s.store.latest().id)
  assert.deepEqual(
    s.calls.map((c) => c.role),
    ['personal', 'builder'],
  )
  assert.equal(s.store.entries(result.version.app_id).length, 1)
  const x = setup(t, [{ ...build, subject: '76人' }])
  x.store.db.exec(
    "CREATE TEMP TRIGGER reject_version BEFORE INSERT ON versions BEGIN SELECT RAISE(ABORT,'offline'); END;",
  )
  const fail = await x.chat('请创建一个NBA小组件，关注76人')
  assert.equal(fail.kind, 'error')
  assert.match(fail.message, /没有保存新应用/)
  assert.ok(fail.pending_task)
  assert.deepEqual(x.store.list(), [])
})

test('one-off reading and a stale recovery cannot become a persistence choice', async (t) => {
  const s = setup(t, [{ kind: 'clarify', message: '仅查看还是保存？' }, resume])
  const once = await s.chat('我想看76人的比赛')
  assert.equal(once.pending_task, undefined)
  await s.chat('保存为应用')
  assert.deepEqual(s.store.list(), [])
  const lookup = setup(t, [{ kind: 'clarify', message: '仅查看还是保存？' }])
  assert.equal((await lookup.chat('我想查NBA比分')).pending_task, undefined)
  assert.equal(lookup.store.list().length, 0)
  const x = setup(t, [build, supply('76人', 'save')], draft({ ...nba, team: 'CLE' }))
  await x.chat('我需要一个NBA小组件')
  const r = await x.chat('76人')
  assert.equal(r.kind, 'error')
  x.store.putMeta('pending_build', {
    ...x.store.meta('pending_build'),
    expires: Date.now() - 1,
  })
  await x.chat('按原要求重试')
  assert.equal(x.calls.filter((c) => c.role === 'builder').length, 2)
  assert.deepEqual(x.store.list(), [])
})
test('distinct intentional tool requests keep both events, an outstanding delivery keeps one ticket and receipt', async (t) => {
  const s = setup(t, [{ ...build, subject: '76人' }])
  const command = {
    text: '计时',
    tool: { kind: 'timer', op: 'start', duration_sec: 20 },
  }
  const first = await s.send('chat', command)
  const second = await s.send('chat', command)
  assert.notEqual(first.tools[0].id, second.tools[0].id)
  assert.equal(s.store.db.prepare('SELECT COUNT(*) n FROM event_log').get().n, 2)
  const { version: v } = await s.chat('创建一个NBA小组件，看76人的比赛')
  const target = { app_id: v.app_id, revision: 1 }
  s.store.sync(target, true)
  const id = s.store.current().delivery_id
  s.store.sync(target, true)
  assert.equal(s.store.current().delivery_id, id)
  const failed = s.store.ack(id, target, false)
  assert.deepEqual(s.store.ack(id, target, false), failed)
  assert.throws(() => s.store.ack(id, target, true))
  s.store.sync(target, true)
  assert.notEqual(s.store.current().delivery_id, id)
})

test('public sources still require a delivery path, and subject completion does not imply Web consent', async (t) => {
  const s = setup(t, [windDevice, supply('深圳')], draft(city, ['wind_speed_10m']))
  const ask = await s.chat('请创建一个放在眼镜上的天气小组件，只看风速')
  assert.equal(ask.kind, 'clarify')
  const w = await s.chat('深圳')
  assert.equal(w.kind, 'unsupported')
  assert.equal(s.store.list().length, 0)
  assert.deepEqual(
    s.calls.map((c) => c.role),
    ['personal', 'personal'],
  )
  assert.equal(s.store.meta('pending_build').expires, ask.trace.started_ms + 900000)
  const done = await clickOpt(s, w)
  assert.deepEqual(
    s.calls.map((c) => c.role),
    ['personal', 'personal', 'builder'],
  )
  assert.equal(done.kind, 'created')
  assert.deepEqual(done.version.config.data, city)
  assert.equal(done.version.config.components.item0.field, 'wind_speed_10m')
  assert.match(done.message, /网页.*未同步/)
  assert.equal(s.store.entries(done.version.app_id).length, 1)
})

// Joint acceptance. Decisions are injected at the model boundary only.
// No fixtures for the resulting trace, task state, receipts or versions.
const askNba = '我想要一个NBA小组件'
const askWind = '我想要一个天气小组件，只看风速'
const resumeOriginal = { kind: 'resume_builder', relation: 'resume' }
test('all short answers use Personal; sentences use the same task context', async (t) => {
  for (const [request, input, subject, expected, fields] of [
    [askNba, '76人', '76人', nba, ['matchup', 'score']],
    [askNba, '我支持的是76人', '76人', nba, ['matchup', 'score']],
    [askWind, '城市是深圳', '深圳', city, ['wind_speed_10m']],
  ]) {
    const s = setup(t, [expected.city ? wind : build, supply(subject)], draft(expected, fields), true)
    const first = await s.chat(request)
    assert.equal(first.kind, 'clarify')
    const turn = await s.chat(input)
    assert.equal(turn.kind, 'created', JSON.stringify(turn.trace))
    assert.deepEqual(turn.version.config.data, expected)
    const roles = s.calls.map((x) => x.role)
    assert.deepEqual(roles, ['personal', 'personal', 'builder'])
    if (input !== subject) {
      const { body } = s.calls[1]
      assert.equal(body.draft.original, request)
      assert.equal(body.draft.step, 'subject')
      assert.equal(body.draft.permission, 'current_step_only')
      assert.equal(body.environment.space, 'simulation')
      assert.equal(body.environment.sources[expected.source].delivery, 'preview')
      if (expected.city) assert.deepEqual(body.draft.fields, fields)
    }
    const { body } = s.calls.at(-1)
    assert.equal(body.commission.original, request)
    assert.equal(body.commission.scope, 'preview')
    assert.deepEqual(body.recent, [])
    assert.deepEqual(s.store.list(), [])
    assert.equal((await s.send('apps/' + turn.version.app_id + '/versions')).length, 1)
  }
})
test('a mentioned object is not permission, even with false supply or fresh build decisions', async (t) => {
  for (const [request, aside, name] of [
    [askNba, '我想知道掘金的主教练是谁', '掘金'],
    [askWind, '我想知道深圳属于哪个省', '深圳'],
  ]) {
    for (const decision of [
      supply(name),
      build,
      { ...resume, subject: name },
      { ...answer('先回答你的问题。'), relation: 'aside' },
    ]) {
      const s = setup(
        t,
        [request === askWind ? wind : build, decision.kind === 'build' ? answer('先聊聊。') : decision],
        request === askWind ? draft(city, ['wind_speed_10m']) : draft({ ...nba, team: 'DEN' }),
      )
      await s.chat(request)
      const r = await s.chat(aside)
      assert.deepEqual(s.store.list(), [])
      assert.deepEqual(
        s.calls.map((c) => c.role),
        ['personal', 'personal'],
      )
      if (decision.relation === 'supply') {
        assert.ok(r.pending_task)
        assert.match(r.message, /网页/)
      } else if (decision.kind === 'answer') assert.equal(r.message, decision.message)
    }
  }
})
test('asides suspend permission without losing the brief or extending its deadline', async (t) => {
  const aside = '这个缩写怎么读？'
  const s = setup(t, [
    build,
    { ...answer('可以逐字母读。'), relation: 'aside' },
    supply('76人'),
    resumeOriginal,
    supply('76人'),
  ])
  const first = await s.chat(askNba)
  const deadline = s.store.meta('pending_build').expires
  assert.equal((await s.send('proactive/check', { idle: true })).reason, 'busy')
  assert.equal((await s.chat(aside)).kind, 'answer')
  assert.notEqual((await s.send('proactive/check', { idle: true })).reason, 'busy')
  await s.chat('76人')
  assert.equal(s.calls.at(-1).body.draft.permission, 'none')
  assert.deepEqual(s.store.list(), [])
  const next = await s.chat('继续刚才要做的应用')
  assert.equal(next.pending_task.request, first.pending_task.request)
  assert.equal(s.store.meta('pending_build').expires, deadline)
  const approved = await s.chat('76人')
  assert.deepEqual(s.store.list(), [])
  const done = await approve(s, approved)
  assert.equal(done.kind, 'created', done.message)
  assert.equal(s.calls.at(-1).body.request, askNba + '\n用户补充：76人')
  assert.deepEqual(s.calls.at(-1).body.recent, [])
  assert(!s.store.meta('pending_build'))
  await s.chat(approved.suggestions[0])
  assert.equal(s.store.list().length, 1)
  assert.equal(s.store.entries(done.version.app_id).length, 1)
  assert.equal(s.calls.filter((c) => c.role === 'builder').length, 1)
})
test('web-only destination, explicit exclusions and natural selection are distinct', async (t) => {
  const config = draft({ ...nba, team: 'DEN' }, ['score'])
  for (const text of ['请创建一个在镜端看掘金比分的应用', '请创建一个在眼镜上看掘金比分的应用']) {
    const s = setup(
      t,
      [
        { ...scoreDevice, subject: '掘金' },
        {
          kind: 'resume_builder',
          relation: 'accept',
          scope: 'save',
          destination: 'web',
        },
      ],
      config,
    )
    const question = await s.chat(text)
    assert.equal(question.kind, 'unsupported')
    assert.deepEqual(
      s.calls.map((c) => c.role),
      ['personal'],
    )
    assert.deepEqual(s.store.list(), [])
    s.reviewNext('save')
    const done = await s.chat('那就保存到网页吧')
    assert.equal(done.kind, 'created', done.message)
    assert.equal(s.calls.at(-1).body.commission.destination, 'web')
    assert.equal(s.store.entries(done.version.app_id).length, 1)
    assert.equal(s.store.delivery(done.version.app_id), undefined)
  }
  const s = setup(t, [{ ...score, subject: '掘金', destination: 'web', exclude: ['device'] }], config)
  const result = await s.chat('请创建一个在网页上看掘金比分的应用，不用放到眼镜上')
  assert.equal(result.kind, 'created', result.message)
  assert.deepEqual(
    s.calls.map((c) => c.role),
    ['personal', 'builder'],
  )
})
test('conflicting or missing scope, preview, changed terms and stale acceptance never commit', async (t) => {
  for (const decision of [
    { ...build, destination: 'web', exclude: ['web'] },
    { ...build, scope: 'preview' },
    { ...build, scope: 'once' },
    { kind: 'build', operation: 'create', source: nba.source, evidence: askNba },
  ]) {
    const s = setup(t, [decision])
    await s.chat('我想要个NBA数据查看应用，然后我想看76人的比赛')
    assert.deepEqual(s.store.list(), [])
    assert.equal(s.calls.length, 1)
  }
  const s = setup(t, [
    { ...device, subject: '76人' },
    { subject: '掘金', kind: 'resume_builder', relation: 'accept', destination: 'web', scope: 'save' },
    resume,
  ])
  const r = await s.chat('请创建一个在镜端看76人比分的应用')
  await s.chat('保存到网页，但换成掘金')
  await s.chat(r.suggestions[0])
  assert.deepEqual(s.store.list(), [])
  assert(!s.calls.some((c) => c.role === 'builder'))
})
test('confirmed source default can fill a gap, following is not a default, explicit selection wins', async (t) => {
  for (const [key, value, explicit] of [
    ['默认球队', '76人', false],
    ['关注球队', '76人', false],
    ['默认球队', '掘金', true],
  ]) {
    const s = setup(t, [
      { ...build, subject: explicit ? '76人' : undefined, default_ref: key === '默认球队' ? 0 : undefined },
    ])
    await s.send('preferences', {
      action: 'set',
      data: { scope: 'NBA', key, value },
      confirm: true,
    })
    const r = await s.chat(askNba + (explicit ? '，这回看76人的比赛' : ''))
    assert.equal((await s.send('preferences'))[0].value, value)
    if (key === '关注球队') {
      assert.equal(r.kind, 'clarify')
      assert.equal(s.calls.length, 1)
    } else {
      assert.equal(r.kind, 'created', r.message)
      assert.deepEqual(r.version.config.data, nba)
      assert.equal(s.calls.at(-1).body.data_request.subject_basis, explicit ? 'request' : 'confirmed_default')
    }
  }
})
test('a resumed device request and its inferred subject need just one explicit web choice', async (t) => {
  const s = setup(
    t,
    [
      scoreDevice,
      { ...answer('我没有可靠的资料。'), relation: 'aside' },
      { ...resumeOriginal, subject: '76人' },
      {
        kind: 'resume_builder',
        relation: 'accept',
        scope: 'save',
        destination: 'web',
      },
    ],
    draft(nba, ['score']),
  )
  const brief = '帮我做一个 NBA 小组件，放到眼镜上，只看比分'
  await s.chat(brief)
  await s.chat('对了，掘金的主教练是谁')
  const supplement = '继续刚才的，我支持的是76人'
  const r = await s.chat(supplement)
  assert.equal(r.kind, 'unsupported')
  assert.match(r.message, /76人.*比分/)
  assert.deepEqual(s.store.list(), [])
  s.reviewNext('save')
  const done = await s.chat('那就保存到网页吧')
  assert.equal(done.kind, 'created', done.message)
  assert.equal(s.calls.filter((c) => c.role === 'builder').length, 1)
  const b = s.calls.at(-1).body
  assert.equal(b.request, brief + '\n用户补充：' + supplement)
  assert.equal(b.data_request.subject, 'PHI')
  assert(!JSON.stringify(b).includes('掘金'))
  assert.equal(s.store.entries(done.version.app_id).length, 1)
  assert.deepEqual(await s.send('preferences'), [])
})
test('a corrected selection displaces the old candidate and does not approve it', async (t) => {
  const s = setup(
    t,
    [
      { ...scoreDevice, subject: '掘金' },
      { relation: 'correct', kind: 'resume_builder', subject: '76人' },
    ],
    draft(nba, ['score']),
  )
  const before = await s.chat('帮我创建一个在眼镜上看掘金比分的应用')
  const expires = s.store.meta('pending_build').expires
  const next = await s.chat('还是换成76人吧')
  assert.match(next.message, /76人/)
  assert.equal(s.store.meta('pending_build').expires, expires)
  assert.deepEqual(s.store.list(), [])
  assert.equal((await s.send('chat')).find((x) => x.id === before.id).pending_task, undefined)
  const r = await clickOpt(s, next)
  assert.equal(r.kind, 'created', r.message)
  assert.equal(s.calls.at(-1).body.data_request.subject, 'PHI')
  assert.deepEqual(r.version.config.data, nba)
})

test('free-text reuse reads the selected saved revision without authorizing another build', async (t) => {
  const s = setup(t, [
    { ...build, subject: '76人' },
    { kind: 'open_app', target: 'A1', evidence: '打开' },
  ])
  const first = await s.chat('请创建一个NBA小组件，关注76人')
  const id = first.version.app_id
  const r = await s.chat('打开', id)
  assert.equal(r.kind, 'opened')
  assert.equal(r.version.app_id, id)
  assert.equal(r.version.revision, 1)
  assert.equal(s.calls.at(-1).body.current.selected, 'A1')
  assert.equal(s.calls.at(-1).body.last_result.saved, true)
  assert.equal(s.calls.at(-1).body.apps[0].revision, 1)
  assert.equal(s.store.entries(id).length, 1)
  assert.deepEqual(
    s.calls.map((c) => c.role),
    ['personal', 'builder', 'personal'],
  )
})

test('the environment is input only; a unique source echo needs independent evidence and conveys no permission', async (t) => {
  const ask = '想关注哪支球队的赛程？'
  const s = setup(
    t,
    [
      {
        ...basicDevice,
        environment: { sources: [nba.source] },
        dialogue: { subject: ask },
      },
    ],
    draft(),
    true,
  )
  s.calls.audit = { source: nba.source }
  s.calls.questionVerdict = true
  const r = await s.chat(request)
  assert.equal(r.kind, 'clarify')
  assert.equal(r.message, ask)
  assert(r.pending_task)
  assert.match(s.calls[0].system, /根级.*source/)
  assert(r.trace.events.some((e) => e.detail === 'Personal 提问 · subject'))
  assert.deepEqual(await s.send('apps'), [])
  for (const extra of [
    { environment: { sources: [city.source] } },
    { environment: { sources: [city.source, nba.source] } },
    { environment: { sources: [nba.source], sync: true } },
    { environment: { sources: [nba.source] }, source: city.source },
    { source: 'unregistered' },
  ]) {
    const bad = setup(t, [{ ...basic, ...extra }], draft(nba, ['score']))
    const rejected = await bad.chat('请做一个在网页上看76人比分的应用')
    assert.equal(rejected.kind, 'clarify')
    assert.equal(bad.calls.length, 1)
    assert.deepEqual(bad.store.list(), [])
  }
})

test('natural web substitution needs an active choice even when the model denies the requested device', async (t) => {
  for (const destination of ['unspecified', 'web']) {
    const web = '愿意先把这个比分应用保存到网页吗？'
    const s = setup(
      t,
      [
        { subject: '76人', ...score, destination, exclude: ['device'], dialogue: { web } },
        {
          kind: 'resume_builder',
          relation: 'accept',
          subject: '76人的比分',
          destination: 'web',
          scope: 'save',
          exclude: ['device'],
        },
      ],
      draft(nba, ['score']),
    )
    const uncertain = setup(t, [{ kind: 'clarify', message: '请核对使用端。' }])
    const check = await uncertain.chat('想要一个在镜端看76人比分的应用')
    assert.equal(check.kind, 'clarify')
    assert.deepEqual(uncertain.store.list(), [])
    assert.equal(uncertain.calls.length, 1)
    s.calls.destination = 'device'
    s.calls.questionVerdict = true
    const ask = await s.chat('我想要一个在镜端看76人比分的应用')
    assert.equal(ask.kind, 'unsupported')
    assert(ask.message.endsWith(web), ask.message)
    assert.deepEqual(s.store.list(), [])
    assert.equal(s.calls.filter((c) => !c.body.review).length, 1)
    assert.equal(s.calls.at(-1).body.review, 'comparison')
    s.reviewNext('save')
    const done = await s.chat('可以，保存到网页版吧')
    assert.equal(done.kind, 'created', done.message)
    assert.deepEqual(s.store.read(done.version.app_id).config.data, nba)
    assert.equal(s.store.list().length, 1)
    assert.deepEqual(
      s.calls.map((c) => c.role),
      ['personal', 'personal', 'personal', 'personal', 'builder'],
    )
  }
})
test('a model question cannot invent a client, receipt or query subject', async (t) => {
  for (const web of [
    '要保存到网页，方便你在手机上查看吗？',
    '已经创建好了，要在网页保存吗？',
    '想保存到网页查看掘金的比分吗？',
  ]) {
    const s = setup(t, [{ subject: '76人', ...scoreDevice, dialogue: { web } }])
    s.calls.questionVerdict = false
    const r = await s.chat('请创建一个在镜端看76人比分的应用')
    assert.equal(r.kind, 'unsupported')
    assert(!r.message.includes(web))
    assert.match(r.message, /网页应用库/)
    assert.deepEqual(s.store.list(), [])
  }
})
test('a retry can repeat the original source, literal selection and channel, but cannot replace any of them', async (t) => {
  const text = '请在网页上给我做个只显示深圳风速的天气应用'
  for (const [ok, patch] of [
    [true, {}],
    [true, { subject: '深圳' }],
    [true, { subject: '深圳', source: city.source }],
    [false, { destination: 'device' }],
    [false, { subject: '北京' }],
    [false, { scope: 'once' }],
    [false, { scope: 'preview' }],
    [false, { source: nba.source }],
    [false, { subject: '深圳气温' }],
  ]) {
    const s = setup(
      t,
      [
        {
          subject: '深圳',
          ...wind,
          destination: 'web',
          brief: { items: [] },
          dialogue: { retry: '再按原要求试一下风速应用吗？' },
        },
        {
          kind: 'resume_builder',
          relation: 'retry',
          destination: 'web',
          scope: 'save',
          ...patch,
        },
      ],
      draft(city, ['wind_speed_10m']),
    )
    let fail = 1
    s.store.db.function('blockFirst', () => fail)
    s.store.db.exec(
      "CREATE TEMP TRIGGER failBeforeSave BEFORE INSERT ON versions WHEN blockFirst()=1 BEGIN SELECT RAISE(ABORT,'injected'); END;",
    )
    const r = await s.chat(text)
    assert.equal(r.kind, 'error', r.message)
    assert(r.pending_task)
    // This decision predates the failure: it cannot attest the result.
    assert.equal(r.message_source, 'system')
    assert.equal(r.suggestions[0], '按原要求重试')
    assert.equal(s.store.receipt(r.id).pending_task.request, text)
    assert.deepEqual(s.store.list(), [])
    fail = 0
    s.reviewNext('retry')
    const retry = await s.chat('再试一次')
    assert.equal(s.store.list().length, Number(ok), retry.message)
    assert.equal(s.calls.filter((c) => c.role === 'builder').length, ok ? 2 : 1)
    if (ok) {
      assert.equal(retry.version.revision, 1)
      assert.deepEqual(retry.version.config.data, city)
      assert.equal(s.calls.at(-1).body.request, text)
    }
  }
})
test('a read-only plan can corroborate the action but cannot replace the requested fields or authorize another operation', async (t) => {
  for (const action of ['create', 'modify']) {
    const s = setup(
      t,
      [
        {
          subject: '76人',
          ...score,
          destination: 'web',
          plan: {
            need: '查看赛况',
            benefit: '快速查看',
            action,
            capabilities: ['data'],
          },
        },
      ],
      draft(nba, ['score']),
    )
    const r = await s.chat('请创建一个在网页上看76人比分的应用，不需要后台提醒')
    assert.equal(s.store.list().length, Number(action === 'create'), r.message)
    if (action === 'create') assert.equal(r.version.config.components.item0.field, 'score')
  }
  const s = setup(t, [{ kind: 'unsupported', message: '当前没有这项能力。' }], draft(nba, ['score']))
  assert.equal((await s.chat('请创建一个在网页上看76人比分的应用，需要后台提醒')).kind, 'unsupported')
  assert.deepEqual(s.store.list(), [])
})
test('ordinary experiences about a hardware topic still reach the conversational model', async (t) => {
  const s = setup(t, [answer('今天辛苦啦，先歇一歇。')])
  const r = await s.chat('我陪家人拍照跑了大半天，腿都有点酸')
  assert.equal(r.message, '今天辛苦啦，先歇一歇。')
  assert.deepEqual(
    s.calls.map((c) => c.role),
    ['personal'],
  )
  assert.deepEqual(s.store.list(), [])
})
test('a malformed follow-up retains the missing slot and never treats a guessed subject as selected', async (t) => {
  const s = setup(
    t,
    [
      { ...basicDevice, environment: { sources: [nba.source] } },
      { ...basic, environment: { sources: [nba.source] } },
      supply('76人'),
    ],
    draft(),
    true,
  )
  s.calls.audit = { source: nba.source }
  const first = await s.chat(request)
  const bad = await s.chat('我想要76人的')
  assert.match(bad.message, /球队/)
  assert(!bad.message.includes('76人'))
  assert.equal(bad.pending_task.request, first.pending_task.request)
  assert.deepEqual(await s.send('apps'), [])
  const ok = await s.chat('76人')
  assert.deepEqual(ok.version.config.data, nba)
  assert.equal((await s.send('apps')).length, 1)
  assert.deepEqual(s.store.list(), [])
})

test('Personal speaks verbatim without a second generation for conversation or an in-turn question', async (t) => {
  const line = '慢慢来，我在听',
    q = '想关注哪支球队的比分？有名字就够了'
  const s = setup(t, [answer(line), { ...build, dialogue: { subject: q } }], draft(), false, () =>
    assert.fail('unexpected second request'),
  )
  s.calls.questionVerdict = true
  const a = await s.chat('今天忙了一天')
  const b = await s.chat('请给我做个看 NBA 比分的小组件')
  assert.deepEqual([a.message, b.message], [line, q])
  assert.deepEqual(
    (await s.send('chat')).map((x) => x.message_source),
    ['personal', 'personal'],
  )
  assert.equal(s.calls.filter((c) => !c.body.review).length, 2)
  assert.equal(s.calls.at(-1).body.review, 'comparison')
  assert.deepEqual(s.store.list(), [])
})
test('result-only Personal cannot repeat, undo or misattribute a committed operation', async (t) => {
  for (const mode of ['normal', 'timeout', 'protocol', 'wrong fact', 'tool call']) {
    let seen
    const line = '现在可以打开这张卡片看风速了。'
    const s = setup(
      t,
      [{ subject: '深圳', ...wind, destination: 'web' }],
      draft(city, ['wind_speed_10m']),
      false,
      async ({ store, body, role, tools, signal }) => {
        seen = {
          body,
          role,
          tools,
          signal,
          transaction: store.db.isTransaction,
          receipt: store.latest(),
          count: store.list().length,
        }
        const reply = {
          status: body.result.status,
          effect: body.result.effect,
          message: line,
        }
        if (mode === 'timeout') throw new DOMException('timeout', 'TimeoutError')
        if (mode === 'protocol') return { ...reply, effect: 'none' }
        if (mode === 'wrong fact') return { ...reply, message: '已经同步到眼镜。' }
        if (mode === 'tool call') return { ...reply, operation: 'counter.start' }
        return reply
      },
      mode === 'normal',
    )
    const r = await s.chat('请在网页上给我做个只显示深圳风速的天气应用')
    assert.equal(r.kind, 'created')
    assert.equal(seen.transaction, false)
    assert.equal(seen.receipt.id, r.id)
    assert.equal(seen.receipt.message_source, 'system')
    assert.equal(seen.count, 1)
    assert.equal(seen.role, 'personal')
    assert.equal(seen.tools, false)
    assert(seen.signal instanceof AbortSignal)
    assert.deepEqual(seen.body.result.app.query.fields, ['风速'])
    assert.equal(seen.body.result.effect, 'library')
    assert.equal(seen.body.result.status, 'completed')
    assert.equal(seen.body.result.synchronized, false)
    assert.equal(r.message_source, mode === 'normal' ? 'personal' : 'system')
    assert.equal(r.message, mode === 'normal' ? line : seen.receipt.message)
    assert.deepEqual(
      s.calls.map((x) => x.role),
      ['personal', 'builder', 'personal', ...(['normal', 'wrong fact', 'protocol'].includes(mode) ? ['personal'] : [])],
    )
    assert.equal(s.store.entries(r.version.app_id).length, 1)
    assert.deepEqual(s.store.tools(), [])
    assert.deepEqual(await s.send('chat'), [r])
  }
})
test('known mismatch after validation exhaustion binds the actual difference; false success cannot commit', async (t) => {
  const s = setup(
    t,
    [{ subject: '深圳', ...wind, destination: 'web' }],
    draft({ ...city, city: '北京' }, ['wind_speed_10m']),
    false,
    ({ body }) => ({
      status: body.result.status,
      effect: body.result.effect,
      message: '已帮你保存到应用库。',
    }),
  )
  const r = await s.chat('请在网页上给我做个只显示深圳风速的天气应用')
  assert.equal(r.kind, 'error')
  assert.equal(r.message_source, 'system')
  assert.equal(r.trace.repairs, 1)
  assert(r.trace.events.some((e) => e.detail.includes('停止重复修复')))
  assert.equal(r.pending_task.request, r.request.text)
  assert.equal(s.calls.filter((c) => c.body.result && !c.body.review).length, 1)
  assert.deepEqual(s.calls.at(-1).body.result.difference, {
    expected: '深圳',
    received: '北京',
  })
  assert.equal(s.calls.at(-1).body.result.effect, 'none')
  assert.deepEqual(s.store.list(), [])
  assert.equal(r.suggestions[0], '按原要求重试')
})
test('resumption approval binds displayed destination and effect for both text and button', async (t) => {
  for (const sim of [false, true])
    for (const how of ['button', 'save', 'scope', 'conflict']) {
      const s = setup(
        t,
        [
          score,
          { ...answer('暂时没有可靠资料。'), relation: 'aside' },
          { kind: 'resume_builder', relation: 'resume', subject: '76人' },
          {
            kind: 'resume_builder',
            relation: 'accept',
            destination: how === 'conflict' ? 'device' : 'web',
            scope: sim && how === 'scope' ? 'preview' : 'save',
          },
        ],
        draft(nba, ['score']),
        sim,
      )
      await s.chat('帮我做一个只看比分的 NBA 小组件')
      await s.chat('对了，掘金的主教练是谁')
      const q = await s.chat('继续刚才的，我想看76人的')
      assert(q.pending_task)
      const text =
        how === 'button'
          ? q.suggestions[0]
          : how === 'save'
            ? '可以，就按刚才的方案保存吧'
            : sim
              ? '是的，生成模拟预览吧'
              : '可以，保存到网页版吧'
      s.reviewNext(sim ? 'preview' : 'save')
      const r = await s.chat(text)
      assert.equal((await s.send('apps')).length, Number(how !== 'conflict'))
      assert.equal(s.store.list().length, Number(!sim && how !== 'conflict'))
      if (how === 'conflict') continue
      assert.equal(r.version.revision, 1)
      assert.deepEqual(r.version.config.data, nba)
      assert.equal(s.calls.filter((x) => x.role === 'builder').length, 1)
      assert(!s.calls.at(-1).body.request.includes('掘金'))
    }
})
test('a complete supplement after an aside can propose the original task, never reinstate permission', async (t) => {
  for (const sim of [false, true]) {
    const s = setup(
      t,
      [
        wind,
        { ...answer('我无法确认。'), relation: 'aside' },
        { ...supply('深圳'), relation: 'resume' },
        { kind: 'resolve', action: 'accept', subject: 'approval' },
      ],
      draft(city, ['wind_speed_10m']),
      sim,
    )
    await s.chat(askWind)
    const deadline = sim ? undefined : s.store.meta('pending_build').expires
    await s.chat('华北和华南如何划分？')
    const q = await s.chat('接着刚才的，我选深圳')
    assert.equal(q.kind, 'clarify')
    if (!sim) assert.equal(s.store.meta('pending_build').expires, deadline)
    assert.equal(s.calls.length, 3)
    assert.equal((await s.send('apps')).length, 0)
    assert(!q.pending_task.request.includes('华北'))
    s.reviewNext(sim ? 'preview' : 'save')
    const done = await s.chat(sim ? '可以，就按刚才的方案保存吧' : '可以，保存到网页版吧')
    assert.deepEqual(done.version.config.data, city)
    assert.equal(done.version.revision, 1)
    assert.equal(s.store.list().length, sim ? 0 : 1)
  }
})

test('registered alternatives are not selections and a web receipt cannot offer a different endpoint', async (t) => {
  const question = '你想看哪个城市的风速，比如深圳或者北京'
  const s = setup(
    t,
    [{ ...wind, destination: 'web', dialogue: { subject: question } }, supply('深圳', 'save')],
    draft(city, ['wind_speed_10m']),
    false,
    ({ body }) => ({
      status: body.result.status,
      effect: body.result.effect,
      message: '本地已保存，想用的时候我可以送去设备。',
    }),
  )
  s.calls.questionVerdict = true
  const q = await s.chat(askWind)
  assert.equal(q.message, question)
  assert.equal(q.message_source, 'personal')
  assert.equal(s.calls.filter((c) => !c.body.review).length, 1)
  assert.equal(s.calls.at(-1).body.review, 'comparison')
  assert.equal(s.calls[0].body.environment.sources[city.source].selection.required, 1)
  assert.equal(s.store.meta('pending_build').subject, undefined)
  const r = await s.chat('深圳')
  assert.equal(r.version.revision, 1)
  assert.equal(r.message_source, 'system')
  assert.deepEqual(s.calls.at(-1).body.result.permittedNext, ['open_here'])
  assert.equal(s.store.list().length, 1)
})
test('note receipts explain only the changed entry, with no execution permission or unrelated contents', async (t) => {
  const s = setup(
    t,
    [
      {
        kind: 'action',
        operation: 'note.replace',
        position: '第一条',
        item: 'N1.1',
        text: '还投影线',
      },
    ],
    draft(),
    false,
    ({ body }) => ({
      status: body.result.status,
      effect: body.result.effect,
      message: '第一条已经换成还投影线。',
    }),
    true,
  )
  const x = await s.send('chat', {
    text: '记事',
    tool: { kind: 'note', op: 'start', text: '借投影线' },
  })
  const { id, revision } = x.tools[0]
  await s.send('chat', {
    text: '新增',
    tool: { kind: 'note', op: 'append', id, revision, text: '拿门卡' },
  })
  assert.equal(s.calls.length, 0)
  const r = await s.chat('第一条改成还投影线')
  assert.equal(r.message_source, 'personal')
  const body = s.calls.at(-1).body
  assert.equal(body.result.tools[0].changed, '还投影线')
  assert(!JSON.stringify(body).includes('拿门卡'))
  assert.deepEqual(
    s.store.tool(id).items.map((x) => x.text),
    ['还投影线', '拿门卡'],
  )
  assert.equal(s.calls.length, 2)
  assert.equal(s.calls.at(-1).body.result.effect, 'tool')
})

test('Builder clarification is context for Personal, never fallback assistant copy', async (t) => {
  const out = { kind: 'clarify', message: '可否补一份要显示的个人资料？' }
  const s = setup(t, [{ subject: '深圳', ...wind, destination: 'web' }], out, false, () => {
    throw Error('offline')
  })
  const r = await s.chat('请给我做个网页天气应用，只显示深圳风速')
  assert.equal(r.message_source, 'system')
  assert.equal(r.kind, 'clarify')
  assert(!r.message.includes(out.message))
  assert.equal(s.calls.at(-1).body.result.clarification, out.message)
  assert.equal(s.store.list().length, 0)
  assert.deepEqual(s.store.latest(), r)
})

test('only an independently grounded, unchanged decision consumes a current web offer', async (t) => {
  const text = '就让这张风速卡留在网页里吧。'
  for (const patch of [
    {},
    { quote: 'other' }, // inert echo, cannot change or replace the current structured verdict
    { quote: text, action: 'none' },
    { action: 'retry' },
    { unchanged: false },
    { unconditional: false },
    { reference: 'other' },
    { unexpected: 'save' },
  ]) {
    const s = setup(
      t,
      [
        { ...windDevice, subject: '深圳' },
        {
          kind: 'resume_builder',
          relation: 'accept',
          destination: 'web',
          scope: 'save',
        },
        {
          quote: text,
          action: 'save',
          reference: 'presented',
          unchanged: true,
          unconditional: true,
          ...patch,
        },
      ],
      draft(city, ['wind_speed_10m']),
    )
    const q = await s.chat('帮我做一个眼镜上看深圳风速的小组件')
    assert(q.suggestions.length)
    const expires = s.store.meta('pending_build').expires
    const r = await s.chat(text)
    assert.equal(s.calls[2].body.review, 'consent')
    assert.equal(s.calls[2].body.presented.offer.button, q.suggestions[0])
    const approved = Object.keys(patch).length === 0 || patch.quote === 'other'
    assert.equal(s.calls.filter((c) => c.role === 'builder').length, Number(approved))
    assert.equal(s.store.list().length, Number(approved))
    if (approved) {
      assert.equal(r.version.revision, 1)
      assert.deepEqual(r.version.config.data, city)
    } else {
      assert.deepEqual(r.suggestions, q.suggestions)
      assert.equal(s.store.meta('pending_build').expires, expires)
    }
  }
})
test('a request with no object cannot offer an unregistered aggregate on either question path', async (t) => {
  for (const initial of [true, false]) {
    const line = '想看某座城市的风速，还是全国平均风速？'
    const s = setup(
      t,
      [{ ...wind, ...(initial && { dialogue: { subject: line } }) }],
      draft(),
      false,
      ({ body }) => {
        assert.equal(body.environment.sources[city.source].selection.required, 1)
        assert.equal(body.environment.sources[city.source].max_fields, 2)
        assert.equal(body.environment.chat_delivery, false)
        return {
          status: body.result.status,
          effect: body.result.effect,
          message: line,
        }
      },
    )
    const r = await s.chat(askWind)
    assert.equal(r.message_source, 'system')
    assert.notEqual(r.message, line)
    assert.equal(s.store.meta('pending_build').step, 'subject')
    assert.equal(s.store.list().length, 0)
  }
})

test('a redundant source on paused creation can only restore a proposal, never change the target', async (t) => {
  for (const target of [city.source, nba.source, 'A1']) {
    const s = setup(
      t,
      [
        { ...wind, source: city.source },
        { ...answer('好的。'), relation: 'aside' },
        {
          kind: 'resume_builder',
          relation: 'resume',
          target,
          source: city.source,
          subject: '深圳',
        },
      ],
      draft(city, ['wind_speed_10m']),
    )
    await s.chat(askWind)
    await s.chat('对了，风力是怎么测的？')
    const turn = await s.chat('接着刚才的，我选深圳')
    assert.equal(s.store.list().length, 0)
    assert(!s.calls.some((c) => c.role === 'builder'))
    assert.equal(Boolean(turn.suggestions?.length), target === city.source)
    if (target === city.source) {
      const v = await clickOpt(s, turn)
      assert.deepEqual(v.version.config.data, city)
      assert.equal(s.store.list().length, 1)
    }
  }
})

test('after selection the fallback can restate the offer but cannot exchange the object or field', async (t) => {
  for (const [line, trusted] of [
    ['仅在网页上保存深圳风速，可以吗？', true],
    ['仅在网页上保存上海风速，可以吗？', false],
    ['仅在网页上保存深圳气温，可以吗？', false],
  ]) {
    const s = setup(
      t,
      [{ ...windDevice, subject: '深圳' }],
      draft(city, ['wind_speed_10m']),
      false,
      ({ body }) => ({
        status: body.result.status,
        effect: body.result.effect,
        message: line,
      }),
      trusted,
    )
    const r = await s.chat('帮我做一个眼镜上看深圳风速的小组件')
    assert.equal(r.kind, 'unsupported')
    assert.equal(r.message_source, trusted ? 'personal' : 'system')
    assert.ok(r.suggestions.length)
    assert.equal(s.store.list().length, 0)
  }
})

// New isolated dialogue materials. Decisions are doubles; no App/Store methods are stubbed.
test('complete previous pair, bounded exact lookback and no write channel in recall', async (t) => {
  const question = '我在整理说明书。' + '甲'.repeat(220) + '乙类要低温。'
  for (const safe of [true, false]) {
    const s = setup(t, [
      answer('两种做法：按用途分，或者按材质分。'),
      answer('我会先按用途。'),
      { kind: 'recall', ref: 'H1' },
      safe ? answer('乙类需要低温。') : build,
    ])
    await s.chat(question)
    await s.chat('先说说前一种')
    const first = s.calls[1].body
    assert.equal(first.previous.user, question)
    assert.equal(first.previous.answer, '两种做法：按用途分，或者按材质分。')
    assert.equal(first.recent[0].user, question)
    const r = await s.chat('最初最后一条呢？')
    assert.equal(s.calls.length, 4)
    assert.equal(r.message_source, safe ? 'personal' : 'system')
    assert.equal(s.store.list().length, 0)
  }
})
const correction = (revision, changes) => ({
  kind: 'resume_builder',
  relation: 'correct',
  revision,
  changes,
})
const changes = [
  { part: 'field', op: 'replace', from: '风速', value: '湿度' },
  { part: 'field', op: 'keep', value: '气温' },
]
const targetFields = ['temperature_2m', 'relative_humidity_2m']
test('same effective binding in one turn, field correction first or object first, versioned before approval', async (t) => {
  const data = { ...city, city: '上海' }
  const start = '给我做一个天气应用，气温和风速'
  const correctionText = '气温不动，风速用湿度代替'
  for (const order of ['direct', 'fields', 'object']) {
    const s = setup(
      t,
      [
        order === 'direct' ? { ...weather(temp, hu), subject: '上海' } : pairFields,
        ...(order === 'object' ? [supply('上海'), correction(2, changes)] : [correction(1, changes)]),
        ...(order === 'fields' ? [supply('上海')] : []),
      ],
      draft(data, targetFields),
    )
    let r = await s.chat(order === 'direct' ? '给我做一个上海天气应用，只看气温和湿度' : start)
    if (order !== 'direct') {
      const expires = s.store.meta('pending_build').expires
      if (order === 'object') r = await s.chat('地方选上海')
      r = await s.chat(correctionText)
      assert.equal(s.store.list().length, 0)
      const active = s.store.meta('pending_build')
      assert.deepEqual(active.work.fields, targetFields)
      assert.deepEqual(active.work.excluded, ['wind_speed_10m'])
      assert.equal(active.expires, expires)
      if (order === 'fields') r = await s.chat('上海')
      assert.equal(r.kind, 'clarify')
      r = await approve(s, r)
      const input = s.calls.at(-1).body
      assert.equal(input.commission.original, start)
      assert.equal(
        input.commission.effective.history.some((x) => x.input === correctionText),
        true,
      )
      assert.deepEqual(input.data_request.required_fields, targetFields)
    }
    assert.equal(r.kind, 'created', JSON.stringify(r.trace))
    assert.deepEqual(r.version.config.data, data)
    assert.deepEqual(
      Object.values(r.version.config.components).map((c) => c.field),
      targetFields,
    )
    assert.equal(s.store.list().length, 1)
    assert(!s.store.meta('pending_build'))
  }
})
test('stale, unregistered or simultaneous accept cannot revise; wrong but legal selection only revises the draft', async (t) => {
  for (const action of [
    correction(9, changes),
    correction(1, [{ part: 'field', op: 'add', value: '气温' }]),
    correction(1, [{ part: 'field', op: 'add', value: 'score' }]),
    correction(1, [{ part: 'field', op: 'replace', from: 'wind_speed_10m', value: 'relative_humidity_2m' }]),
    { ...correction(1, changes), relation: 'accept' },
  ]) {
    const s = setup(t, [wind, action], draft(city, ['wind_speed_10m']))
    await s.chat('帮我做个看风速的天气小组件')
    const rej = await s.chat('先别，换成湿度')
    assert.equal(s.store.list().length, 0)
    const w = s.store.meta('pending_build').work
    const v = action.changes[0].value
    if (v === '气温' || v === 'relative_humidity_2m') {
      assert.equal(w.revision, 2)
      assert.deepEqual(
        w.fields,
        v === '气温' ? ['wind_speed_10m', 'temperature_2m'] : ['relative_humidity_2m'],
      )
    } else assert.equal(w.revision, 1)
    assert.equal(s.calls.filter((c) => c.role === 'builder').length, 0)
    await clickOpt(s, rej, '取消')
    assert(!s.store.meta('pending_build'))
  }
})
test('side discussion outlives recent window, then new task, old draft returns without grant', async (t) => {
  const s = setup(
    t,
    [
      weather(hu),
      ...Array.from({ length: 7 }, () => ({
        ...answer('这只是一段讨论。'),
        relation: 'aside',
      })),
      build,
      {
        kind: 'resume_builder',
        task: 'previous',
        revision: 1,
        relation: 'resume',
      },
      supply('北京'),
    ],
    draft({ ...city, city: '北京' }, ['relative_humidity_2m']),
  )
  const first = await s.chat('帮我做个天气应用，只显示湿度')
  for (let i = 0; i < 7; i++) await s.chat('说说版画构图' + i)
  await s.chat('再建一个NBA小组件，只看比分')
  const old = await s.chat('回去接着刚才那个没做完的天气应用')
  const ctx = s.calls.at(-1).body
  assert.equal(ctx.draft.previous.original, first.request.text)
  assert.equal(ctx.draft.previous.permission, 'none')
  assert(ctx.recent.some((x) => x.user === first.request.text))
  assert.equal(old.pending_task.request, first.request.text)
  const r = await s.chat('北京')
  assert.equal(s.store.list().length, 0)
  assert.equal((await approve(s, r)).version.config.data.city, '北京')
  assert.equal(s.store.meta('pending_build').query, nba.source)
})
test('same short reply binds to different actual prior questions, not an unrelated tool', async (t) => {
  for (const field of ['气温', '湿度']) {
    const s = setup(
      t,
      [weather(field === '气温' ? temp : hu), supply('深圳', 'save')],
      draft(city, [field === '气温' ? targetFields[0] : targetFields[1]]),
    )
    await s.chat('请做个天气应用，只想看' + field)
    const r = await s.chat('深圳')
    assert.equal(
      r.version.config.components.item0.field,
      field === '气温' ? targetFields[0] : targetFields[1],
    )
    assert.equal(s.calls.at(-1).body.data_request.subject, '深圳')
  }
})
test('contextual short tool command needs an independent matching action, not a guessed amount', async (t) => {
  for (const delta of [3, -3]) {
    const text = '进门三位'
    const s = setup(t, [
      delta !== 3
        ? { kind: 'clarify', message: '需要确认变化方向。' }
        : {
            kind: 'action',
            operation: 'counter.add',
            target: 'C1',
            delta: 3,
            evidence: text,
            basis: { quote: '三' },
          },
    ])
    const first = await s.send('chat', {
      text: '登记到访',
      tool: { kind: 'counter', op: 'start', value: 5 },
    })
    await s.chat(text)
    assert.equal(s.store.tool(first.tools[0].id).value, delta === 3 ? 8 : 5)
    assert.equal(s.calls.length, 1)
  }
})
test('explicit old and new references must agree with the bound previous object', async (t) => {
  for (const from of ['广州', '深圳']) {
    const s = setup(
      t,
      [
        { ...wind, source: city.source },
        supply('广州'),
        {
          ...correction(2, [{ part: 'subject', op: 'replace', from, value: '北京' }]),
          subject: '北京',
        },
      ],
      draft({ ...city, city: '北京' }, ['wind_speed_10m']),
    )
    await s.chat('做个小组件看风速')
    await s.chat('地点我选广州')
    const r = await s.chat('广州换成北京')
    assert.equal(s.store.list().length, 0)
    const valid = from === '广州'
    assert.equal(s.store.meta('pending_build').subject, valid ? '北京' : '广州')
    if (valid) {
      assert.deepEqual(s.store.meta('pending_build').work.excludedSubjects, ['广州'])
      assert.equal((await approve(s, r)).version.config.data.city, '北京')
    }
  }
})

test('anchored note correction requires independent local patch and byte-identical surroundings', async (t) => {
  for (const [after, candidate, ok, itemRef = 'N1.1'] of [
    ['蓝色', '边框刷蓝色，内衬用麻布。', true],
    ['蓝色', '边框刷蓝色，内衬用麻布。', true, 'N1.1 边框刷红色，内衬用麻布。'],
    ['蓝色', '边框刷蓝色，内衬用麻布。', false, 'N1.1 边框刷红色，内衬用丝绸。'],
    ['蓝色', '边框刷蓝色。', false],
    ['绿色', '边框刷绿色，内衬用麻布。', false],
  ]) {
    const instruction = '边框换成蓝色，内衬照旧'
    const s = setup(t, [
      {
        kind: 'action',
        operation: 'note.replace',
        item: itemRef,
        target: 'N1',
        text: candidate,
        link: { mode: 'revise', ref: 'H1' },
        span: { anchor: '边框', before: '红色', after },
        evidence: instruction,
      },
    ])
    const original = '边框刷红色，内衬用麻布。'
    const first = await s.send('chat', {
      text: '材料',
      tool: { kind: 'note', op: 'start', text: original },
    })
    await s.chat(instruction)
    const item = s.store.tool(first.tools[0].id)
    assert.equal(item.items[0].text, ok ? candidate : original)
    assert.equal(item.revision, first.tools[0].revision + (ok ? 1 : 0))
  }
})

test('a side discussion releases the suggestion slot without granting the suspended task', async (t) => {
  const msg = {
    ...answer('先把材料分成几段。'),
    opportunity: {
      goal: 'S1',
      difficulty: 'S2',
      plan: {
        need: '分段阅读',
        brief: '分成多页阅读说明',
        benefit: '不占用双手',
        action: 'create',
        capabilities: ['text'],
      },
    },
  }
  const s = setup(t, [weather(temp), msg, { ...answer('可以先分清几个步骤。'), relation: 'aside' }, msg])
  await s.chat('给我做一个天气应用，只看气温')
  const ask = '我想边操作边给新人讲解，双手拿着材料没法翻纸稿。'
  assert.equal((await s.send('proactive/check', { idle: true })).reason, 'busy')
  await s.chat(ask)
  assert(!s.store.meta('active'))
  await s.chat('暂时聊点别的')
  await s.chat(ask)
  assert.equal((await s.send('proactive/check', { idle: true })).suggestion.action, 'create')
  assert.equal(s.store.list().length, 0)
  assert.equal(s.store.meta('pending_build').query, city.source)
})

test('budgeted dialogue has complete pairs and SQLite lookback outside both recent and index; no authority', async (t) => {
  const old = process.env.LF_CONTEXT_TOKENS
  t.after(() => {
    if (old === undefined) delete process.env.LF_CONTEXT_TOKENS
    else process.env.LF_CONTEXT_TOKENS = old
  })
  const s = setup(t, [
    answer('记录的是材料比较。'),
    { kind: 'recall', query: '暗房配方 第二栏 试验' },
    answer('后半段讨论的是硫代硫酸钠。'),
    { kind: 'recall', ref: 'H1' },
    build,
  ])
  const first = '暗房配方，' + '第一栏是规格。'.repeat(78) + '第二栏提到硫代硫酸钠。'
  const add = (user, answer) => {
    const x = trace()
    s.store.record({
      id: x.id,
      at_ms: x.started_ms,
      trace: x,
      request: { text: user },
      kind: 'answer',
      message: answer,
      message_source: 'personal',
    })
  }
  add(first, '要比较的两种方案是纸基和树脂。')
  for (let i = 0; i < 26; i++) add('插话' + i + '月相记录'.repeat(40), '问题' + i + '的回答')
  await s.chat('刚才比较什么？')
  assert.equal(s.calls[0].body.recent[0].user, first)
  assert.equal(s.calls[0].body.recent.length, 27)
  process.env.LF_CONTEXT_TOKENS = '600'
  const out = await s.chat('暗房配方的第二栏呢？')
  assert.equal(out.message_source, 'personal')
  const ctx = s.calls[1].body
  assert(ctx.searchable_history && ctx.earlier.length && !JSON.stringify(ctx).includes('硫代硫酸钠'))
  assert.equal(s.calls[2].continuation.history.user, first)
  assert.equal(s.calls[2].continuation.history.ref, 'H1')
  assert.equal(s.calls[2].continuation.permission, 'none')
  await s.chat('那里还有哪些选择？')
  assert.equal(s.store.list().length, 0)
  assert.equal(s.calls.filter((c) => c.role === 'builder').length, 0)
})
test('equivalent retention assertions use current projection; a collision freezes the previous grant until corrected', async (t) => {
  const input = '帮我建个天气应用看气温和风速'
  for (const keep of [
    [],
    [{ part: 'field', op: 'keep', value: '风速' }],
    [{ part: 'requirement', op: 'keep', value: '风速保持' }],
  ]) {
    const fields = ['relative_humidity_2m', 'wind_speed_10m']
    const s = setup(
      t,
      [
        pairFields,
        correction(1, [{ part: 'field', op: 'replace', from: '气温', value: '湿度' }, ...keep]),
        supply('深圳'),
      ],
      draft(city, fields),
    )
    await s.chat(input)
    await s.chat('改用湿度代替气温，风速保持')
    const ask = await s.chat(city.city)
    assert.deepEqual(s.store.meta('pending_build').work.fields, fields)
    assert.equal(s.store.list().length, 0)
    assert.equal((await approve(s, ask)).version.revision, 1)
  }
  const s = setup(
    t,
    [
      pairFields,
      correction(1, [{ part: 'field', op: 'replace', from: '降水概率', value: '湿度' }]),
      supply('深圳'),
      { kind: 'resume_builder', relation: 'accept' },
      correction(2, [{ part: 'field', op: 'replace', from: '气温', value: '湿度' }]),
    ],
    draft(city, ['relative_humidity_2m', 'wind_speed_10m']),
  )
  await s.chat(input)
  const bad = '将气温替换为湿度'
  await s.chat(bad)
  await s.chat(city.city)
  assert.equal(s.store.meta('pending_build').conflict.input, bad)
  await s.chat('确定保存')
  assert.equal(s.store.list().length, 0)
  assert.equal(s.calls.filter((x) => x.role === 'builder').length, 0)
  const next = await s.chat('气温用湿度替换')
  assert.equal((await approve(s, next)).version.config.data.city, city.city)
})
test('expired authority leaves recoverable material but requires a new review', async (t) => {
  const s = setup(
    t,
    [
      wind,
      {
        kind: 'resume_builder',
        relation: 'resume',
        revision: 1,
        subject: city.city,
      },
    ],
    draft(city, ['wind_speed_10m']),
  )
  const original = '做个天气应用只看风速'
  await s.chat(original)
  s.store.putMeta('pending_build', {
    ...s.store.meta('pending_build'),
    expires: Date.now() - 2,
  })
  const next = await s.chat('继续刚才的应用，地点选深圳')
  assert.equal(s.calls[1].body.draft.permission, 'none')
  assert.equal(s.calls[1].body.draft.original, original)
  assert.equal((await approve(s, next)).version.revision, 1)
})
test('non-data invitation, one short response prepares a review, failed revision removes the decision at the API', async (t) => {
  const { travel } = await import('@lensforge/core/fixtures')
  const cfg = structuredClone(travel.config)
  cfg.state.bag.initial.push({ id: 'sun', text: '遮阳伞', checked: false })
  const edit = {
    target: 'A1',
    changes: [{ part: 'requirement', op: 'add', value: '遮阳伞' }],
  }
  for (const indirect of [true, false]) {
    const s = setup(
      t,
      [
        {
          ...answer('要把遮阳伞补进去吗？'),
          invite: edit,
          ...(indirect && { follow_up: 'discussion' }),
        },

        { kind: 'resume_builder', relation: 'accept' },
        correction(1, [{ part: 'field', op: 'add', value: '体积' }]),
      ],
      { kind: 'modify', message: '修改', config: cfg },
    )
    s.store.save(travel, trace())
    const a = await s.chat('清单好像少了遮阳伞', travel.app_id)
    assert.equal(a.pending_task.target.revision, 1)
    const b = await s.chat('行啊', travel.app_id)
    assert(b.proposal, JSON.stringify(b))
    assert.equal(s.store.read(travel.app_id).revision, 1)
    await s.chat('改成防晒帽吧', travel.app_id)
    assert.equal(s.store.pending().length, 0)
    assert.equal(s.store.meta('pending_build').conflict.input, '改成防晒帽吧')
    await s.send('confirm', { proposal_id: b.proposal.id, accept: true }, 409)
    assert.equal(s.store.read(travel.app_id).revision, 1)
  }
})
test('tool invitation can only apply the one bound adjustment, once', async (t) => {
  const accept = { kind: 'resume_builder', relation: 'accept' }
  const s = setup(t, [
    {
      ...answer('给这次统计加四份吗？'),
      invite: {
        command: {
          kind: 'action',
          operation: 'counter.add',
          basis: { quote: '四' },
          target: 'C1',
          delta: 4,
        },
      },
    },
    accept,
    {
      quote: '好的',
      action: 'tool',
      reference: 'presented',
      unchanged: true,
      unconditional: true,
    },
    accept,
  ])
  const a = await s.send('chat', {
    text: '计数',
    tool: { kind: 'counter', op: 'start', label: '稿件', value: 3 },
  })
  const id = a.tools[0].id
  await s.chat('再加四份')
  assert.equal(s.store.tool(id).value, 3)
  await s.chat('好的')
  assert.equal(s.store.tool(id).value, 7)
  await s.chat('好的')
  assert.equal(s.store.tool(id).value, 7)
})

test('long revision history is independent of grant lifetime, explicit keep may not contradict removal', async () => {
  const { initialWork, revise } = await import('../src/revisions.ts')
  let w = initialWork('建立温湿度表，显示湿度和风速', city.source, ['relative_humidity_2m', 'wind_speed_10m'])
  for (let i = 0; i < 16; i++) {
    const from = i % 2 ? '气温' : '风速',
      value = i % 2 ? '风速' : '气温'
    w = revise(w, from + '换成' + value, [{ part: 'field', op: 'replace', from, value }], city.source)
    assert(w)
  }
  assert.equal(w.history.length, 16)
  assert.equal(
    revise(
      w,
      '删除风速并保留风速',
      [
        { part: 'field', op: 'remove', value: '风速' },
        { part: 'field', op: 'keep', value: '风速' },
      ],
      city.source,
    ),
    undefined,
  )
})
test('verified contrast may mention an excluded field but cannot attest a different result or perform a new action', async (t) => {
  for (const consistent of [true, false]) {
    const line = consistent ? '保存了气温和相对湿度，原来的风速已移除。' : '保存了气温、风速和相对湿度。'
    const compose = ({ body }) => ({
      status: body.result.status,
      effect: body.result.effect,
      message: body.result.status === 'completed' ? line : '选择一个城市。',
    })
    const s = setup(
      t,
      [pairFields, correction(1, changes), supply('深圳')],
      draft(city, targetFields),
      false,
      compose,
      consistent,
    )
    await s.chat('帮我做个天气应用，气温和风速')
    await s.chat('气温别动，风速换成湿度')
    const turn = await approve(s, await s.chat(city.city))
    assert.equal(turn.version.revision, 1)
    assert.equal(s.store.list().length, 1)
    assert.equal(turn.message_source, consistent ? 'personal' : 'system')
    assert.equal(s.calls.at(-1).body.review, 'comparison')
    assert.deepEqual(s.calls.at(-1).body.projection.removed, ['风速'])
  }
})
test('a quoted fragment containing one registered value can prepare a review after a digression, never authorize a save', async (t) => {
  for (const subject of ['广州市区', '广州或深圳']) {
    const s = setup(
      t,
      [
        wind,
        { ...answer('有两类印刷方式。'), relation: 'aside' },
        {
          ...supply(subject === '广州市区' ? '广州' : subject),
          relation: 'resume',
          revision: 1,
          evidence: '回到刚才的任务，地点是' + subject,
        },
      ],
      draft({ ...city, city: '广州' }, ['wind_speed_10m']),
    )
    await s.chat('建一个风速小组件')
    await s.chat('先聊一下印刷')
    const approval = await s.chat('回到刚才的任务，地点是' + subject)
    assert.equal(s.store.list().length, 0)
    if (subject === '广州市区') assert.equal((await approve(s, approval)).version.config.data.city, '广州')
    else assert(!approval.suggestions?.length)
  }
})

test('a redundant ordinal must agree with the displayed choice, revision and independent authorization', async (t) => {
  const quote = '这个就留在网页里吧。'
  for (const patch of [
    {},
    { option: 2 },
    { revision: 2 },
    { option: '1' },
    { scope: 'once' },
    { task: 'previous' },
    { invented: true },
    { denied: true },
  ]) {
    const { denied, ...extra } = patch
    const s = setup(
      t,
      [
        { ...windDevice, subject: '深圳' },
        {
          kind: 'resume_builder',
          revision: 1,
          relation: 'accept',
          scope: 'save',
          destination: 'web',
          option: 1,
          ...extra,
        },
        {
          quote,
          action: denied ? 'none' : 'save',
          reference: 'presented',
          unchanged: true,
          unconditional: true,
        },
      ],
      draft(city, ['wind_speed_10m']),
    )
    const r = await s.chat('我要一个眼镜上看深圳风速的小组件')
    assert(r.suggestions?.length)
    await s.chat(quote)
    const expected = Number(!Object.keys(patch).length)
    assert.equal(s.calls.filter((x) => x.role === 'builder').length, expected)
    assert.equal(s.store.list().length, expected)
    if (expected) assert.equal(s.calls[2].body.review, 'consent')
  }
})

test('independent edits and withdrawals leave other unresolved requirements frozen', async (t) => {
  const field = (from, value) => ({ op: 'replace', part: 'field', from, value })
  const queue = [
    pairFields,
    correction(7, [field('风速', '湿度')]),
    correction(9, [field('气温', '体感温度')]),
    supply('深圳'),
  ]
  const s = setup(t, queue, draft(city, ['precipitation_probability', 'relative_humidity_2m']))
  const state = () => s.store.meta('pending_build')
  await s.chat('帮我建个天气应用看气温和风速')
  await s.chat('风速改成湿度')
  await s.chat('气温改成体感温度')
  const [first, second] = state().unresolved
  assert.notEqual(first.ref, second.ref)
  await s.chat(city.city)
  queue.push(correction(state().work.revision, [field('气温', '降水概率')]))
  await s.chat('气温改成降水概率')
  assert.deepEqual(state().unresolved, [first, second])
  const quote = '撤回体感温度的调整'
  queue.push({
    kind: 'resume_builder',
    relation: 'correct',
    revision: state().work.revision,
    resolutions: [{ ref: second.ref, action: 'withdraw', quote }],
  })
  await s.chat(quote)
  assert.deepEqual(state().unresolved, [first])
  assert.equal(state().offered, undefined)
  assert.equal(s.calls.filter((x) => x.role === 'builder').length, 0)
  queue.push(correction(state().work.revision, [field('风速', '湿度')]))
  const offered = await s.chat('把风速换成湿度')
  assert.deepEqual(state().work.fields, ['precipitation_probability', 'relative_humidity_2m'])
  assert.equal(state().conflict, undefined)
  assert.equal((await approve(s, offered)).version.revision, 1)
  assert.equal(s.store.list().length, 1)
})
test('registered field ID binds candidate independently of redundant quote', async (t) => {
  for (const id of ['temperature_2m', 'wind_speed_10m', 'missing']) {
    const s = setup(
      t,
      [{ subject: '深圳', ...build, source: city.source, fields: [{ id, quote: '气温' }] }],
      draft(city, ['temperature_2m']),
    )
    const u = await s.chat('请建个深圳天气小组件，不看风速，只要气温')
    assert.equal(s.store.list().length, Number(id === 'temperature_2m'))
    const builder = s.calls.find((x) => x.role === 'builder')
    if (id === 'missing') assert.equal(builder, undefined)
    else assert.deepEqual(builder.body.data_request.required_fields, [id])
    if (u.version) assert.deepEqual(s.calls.at(-1).body.data_request.required_fields, ['temperature_2m'])
  }
})

test('a resolution cannot substitute an unrelated slot even when it names the right issue', async (t) => {
  const delta = (from, value) => ({ part: 'field', op: 'replace', from, value })
  const queue = [pairFields, correction(11, [delta('风速', '湿度')]), supply('深圳')]
  const s = setup(t, queue, draft(city, ['precipitation_probability', 'apparent_temperature']))
  const state = () => s.store.meta('pending_build')
  await s.chat('帮我建个天气应用看气温和风速')
  await s.chat('风速改为湿度')
  const issue = state().unresolved[0]
  await s.chat(city.city)
  async function replace(quote, change) {
    queue.push({
      ...correction(state().work.revision, [change]),
      resolutions: [{ ref: issue.ref, action: 'replace', quote }],
    })
    return s.chat(quote)
  }
  await replace('气温改为降水概率', delta('气温', '降水概率'))
  assert.deepEqual(state().unresolved, [issue])
  assert.equal(state().offered, undefined)
  assert.equal(s.store.list().length, 0)
  const offer = await replace('风速还是改成体感温度', delta('风速', '体感温度'))
  assert.equal(state().conflict, undefined)
  assert.deepEqual(state().work.fields, ['precipitation_probability', 'apparent_temperature'])
  assert.equal(state().work.dispositions.at(-1).action, 'replace')
  assert.equal((await approve(s, offer)).version.revision, 1)
  assert.equal(s.store.list().length, 1)
})

test('a redundant resume target only prepares a matching versioned invitation', async (t) => {
  const { travel } = await import('@lensforge/core/fixtures')
  for (const [target, revision, ok] of [
    ['A1', 1, true],
    ['A2', 1, false],
    ['A1', 2, false],
  ]) {
    const cfg = structuredClone(travel.config)
    cfg.state.bag.initial.push({ id: 'cloth', text: '擦镜布', checked: false })
    const s = setup(
      t,
      [
        {
          ...answer('需要补上擦镜布吗？'),
          invite: { target: 'A1', changes: [{ part: 'requirement', op: 'add', value: '擦镜布' }] },
        },
        { kind: 'resume_builder', target, revision, relation: 'accept', evidence: '行啊' },
      ],
      { kind: 'modify', message: '待核对', config: cfg },
    )
    s.store.save(travel, trace())
    await s.chat('清单好像漏了擦镜布', travel.app_id)
    const r = await s.chat('行啊', travel.app_id)
    assert.equal(!!r.proposal, ok, JSON.stringify(r.trace))
    assert.equal(
      s.calls.filter((x) => x.role === 'builder').length,
      ok ? 2 : 0,
      JSON.stringify(r.trace.events),
    )
    assert.deepEqual(s.store.read(travel.app_id), travel)
  }
})

test('adopted context supplies a registered subject and fields to both planning and candidate validation', async (t) => {
  for (const [plan, query, field, quote] of [
    [weather(temp), city, temp.id, '深圳的气温'],
    [score, nba, 'score', '76人的比分'],
  ]) {
    const s = setup(
      t,
      [
        answer(quote),
        {
          ...plan,
          subject: query.city ?? '76人',
          destination: 'web',
          materials: [{ ref: 'H1', speaker: 'answer', quote }],
        },
      ],
      draft(query, [field]),
    )
    await s.chat('给我一个看板建议')
    const r = await s.chat('按上面这个方案建一个，保存在网页')
    assert.equal(r.kind, 'created', JSON.stringify(r.trace))
    assert.deepEqual(r.version.config.data, query)
    assert.deepEqual(
      Object.values(r.version.config.components).map((x) => x.field),
      [field],
    )
    const b = s.calls.find((x) => x.role === 'builder').body
    assert.equal(b.data_request.subject, query.city ?? query.team)
    assert.deepEqual(b.data_request.required_fields, [field])
    assert.equal(b.commission.effective.citations[0].quote, quote)
  }
})

test('an explicit matching draft revision is a concurrency check, not a scope change', async (t) => {
  for (const revision of [undefined, 1, 2]) {
    const s = setup(
      t,
      [wind, { ...supply('北京', 'save'), revision }],
      draft({ ...city, city: '北京' }, ['wind_speed_10m']),
    )
    await s.chat('建一个显示风速的天气应用')
    const r = await s.chat('就看北京。')
    assert.equal(s.calls.filter((x) => x.role === 'builder').length, revision === 2 ? 0 : 1)
    assert.equal(s.store.list().length, revision === 2 ? 0 : 1)
    if (revision !== 2) assert.equal(r.version.config.data.city, '北京')
  }
})

test('registered selections reach Builder by ID across direct, supply, edits and preferences without echoing names', async (t) => {
  for (const [query, field, request, answer, key] of [
    [nba, 'score', '做一个看篮球分数的应用', '我关注费城76人，就选他们。', 'PHI'],
    [city, 'temperature_2m', '做个温度看板', '用上次出差的地方', '深圳'],
  ]) {
    const first = { ...basic, source: query.source, fields: [field] }
    for (const continued of [true, false]) {
      const s = setup(
        t,
        continued ? [first, supply(key, 'save')] : [{ ...first, subject: key }],
        draft(query, [field]),
      )
      if (continued) {
        assert.equal((await s.chat(request)).kind, 'clarify')
        assert.equal(s.store.list().length, 0)
      }
      const r = await s.chat(continued ? answer : request + '，' + answer)
      assert.equal(r.kind, 'created', JSON.stringify(r.trace.events))
      assert.deepEqual(r.version.config.data, query)
      assert.equal(s.store.list().length, 1)
      const entry = s.calls[0].body.environment.sources[query.source]
      assert(entry.selection.ids[key].label)
      assert(entry.field_names[field])
      const builders = s.calls.filter((c) => c.role === 'builder')
      assert.equal(builders.length, 1)
      assert.equal(builders[0].body.data_request.subject, key)
      assert.deepEqual(builders[0].body.data_request.required_fields, [field])
      assert.equal(s.calls.candidates.length, 1)
    }
    const pref = setup(t, [{ ...first, default_ref: 0 }], draft(query, [field]))
    await pref.send('preferences', {
      action: 'set',
      data: { scope: '看板', key: '默认对象', value: key },
      confirm: true,
    })
    assert.deepEqual((await pref.chat(request)).version.config.data, query)
    assert.equal(pref.calls.at(-1).body.data_request.subject_basis, 'confirmed_default')
  }
})
test('no fuzzy registration or candidate substitution; wrong but valid semantic choice must reach actual review', async (t) => {
  for (const choice of [
    { subject: '费城76人' },
    { subject: 'PHI', fields: ['not_a_field'] },
    { subject: 'DEN' },
    { subject: 'PHI', fields: ['temperature_2m'] },
  ]) {
    const s = setup(t, [{ ...build, ...choice }])
    await s.chat('做一张篮球卡，关注费城76人')
    assert.equal(s.store.list().length, 0)
    assert.equal(s.calls.filter((c) => c.role === 'builder').length, choice.subject === 'DEN' ? 2 : 0)
  }
  const s = setup(
    t,
    [{ ...build, subject: 'DEN', fields: ['score'] }],
    draft({ ...nba, team: 'DEN' }, ['score']),
  )
  s.calls.verdicts = Array.from({ length: 3 }, () => ({
    consistent: false,
    reason: '查询对象与用户选定对象不符',
  }))
  await s.chat('做一张篮球卡，显示费城76人的比分')
  assert(s.calls.candidates.length > 0)
  assert.equal(s.calls.candidates[0].candidate.data.team, 'DEN')
  assert.equal(s.store.list().length, 0)
})

test('ID change clears no unrelated selection and cannot change a kept subject', async (t) => {
  const { editWork } = await import('../src/revisions.ts')
  for (const [query, subject, next, field, added] of [
    [city, '深圳', '北京', 'temperature_2m', 'wind_speed_10m'],
    [nba, 'PHI', 'DEN', 'score', 'matchup'],
  ]) {
    const cfg = draft(query, [field]).config
    const keep = { part: 'subject', op: 'keep', value: subject }
    const add = { part: 'field', op: 'add', value: added }
    const w = editWork(cfg, '还想多看一项，原来的不动', [keep, add])
    assert.equal(w.subject, subject)
    assert.deepEqual(w.fields, [field, added])
    assert(!editWork(cfg, '还想多看一项，原来的不动', [{ ...keep, value: next }, add]))
    const changed = editWork(cfg, '用之前讨论过的另一个对象', [
      { part: 'subject', op: 'replace', from: subject, value: next },
    ])
    assert.equal(changed.subject, next)
    assert.deepEqual(changed.fields, [field])
    assert(!editWork(cfg, '换一个', [{ part: 'subject', op: 'replace', from: 'unknown', value: next }]))
  }
})

test('ordinary Web holds the preview scope through object supply, rechecks the real binding and only accepts that preview once', async (t) => {
  const s = setup(t, [{ ...score, scope: 'preview' }, supply('PHI', 'save')], draft(nba, ['score']))
  const start = await s.chat('给我试做一个比分小组件，先别存')
  assert.equal(start.kind, 'clarify')
  const r = await s.chat('就看费城')
  assert.equal(r.kind, 'answer', JSON.stringify(r.trace))
  assert.deepEqual(s.store.list(), [])
  assert.equal(s.store.meta('pending_build'), null)
  const { suggestion } = await s.send('proactive/check', { idle: true })
  assert.equal(suggestion.status, 'preview')
  assert.deepEqual(suggestion.preview.candidate.config.data, nba)
  const feed = { id: suggestion.id, revision: suggestion.revision, action: 'accept' }
  const a = await s.send('proactive/feedback', feed)
  await s.send('proactive/feedback', feed, 409)
  assert.equal(a.status, 'saved')
  assert.equal(s.store.entries(a.version.app_id).length, 1)
  assert.deepEqual(a.version, suggestion.preview.candidate)
})
test('data review distinguishes an offline sample from a configuration defect and stops on unchanged evidence', async (t) => {
  for (const category of ['external', 'insufficient', 'configuration', undefined]) {
    const s = setup(t, [{ ...score, subject: 'PHI' }], draft(nba, ['score']))
    s.calls.verdicts = [{ consistent: false, category, reason: '需要核实展示范围' }]
    const r = await s.chat('创建只看费城比分的应用')
    assert.equal(r.kind, 'error')
    assert.equal(r.trace.repairs, Number(category === 'configuration'))
    assert.equal(s.calls.filter((x) => x.role === 'builder').length, category === 'configuration' ? 2 : 1)
    assert.equal(s.calls.candidates.length, 1)
    const evidence = s.calls.candidates[0]
    assert.equal(evidence.data_binding.simulation.provider_status, 'not_tested')
    assert.deepEqual(evidence.data_binding.refresh_inputs, ['primary'])
    assert.deepEqual(
      evidence.data_binding.display.map((x) => x.field),
      ['score'],
    )
    assert(!JSON.stringify(evidence.samples).includes('unavailable'))
    assert.deepEqual(s.store.list(), [])
    assert.ok(r.pending_task)
  }
})

test('a literal qualifier accompanying a registered projection preserves the field and review boundary', async (t) => {
  for (const [first, subject, query, field, quote] of [
    [build, 'PHI', nba, 'score', '只看比分'],
    [{ ...basic, source: 'open-meteo' }, '深圳', city, 'wind_speed_10m', '仅留风速'],
  ]) {
    const edits = [
      { part: 'field', op: 'set', value: field },
      { part: 'requirement', op: 'set', value: quote },
    ]
    const s = setup(
      t,
      [first, { ...supply(subject, 'save'), revision: 1, changes: edits }],
      draft(query, [field]),
    )
    assert.equal((await s.chat('新建一个小组件')).kind, 'clarify')
    const r = await s.chat(subject + '，' + quote)
    assert.equal(r.pending_task?.conflict, undefined)
    assert.ok(r.suggestions?.length, JSON.stringify({ subject, r }))
    const v = await approve(s, r)
    assert.equal(v.kind, 'created', JSON.stringify(v.trace))
    assert.deepEqual(v.version.config.data, query)
    assert.deepEqual(
      Object.values(v.version.config.components).map((c) => c.field),
      [field],
    )
    const { initialWork, revise } = await import('../src/revisions.ts')
    const w = initialWork('材料', query.source)
    assert.equal(revise(w, '无引文', edits, query.source), undefined)
    assert.equal(revise(w, quote, [edits[1]], query.source), undefined)
    assert.equal(revise(w, quote, [{ ...edits[0], value: 'not_a_field' }, edits[1]], query.source), undefined)
  }
})

test('continuation accepts one coherent registered projection and never treats a conflict as consent', async (t) => {
  const set = (value) => ({ part: 'field', op: 'set', value })
  for (const extra of [
    { range: 'next', fields: ['tipoff'] },
    { range: 'next', fields: ['tipoff'], changes: [set('tipoff')] },
    { range: 'next', changes: [set('tipoff')] },
  ]) {
    const query = { ...nba, mode: 'next' }
    const s = setup(t, [build, { ...supply('PHI', 'save'), ...extra }], draft(query, ['tipoff']))
    await s.chat('创建赛程组件')
    const review = await s.chat('费城，下一场开赛时间')
    assert.equal(s.store.meta('pending_build').work.range, 'next')
    const r = await approve(s, review)
    assert.deepEqual(r.version.config.data, query)
    assert.deepEqual(s.calls.find((x) => x.role === 'builder').body.data_request.required_fields, ['tipoff'])
  }
  for (const extra of [
    { fields: ['score'], changes: [set('tipoff')] },
    { range: 'next', relation: 'accept' },
    { fields: ['unregistered'] },
    { fields: ['score'], revision: 7 },
    { fields: ['score'], scope: 'once' },
  ]) {
    const s = setup(t, [build, { ...supply('PHI', 'save'), ...extra }], draft(nba, ['score']))
    await s.chat('新建比赛组件')
    await s.chat('改一下选项')
    assert.equal(s.store.list().length, 0)
    assert.equal(
      s.calls.some((x) => x.role === 'builder'),
      false,
    )
  }
})

test('preview and commit compare data slots in display order, not JSON insertion order', async (t) => {
  const output = draft(city, [temp.id, speed.id])
  output.config.components = Object.fromEntries(Object.entries(output.config.components).reverse())
  const s = setup(t, [{ ...pairFields, subject: city.city, scope: 'preview' }], output)
  const r = await s.chat('把两项并排放，先试用')
  assert.equal(r.kind, 'answer', JSON.stringify(r.trace))
  assert.deepEqual(s.store.list(), [])
  const { suggestion: p } = await s.send('proactive/check', { idle: true })
  const save = await s.send('proactive/feedback', { id: p.id, revision: p.revision, action: 'accept' })
  assert.equal(save.status, 'saved')
  assert.equal(save.version.config.components.item0.field, temp.id)
  assert.equal(save.version.config.components.item1.field, speed.id)
})

test('correcting a concrete receipt difference does not re-enter Builder or save twice',async t=>{
 const s=setup(t,[{subject:'深圳',...wind,destination:'web'}],draft(city,['wind_speed_10m']),false,
 ({body,tools,store})=>{
   assert.equal(tools,false)
   assert.equal(store.db.isTransaction,false)
   return {status:body.result.status,effect:body.correction?body.result.effect:'none',message:body.correction?'已保存风速卡。':'没有改动。'}
 },true)
 const r=await s.chat('创建风速卡')
 assert.equal(r.message,'已保存风速卡。')
 assert.equal(r.message_source,'personal')
 assert.equal(s.calls.filter(x=>x.role==='builder').length,1)
 assert.equal(s.calls.filter(x=>x.body.correction).length,1)
 assert.equal(s.store.entries(r.version.app_id).length,1)
})

test('an explicit projection difference permits one read-only rewrite and requires a second check',async t=>{
  for(const approved of [true,false]){
    const s=setup(t,[
      {subject:'深圳',...wind,destination:'web'},
      {consistent:false,difference:'实际字段为风速'},
      {consistent:approved}
    ],draft(city,['wind_speed_10m']),false,({body,tools,store})=>{
      assert.equal(tools,false)
      assert.equal(store.db.isTransaction,false)
      return {status:body.result.status,effect:body.result.effect,message:body.correction?'展示风速。':'展示气温。'}
    })
    const r=await s.chat('做个风速卡')
    assert.equal(r.kind,'created')
    assert.equal(r.message_source,approved?'personal':'system')
    assert.equal(s.calls.filter(x=>x.body.review==='comparison' && x.body.message).length,2)
    assert.equal(s.calls.filter(x=>x.body.correction).length,1)
    assert.equal(s.calls.filter(x=>x.role==='builder').length,1)
    assert.equal(s.store.entries(r.version.app_id).length,1)
    assert.doesNotMatch(r.message,/展示气温/)
    if(approved)assert.equal(r.message,'展示风速。')
  }
})
