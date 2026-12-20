// Offline end-to-end card commands, no model, server port, .env or demo data.
import assert from 'node:assert/strict'
import { createApi } from '../src/http.ts'
import { Store } from '../src/store.ts'

const store = new Store(':memory:')
const api = createApi(store)
async function send(text, tool) {
  const res = await api.inject({ method: 'POST', url: '/api/chat', payload: { text, tool } })
  assert.equal(res.statusCode, 200, res.body)
  const turn = res.json()
  assert.equal(turn.kind, 'answer', turn.message)
  console.log(turn.message)
  return turn.tools[0]
}
async function click(card, id) {
  const action = card.actions.find((a) => a.id === id)
  return send(action.label, action.command)
}
try {
  const timer = await send('计时90秒', { kind: 'timer', op: 'start', duration_sec: 90 })
  const paused = await click(timer, 'pause')
  assert.equal(paused.status, 'Paused')
  assert.equal((await click(paused, 'resume')).status, 'Running')
  const counter = await send('从3开始记', { kind: 'counter', op: 'start', value: 3 })
  assert.equal((await click(counter, 'add')).value, 4)
  const note = await send('记一下借投影线', { kind: 'note', op: 'start', text: '借投影线' })
  const next = await send('追加门卡', {
    kind: 'note',
    op: 'append',
    id: note.id,
    revision: note.revision,
    text: '门卡',
  })
  assert.equal(next.items.length, 2)
  const tools = (await api.inject('/api/tools')).json()
  assert.equal(tools.length, 3)
  assert.equal(store.list().length, 0)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM event_log').get().n, 7)
  console.log(JSON.stringify(tools, null, 2))
} finally {
  await api.close()
  store.db.close()
}
