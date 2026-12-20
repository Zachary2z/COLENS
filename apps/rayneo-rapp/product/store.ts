import {
  advance,
  receiveVersion,
  restoreSnapshot,
  type AppVersion,
  type Snapshot,
  type Input,
  type Frame,
  type UserData,
} from '@lensforge/core/device'

type Local = { lastDelivery?: string; apps: Snapshot[]; active?: string; records: UserData[] }
export type Delivery = { delivery_id: string; version: AppVersion }
export type Ack = { delivery_id: string; app_id: string; revision: number; ok: boolean }
export class Library {
  data: Local = { apps: [], records: [] }
  frame?: Frame
  save: (json: string) => Promise<void>
  constructor(save: (json: string) => Promise<void>) {
    this.save = save
  }
  get current() {
    return this.data.apps.find((s) => s.version.app_id === this.data.active)
  }
  restore(raw?: string | null) {
    if (!raw) return
    const data: Local = JSON.parse(raw)
    if (!Array.isArray(data.apps) || !Array.isArray(data.records)) throw Error('invalid storage')
    const apps = data.apps.map((s) => {
      const result = restoreSnapshot(s.version.app_id, s)
      if (!result.ok) throw Error('invalid snapshot')
      return result.value
    })
    this.data = { ...data, apps }
  }
  async commit(data: Local) {
    const json = JSON.stringify(data)
    // Conservative UTF-8 upper bound for the shared SDK storage group.
    if (json.length > 40000) throw Error('storage limit')
    await this.save(json)
    this.data = data
  }
  async install(d: Delivery, now: number) {
    const { app_id, revision } = d.version
    const old = this.data.apps.find((a) => a.version.app_id === app_id)
    const result = receiveVersion(app_id, d.version, old)
    if (!result.ok) throw Error('invalid version')
    const next = result.value
    const apps = [next, ...this.data.apps.filter((a) => a !== old)]
    const frame = advance(next.version, next.state, 'tick', now)
    const records = [...this.data.records, ...frame.records].slice(-32)
    await this.commit({
      lastDelivery: d.delivery_id,
      active: app_id,
      apps: [{ version: next.version, state: frame.state }, ...apps.slice(1)],
      records,
    })
    this.frame = frame
    return { app_id, revision, delivery_id: d.delivery_id, ok: true }
  }
  async dispatch(input: Input | 'tick', now: number, id = this.data.active) {
    const old = this.data.apps.find((a) => a.version.app_id === id)
    if (!old) return
    const frame = advance(old.version, old.state, input, now)
    if (
      input !== 'tick' ||
      id !== this.data.active ||
      JSON.stringify(frame.state) !== JSON.stringify(old.state)
    ) {
      await this.commit({
        lastDelivery: this.data.lastDelivery,
        active: frame.back ? undefined : id,
        apps: this.data.apps.map((a) => (a === old ? { version: a.version, state: frame.state } : a)),
        records: [...this.data.records, ...frame.records].slice(-32),
      })
    }
    this.frame = frame.back ? undefined : frame
  }
}
