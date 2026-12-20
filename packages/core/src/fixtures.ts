import fitnessJSON from '../fixtures/fitness.json' with { type: 'json' }
import coffeeJSON from '../fixtures/coffee.json' with { type: 'json' }
import galleryJSON from '../fixtures/gallery.json' with { type: 'json' }
import speechJSON from '../fixtures/speech.json' with { type: 'json' }
import travelJSON from '../fixtures/travel.json' with { type: 'json' }
import { prepareVersion } from './validate.js'

function fixture(config: { app_id: string }) {
  const result = prepareVersion({ app_id: config.app_id, revision: 1, config })
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  return result.value
}
export const fitness = fixture(fitnessJSON)
export const coffee = fixture(coffeeJSON)
export const gallery = fixture(galleryJSON)
export const speech = fixture(speechJSON)
export const travel = fixture(travelJSON)

// Presentation examples only. Use the Server for real execution, IDs and clocks.
export function personalExamples(now: number) {
  const ids = [
    '10000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000003',
  ]
  const base = { updated_ms: now, revision: 1 }
  return {
    tools: [
      {
        ...base,
        kind: 'timer',
        id: ids[0],
        label: '倒计时',
        duration_sec: 90,
        status: 'Running',
        deadline_ms: now + 90000,
        actions: [
          { id: 'pause', label: '暂停', command: { kind: 'timer', op: 'pause', id: ids[0], revision: 1 } },
        ],
      },
      {
        ...base,
        kind: 'counter',
        id: ids[1],
        label: '计数',
        value: 3,
        actions: [
          {
            id: 'add',
            label: '+1',
            command: { kind: 'counter', op: 'add', delta: 1, id: ids[1], revision: 1 },
          },
        ],
      },
      {
        ...base,
        kind: 'note',
        id: ids[2],
        title: '备忘',
        items: [{ id: '10000000-0000-4000-8000-000000000004', text: '借投影线', created_ms: now }],
        actions: [],
      },
    ],
    referenced_apps: [
      { app_id: gallery.app_id, revision: 1, name: gallery.config.name, purpose: '记录人数及团次' },
    ],
  } satisfies Pick<import('./studio.js').ChatTurn, 'tools' | 'referenced_apps'>
}

// Presentation data only. No tool executions, model decisions or saves.
export function proactiveExamples(now = 1800000000000) {
  const base = {
    id: '10000000-0000-4000-8000-000000000010',
    revision: 1,
    status: 'offered',
    source: 'goal',
    action: 'create',
    evidence: '准备现场讲解 · 双手拿展品不方便翻稿',
    benefit: '抬头就能看下一句',
    brief: '把讲解提示分成可翻阅的短页',
    expires_ms: now + 1800000,
  } satisfies import('./proactive.js').Suggestion
  return {
    offered: base,
    preview: {
      ...base,
      status: 'preview',
      revision: 2,
      preview: {
        candidate: speech,
        diff: [],
        trace: { id: 'example-only', started_ms: now, duration_ms: 0, events: [] },
      },
    } satisfies import('./proactive.js').Suggestion,
    simulation: {
      action: 'import',
      events: [4, 3, 2, 1].map((m, i) => ({
        at_ms: now - m * 60000,
        command:
          i % 2
            ? { kind: 'note', op: 'start', text: '样例条目' }
            : { kind: 'counter', op: 'start', value: 1 },
      })),
    } satisfies import('./proactive.js').SimulationInput,
    preference: {
      action: 'set',
      data: { scope: '讲解', key: '标题', value: '尽量简短' },
      confirm: true,
    } satisfies import('./proactive.js').PreferenceChange,
  }
}
