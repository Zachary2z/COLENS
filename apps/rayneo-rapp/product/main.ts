import './safe.ts'
import { appContext, Column, Row, Stack, Text, UIScene, state, type UI, type State } from 'rapp'
import {
  appButtons,
  libraryButtons,
  lines,
  present,
  focusRows,
  progress,
  type Button,
} from './presentation.ts'
import { reader, type Grant } from './reader.ts'
import { dataClient } from './publicData.ts'
import {
  nextDataRefreshMs,
  isServerData,
  dataQueryKey,
  type DataSnapshot,
  projectData,
  dataFace,
  type DataResult,
  limits,
  type Input,
} from '@lensforge/core/device'
import { Library, type Delivery, type Ack } from './store.ts'
import { Link, read, save, embedded, connected } from './repo.ts'

const green = 0x44ff66
const soft = 0x36c952
const muted = 0x30ae48
// Measure in approximate ems. Wide glyphs consume a full cell.
function fit(text: string, width: number, preferred: number) {
  const units = [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 127 ? 1.05 : 0.68), 0)
  return Math.max(14, Math.min(preferred, Math.floor((width - 4) / Math.max(1, units))))
}
function reading() {
  return {
    label: state(''),
    value: state(''),
    unit: state(''),
    size: state(40),
    width: state(248),
    tone: state(green),
    labelSize: state(18),
  }
}
function dataColumn(r: ReturnType<typeof reading>) {
  return Column({ align: 'center', justify: 'center' }, [
    Text({ str: r.label, gravity: 'center' }).style({
      width: r.width,
      height: 34,
      fontSize: r.labelSize,
      textColor: soft,
    }),
    Row({ align: 'center', justify: 'center' }, [
      Text({ str: r.value, gravity: 'center' }).style({
        height: 68,
        fontSize: r.size,
        textColor: r.tone,
      }),
      Text({ str: r.unit, gravity: 'center' }).style({
        height: 68,
        fontSize: 22,
        textColor: soft,
      }),
    ]).style({ width: r.width, height: 68 }),
  ]).style({ width: r.width, height: 102 })
}
function line(str: State<string>, width: number, height: number, fontSize: number | State<number>): UI {
  return Text({ str, gravity: 'center' }).style({
    width,
    height,
    fontSize,
    textColor: green,
  })
}
function keyState() {
  return { str: state(''), focusable: state(false), disabled: state(true) }
}
function control({ str, focusable, disabled }: ReturnType<typeof keyState>, press: () => void): UI {
  return Text({ str, gravity: 'center' })
    .style({
      width: 168,
      height: 44,
      fontSize: 18,
      focusable,
      disabled,
      textColor: green,
      backgroundColor: { normal: 0, focused: 0x114822, disabled: 0 },
    })
    .onClick(press)
}
function panel(
  rows: State<string>[],
  size: State<number>,
  width: State<number>,
  colors: State<number>[],
): UI {
  return Column({ align: 'center', justify: 'center' }, [
    Text({ str: rows[0], gravity: 'center' }).style({
      width: width,
      height: 40,
      fontSize: 16,
      textColor: colors[0],
    }),
    Text({ str: rows[1], gravity: 'center' }).style({
      width: width,
      height: 56,
      fontSize: size,
      textColor: colors[1],
    }),
    Text({ str: rows[2], gravity: 'center' }).style({
      width: width,
      height: 40,
      fontSize: 16,
      textColor: colors[2],
    }),
  ]).style({ width: width, height: 136 })
}
class Studio extends UIScene {
  private grant?: Grant
  private fetchBound?: ReturnType<typeof reader>
  private frozen?: { app_id: string; revision: number; snapshot: DataSnapshot }
  private readData = dataClient()
  private dataVersion?: object
  private result?: DataResult
  private requestId = 0
  private loading = false
  private nextRead = 0
  private failures = 0
  private relayActive() {
    const g = this.grant,
      v = this.library.current?.version,
      q = v?.config.data
    return !!(
      g &&
      q &&
      v &&
      v.app_id === g.app_id &&
      v.revision === g.revision &&
      dataQueryKey(q) === g.key &&
      Date.now() < g.expires
    )
  }
  private loadData(refresh: boolean) {
    const v = this.library.current?.version
    const q = v?.config.data
    if (!q || this.loading || this.stopped || !appContext.isSceneVisible('glasses')) return
    if (isServerData(q) && !this.relayActive()) return
    const id = ++this.requestId
    this.manual = refresh
    this.loading = true
    const task = isServerData(q) && this.fetchBound ? this.fetchBound() : this.readData(q, refresh)
    void task.then((result) => {
      if (this.stopped || id !== this.requestId) return
      this.loading = false
      this.result = result
      this.failures = result.status === 'fresh' ? 0 : this.failures + 1
      const now = Date.now()
      this.nextRead = now + nextDataRefreshMs(q, result, now, this.failures)
      this.draw()
    })
  }
  private library = new Library(save)
  private link = new Link()
  private title = state('COLENS')
  private titleSize = state(20)
  private titleWidth = state(496)
  private context = state('')
  private contextWidth = state(0)
  private caption = state('')
  private dataRows = [reading(), reading()]
  private manual = false
  private heading(text: string, context = '') {
    const width = context
      ? Math.min(202, Math.ceil([...context].reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 17 : 11), 12)))
      : 0
    this.titleWidth.set(496 - width)
    this.contextWidth.set(width)
    this.titleSize.set(fit(text, 496 - width, 20))
    this.title.set(text)
    this.context.set(context)
  }
  private columns = [
    [state(''), state('读取中'), state('')],
    [state(''), state(''), state('')],
  ]
  private sizes = [state(22), state(30)]
  private widths = [state(248), state(248)]
  private colors = [
    [state(green), state(green), state(green)],
    [state(green), state(green), state(green)],
  ]
  private bar = state(0)
  private page = [state(''), state(''), state('')]
  private stepLines = [state(''), state('')]
  private stepTail = state(0)
  private hero = [state(''), state(''), state('')]
  private heroSize = state(56)
  private heroColor = state(green)
  private body(left: string[], right: string[], width = 248, ratio = 0, data = false) {
    if (!data) this.caption.set('')
    if (!data)
      for (const r of this.dataRows) {
        r.label.set('')
        r.value.set('')
        r.unit.set('')
      }
    this.bar.set(Math.round(496 * ratio))
    this.widths[0].set(width)
    this.widths[1].set(496 - width)
    for (const s of [...this.page, ...this.hero, ...this.stepLines]) s.set('')
    ;[left, right].forEach((rows, i) => {
      this.columns[i].forEach((s, j) => {
        s.set(rows[j] ?? '')
        this.colors[i][j].set(j === 1 ? green : soft)
      })
      const w = i ? 496 - width : width
      this.sizes[i].set(fit(rows[1] ?? '', w, 42))
    })
  }
  private keys = [keyState(), keyState(), keyState()]
  private buttons: Button[] = []
  private openSlot = 0
  private controls(buttons: Button[]) {
    this.buttons = buttons
    this.keys.forEach((key, i) => {
      const button = buttons[i]
      key.str.set(button?.label ?? '')
      key.focusable.set(!!button)
      key.disabled.set(!button)
    })
  }
  private busy = true
  private stopped = false
  private fetching = false
  private index = 0
  private more = false
  private error = ''
  private receiptUntil = 0
  private ack?: Ack
  protected override buildContent(): UI {
    return Column({ align: 'center', justify: 'center' }, [
      Row({}, [
        Text({ str: this.title, gravity: 'centerStart' }).style({
          width: this.titleWidth,
          height: 36,
          fontSize: this.titleSize,
          textColor: green,
        }),
        Text({ str: this.context, gravity: 'centerEnd' }).style({
          width: this.contextWidth,
          height: 36,
          fontSize: 16,
          textColor: soft,
        }),
      ]).style({ width: 496, height: 36 }),
      Stack({ gravity: 'center' }, [
        Column({ align: 'center', justify: 'center' }, [
          Row({}, [dataColumn(this.dataRows[0]), dataColumn(this.dataRows[1])]),
          Text({ str: this.caption, gravity: 'center' }).style({
            width: 496,
            height: 34,
            fontSize: 16,
            textColor: muted,
          }),
        ]),
        Row({}, [
          Stack({ gravity: 'centerStart' }, [
            panel(this.columns[0], this.sizes[0], this.widths[0], this.colors[0]),
            Column({ justify: 'center' }, [
              Text({ str: this.stepLines[0], gravity: 'centerStart' }).style({
                width: this.widths[0],
                height: 34,
                fontSize: 20,
                textColor: green,
              }),
              Text({ str: this.stepLines[1], gravity: 'centerStart' }).style({
                width: this.widths[0],
                height: this.stepTail,
                fontSize: 20,
                textColor: green,
              }),
            ]),
          ]).style({ width: this.widths[0], height: 136 }),
          panel(this.columns[1], this.sizes[1], this.widths[1], this.colors[1]),
        ]),
        Column({ align: 'center', justify: 'center' }, [
          Text({ str: this.page[0], gravity: 'centerStart' }).style({
            width: 496,
            height: 40,
            fontSize: 20,
            textColor: green,
          }),
          Text({ str: this.page[1], gravity: 'centerStart' }).style({
            width: 496,
            height: 40,
            fontSize: 20,
            textColor: green,
          }),
          Text({ str: this.page[2], gravity: 'centerStart' }).style({
            width: 496,
            height: 40,
            fontSize: 20,
            textColor: green,
          }),
        ]),
        Column({ align: 'center', justify: 'center' }, [
          line(this.hero[0], 496, 30, 20),
          Text({ str: this.hero[1], gravity: 'center' }).style({
            width: 496,
            height: 76,
            fontSize: this.heroSize,
            textColor: this.heroColor,
          }),
          line(this.hero[2], 496, 30, 22),
        ]),
      ]).style({ width: 496, height: 136 }),
      Stack({ gravity: 'centerStart' }, [
        Row({}).style({ width: this.bar, height: 4, backgroundColor: green }),
      ]).style({ width: 496, height: 4 }),
      Row({}, [
        control(this.keys[0], () => this.press(0)),
        control(this.keys[1], () => this.press(1)),
        control(this.keys[2], () => this.press(2)),
      ]),
    ]).style({ width: 540, height: 220, backgroundColor: 0 })
  }
  protected override onCreate() {
    super.onCreate()
    this.setFocusWrapEnabled(false)
    const tick = setInterval(() => {
      if (!this.busy && this.library.current) void this.action('tick')
    }, 250)
    const poll = setInterval(() => {
      if (connected) void this.pull()
    }, 4000)
    this.container.registerSceneCleanup(() => {
      this.stopped = true
      clearInterval(tick)
      clearInterval(poll)
      this.link.controller?.abort()
    })
    void this.start()
  }
  private async start() {
    try {
      this.library.restore(await read())
      const { delivery: bundled, snapshot, relay } = await embedded()
      const q = bundled?.version.config.data
      if (
        relay &&
        bundled &&
        q &&
        isServerData(q) &&
        relay.app_id === bundled.version.app_id &&
        relay.revision === bundled.version.revision &&
        relay.key === dataQueryKey(q) &&
        relay.expires > Date.now()
      ) {
        this.fetchBound = reader(relay.origin, relay.token, q, fetch, Date.now, snapshot)
        this.grant = relay
      }
      if (snapshot && bundled)
        this.frozen = {
          app_id: bundled.version.app_id,
          revision: bundled.version.revision,
          snapshot,
        }
      const local = this.library.data.apps.find((s) => s.version.app_id === bundled?.version.app_id)
      const received =
        bundled &&
        this.library.data.lastDelivery === bundled.delivery_id &&
        local?.version.revision === bundled.version.revision
      if (bundled && !received && (!local || local.version.revision <= bundled.version.revision)) {
        await this.install(bundled)
      } else if (this.library.current) await this.library.dispatch('tick', Date.now())
    } catch {
      this.error = '本地配置不可用'
    }
    this.busy = false
    this.draw()
    if (connected) void this.pull()
  }
  private async install(d: Delivery) {
    try {
      this.ack = await this.library.install(d, Date.now())
      if (!connected && d.delivery_id !== 'embedded') this.receiptUntil = Date.now() + 4500
      this.more = false
      this.index = 0
      this.error = ''
    } catch {
      this.error = '更新失败 · 保留原版'
      this.ack = {
        delivery_id: d.delivery_id,
        app_id: d.version.app_id,
        revision: d.version.revision,
        ok: false,
      }
    }
  }
  private async pull() {
    if (this.stopped || this.fetching || this.busy) return
    this.fetching = true
    try {
      const next = await this.link.request()
      if (this.stopped || this.busy) return
      if (!next) {
        if (this.error.startsWith('连接失败')) {
          this.error = ''
          this.draw()
        }
        return
      }
      if (this.ack?.delivery_id !== next.delivery_id) {
        this.busy = true
        try {
          await this.install(next)
          this.draw()
        } finally {
          this.busy = false
        }
      }
      if (!this.stopped && this.ack) await this.link.request(this.ack)
    } catch {
      if (!this.stopped && !this.library.current) {
        this.error = '连接失败 · 自动重试'
        this.draw()
      }
    } finally {
      this.fetching = false
    }
  }
  private async action(key: Input | 'tick', id?: string) {
    const previous = this.library.current
    this.busy = true
    try {
      await this.library.dispatch(key, Date.now(), id)
      if (this.library.frame?.refresh && !this.loading) this.loadData(true)
    } catch {
      this.error = '进度保存失败'
    } finally {
      this.busy = false
      // An idle tick only changes the clock display. Library replaces the snapshot on commit.
      this.draw(key !== 'tick' || previous !== this.library.current)
    }
  }
  private press(i: number) {
    if (this.busy || this.stopped) return
    const op = this.buttons[i]?.action
    if (!op) return
    this.error = ''
    switch (op) {
      case 'open':
        void this.action('tick', this.library.data.apps[this.index].version.app_id)
        return
      case 'earlier':
      case 'later':
        this.index += op === 'earlier' ? -1 : 1
        // The SDK cannot focus a Text programmatically. Keep the pressed node
        // usable when navigation disappears at either end of the library.
        if (this.index === 0 || this.index === this.library.data.apps.length - 1) this.openSlot = i
        this.draw()
        return
      case 'refresh':
        void this.refresh()
        return
      case 'more':
      case 'menu':
        this.more = op === 'more'
        this.draw()
        return
      default:
        if (op === 'back') this.openSlot = i
        this.more = false
        void this.action(op)
    }
  }
  private async refresh() {
    this.title.set('正在刷新')
    this.controls([])
    await this.pull()
    if (!this.stopped && !this.library.current) {
      this.draw()
      if (!this.error) this.title.set('暂无可同步的应用')
    }
  }
  private draw(updateControls = true) {
    if (this.stopped) return
    const frame = this.library.frame
    const current = this.library.current
    if (current?.version !== this.dataVersion) {
      this.dataVersion = current?.version
      this.requestId++
      this.loading = false
      this.result = undefined
      this.nextRead = 0
      this.failures = 0
    }
    const q = current?.version.config.data
    const bound = this.relayActive()
    const offline = q && isServerData(q) && !bound
    if (current && q && offline) {
      const f = this.frozen
      const previous = this.result?.snapshot
      this.result =
        previous && dataQueryKey(previous.query) === dataQueryKey(q)
          ? {
              status: this.grant?.app_id === current.version.app_id ? 'stale' : this.result!.status,
              snapshot: previous,
            }
          : f &&
              f.app_id === current.version.app_id &&
              f.revision === current.version.revision &&
              dataQueryKey(q) === dataQueryKey(f.snapshot.query)
            ? { status: 'fresh', snapshot: f.snapshot }
            : undefined
    } else if (q && Date.now() >= this.nextRead) this.loadData(false)
    if (!frame || !current) {
      const apps = this.library.data.apps,
        selected = apps[this.index]
      this.heading(this.error || '我的应用', selected ? this.index + 1 + ' / ' + apps.length : '')
      this.body(
        selected ? ['', ...lines(selected.version.config.name, limits.name, 2)] : ['等待同步', '暂无应用'],
        selected ? ['版本', 'v' + selected.version.revision] : ['Studio', '同步'],
      )
      if (selected) {
        this.sizes[0].set(fit([...selected.version.config.name].slice(0, 10).join(''), 248, 22))
        this.sizes[1].set(30)
        this.colors[0][2].set(green)
      }
      this.controls(libraryButtons(this.index, apps.length, this.openSlot, connected))
      return
    }
    const view = projectData(frame.view, current.version.config, this.result, Date.now())
    const d = view.data
    const face = dataFace(
      view,
      offline ? 'snapshot' : 'dynamic',
      !this.loading ? 'none' : !d?.fetched_ms ? 'initial' : this.manual ? 'manual' : 'auto',
    )
    const a = view.slots.left ?? view.slots.content,
      b = view.slots.right ?? view.slots.timer
    const paged = a?.type === 'Step' || a?.type === 'Text' ? a : b?.type === 'List' ? b : undefined
    const notice =
      this.error ||
      view.alert ||
      (this.ack?.ok && Date.now() < this.receiptUntil
        ? '已应用 v' + view.revision + ' · ' + this.ack.delivery_id.slice(0, 12)
        : '')
    this.heading(
      notice || view.name,
      notice
        ? ''
        : paged?.type === 'List'
          ? '第 ' + paged.position + ' 项'
          : paged
            ? paged.position + ' / ' + paged.total
            : face?.context,
    )
    if (face) {
      this.body([], [], 248, 0, true)
      this.caption.set(face.caption)
      const single = face.readings.length === 1
      if (single) {
        const other = this.dataRows[1]
        other.width.set(0)
        other.label.set('')
        other.value.set('')
        other.unit.set('')
      }
      face.readings.forEach(({ label, value, unit }, i) => {
        const r = this.dataRows[i],
          w = single ? 496 : 248
        r.width.set(w)
        r.labelSize.set(fit(label, w, 18))
        r.label.set(label)
        r.value.set(value)
        r.unit.set(unit ? ' ' + unit : '')
        r.tone.set(face.stale ? soft : green)
        r.size.set(fit(value, w - (unit ? 18 * (unit.length + 1) : 0), single ? 54 : 42))
      })
    } else if (view.layout === 'single_focus' && a) {
      this.body([], [], 248, progress(a))
      if (a.type === 'Text') {
        lines(a.title, limits.page, 3).forEach((str, i) => this.page[i].set(str))
      } else {
        this.heroSize.set(fit(focusRows(a)[1] ?? '', 496, 56))
        this.heroColor.set(a.type === 'Timer' && a.status === 'Paused' ? 0x32bc4b : green)
        focusRows(a).forEach((str, i) => this.hero[i].set(str))
      }
    } else {
      const list = b?.type === 'List',
        step = a?.type === 'Step'
      const left = step ? [] : a?.type === 'Timer' ? focusRows(a) : present(a)
      this.body(
        left,
        b?.type === 'Timer' ? focusRows(b) : present(b),
        list ? 160 : step ? 304 : 248,
        step || list || a?.type === 'Metric' ? progress(a) : 0,
      )
      if (list) {
        this.sizes[1].set(18)
        b.rows.forEach((row, i) =>
          this.colors[1][i].set(row.id === b.id ? green : row.checked ? muted : soft),
        )
      }
      if (step) {
        const [first, second] = lines(a.title, limits.step, 2)
        this.stepTail.set(second ? 34 : 0)
        this.stepLines[0].set(first)
        this.stepLines[1].set(second)
      }
      ;[a, b].forEach((slot, i) => {
        const other = i ? a : b
        if (slot?.type === 'Metric' && other?.type === 'Timer' && other.status === 'Running')
          this.colors[i][1].set(0x30b648)
        if (slot?.type === 'Timer') {
          this.sizes[i].set(slot.seconds >= 3600 ? (step ? 28 : 36) : 42)
          this.colors[i][1].set(slot.status === 'Paused' ? 0x32bc4b : green)
        }
      })
    }
    if (updateControls || offline)
      this.controls(
        offline
          ? [undefined, { action: 'back', label: '返回' }, undefined]
          : appButtons(current, frame, this.more, Date.now()),
      )
  }
}
export function main(_argv: string[]) {
  return appContext.runScene(Studio, { on: 'glasses' })
}
