import { appContext, Column, Row, Text, UIScene, KeyEvent, state, resources, files, storage,
  type InputEvent, type State, type UI } from 'rapp'
import { act, parseConfig, remaining, restore, type Config, type Progress, type Action } from './probe.ts'

const lan = '192.0.2.1'
const targets = ['http://127.0.0.1:8791', 'http://' + lan + ':8791', 'https://' + lan]
const green = 0x44ff66

function text(str: State<string>, width: number, height: number): UI {
  return Text({ str, gravity: 'center' }).style({ width, height, textColor: green, fontSize: 26 })
}
function control(str: State<string>, press: () => void): UI {
  return Text({ str, gravity: 'center' }).style({
    width: 164, height: 48, focusable: true, fontSize: 22, textColor: green,
    backgroundColor: { normal: 0, focused: 0x103619, disabled: 0 },
  }).onClick(press)
}

class ProbeScene extends UIScene {
  private heading = state('LensForge · ' + (appContext.leaderType ?? '?'))
  private left = state('选择应用')
  private right = state('')
  private dual = state(false)
  private labels = [state('训练'), state('手冲'), state('网络')]
  private config?: Config
  private progress?: Progress
  private slot = ''
  private network = -1
  private busy = false
  private closed = false
  private request?: AbortController
  private writes = Promise.resolve()
  private last = -1

  protected override onCreate(): void {
    super.onCreate()
    this.setFocusWrapEnabled(false)
    console.log('LF leader', appContext.leaderType, 'visible', appContext.isSceneVisible('glasses'))
    const off = appContext.onSceneVisibilityChanged(({ target, visible }) => {
      console.log('LF visibility', target, visible, Date.now())
      if (target === 'glasses' && visible) this.renderValues()
    })
    const tick = setInterval(() => {
      if (this.progress?.deadline) this.renderValues()
    }, 250)
    this.container.registerSceneCleanup(() => {
      this.closed = true
      off()
      clearInterval(tick)
      this.request?.abort()
    })
  }

  protected override onInputEvent(event: InputEvent): void {
    if (event instanceof KeyEvent) console.log('LF key', event.code, event.repeat)
    super.onInputEvent(event)
  }

  protected override buildContent(): UI {
    return Column({ align: 'center', justify: 'center' }, [
      Text({ str: this.heading, gravity: 'center' }).style({ width: 500, height: 40, fontSize: 22, textColor: green }),
      this.dual.get()
        ? Row({}, [text(this.left, 250, 100), text(this.right, 250, 100)])
        : Column({}, [text(this.left, 500, 50), text(this.right, 500, 50)]),
      Row({}, [
        control(this.labels[0], () => this.press(0)),
        control(this.labels[1], () => this.press(1)),
        control(this.labels[2], () => this.press(2)),
      ]),
    ]).style({ width: 540, height: 220, backgroundColor: 0 })
  }

  private buttons(a: string, b: string, c: string): void {
    this.labels[0].set(a)
    this.labels[1].set(b)
    this.labels[2].set(c)
  }

  private menu(network = -1): void {
    this.config = undefined
    this.progress = undefined
    this.dual.set(false)
    this.network = network
    this.heading.set('LensForge · ' + (appContext.leaderType ?? '?'))
    this.right.set('')
    if (network < 0) {
      this.left.set('选择应用')
      this.buttons('训练', '手冲', '网络')
    } else {
      this.left.set(['127.0.0.1 HTTP', '局域网 HTTP', '局域网 HTTPS'][network])
      this.buttons('返回', '拉取配置', '换地址')
    }
  }

  private press(i: number): void {
    if (this.busy || this.closed) return
    console.log('LF click', i, Date.now())
    const c = this.config
    const p = this.progress
    if (!c || !p) {
      if (i === 2) this.menu((this.network + 1) % targets.length)
      else if (this.network >= 0 && i === 0) this.menu()
      else void this.load(i)
      return
    }
    if (i === 0 && (c.layout === 'dual_metric' || p.index === 0)) return this.menu()
    const action: Action = i === 0 ? 'previous' : i === 1 ? 'primary' :
      c.layout === 'dual_metric' || p.index === c.steps.length - 1 ? 'reset' : 'next'
    this.progress = act(c, p, action, Date.now())
    this.last = -1
    this.renderValues()
    const key = this.slot
    const value = JSON.stringify(this.progress)
    this.writes = this.writes.then(() => storage.set(key, value)).catch(() => {
      if (!this.closed && this.config === c) this.heading.set('存储失败')
    })
  }

  private async load(i: number): Promise<void> {
    this.busy = true
    this.right.set('读取中…')
    const started = Date.now()
    let phase = '资源'
    try {
      let raw: string
      if (this.network < 0) {
        const path = await resources.resolvePath(i === 0 ? '@fitness.json' : '@coffee.json')
        raw = await files.promises.readFile(path, 'utf8')
      } else {
        phase = '网络'
        const controller = this.request = new AbortController()
        const timer = setTimeout(() => controller.abort(), 5000)
        try {
          const response = await fetch(targets[this.network] + '/config', { signal: controller.signal, redirect: 'error' })
          if (!response.ok) { phase = 'HTTP ' + response.status; throw Error('status') }
          raw = await response.text()
        } finally { clearTimeout(timer) }
      }
      phase = '配置'
      const c = parseConfig(raw)
      const key = (this.network < 0 ? 'local.' : 'remote.') + c.layout
      phase = '存储'
      await this.writes
      const saved = await storage.get<string>(key)
      if (this.closed) return
      this.slot = key
      this.config = c
      this.progress = restore(c, saved)
      this.dual.set(c.layout === 'dual_metric')
      this.last = -1
      this.renderValues()
      console.log('LF loaded', c.layout, Date.now() - started, this.progress.index)
    } catch (error) {
      const code = String((error as {code?: string})?.code ?? '')
      if (!this.closed) this.right.set(phase + '失败 ' + (/^[A-Z_]{1,20}$/.test(code) ? code : ''))
      console.log('LF failed', phase, this.network, (error as {code?: string})?.code, Date.now() - started)
    } finally { this.busy = false }
  }

  private renderValues(): void {
    const c = this.config
    const p = this.progress
    if (!c || !p || this.closed) return
    const s = remaining(p, Date.now())
    if (s === this.last) return
    this.last = s
    if (p.deadline && !s) {
      p.deadline = 0
      p.seconds = 0
      console.log('LF finished', Date.now())
    }
    const clock = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
    if (c.layout === 'dual_metric') {
      this.heading.set(c.title)
      this.left.set(c.label + ' ' + p.index + '/' + c.limit)
      this.right.set(p.index === c.limit ? '全部完成' : s ? '休息 ' + clock : '准备训练')
      this.buttons('返回', p.index === c.limit ? '已完成' : '完成一组', '重置')
    } else {
      this.heading.set(c.title + '   ' + (p.index + 1) + '/' + c.steps.length)
      this.left.set(c.steps[p.index].label)
      this.right.set(s ? clock : '本段完成')
      this.buttons(p.index ? '上一步' : '返回', p.deadline ? '暂停' : s ? '开始' : '重计',
        p.index === c.steps.length - 1 ? '重置' : '下一步')
    }
  }
}

export function main(_argv: string[]) {
  return appContext.runScene(ProbeScene, { on: 'glasses' })
}
