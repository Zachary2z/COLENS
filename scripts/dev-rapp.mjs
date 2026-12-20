import { checkDevHosts, networkHosts } from './rapp-hosts.mjs'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { existsSync } from 'node:fs'
const cwd = resolve('dist/rayneo/lensforge')
if (!existsSync(cwd + '/manifest.json')) throw Error('Run npm run build:rapp first')
const hosts = networkHosts(process.env.LF_DATA_RELAY_ORIGIN)
if (process.env.LF_ENDPOINT) {
  if (hosts.length > 1) throw Error('Separate A-lite and B1 projects')
  hosts.push(new URL(process.env.LF_ENDPOINT).hostname)
}
checkDevHosts(cwd + '/manifest.json', hosts)
const cli = 'node_modules/@rayneo/rapp-pack/packer/cli.mjs'
const child = spawn(process.execPath, [cli, 'dev', '--network', '--open'], {
  cwd,
  env: { PATH: process.env.PATH, HOME: resolve('dist/rayneo/home'), LANG: 'en_US.UTF-8' },
  stdio: 'inherit',
})
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => child.kill(sig))
child.on('exit', (code) => {
  process.exitCode = code ?? 1
})
