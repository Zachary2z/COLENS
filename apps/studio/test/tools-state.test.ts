import assert from 'node:assert/strict'
import test from 'node:test'
import type { TempToolView } from '@lensforge/core'
import {
  beginToolAction,
  createEmptyToolBusyState,
  finishToolAction,
  isCurrentToolAction,
  mergeSingleTool,
  mergeToolList,
} from '../src/toolsState.ts'

const counter = (id: string, value: number, revision: number, updated_ms = 1000 * revision): TempToolView => ({
  id,
  kind: 'counter',
  label: '深蹲',
  value,
  revision,
  updated_ms,
  actions: [
    {
      id: 'add:1',
      label: '+1',
      command: { kind: 'counter', op: 'add', id, revision, delta: 1 },
    },
  ],
})

const timer = (
  id: string,
  status: 'Running' | 'Paused' | 'Finished' | 'Idle',
  revision: number,
  updated_ms = 1000 * revision,
): TempToolView => ({
  id,
  kind: 'timer',
  label: '泡茶',
  duration_sec: 2,
  status,
  deadline_ms: status === 'Running' ? 5000 : 0,
  remaining_ms: status === 'Paused' ? 1000 : 0,
  revision,
  updated_ms,
  actions:
    status === 'Running'
      ? [{ id: 'pause', label: '暂停', command: { kind: 'timer', op: 'pause', id, revision } }]
      : status === 'Paused'
        ? [{ id: 'resume', label: '继续', command: { kind: 'timer', op: 'resume', id, revision } }]
        : [],
})

test('stale GET /tools list never rolls back newer counter revision while applying other valid updates (including same-revision timer expiry)', () => {
  const c1Rev2 = counter('c1', 4, 2, 2000)
  const t1Running = timer('t1', 'Running', 1, 1000)
  const c2Rev1 = counter('c2', 10, 1, 1000)

  // Delayed list has old c1 (rev 1, val 3), newly finished t1 (same rev 1), and updated c2 (rev 2, val 11).
  const delayedList = [counter('c1', 3, 1, 1000), timer('t1', 'Finished', 1, 1000), counter('c2', 11, 2, 2500)]
  const merged = mergeToolList([c1Rev2, t1Running, c2Rev1], delayedList, true)

  const byId = new Map(merged.tools.map((t) => [t.id, t]))
  const c1 = byId.get('c1')
  const t1 = byId.get('t1')
  const c2 = byId.get('c2')
  assert(c1 && c1.kind === 'counter')
  assert(t1 && t1.kind === 'timer')
  assert(c2 && c2.kind === 'counter')

  assert.equal(c1.value, 4)
  assert.equal(c1.revision, 2)
  const command = c1.actions[0]?.command
  assert(command?.kind === 'counter' && command.op === 'add')
  assert.equal(command.revision, 2)
  assert.equal(t1.status, 'Finished')
  assert.equal(t1.revision, 1)
  assert.equal(c2.value, 11)
  assert.equal(c2.revision, 2)
  assert.equal(merged.advanced, true)
})

test('late Running timer snapshot at the same revision cannot resurrect a Finished timer', () => {
  const finished = timer('t1', 'Finished', 1, 1000)
  const lateRunning = timer('t1', 'Running', 1, 1000)

  const listMerged = mergeToolList([finished], [lateRunning], false)
  assert.equal(listMerged.tools.length, 1)
  assert.equal(listMerged.tools[0].kind === 'timer' && listMerged.tools[0].status, 'Finished')
  assert.equal(listMerged.advanced, false)

  const singleMerged = mergeSingleTool([finished], lateRunning)
  assert.equal(singleMerged.tools[0].kind === 'timer' && singleMerged.tools[0].status, 'Finished')
  assert.equal(singleMerged.advanced, false)
})

test('stale list after concurrent creation preserves new card, while authoritative list allows removal and empty reset', () => {
  const c1 = counter('c1', 3, 1, 1000)
  const c2New = counter('c2', 0, 1, 2000)

  // Concurrent write happened while GET /tools was in flight -> preserveMissingFromCurrent = true
  const stale = mergeToolList([c2New, c1], [c1], true)
  assert.deepEqual(
    stale.tools.map((t) => t.id),
    ['c2', 'c1'],
  )

  // No concurrent write while GET /tools was in flight -> authoritative server removal / empty list takes effect
  const removed = mergeToolList([c2New, c1], [c1], false)
  assert.deepEqual(
    removed.tools.map((t) => t.id),
    ['c1'],
  )

  const emptied = mergeToolList([c1], [], false)
  assert.deepEqual(emptied.tools, [])
})

test('single-tool merge rejects lower revision and advances on higher revision', () => {
  const c1Rev2 = counter('c1', 4, 2, 2000)
  const staleRes = mergeSingleTool([c1Rev2], counter('c1', 3, 1, 1000))
  assert.equal(staleRes.advanced, false)
  assert.equal(staleRes.tools[0].kind === 'counter' && staleRes.tools[0].value, 4)

  const newerRes = mergeSingleTool([c1Rev2], counter('c1', 5, 3, 3000))
  assert.equal(newerRes.advanced, true)
  assert.equal(newerRes.tools[0].kind === 'counter' && newerRes.tools[0].value, 5)
})

test('environment switch clears tool busy state and isolates late responses even when a new request is in flight after returning', () => {
  // Epoch 1 (Normal): click +1 -> in-flight
  let state = createEmptyToolBusyState()
  const started1 = beginToolAction(state, 1, 'c1')
  assert(started1)
  state = started1.state
  assert.equal(state.busy.c1, true)
  assert.equal(beginToolAction(state, 1, 'c1'), null, 'double click while in flight must be blocked')

  // Epoch 2 (Enter Demo Lab): reset busy state
  state = createEmptyToolBusyState()
  assert.deepEqual(state.busy, {})
  assert.equal(isCurrentToolAction(state, 2, started1.token), false)

  // Epoch 3 (Exit Demo Lab back to Normal): reset busy state, immediately clickable without reload
  state = createEmptyToolBusyState()
  const started2 = beginToolAction(state, 3, 'c1')
  assert(started2, 'tool must be clickable immediately after returning from Demo Lab')
  state = started2.state
  assert.equal(state.busy.c1, true)
  assert.equal(started2.token.seq, 1) // Same per-tool seq as epoch 1, different epoch!

  // Late response from Epoch 1 arrives while Epoch 3 request is still in flight
  assert.equal(isCurrentToolAction(state, 3, started1.token), false)
  const afterStaleFinally = finishToolAction(state, 3, started1.token)
  assert.equal(afterStaleFinally.busy.c1, true, 'late Epoch 1 finally must NOT unlock in-flight Epoch 3 request')

  // Epoch 3 request finishes normally
  const afterRealFinally = finishToolAction(afterStaleFinally, 3, started2.token)
  assert.equal(afterRealFinally.busy.c1, undefined)
})

test('late error readback after environment switch cannot emit stale notice, while same-env error stays active', () => {
  // Same environment: token stays current so readback + error notice are permitted
  const s1 = beginToolAction(createEmptyToolBusyState(), 1, 'c1')
  assert(s1)
  assert.equal(isCurrentToolAction(s1.state, 1, s1.token), true)

  // Environment switched to Demo Lab (epoch 2) and back to Normal (epoch 3) while awaiting listTools()
  const resetState = createEmptyToolBusyState()
  assert.equal(isCurrentToolAction(resetState, 2, s1.token), false)
  assert.equal(isCurrentToolAction(resetState, 3, s1.token), false)
})
