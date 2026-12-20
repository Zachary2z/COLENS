import { checkDevHosts, networkHosts } from './rapp-hosts.mjs'
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, symlinkSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve, join } from 'node:path'
import { prepareVersion, dataQueryKey } from '@lensforge/core'
const base = resolve('dist/rayneo')
const poc = resolve('apps/rayneo-rapp/poc')
const sdk = join(poc, 'node_modules/@rayneo/rapp-pack')
const push = process.env.LF_STAGE === 'push'
const dir = join(base, push ? 'push' : '.', 'lensforge')
const home = join(base, 'home')
process.umask(0o077)
for (const sub of ['src', 'res/strings', 'node_modules/@rayneo'])
  mkdirSync(join(dir, sub), { recursive: true })
mkdirSync(home, { recursive: true })
const link = join(dir, 'node_modules/@rayneo/rapp-pack')
if (!existsSync(link)) symlinkSync(sdk, link, 'dir')
const endpoint = process.env.LF_ENDPOINT ?? ''
if (endpoint && !/^https:\/\/[a-z0-9.-]+$/.test(endpoint)) throw Error('HTTPS origin required')
const origin = push ? '' : process.env.LF_DATA_RELAY_ORIGIN
if (endpoint && (origin || process.env.LF_BUILD_GRANT)) throw Error('Separate A-lite and B1 projects')
const token = endpoint ? readFileSync('dist/link/token', 'utf8') : ''
if (endpoint && !/^[a-f0-9]{64}$/.test(token)) throw Error('Invalid token')
function write(path, obj) {
  writeFileSync(join(dir, path), typeof obj === 'string' ? obj : JSON.stringify(obj))
}
for (const f of ['tsconfig.json', 'res/app_icon.svg']) copyFileSync(join(poc, f), join(dir, f))
for (const f of ['safe', 'reader', 'repo', 'main', 'store', 'presentation'])
  copyFileSync('apps/rayneo-rapp/product/' + f + '.ts', join(dir, 'src/' + f + '.ts'))
copyFileSync('apps/server/src/publicData.ts', join(dir, 'src/publicData.ts'))
write('package.json', {
  name: 'com.lensforge.studio',
  type: 'module',
  private: true,
  devDependencies: { '@rayneo/rapp-pack': '1.0.0' },
})
const relay = process.env.LF_BUILD_GRANT ? JSON.parse(process.env.LF_BUILD_GRANT) : undefined
if (
  relay &&
  (!push ||
    !relay.origin ||
    !/^[a-f0-9]{64}$/.test(relay.token) ||
    !Number.isSafeInteger(relay.expires) ||
    Date.now() >= relay.expires)
)
  throw Error('Invalid relay')
const hosts = networkHosts(relay?.origin ?? origin)
if (relay) checkDevHosts(join(base, 'lensforge/manifest.json'), hosts)
write('manifest.json', {
  package: 'com.lensforge.studio',
  version: '0.3.0+3',
  name: '@string/app_name',
  lang: 'system',
  icon: 'res/app_icon.svg',
  permissions: [],
  networkHosts: endpoint ? [...hosts, new URL(endpoint).hostname] : hosts,
})
for (const lang of ['en-US', 'zh-CN']) write('res/strings/' + lang + '.json', { app_name: 'COLENS' })
write(
  'src/settings.ts',
  'export const endpoint:string=' +
    JSON.stringify(endpoint) +
    '\nexport const token:string=' +
    JSON.stringify(token),
)
let delivery = null
if (process.argv[2]) {
  const v = prepareVersion(JSON.parse(readFileSync(process.argv[2], 'utf8')))
  if (!v.ok) throw Error('Rejected embedded version')
  delivery = { delivery_id: process.env.LF_DELIVERY_ID || 'embedded', version: v.value }
}
const snapshot = process.argv[3] ? JSON.parse(process.argv[3]) : undefined
if (
  snapshot &&
  (delivery?.version.config.data?.source !== 'bdl-nba' ||
    dataQueryKey(snapshot.query) !== dataQueryKey(delivery.version.config.data))
)
  throw Error('Wrong snapshot')
if (
  relay &&
  (!snapshot ||
    relay.app_id !== delivery.version.app_id ||
    relay.revision !== delivery.version.revision ||
    relay.key !== dataQueryKey(snapshot.query))
)
  throw Error('Unbound relay')
write('res/delivery.json', { delivery, snapshot, relay })
const path = join(dir, 'build/lensforge.rpk')
for (const cmd of [['lint'], ['check'], ['build'], ['verify', path]]) {
  const start = Date.now()
  const p = spawnSync(process.execPath, [join(sdk, 'packer/cli.mjs'), ...cmd], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, LANG: 'en_US.UTF-8' },
  })
  if (p.status !== 0)
    throw Error((p.stderr + p.stdout).replaceAll(token || '__empty__', '[redacted]').slice(0, 1600))
  console.log('rapp', cmd[0], 'OK', Date.now() - start, 'ms')
}
console.log(path, readFileSync(path).length, 'B')
