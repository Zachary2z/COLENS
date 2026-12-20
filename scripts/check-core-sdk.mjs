// Local-only Dev build. Never run the PoC's build, dev server or device commands here.
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { fitness, coffee, gallery } from '@lensforge/core/fixtures'

const poc = resolve('apps/rayneo-rapp/poc')
const sdk = join(poc, 'node_modules/@rayneo/rapp-pack')
const cli = join(sdk, 'packer/cli.mjs')
const base = resolve('dist/core-sdk')
const home = join(base, 'home')
mkdirSync(home, { recursive: true, mode: 0o700 })
const dir = join(mkdtempSync(join(base, 'check-')), 'coreprobe')
for (const sub of ['src', 'res/strings', 'node_modules/@rayneo'])
  mkdirSync(join(dir, sub), { recursive: true })
symlinkSync(sdk, join(dir, 'node_modules/@rayneo/rapp-pack'), 'dir')
for (const path of ['tsconfig.json', 'res/app_icon.svg']) copyFileSync(join(poc, path), join(dir, path))
function write(name, content) {
  writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content))
}
write('res/strings/en-US.json', { app_name: 'Core Probe' })
write('res/strings/zh-CN.json', { app_name: '核心验证' })
write('manifest.json', {
  package: 'com.lensforge.coreprobe',
  version: '0.1.0+1',
  name: '@string/app_name',
  lang: 'system',
  icon: 'res/app_icon.svg',
  permissions: [],
})
write('package.json', {
  name: 'com.lensforge.coreprobe',
  private: true,
  type: 'module',
  devDependencies: { '@rayneo/rapp-pack': '1.0.0' },
})
for (const name of ['runtime.ts', 'contracts.ts'])
  copyFileSync('packages/core/src/' + name, join(dir, 'src', name))
copyFileSync('packages/core/dist/src/schema.d.ts', join(dir, 'src/schema.d.ts'))
write(
  'src/main.ts',
  `
import {appContext,Text,UIScene,state,type UI} from 'rapp'
import { createRuntime,type AppVersion } from './runtime.ts'
const versions:AppVersion[]=${JSON.stringify([fitness, coffee, gallery])}
class CoreScene extends UIScene {
  private runtime=createRuntime(versions[0],()=>Date.now())
  private text=state(this.runtime.dispatch().view.name)
  protected override buildContent():UI{
    return Text({str:this.text}).style({width:500,height:80,focusable:true}).onClick(()=>{
      const frame=this.runtime.dispatch('primary')
      this.text.set(JSON.stringify(frame.view.slots))
    })
  }
}
export function main(_argv:string[]){return appContext.runScene(CoreScene,{on:'glasses'})}
`,
)
const rpk = join(dir, 'build/coreprobe.rpk')
for (const args of [['check'], ['build'], ['verify', rpk]]) {
  const start = performance.now()
  const p = spawnSync(process.execPath, [cli, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { HOME: home, PATH: process.env.PATH, LANG: 'en_US.UTF-8' },
  })
  if (p.error) throw p.error
  if (p.status !== 0) throw Error(args[0] + ' failed ' + (p.stderr + p.stdout).slice(0, 1800))
  console.log('rapp', args[0], 'OK', Math.round(performance.now() - start), 'ms')
}
const js = execFileSync('unzip', ['-p', rpk, 'main.js'], { encoding: 'utf8' })
if (
  !js.includes('Action budget exceeded') ||
  /fast-json-patch|\bzod\b|node:|new Function\(|\beval\(/i.test(js)
)
  throw Error('Unexpected runtime bundle')
const bytes = readFileSync(rpk)
console.log(
  rpk,
  bytes.length,
  'bytes',
  createHash('sha256').update(bytes).digest('hex'),
  'main.js',
  Buffer.byteLength(js),
  'bytes',
)
