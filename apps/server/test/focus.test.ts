import { handoff } from './handoff.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime, prepareVersion } from '@lensforge/core'
import { fitness, coffee, travel, speech } from '@lensforge/core/fixtures'
import { createApi } from '../src/http.ts'
import { Store, trace } from '../src/store.ts'
import { describeCapabilities, supported, targetCapabilities, prepareTarget } from '../src/capabilities.ts'
import { profile, feasible } from '../src/offer.ts'
import { Library } from '../../rayneo-rapp/product/store.ts'
import { present, appButtons, progress, focusRows } from '../../rayneo-rapp/product/presentation.ts'

const clock = {
  schema_version: '1.0',
  app_id: 'watch',
  name: '浸泡',
  layout: { preset: 'single_focus' },
  state: {},
  params: { period: 90 },
  timers: { a: { duration_source: { type: 'param', key: 'period' } } },
  components: {
    face: { type: 'Timer', timer_id: 'a', slot: 'content', label: '倒计时' },
  },
  actions: {
    toggle: { steps: [{ op: 'timer.toggle', timer_id: 'a' }] },
    notify: { steps: [{ op: 'alert.show', message: '浸泡结束' }] },
  },
  events: { 'timer.a.finished': 'notify' },
  input_bindings: { primary: 'toggle' },
}
const counter = {
  schema_version: '1.0',
  app_id: 'visits',
  name: '访问量',
  layout: { preset: 'single_focus' },
  state: { visits: { type: 'integer', min: 0, initial: 0, max: 999999 } },
  components: {
    metric: { type: 'Metric', key: 'visits', slot: 'content', label: '人次' },
  },
  actions: {
    add: { steps: [{ op: 'state.increment', key: 'visits', value: 1 }] },
  },
  input_bindings: { primary: 'add' },
}
const version = (config, revision = 1) => ({
  config,
  revision,
  app_id: config.app_id,
})
const both = { web: true, rapp: true }

test('matrix and target preflight are closed by default, preserve legacy layouts, and respect individual caps', () => {
  for (const proof of [undefined, {}, { web: true }, { rapp: true }, both]) {
    const caps = targetCapabilities(supported, proof)
    assert.equal(describeCapabilities(caps).includes('content=Text|Metric|Timer'), proof === both)
    for (const c of [clock, counter]) assert.equal(prepareTarget(version(c), caps).ok, proof === both)
    for (const v of [fitness, coffee, travel, speech]) assert(prepareTarget(v, caps).ok)
    assert(feasible(['count', 'timer'], caps))
    assert(!feasible(['timer', 'text'], caps))
  }
  assert(
    !prepareTarget(
      version(clock),
      targetCapabilities(
        supported.filter((c) => c !== 'timer'),
        both,
      ),
    ).ok,
  )
})
test('real HTTP handlers with offline model outputs choose enabled layouts, keep standalone timer fallback and prevent sync to unknown targets', async () => {
  for (const proof of [both, undefined]) {
    const store = new Store(':memory:')
    let config = clock
    const prompts = []
    const api = createApi(store, {
      personalModel: handoff(),
      focusTargets: proof,
      model: {
        name: 'offline',
        enabled: () => true,
        complete: async (messages) => {
          prompts.push(messages[0].content)
          return {
            role: 'assistant',
            content: JSON.stringify({
              kind: 'create',
              message: '好了',
              config,
            }),
          }
        },
      },
    })
    try {
      const post = async (text) =>
        (
          await api.inject({
            method: 'POST',
            url: '/api/chat',
            payload: { text, intent: 'create' },
          })
        ).json()
      const r = await post('新建一个浸泡倒计时应用，90秒，可以暂停恢复，到时提醒。')
      assert.equal(r.kind, 'created', JSON.stringify(r.trace))
      assert.equal(r.version.config.layout.preset, proof ? 'single_focus' : 'step_card')
      assert.equal(prompts[0].includes('single_focus 只能放 Text'), !proof)
      assert(profile(r.version).includes('timer'))
      config = counter
      const cnt = await post('新建一个访问量应用，一直累计人次。')
      if (proof) {
        assert.equal(cnt.kind, 'created', JSON.stringify(cnt.trace))
        assert.deepEqual(createRuntime(cnt.version, () => 0).dispatch('primary').view.slots.content, {
          label: '人次',
          type: 'Metric',
          value: 1,
        })
      } else {
        assert.notEqual(cnt.kind, 'created')
        assert.equal(store.list().length, 1)
        store.save(prepareVersion(version(counter)).value, trace())
        assert.equal(
          (
            await api.inject({
              method: 'POST',
              url: '/api/sync',
              payload: { app_id: counter.app_id, revision: 1 },
            })
          ).statusCode,
          409,
        )
        assert.equal(store.delivery(counter.app_id), undefined)
      }
    } finally {
      await api.close()
      store.db.close()
    }
  }
})
test('rapp Library keeps original denominator, crown controls, alert and exit through upgrade', async () => {
  let data
  const save = async (json) => {
    data = json
  }
  let lib = new Library(save)
  const slot = () => lib.frame.view.slots.content
  const button = (t) => appButtons(lib.current, lib.frame, false, t)[1].label
  await lib.install({ delivery_id: 'first', version: version(clock) }, 100)
  assert.equal(progress(slot()), 1)
  assert.equal(button(100), '开始')
  await lib.dispatch('primary', 100)
  assert.equal(button(20100), '暂停')
  await lib.dispatch('primary', 20100)
  assert.equal(button(20100), '继续')
  await lib.dispatch('back', 20100)
  lib = new Library(save)
  lib.restore(data)
  await lib.dispatch('tick', 60000, clock.app_id)
  await lib.install(
    {
      delivery_id: 'new',
      version: version({ ...clock, params: { period: 60 } }, 2),
    },
    70000,
  )
  assert.equal(progress(slot()), 7 / 9)
  assert.deepEqual(focusRows(slot()), ['倒计时', '01:10', '已暂停'])
  await lib.dispatch('primary', 70000)
  await lib.dispatch('tick', 140000)
  assert.equal(lib.frame.view.alert, '浸泡结束')
  assert.equal(progress(slot()), 0)
  assert.equal(button(140000), '重新开始')
  await lib.dispatch('primary', 141000)
  assert.equal(slot().cycle_ms, 60000)
  assert.equal(slot().remaining_ms, 60000)
  assert.equal(progress({ ...slot(), cycle_ms: undefined }), undefined)
  assert.equal(progress({ ...slot(), cycle_ms: 45000 }), undefined)
  assert.equal(focusRows({ ...slot(), seconds: 86400 })[1], '24:00:00')
  assert.deepEqual(focusRows({ type: 'Metric', label: '累计', value: -999999 }), ['累计', '-999999', ''])
  assert.equal(progress({ type: 'Metric', value: 3, max: 12 }), 0.25)
  assert.equal(
    present({
      type: 'Text',
      position: 2,
      total: 3,
      title: '界'.repeat(59) + '终',
    })
      .slice(1)
      .join(''),
    '界'.repeat(59) + '终',
  )
})
test('a generated denominator must be supported by the user, and older device connections cannot pull a pending focus version', async () => {
  const { deviceServer } = await import('../src/device.ts')
  const config = structuredClone(counter)
  config.params = { quota: 15 }
  config.state.visits.max = { param: 'quota' }
  config.components.metric.show_max = true
  const store = new Store(':memory:')
  const api = createApi(store, {
    personalModel: handoff('create', 'unspecified', undefined, {
      verdicts: [{ consistent: false, reason: '无目标依据' }],
    }),
    device: true,
    focusTargets: both,
    model: {
      name: 'offline',
      enabled: () => true,
      async complete() {
        return {
          role: 'assistant',
          content: JSON.stringify({ kind: 'create', message: '完成', config }),
        }
      },
    },
  })
  const send = async (text) =>
    (
      await api.inject({
        method: 'POST',
        url: '/api/chat',
        payload: { text, intent: 'create' },
      })
    ).json()
  const r = await send('新建来访计数应用。')
  assert.notEqual(r.kind, 'created')
  assert.equal(store.list().length, 0)
  const v = (await send('新建来访计数应用，目标十五人。')).version
  assert(v)
  assert.equal(createRuntime(v, () => 0).dispatch('primary').view.slots.content.max, 15)
  const token = 'a'.repeat(64)
  store.seen = Date.now()
  store.sync({ app_id: v.app_id, revision: 1 }, true)
  for (const proof of [undefined, both]) {
    const dev = deviceServer(store, token, proof)
    const result = await dev.inject({
      url: '/current',
      headers: { authorization: 'Bearer ' + token },
    })
    assert.equal(!!result.json().delivery, proof === both)
    await dev.close()
  }
  await api.close()
  store.db.close()
})

import { deploymentTargets } from '../src/capabilities.ts'
import { catalog, option, propose, current, unsupportedPromise } from '../src/offer.ts'
test('only an attested Studio and B1 pair enables the extended matrix', () => {
  for (const mode of ['https', 'b1', undefined]) {
    for (const profile of [undefined, 'legacy', 'studio-b1-v1']) {
      const caps = targetCapabilities(supported, deploymentTargets(mode, profile))
      assert.equal(prepareTarget(version(clock), caps).ok, mode === 'b1' && profile === 'studio-b1-v1')
    }
  }
})
test('reuse directory has actual durations and visible goals, no technical ceiling', () => {
  const s = new Store(':memory:')
  s.save(fitness, trace())
  const app = catalog([option(s, fitness, 'A1', { ...s.list()[0], purpose: '进度' })])[0]
  assert.deepEqual(app.durations_sec, [90])
  assert.deepEqual(
    app.targets.map((t) => t.value),
    [5],
  )
  s.db.close()
})
test('only stable timing is evidence, never observation spacing or an invented count target', () => {
  const s = new Store(':memory:')
  const plan = {
    need: '色样批次',
    benefit: '不用切换工具',
    action: 'create',
    capabilities: ['count', 'timer'],
  }
  const candidate = (brief, params, review) =>
    propose(
      s,
      { ...plan, brief },
      [],
      supported,
      'counter.start → timer.start 共 3 次',
      trace(),
      {
        key: 'pair',
        scope: '色样',
        ids: [1, 2],
        stable: [
          { op: 'counter.start', params: {} },
          { op: 'timer.start', params },
        ],
      },
      review,
    )
  for (const brief of [
    '计数并倒计时40秒',
    '计数后自动开始计时',
    '计数和计时，目标30件',
    '显示 duration_sec 和数量',
    '计数并倒计时25秒或40秒',
  ]) {
    assert.equal(candidate(brief, { duration_sec: 25 }, { status: 'insufficient' }), undefined)
  }
  assert.equal(candidate('计数并倒计时25秒', {}, { status: 'supported' }), undefined)
  const card = candidate(
    '计数并倒计时25秒，到期文字提醒',
    {
      duration_sec: 25,
    },
    { status: 'supported', alert: true },
  )
  assert(card)
  assert.doesNotMatch(card.evidence, /\.start/)
  assert(current(s).requirements.includes('alert'))
  assert(unsupportedPromise('自动连续执行并提醒', { status: 'unsupported' }))
  assert(unsupportedPromise('自动计时并逐步推进', { status: 'unsupported' }))
  assert(!unsupportedPromise('不会自动推进', { status: 'supported' }))
  s.db.close()
})

import { chat } from '../src/agent.ts'
test('an otherwise valid proposal cannot promise a made-up duration in its visible response', async () => {
  const s = new Store(':memory:')
  const model = {
    name: 'offline',
    enabled: () => true,
    complete: async () => ({
      role: 'assistant',
      content: JSON.stringify({
        kind: 'answer',
        message: '可以设计一个60秒倒计时。',
        opportunity: {
          goal: 'S1',
          difficulty: 'S2',
          plan: {
            need: '计时',
            brief: '定时30秒',
            benefit: '少看屏幕',
            capabilities: ['timer'],
            action: 'create',
          },
        },
      }),
    }),
  }
  const r = await chat(s, { intent: 'auto', text: '冲洗照片需要计时30秒，双手湿了不方便拿手机。' }, model)
  assert.equal(r.kind, 'clarify')
  assert.equal(current(s), undefined)
  s.db.close()
})

test('only the unused Builder receipt may be omitted, never the operation or valid config', async () => {
  for (const [draft, accepted] of [
    [{ kind: 'create', config: clock }, true],
    [{ kind: 'create', config: { ...clock, input_bindings: {} } }, false],
    [{ kind: 'modify', config: clock }, false],
    [{ config: clock }, false],
    [{ kind: 'create', config: clock, message: 42 }, false],
    [{ kind: 'create' }, false],
  ]) {
    const store = new Store(':memory:')
    let calls = 0
    const api = createApi(store, {
      personalModel: handoff(),
      focusTargets: both,
      model: {
        name: 'offline',
        enabled: () => true,
        complete: async () => {
          calls++
          return { role: 'assistant', content: JSON.stringify(draft) }
        },
      },
    })
    try {
      const r = (
        await api.inject({
          method: 'POST',
          url: '/api/chat',
          payload: { text: '创建一个90秒浸泡计时应用，可以暂停恢复，到时提醒。', intent: 'auto' },
        })
      ).json()
      assert.equal(r.kind === 'created', accepted, JSON.stringify(r.trace))
      assert.equal(store.list().length, accepted ? 1 : 0)
      if (accepted) {
        assert.equal(calls, 1)
        assert.match(r.message, /已创建/)
        assert.equal(createRuntime(r.version, () => 0).dispatch('primary').view.slots.content.seconds, 90)
      }
    } finally {
      await api.close()
      store.db.close()
    }
  }
})
