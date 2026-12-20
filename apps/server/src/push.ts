import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { RelayGrant } from './dataRelay.ts'
import type { AppVersion, DataSnapshot } from '@lensforge/core'
const exec = promisify(execFile)
export async function push(
  root: string,
  version: AppVersion,
  id: string,
  snapshot?: DataSnapshot,
  relay?: RelayGrant,
) {
  const base = join(root, 'dist/rayneo')
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const file = join(base, 'push.json')
  writeFileSync(file, JSON.stringify(version), { mode: 0o600 })
  const env = { PATH: process.env.PATH, HOME: join(base, 'home'), LANG: 'en_US.UTF-8' }
  await exec(
    process.execPath,
    ['scripts/build-rapp.mjs', file, ...(snapshot ? [JSON.stringify(snapshot)] : [])],
    {
      cwd: root,
      env: {
        ...env,
        LF_STAGE: 'push',
        LF_DELIVERY_ID: id,
        LF_BUILD_GRANT: relay ? JSON.stringify(relay) : undefined,
      },
      timeout: 35000,
    },
  )
  const run = (...args: string[]) =>
    exec(process.execPath, ['node_modules/@rayneo/rapp-pack/packer/cli.mjs', ...args], {
      cwd: join(base, 'lensforge'),
      env,
      timeout: 16000,
    })
  await run('push', join(base, 'push/lensforge/build/lensforge.rpk'))
  for (let i = 0; i < 6; i++) {
    await wait(280)
    try {
      const { stdout } = await run('ui', 'summarize', '--target', 'glasses')
      if (
        stdout.includes('package=com.lensforge.studio') &&
        stdout.includes('displayed=true') &&
        stdout.includes('已应用 v' + version.revision + ' · ' + id.slice(0, 12))
      )
        return
    } catch {
      /* host may still be switching */
    }
  }
  throw Error('No proof')
}
