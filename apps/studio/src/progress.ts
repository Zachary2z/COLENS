export const stages = {
  received: '服务端已接收',
  understand: '正在理解需求',
  search: '正在请求联网搜索',
  tool: '正在操作工具',
  read: '正在读取应用',
  create: '正在设计应用',
  modify: '正在调整应用',
  validate: '正在验证应用',
  reply: '正在组织回复',
  check: '正在核对结果',
}
export type Progress = { stage?: keyof typeof stages; summary?: string; draft?: string }
export async function readProgress<T>(
  response: Response,
  update: (p: Progress) => void,
  failure: (n: number, s: string) => Error,
): Promise<T> {
  if (!response.body) throw Error('未收到处理结果')
  const reader = response.body.getReader(),
    decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = '',
    draft = '',
    result: T | undefined
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) {
        if (result !== undefined && !(buffer + decoder.decode()).trim()) return result
        throw Error('连接中断，请先核对处理结果')
      }
      buffer += decoder.decode(value, { stream: true })
      let i
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i)
        buffer = buffer.slice(i + 1)
        if (!line.trim()) continue
        if (result !== undefined) throw Error('结果帧重复，请核对历史')
        const item = JSON.parse(line)
        if (item.type === 'result' && item.result && typeof item.result === 'object') {
          result = item.result
          continue
        }
        if (item.type === 'error') throw failure(item.status, item.message)
        if (item.type !== 'progress') throw Error('无法核实处理结果')
        if (Object.hasOwn(stages, item.stage)) {
          draft = ''
          update({ stage: item.stage, draft })
        } else if (typeof item.delta === 'string') {
          if (draft.length + item.delta.length > 65536) throw Error('回复过长，请核对历史')
          draft += item.delta
          update({ draft })
        } else if (typeof item.summary === 'string' && item.summary.length <= 1600)
          update({ summary: item.summary })
      }
      if (buffer.length > 4000000) throw Error('处理结果过长，请核对历史')
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}
