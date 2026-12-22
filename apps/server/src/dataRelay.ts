// Separate listener. The holder can only read a single, pre-bound projection.
// No client URL, provider credentials, write routes, or access to Studio.
import Fastify from 'fastify'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { DataQuerySchema, dataQueryKey, dataSpec, type DataQuery, type DataResult } from '@lensforge/core'

export function dataRelay<Q extends DataQuery>(
  binding: Q,
  token: string,
  expires: number,
  read: (q: Q) => Promise<DataResult>,
  now = Date.now,
) {
  if (
    !/^[a-f0-9]{64}$/.test(token) ||
    !Number.isSafeInteger(expires) ||
    expires <= now() ||
    expires - now() > 3600000
  )
    throw Error('Invalid grant')
  const query: Q = structuredClone(binding)
  Object.freeze(query)
  if (!DataQuerySchema.safeParse(query).success || dataSpec(query.source)?.device !== 'snapshot')
    throw Error('Invalid binding')
  const expected = Buffer.from('Bearer ' + token)
  const api = Fastify({ bodyLimit: 512, exposeHeadRoutes: false })
  let next = 0
  api.get('/data', async (req, res) => {
    res.header('Cache-Control', 'private, no-store')
    const actual = Buffer.from(req.headers.authorization ?? '')
    if (now() >= expires || actual.length !== expected.length || !timingSafeEqual(actual, expected))
      return res.code(401).send({ error: 'unauthorized' })
    if (req.url !== '/data') return res.code(400).send({ error: 'fixed_query' })
    if (now() < next) return res.code(429).send({ error: 'rate' })
    next = now() + 3000
    const result = await read(structuredClone(query))
    if (now() >= expires || (result.snapshot && dataQueryKey(result.snapshot.query) !== dataQueryKey(query)))
      return res.code(503).send({ error: 'unavailable' })
    return result
  })
  api.setNotFoundHandler((_, res) => res.code(404).send({ error: 'missing' }))
  api.setErrorHandler((_, __, res) => res.code(503).send({ error: 'unavailable' }))
  return api
}

// One active B1 package, one ephemeral grant. No relay port until explicit sync.
export type RelayGrant = {
  origin: string
  token: string
  expires: number
  app_id: string
  revision: number
  key: string
}
export function relaySession(origin: string, port = 19479) {
  if (!/^https:\/\/[a-z0-9.-]+$/.test(origin) || new URL(origin).origin !== origin)
    throw Error('Invalid relay origin')
  let current: ReturnType<typeof dataRelay> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  async function close() {
    clearTimeout(timer)
    const previous = current
    current = undefined
    await previous?.close()
  }
  async function issue<Q extends DataQuery>(
    target: { app_id: string; revision: number },
    query: Q,
    read: (q: Q) => Promise<DataResult>,
  ) {
    await close()
    const ttl = 15 * 60000
    const token = randomBytes(32).toString('hex'),
      expires = Date.now() + ttl
    const listener = dataRelay(query, token, expires, read)
    await listener.listen({ host: '127.0.0.1', port })
    current = listener
    timer = setTimeout(() => {
      void close()
    }, ttl)
    timer.unref()
    return {
      origin,
      token,
      expires,
      app_id: target.app_id,
      revision: target.revision,
      key: dataQueryKey(query),
    }
  }
  return { issue, close }
}
