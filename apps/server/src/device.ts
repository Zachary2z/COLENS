import { compatible, supported, targetCapabilities, type FocusTargets } from './capabilities.ts'
import Fastify from 'fastify'
import { timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { Problem, type Store } from './store.ts'

export function deviceServer(store: Store, token: string, targets?: FocusTargets) {
  const available = targetCapabilities(supported, targets)
  if (!/^[0-9a-f]{64}$/.test(token)) throw Error('Invalid device token')
  const app = Fastify({ bodyLimit: 2048 })
  const expected = Buffer.from('Bearer ' + token)
  app.addHook('onRequest', async (req, res) => {
    res.header('Cache-Control', 'no-store')
    const sent = Buffer.from(req.headers.authorization ?? '')
    if (sent.length !== expected.length || !timingSafeEqual(sent, expected))
      return res.code(401).send({ error: 'unauthorized' })
  })
  app.get('/current', async () => {
    const delivery = store.current()
    return { delivery: delivery && compatible(delivery.version.config, available) ? delivery : null }
  })
  app.post('/ack', async (req, res) => {
    const parsed = z
      .strictObject({
        delivery_id: z.uuid(),
        app_id: z.string().max(40),
        revision: z.int().positive(),
        ok: z.boolean(),
      })
      .safeParse(req.body)
    if (!parsed.success) return res.code(400).send({ error: 'invalid' })
    const { delivery_id, app_id, revision, ok } = parsed.data
    return store.ack(delivery_id, { app_id, revision }, ok)
  })
  app.setErrorHandler((err, _, res) =>
    res.code(err instanceof Problem ? err.status : 400).send({ error: 'rejected' }),
  )
  return app
}
