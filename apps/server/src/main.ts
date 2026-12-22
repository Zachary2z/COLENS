import { relaySession } from './dataRelay.ts'
import { nbaTransport } from './nba.ts'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { readFileSync, mkdirSync } from 'node:fs'
import { deploymentTargets } from './capabilities.ts'
import { createApi } from './http.ts'
import { Store } from './store.ts'
import { deviceServer } from './device.ts'
import { push } from './push.ts'
import { builderUpgrade, policyFor } from './inference.ts'
import { qwen, roleModels } from './agent.ts'
import { readBudget, reserveBudget } from './budget.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const dir = join(root, 'apps/server/data')
process.umask(0o077)
mkdirSync(dir, { recursive: true })
const store = new Store(join(dir, process.env.LF_DEMO === '1' ? 'demo.sqlite' : 'lensforge.sqlite'))
const mode = process.env.LF_SYNC
const limit = Number(process.env.LF_MODEL_LIMIT ?? 0)
if (!Number.isSafeInteger(limit) || limit < 0) throw Error('LF_MODEL_LIMIT 必须是非负整数')
const budgetFile = process.env.LF_BUDGET_FILE?.trim() || undefined
let calls = 0
const active = () => (budgetFile ? (readBudget(budgetFile).counts.qwen ?? 0) < limit : calls < limit)
const reserveModel = (role: string) =>
  budgetFile ? reserveBudget(budgetFile, 'qwen', limit, role).ok : active() && ++calls > 0
for (const key of ['LF_RUNTIME_MODEL', 'LF_PERSONAL_MODEL', 'LF_BUILDER_MODEL']) {
  if (process.env[key] !== undefined && !process.env[key]?.trim())
    throw Error(key + ' 不能留空，请移除该项或填写型号')
}
const names = roleModels(process.env)
const configured = (
  role: 'personal' | 'builder',
  name = names[role],
  policy = policyFor(process.env, role, name),
) =>
  Number.isSafeInteger(limit) && limit > 0
    ? qwen(
        {
          DASHSCOPE_API_KEY: process.env.DASHSCOPE_API_KEY,
          QWEN_BASE_URL: process.env.QWEN_BASE_URL,
          QWEN_MODEL: name,
          LF_PERSONAL_WEB_SEARCH: role === 'personal' ? process.env.LF_PERSONAL_WEB_SEARCH : '0',
        },
        () => reserveModel(role),
        active,
        policy,
      )
    : undefined
const personalModel = configured('personal'),
  builderModel = configured('builder')
const low = builderUpgrade(process.env, names.builder)
if (low && builderModel) builderModel.low = configured('builder', names.builder, low)
const device =
  mode === 'https' ? deviceServer(store, readFileSync(join(root, 'dist/link/token'), 'utf8')) : null
const nbaKey = process.env.LF_NBA_WEB === '1' ? process.env.BALLDONTLIE_API_KEY?.trim() : undefined
if (process.env.LF_NBA_WEB === '1' && !nbaKey) throw Error('启用 NBA 需配置服务端密钥')
const api = createApi(store, {
  mcp: process.env.LF_MCP_CONFIG ? JSON.parse(readFileSync(process.env.LF_MCP_CONFIG, 'utf8')) : undefined,
  budgetFile,
  webReset: true,
  nba: nbaKey ? nbaTransport(nbaKey) : undefined,
  focusTargets: deploymentTargets(mode, process.env.LF_FOCUS_PROFILE),
  personalModel,
  builderModel,
  device: !!device,
  relay: process.env.LF_DATA_RELAY_ORIGIN ? relaySession(process.env.LF_DATA_RELAY_ORIGIN) : undefined,
  nbaSnapshot: process.env.LF_NBA_SNAPSHOT === '1',
  push:
    mode === 'b1'
      ? (target, id, snapshot, grant) => push(root, store.read(target.app_id), id, snapshot, grant)
      : undefined,
})
if (device) await device.listen({ host: '127.0.0.1', port: 8790 })
await api.listen({ host: '127.0.0.1', port: 8787 })
console.log(
  'LensForge http://127.0.0.1:8787 · personal',
  personalModel?.name ?? 'off',
  '· builder',
  builderModel?.name ?? 'off',
  '· sync',
  mode ?? 'offline',
)
async function close() {
  await api.close()
  await device?.close()
  store.db.close()
}
process.once('SIGINT', close)
process.once('SIGTERM', close)
