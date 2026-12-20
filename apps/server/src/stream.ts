import type { Message } from './agent.ts'
import { Problem } from './store.ts'
import { summary } from './progress.ts'

// Identity-bound continuation. Not enumerable, persisted, or copied into traces.
const sealed = new WeakMap<Message, string>()
export const wireMessages = (messages: Message[]) =>
  messages.map((m) => (sealed.has(m) ? { ...m, encrypted_content: sealed.get(m) } : m))
export function retain(message: Message, cipher?: string) {
  if (cipher) sealed.set(message, cipher)
  return message
}
const invalid = () => new Problem(502, '模型流不完整，无法核实本次输出')
type Tool = NonNullable<Message['tool_calls']>[number]
export async function completionStream(res: Response, publicTurn: boolean) {
  if (!res.body || !res.headers.get('content-type')?.startsWith('text/event-stream')) throw invalid()
  const reader = res.body.getReader(),
    decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = '',
    size = 0,
    content = '',
    abstract = '',
    cipher: string | undefined,
    finish: string | undefined
  let model: string | undefined,
    usage,
    done = false
  const tools: Tool[] = []
  function frame(data: string) {
    if (done) throw invalid()
    if (data === '[DONE]') {
      done = true
      return
    }
    const part = JSON.parse(data)
    if (part.error || !Array.isArray(part.choices) || part.choices.length > 1) throw invalid()
    if (part.model) {
      if (model && model !== part.model) throw invalid()
      model = part.model
    }
    if (part.usage) usage = part.usage
    if (!part.choices.length) return
    const { index, delta, finish_reason } = part.choices[0]
    if (index !== 0 || finish || !delta || (delta.role && delta.role !== 'assistant')) throw invalid()
    const {
      reasoning_content: reason,
      encrypted_content: encrypted,
      content: text,
      tool_calls: calls,
    } = delta
    if ((reason != null && typeof reason !== 'string') || (text != null && typeof text !== 'string'))
      throw invalid()
    if (publicTurn && reason && !cipher && abstract.length <= 1600) abstract += reason
    if (encrypted) {
      if (
        cipher ||
        typeof encrypted !== 'string' ||
        text ||
        reason ||
        calls?.length ||
        content ||
        tools.length
      )
        throw invalid()
      cipher = encrypted
      // Only the documented model, requested summary mode and a dedicated
      // encryption frame together qualify. Never release raw reasoning on fallback.
      if (
        publicTurn &&
        model === 'qwen4-max' &&
        abstract.trim() &&
        abstract.length <= 1600 &&
        !/[<>{}`_]|[a-zA-Z0-9+/=]{32}/.test(abstract)
      )
        summary(abstract.trim())
      abstract = ''
    }
    if (text) content += text
    for (const call of calls ?? []) {
      const i = call.index
      if (
        !Number.isInteger(i) ||
        i < 0 ||
        i > 1 ||
        i > tools.length ||
        (call.type && call.type !== 'function')
      )
        throw invalid()
      const tool = (tools[i] ??= { id: '', type: 'function', function: { name: '', arguments: '' } })
      if (call.id) {
        if (tool.id && tool.id !== call.id) throw invalid()
        tool.id = call.id
      }
      const f = call.function
      if (
        (f?.name != null && typeof f.name !== 'string') ||
        (f?.arguments != null && typeof f.arguments !== 'string')
      )
        throw invalid()
      tool.function.name += f?.name ?? ''
      tool.function.arguments += f?.arguments ?? ''
    }
    if (finish_reason) finish = finish_reason
  }
  try {
    while (!done) {
      const chunk = await reader.read()
      if (chunk.done) break
      if ((size += chunk.value.length) > 4 * 1024 * 1024) throw invalid()
      buffer += decoder.decode(chunk.value, { stream: true })
      let gap
      while ((gap = /\r?\n\r?\n/.exec(buffer))) {
        const packet = buffer.slice(0, gap.index)
        buffer = buffer.slice(gap.index + gap[0].length)
        const data = packet
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n')
        if (data) frame(data)
      }
    }
    if (
      !done ||
      buffer.trim() ||
      !finish ||
      !['stop', 'tool_calls', 'length', 'content_filter'].includes(finish)
    )
      throw invalid()
    if (finish === 'stop' || finish === 'tool_calls') {
      if (
        (finish === 'tool_calls') !== !!tools.length ||
        (!tools.length && !content.trim()) ||
        tools.some((t) => !t.id || !t.function.name || !t.function.arguments) ||
        new Set(tools.map((t) => t.id)).size !== tools.length
      )
        throw invalid()
    }
    return {
      cipher,
      body: {
        model,
        usage,
        choices: [{ finish_reason: finish, message: { content: content || null, tool_calls: tools } }],
      },
    }
  } catch {
    throw invalid()
  } finally {
    void reader.cancel().catch(() => {})
  }
}
