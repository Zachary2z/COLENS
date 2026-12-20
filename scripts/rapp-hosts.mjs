// B1 dev pairing and a dynamic package must request exactly the same hosts.
// The grant and its lifetime belong only to the delivery, never to the dev project.
import { readFileSync } from 'node:fs'
import { weatherHost } from '../apps/server/src/publicData.ts'

export function networkHosts(origin = '') {
  if (!origin) return [weatherHost]
  if (typeof origin !== 'string' || !/^https:\/\/[a-z0-9.-]+$/.test(origin))
    throw Error('Expected HTTPS relay origin without port or path')
  const url = new URL(origin)
  const labels = url.hostname.split('.')
  if (
    url.origin !== origin ||
    url.hostname === weatherHost ||
    labels.length < 2 ||
    !/^[a-z]/.test(labels.at(-1)) ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  )
    throw Error('Expected an exact relay hostname')
  return [weatherHost, url.hostname]
}

export function checkDevHosts(path, expected) {
  let hosts
  try {
    hosts = JSON.parse(readFileSync(path, 'utf8')).networkHosts
  } catch {
    // Missing or incomplete manifest is not proof of a compatible dev project.
  }
  requireSameHosts(hosts, expected)
}
export function requireSameHosts(hosts, expected) {
  if (!Array.isArray(hosts) || hosts.length !== expected.length || expected.some((h) => !hosts.includes(h)))
    throw Error(
      'Dev 域名不一致。请统一 LF_DATA_RELAY_ORIGIN，重新运行 npm run build:rapp 和 npm run dev:rapp 并重连工程。',
    )
}
