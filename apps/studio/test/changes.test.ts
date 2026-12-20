import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fitness, travel } from '@lensforge/core/fixtures'
import { reviewUpdate } from '@lensforge/core'
import { describeChange } from '../src/changes.ts'

function change(base, edit) {
  const v = structuredClone(base)
  v.revision++
  delete v.config.required_capabilities
  edit(v.config)
  const r = reviewUpdate(base, v)
  assert.ok(r.ok)
  return r.value
}
test('an index shift is one removal, and the patch must match the exact base', () => {
  const r = change(travel, (c) => c.state.bag.initial.splice(1, 1))
  assert.ok(r.diff.length > 1)
  const summary = describeChange(travel, r)
  assert.deepEqual(summary.lines, ['移除「确认车票」'])
  assert.match(summary.retained[0], /4 项.*勾选/)
  assert.equal(describeChange(travel, { ...r, diff: r.diff.slice(1) }), null)
  assert.equal(describeChange({ ...travel, revision: 2 }, r), null)
  assert.equal(describeChange(fitness, r), null)
})
test('mixed rows use stable identities and distinguish replacements and relative order', () => {
  const r = change(travel, (c) => {
    const list = c.state.bag.initial
    list.splice(1, 1)
    list[2].text = '门卡'
    list.push(list.shift(), { id: 'cap', text: '帽子' })
  })
  const summary = describeChange(travel, r)
  assert.equal(summary.lines.length, 4)
  for (const text of ['移除「确认车票」', '新增「帽子」', '「家门钥匙」改为「门卡」', '重新排序'])
    assert.ok(summary.lines.some((x) => x.includes(text)))
})
test('log removal identifies the trigger even after internal renaming, retaining separate expiry event', () => {
  const r = change(fitness, (c) => {
    const a = c.actions.complete_set
    a.steps = a.steps.filter((s) => s.op !== 'log.append')
    delete c.actions.complete_set
    c.actions.save = a
    c.input_bindings.primary = 'save'
  })
  const s = describeChange(fitness, r)
  assert.deepEqual(s.lines, ['停止记录「完成一组」'])
  assert.ok(s.retained.includes('已有记录保留'))
  assert.ok(s.retained.some((x) => x.includes('休息倒计时结束仍会记录')))
})
