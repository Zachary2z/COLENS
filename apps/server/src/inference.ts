import type { ExecutionTrace, TraceEvent } from '@lensforge/core'
import type { Model, Message } from './agent.ts'
import { event } from './store.ts'

type Env = Record<string, string | undefined>
export type Policy = { enable_thinking: boolean; reasoning_effort?: string; thinking_budget?: number }
const efforts: Record<string, readonly string[]> = {
  'qwen3.8-flash': ['low', 'medium', 'xhigh'],
  'qwen3.7-plus': [],
  'qwen4-max': ['low', 'high', 'xhigh'],
}

export function policyFor(env: Env, role: 'personal' | 'builder', name: string): Policy {
  const prefix = 'LF_' + role.toUpperCase() + '_'
  const get = (key: string) => env[prefix + key]?.trim()
  const thinking = get('THINKING') ?? 'false',
    effort = get('REASONING_EFFORT'),
    budget = get('THINKING_BUDGET')
  return validatePolicy(name, thinking, effort, budget, prefix)
}
export function validatePolicy(
  name: string,
  thinking: string,
  effort?: string,
  budget?: string,
  prefix = '',
): Policy {
  const legacy = ['qwen-plus', 'qwen3.7-flash'].includes(name)
  if (!Object.hasOwn(efforts, name) && !legacy) throw Error(prefix + 'MODEL 不在已验证配置范围')
  if (!['true', 'false'].includes(thinking)) throw Error(prefix + 'THINKING 只能填 true 或 false')
  const enabled = thinking === 'true'
  if (!enabled) {
    if (effort !== undefined || budget !== undefined) throw Error(prefix + '关闭思考时不能指定强度或预算')
    return { enable_thinking: false }
  }
  if (legacy || (effort !== undefined && budget !== undefined))
    throw Error(prefix + '型号或推理参数组合不支持')
  if (effort !== undefined) {
    if (!efforts[name].includes(effort)) throw Error(prefix + 'REASONING_EFFORT 非此型号的有效档位')
    return { enable_thinking: true, reasoning_effort: effort }
  }
  if (budget !== undefined) {
    if (!/^[1-9]\d*$/.test(budget) || Number(budget) > 262144)
      throw Error(prefix + 'THINKING_BUDGET 需要 1–262144 的整数')
    return { enable_thinking: true, thinking_budget: Number(budget) }
  }
  return { enable_thinking: true }
}

export function outputLimit(name: string, p: Policy) {
  if (!p.enable_thinking) return { max_tokens: 3600 }
  // max_completion_tokens includes reasoning. Preserve answer headroom for the
  // targeted Low/Medium tests. Keep a finite ceiling even with provider defaults.
  const reserve =
    p.thinking_budget ??
    (p.reasoning_effort === 'low' ? 4096 : p.reasoning_effort === 'medium' ? 16384 : 32768)
  return { max_completion_tokens: Math.min(name === 'qwen4-max' ? 262144 : 131072, reserve + 4096) }
}

export type Metrics = Pick<TraceEvent, 'usage' | 'returned_model' | 'finish_reason'>
export async function invoke(
  model: Model,
  trace: ExecutionTrace,
  role: 'personal' | 'builder',
  detail: string,
  messages: Message[],
  tools: boolean | 'web_search',
  signal?: AbortSignal,
) {
  if (tools === 'web_search' && role !== 'personal') throw Error('仅 Personal 可联网搜索')
  const start = Date.now()
  let ok = false,
    info: Metrics = {}
  try {
    const task = model.complete(
      messages,
      tools,
      (m) => {
        info = m
      },
      signal,
    )
    const reply = signal
      ? await Promise.race([
          task,
          new Promise<never>((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
          ),
        ])
      : await task
    ok = true
    return reply
  } finally {
    event(trace, 'model', ok ? detail : detail + ' · 请求未完成', ok, start, undefined, role)
    Object.assign(trace.events.at(-1)!, model.policy, info, { model: model.name })
  }
}

// Both clients share the caller's reservation and availability functions.
export function builderUpgrade(env: Env, name: string) {
  const flag = env.LF_BUILDER_AUTO_LOW?.trim() ?? 'false'
  if (flag === 'false') return
  if (flag !== 'true' || name !== 'qwen3.8-flash' || policyFor(env, 'builder', name).enable_thinking)
    throw Error('LF_BUILDER_AUTO_LOW 仅能在非思考 qwen3.8-flash 上设为 true，或设为 false 关闭')
  return validatePolicy(name, 'true', 'low')
}
