import { AsyncLocalStorage } from 'node:async_hooks'
import { PassThrough } from 'node:stream'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { Problem } from './store.ts'

type Stage =
  | 'received'
  | 'understand'
  | 'search'
  | 'tool'
  | 'read'
  | 'create'
  | 'modify'
  | 'validate'
  | 'reply'
  | 'check'
type Update = { stage: Stage } | { summary: string } | { delta: string }
const channel = new AsyncLocalStorage<(value: Update) => void>()
export const observing = () => !!channel.getStore()
export function replyDelta(delta: string) {
  channel.getStore()?.({ delta })
}
export function progress(stage: Stage) {
  channel.getStore()?.({ stage })
}
export function summary(text: string) {
  channel.getStore()?.({ summary: text })
}

// One HTTP response per operation. Disconnecting only detaches the observer;
// it cannot rewind a transaction or cause another invocation.
export function observe<T>(req: FastifyRequest, reply: FastifyReply, work: () => Promise<T>) {
  if (req.headers.accept !== 'application/x-ndjson') return work()
  const stream = new PassThrough()
  const write = (value: unknown) => {
    if (!stream.destroyed && !stream.writableEnded) stream.write(JSON.stringify(value) + '\n')
  }
  reply.type('application/x-ndjson; charset=utf-8').header('X-Accel-Buffering', 'no')
  let last: Stage | undefined
  const emit = (update: Update) => {
    if ('stage' in update) {
      if (last === update.stage) return
      last = update.stage
    }
    write({ type: 'progress', ...update })
  }
  setImmediate(
    () =>
      void channel.run(emit, async () => {
        try {
          progress('received')
          const result = await work()
          write({ type: 'result', result })
        } catch (e) {
          const status = e instanceof Problem ? e.status : 500
          write({
            type: 'error',
            status,
            message: e instanceof Problem ? e.message : '请求中断，请核对当前状态',
          })
        } finally {
          stream.end()
        }
      }),
  )
  return stream
}

export const publicDecision = new AsyncLocalStorage<'chat' | 'summary' | false>()
