import {
  discoveryPresets,
  type DiscoveryReason,
  type DiscoverySettings,
  type HistoryInput,
  type SimulationSeed,
} from '@lensforge/core'
import { gallery, speech, travel } from '@lensforge/core/fixtures'

export type DemoPrompt = {
  label: string
  text: string
}

export type DemoScenarioId =
  | 'fresh_user'
  | 'repeated_behavior'
  | 'personalized_pref'
  | 'existing_apps'
  | 'reject_cooldown'

export type DemoScenario = {
  id: DemoScenarioId
  code: string
  title: string
  tagline: string
  /** Natural-language backstory for presenter & interviewer (zero technical jargon). */
  story: string
  /** Human-readable summary chips of what simulated input is prepared. */
  preparedChips: string[]
  /** Concise, consumer-friendly guided steps (never promises a specific model output). */
  steps: string[]
  /** Fill-only recommended chat prompts (never auto-sent). */
  prompts: DemoPrompt[]
  /** Optional quick scenario helper (e.g. +15 min clock advance for Scenario 05). */
  quickAdvanceMinutes?: number
  /** Pure SimulationSeed input builder (never pre-bakes model decisions, cards, or traces). */
  buildSeed: (nowMs: number) => SimulationSeed
}

/** 15 minutes expressed in days for `reject_days` (validated positive number <= 90). */
export const DEMO_REJECT_COOLDOWN_MINUTES = 15
export const DEMO_REJECT_COOLDOWN_DAYS = DEMO_REJECT_COOLDOWN_MINUTES / 1440

export const DEMO_SCENARIOS: DemoScenario[] = [
  {
    id: 'fresh_user',
    code: '01',
    title: '新用户的第一次使用',
    tagline: '空历史对话，观察目标驱动的建议机会',
    story:
      '初始背景：全新眼镜用户，无历史记录与应用。通过自然对话说明演讲忘词困扰，观察助手能否发现应用机会。',
    preparedChips: ['空历史记录', '无预设偏好', '空应用库'],
    steps: [
      '点下方推荐输入填入聊天框并手动发送，向助手说明演讲场景与遇到的困难；',
      '先看助手正常回应你的问题，保持界面空闲，观察助手是否发现有价值的眼镜应用机会；',
      '也可发送对照组输入，观察在没有明确困扰时助手是否保持克制。',
    ],
    prompts: [
      {
        label: '说明目标与困难',
        text: '明天有场 8 分钟的产品分享，我总低头看手机翻提纲，容易忘词',
      },
      {
        label: '对照组（仅陈述日程）',
        text: '明天上午有个产品分享',
      },
    ],
    buildSeed: (nowMs) => ({
      action: 'seed',
      preset: 'daily',
      now_ms: nowMs,
      events: [],
      preferences: [],
      apps: [],
      feedback: [],
    }),
  },
  {
    id: 'repeated_behavior',
    code: '02',
    title: '重复行为与主动发现',
    tagline: '两次训练记录加一次现场操作，观察行为发现',
    story:
      '初始背景：已模拟过去两组训练记录（每组先记训练组数，再开启 10 秒组间休息），观察现场完成第 3 组并待倒计时结束后助手的重复行为发现。',
    preparedChips: ['初始模拟：2 组训练记录', '组间休息：10 秒', '发现门槛：3 次'],
    steps: [
      '填入并发送「① 记录本组训练」，完成第 3 次训练组数记录；',
      '填入并发送「② 开启 10 秒组间休息」，启动真实短倒计时；',
      '等待 10 秒休息倒计时自然结束，保持空闲观察助手是否发现整合价值。',
    ],
    prompts: [
      {
        label: '① 记录本组训练',
        text: '帮我临时计数，从 1 开始记训练组数，单位组',
      },
      {
        label: '② 开启 10 秒组间休息',
        text: '组间休息，帮我倒计时 10 秒',
      },
    ],
    buildSeed: (nowMs) => ({
      action: 'seed',
      preset: 'daily',
      settings: { repeats: 3, short_minutes: 30 },
      now_ms: nowMs,
      events: [
        {
          at_ms: nowMs - 12 * 60_000,
          command: { kind: 'counter', op: 'start', value: 1, label: '训练组数', unit: '组' },
        },
        {
          at_ms: nowMs - 11 * 60_000,
          command: { kind: 'timer', op: 'start', duration_sec: 10, label: '组间休息' },
        },
        {
          at_ms: nowMs - 6 * 60_000,
          command: { kind: 'counter', op: 'start', value: 1, label: '训练组数', unit: '组' },
        },
        {
          at_ms: nowMs - 5 * 60_000,
          command: { kind: 'timer', op: 'start', duration_sec: 10, label: '组间休息' },
        },
      ],
      preferences: [],
      apps: [],
      feedback: [],
    }),
  },
  {
    id: 'personalized_pref',
    code: '03',
    title: '了解我的个人偏好',
    tagline: '默认偏好生效、当次覆盖与长期偏好确认',
    story:
      '初始背景：已预设两条长期偏好（简洁排版、健身休息 60 秒），观察默认生效、当次覆盖与新偏好确认。',
    preparedChips: ['全局：每页少字、重点突出', '健身：组间休息 60 秒'],
    steps: [
      '发送「① 体验默认偏好」，观察新建健身应用是否自然采纳 60 秒的休息习惯；',
      '发送「② 当次临时覆盖」，观察你的明确临时要求是否优先生效、且不改长期偏好；',
      '发送「③ 提出新偏好」，体验未经你点击确认前不会自动记住。',
    ],
    prompts: [
      {
        label: '① 体验默认偏好生效',
        text: '帮我做一个力量训练助手，记录组数和组间休息',
      },
      {
        label: '② 本次临时覆盖默认偏好',
        text: '今天状态一般，这次帮我把组间休息先设成 90 秒，只改这一次，不要改我的长期偏好',
      },
      {
        label: '③ 提出一条待确认的长期偏好',
        text: '以后帮我记住，演讲提词每页尽量不超过 30 字',
      },
    ],
    buildSeed: (nowMs) => ({
      action: 'seed',
      preset: 'daily',
      now_ms: nowMs,
      events: [],
      preferences: [
        { scope: '*', key: '排版', value: '每页少字、重点突出' },
        { scope: '健身', key: '组间休息', value: '60秒' },
      ],
      apps: [],
      feedback: [],
    }),
  },
  {
    id: 'existing_apps',
    code: '04',
    title: '复用已有应用',
    tagline: '已有三个应用，观察按用途精准复用',
    story:
      '初始背景：应用库已有「出行检查清单」「展厅客流」「演讲提词器」，观察不提应用名时助手按用途复用已有应用。',
    preparedChips: ['出行检查清单', '展厅客流', '演讲提词器'],
    steps: [
      '可先在右侧眼镜屏幕切到「出行检查清单」并勾选 1 项，再点聊天框上方「×」解除绑定；',
      '发送「① 按用途查找复用」，观察助手是否推荐直接打开已有清单并保留你的勾选进度；',
      '也可以继续尝试在保留进度的前提下微调清单条目。',
    ],
    prompts: [
      {
        label: '① 不提应用名，按用途复用清单',
        text: '马上要出门了，有没有能逐项打勾核对随身物品的工具？',
      },
      {
        label: '② 保留勾选进度，新增清单项',
        text: '在出行检查清单里再加一项「雨伞」，保留我刚才勾好的项',
      },
    ],
    buildSeed: (nowMs) => ({
      action: 'seed',
      preset: 'quick',
      now_ms: nowMs,
      events: [],
      preferences: [],
      apps: [travel, gallery, speech],
      feedback: [],
    }),
  },
  {
    id: 'reject_cooldown',
    code: '05',
    title: '尊重我的拒绝',
    tagline: '拒绝后进入冷却静默，冷却结束恢复判断资格',
    story:
      '初始背景：已模拟 2 次出行备忘与一次历史拒绝（冷却 15 分钟、观察窗口 60 分钟），观察冷却静默与冷却后恢复资格。',
    preparedChips: ['初始模拟：2 次备忘记录', '拒绝冷却：15 分钟', '观察窗口：60 分钟'],
    quickAdvanceMinutes: DEMO_REJECT_COOLDOWN_MINUTES,
    steps: [
      '先点下方「请助手判断一次」，观察冷却期间助手是否尊重拒绝并保持安静；',
      '再点「推进模拟时间 +15 分钟」，等待冷却结束，同时确认原有的 2 条行为记录仍然有效；',
      '冷却结束后再次点击「请助手判断一次」，观察是否恢复判断资格（最终是否建议仍由助手决定）。',
    ],
    prompts: [
      {
        label: '冷却期后再记一条备忘',
        text: '帮我记一下：带备用电池',
      },
    ],
    buildSeed: (nowMs) => ({
      action: 'seed',
      preset: 'quick',
      settings: {
        repeats: 2,
        short_minutes: 60,
        history_days: 7,
        defer_hours: 0.25,
        reject_days: DEMO_REJECT_COOLDOWN_DAYS,
      },
      now_ms: nowMs,
      events: [
        {
          at_ms: nowMs - 8 * 60_000,
          command: { kind: 'note', op: 'start', title: '出行备忘', text: '准备会议门卡' },
        },
        {
          at_ms: nowMs - 4 * 60_000,
          command: { kind: 'note', op: 'start', title: '出行备忘', text: '带好投影转接线' },
        },
      ],
      preferences: [],
      apps: [],
      feedback: [
        {
          action: 'reject',
          at_ms: nowMs - 60_000,
          sequence: ['note.start'],
          scope: '出行备忘',
        },
      ],
    }),
  },
]

export type QuickHistoryKind = 'note_repeat' | 'counter_note_combo' | 'counter_timer_combo'

export function buildQuickHistoryEvents(
  nowMs: number,
  kind: QuickHistoryKind,
  occurrences: number,
): HistoryInput[] {
  const count = Math.max(1, Math.min(10, Math.floor(occurrences)))
  const events: HistoryInput[] = []
  for (let i = count; i >= 1; i--) {
    const baseOffsetMin = i * 4
    if (kind === 'note_repeat') {
      events.push({
        at_ms: nowMs - baseOffsetMin * 60_000,
        command: { kind: 'note', op: 'start', title: '随手备忘', text: `演示备忘条目 #${count - i + 1}` },
      })
    } else if (kind === 'counter_note_combo') {
      events.push(
        {
          at_ms: nowMs - (baseOffsetMin + 1) * 60_000,
          command: { kind: 'counter', op: 'start', value: 1, label: '展品抽检', unit: '件' },
        },
        {
          at_ms: nowMs - baseOffsetMin * 60_000,
          command: { kind: 'note', op: 'start', title: '抽检备忘', text: `第 ${count - i + 1} 批抽检完好` },
        },
      )
    } else {
      events.push(
        {
          at_ms: nowMs - (baseOffsetMin + 1) * 60_000,
          command: { kind: 'counter', op: 'start', value: 1, label: '训练组数', unit: '组' },
        },
        {
          at_ms: nowMs - baseOffsetMin * 60_000,
          command: { kind: 'timer', op: 'start', duration_sec: 10, label: '组间休息' },
        },
      )
    }
  }
  return events
}

/** Retained developer test case (not a user-facing preset): exhibit inspection counter + note combo. */
export function buildExhibitInspectionDevSeed(nowMs: number): SimulationSeed {
  return {
    action: 'seed',
    preset: 'daily',
    settings: { repeats: 3, short_minutes: 30 },
    now_ms: nowMs,
    events: buildQuickHistoryEvents(nowMs, 'counter_note_combo', 2),
    preferences: [],
    apps: [],
    feedback: [],
  }
}

export function describeSettingsPreset(settings: DiscoverySettings): string {
  if (
    settings.repeats === discoveryPresets.daily.repeats &&
    settings.short_minutes === discoveryPresets.daily.short_minutes &&
    settings.reject_days === discoveryPresets.daily.reject_days
  ) {
    return '日常预设'
  }
  if (
    settings.repeats === discoveryPresets.quick.repeats &&
    settings.short_minutes === discoveryPresets.quick.short_minutes &&
    settings.reject_days === discoveryPresets.quick.reject_days
  ) {
    return '快速演示'
  }
  return '自定义'
}

export function formatCooldownDuration(days: number): string {
  const mins = Math.round(days * 1440)
  if (mins < 60) return `${mins} 分钟`
  if (mins < 1440) return `${Math.round((mins / 60) * 10) / 10} 小时`
  return `${Math.round(days * 10) / 10} 天`
}

export function describeDiscoveryReason(reason: DiscoveryReason): string {
  const map: Record<DiscoveryReason, string> = {
    busy: '界面正忙，暂缓打扰',
    no_candidate: '暂未达到行为发现条件',
    combination_pending: '正在等待组合操作完成',
    model_quiet: '助手评估暂不需要打扰，保持安静',
    invalid_protocol: '返回格式未通过校验',
    invalid_evidence: '证据与建议不匹配，已拦截',
    unsupported_capability: '超出当前眼镜能力，已拦截',
    purpose_mismatch: '与已有应用用途不匹配',
    ambiguous_target: '匹配对象不唯一，暂不推荐',
    cooldown: '仍在拒绝或暂缓冷却期内，保持安静',
    already_considered: '这批记录已经评估过，不再重复打扰',
    model_error: '模型请求未完成',
    validation_failed: '候选应用校验未通过',
    stale_version: '目标应用版本已更新',
    offered: '已提出一条主动建议',
    preview: '已进入隔离预览',
    saved: '已保存至应用库',
    opened: '已复用打开已有应用',
    remembered: '已记住个人偏好',
    rejected: '你已拒绝该建议，进入冷却',
    deferred: '你已暂缓该建议，稍后再看',
  }
  return map[reason] ?? reason
}
