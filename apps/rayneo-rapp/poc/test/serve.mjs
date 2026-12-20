// Only two packaged fixtures are reachable. No directory or arbitrary path serving.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { parseConfig } from '../src/probe.ts'

const [host = '127.0.0.1', name = 'coffee'] = process.argv.slice(2)
if (!['fitness', 'coffee'].includes(name)) throw Error('expected fitness or coffee')
const body = JSON.stringify(parseConfig(readFileSync(new URL('../res/' + name + '.json', import.meta.url), 'utf8')))
createServer((req,res) => {
  if (req.method !== 'GET' || req.url !== '/config') return res.writeHead(404).end()
  console.log(new Date().toISOString(), 'GET /config', name)
  res.writeHead(200, {'Content-Type':'application/json', 'Cache-Control':'no-store'}).end(body)
}).listen(8791, host, () => console.log(host, 8791, name))
