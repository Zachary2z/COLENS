import { storage, resources, files } from 'rapp'
import { endpoint, token } from './settings.ts'
import type { Delivery, Ack } from './store.ts'
export const connected = !!endpoint
const key = 'lensforge.v1'
export const save = (json: string) => storage.set(key, json)
export const read = () => storage.get<string>(key)
export async function embedded(): Promise<{
  delivery: Delivery | null
  relay?: import('./reader.ts').Grant
  snapshot?: import('@lensforge/core/device').DataSnapshot
}> {
  const path = await resources.resolvePath('@delivery.json')
  return JSON.parse(await files.promises.readFile(path, 'utf8'))
}
export class Link {
  controller?: AbortController
  async request(ack?: Ack): Promise<Delivery | null> {
    const controller = (this.controller = new AbortController())
    const timeout = setTimeout(() => controller.abort(), 6500)
    try {
      const response = await fetch(endpoint + (ack ? '/ack' : '/current'), {
        method: ack ? 'POST' : 'GET',
        redirect: 'error',
        signal: controller.signal,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        ...(ack ? { body: JSON.stringify(ack) } : {}),
      })
      if (!response.ok) throw Error('transport')
      const json = JSON.parse(await response.text())
      return json.delivery ?? null
    } finally {
      clearTimeout(timeout)
    }
  }
}
