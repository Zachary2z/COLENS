import { registerHooks } from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

registerHooks({
  resolve(id, context, next) {
    if (id === 'rapp') return { shortCircuit: true, url: new URL('./mock-rapp.mjs', import.meta.url).href }
    return next(id, context)
  },
})
const { main } = await import('../src/main.ts')

test('mock scene: same instance loads two resources, updates slots, restores snapshot', async t => {
  const scene = main([])
  t.after(() => scene.dispose())
  const slots = () => scene.buildContent().children[1]
  const values = () => slots().children.map(child => child.props.str.get())
  function click(index) { scene.buildContent().children[2].children[index].press() }
  async function open(index) {
    click(index)
    for (let n = 0; n < 100 && values()[1] === '读取中…'; n++) await delay(5)
  }
  await open(0)
  assert.equal(slots().kind, 'row')
  click(1)
  assert.deepEqual(values(), ['完成组数 1/5', '休息 1:30'])
  click(0)
  await open(1)
  assert.equal(slots().kind, 'column')
  assert.deepEqual(values(), ['闷蒸至 30 g', '0:30'])
  click(2)
  assert.deepEqual(values(), ['注水至 150 g', '0:45'])
  click(0)
  click(0)
  await open(0)
  assert.equal(values()[0], '完成组数 1/5')
})

test('mock scene: switch layouts using only the response JSON; reject invalid response', async t => {
  const scene = main([])
  t.after(() => scene.dispose())
  let body
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:8791/config')
    assert.equal(options.redirect, 'error')
    return Response.json(body)
  })
  const click = index => scene.buildContent().children[2].children[index].press()
  async function load(data) {
    body = data
    click(2)
    click(1)
    await delay(0)
    return scene.buildContent().children[1]
  }
  const a = await load({layout: 'dual_metric', title: '练习', label: '轮次', rest: 12, limit: 4})
  assert.equal(a.kind, 'row')
  assert.equal(a.children[0].props.str.get(), '轮次 0/4')
  click(0)
  const b = await load({layout: 'step_card', title: '分段', steps: [{label:'准备',seconds:15}]})
  assert.equal(b.kind, 'column')
  assert.equal(b.children[1].props.str.get(), '0:15')
  click(0)
  const bad = await load({layout:'unknown'})
  assert.match(bad.children[1].props.str.get(), /配置失败/)
})
