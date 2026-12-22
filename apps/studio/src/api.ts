import { installDataDisplay, installDataSpec } from '@lensforge/core/runtime'
import { readProgress, type Progress } from './progress'
import type { AppVersion, ApiError, Health, ProactiveApi, TempToolView, ToolActionInput } from '@lensforge/core'
import type { DataQuery, DataResult } from '@lensforge/core/runtime'

export type ReplayAction = 'start' | 'pause' | 'reset'
export type ReplayState = NonNullable<Health['nba_replay']>

export type StudioApiClient = ProactiveApi & {
  sendChat: (
    input: Parameters<ProactiveApi['chat']>[0],
    update: (p: Progress) => void,
  ) => ReturnType<ProactiveApi['chat']>
  sendFeedback: (
    input: Parameters<ProactiveApi['feedback']>[0],
    update: (p: Progress) => void,
  ) => ReturnType<ProactiveApi['feedback']>
  toolAction: (input: ToolActionInput) => Promise<TempToolView>
  fetchData: (
    query: DataQuery,
    refresh?: boolean,
    signal?: AbortSignal,
    expectedReplay?: boolean,
  ) => Promise<DataResult>
  loadReplay: (app: AppVersion) => Promise<ReplayState>
  exitReplay: () => Promise<void>
  replay?: (action: ReplayAction) => Promise<ReplayState>
}

export class ApiClientError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiClientError'
    this.status = status
    this.code = code
  }
}

export function createApiClient(simulation = false): StudioApiClient {
  const prefix = simulation ? '/api/sim/' : '/api/'

  async function request<T>(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    update?: (p: Progress) => void,
  ): Promise<T> {
    const res = await fetch(prefix + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers:
        body === undefined
          ? undefined
          : { 'Content-Type': 'application/json', ...(update ? { Accept: 'application/x-ndjson' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
    if (update && res.ok && res.headers.get('content-type')?.startsWith('application/x-ndjson'))
      return readProgress<T>(
        res,
        update,
        (status, message) => new ApiClientError(status, 'request_' + status, message),
      )
    const text = await res.text()
    let data: unknown = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      data = null
    }
    if (!res.ok) {
      const err = (data ?? {}) as Partial<ApiError>
      throw new ApiClientError(
        res.status,
        err.error || `http_${res.status}`,
        err.message || `HTTP ${res.status}`,
      )
    }
    return data as T
  }

  return {
    health: async () => {
      const health = await request<Health>('health')
      for (const [id, spec] of Object.entries(health.data_contracts ?? {})) installDataSpec(id, spec)
      for (const [id, meta] of Object.entries(health.data_display ?? {})) installDataDisplay(id, meta)
      return health
    },
    listApps: () => request('apps'),
    readApp: (id) => request('apps/' + encodeURIComponent(id)),
    versions: (id) => request('apps/' + encodeURIComponent(id) + '/versions'),
    sendChat: (input, update) => request('chat', input, undefined, update),
    sendFeedback: (input, update) => request('proactive/feedback', input, undefined, update),
    chat: (input) => request('chat', input),
    decide: (input) => request('confirm', input),
    sync: (target) => request('sync', target),
    history: () => request('chat'),
    traces: () => request('traces'),
    listTools: () => request('tools'),
    toolAction: (input) => request('tools/action', input),
    discovery: () => request('discovery'),
    check: (input) => request('proactive/check', input),
    feedback: (input) => request('proactive/feedback', input),
    preferences: () => request('preferences'),
    preference: (input) => request('preferences', input),
    loadReplay: (app) => request('replay', { action: 'load', app }),
    exitReplay: () => request('replay', { action: 'exit' }),
    simulate: (input) => request('simulation', input),
    fetchData: (query, refresh = false, signal, expectedReplay) =>
      request('data', { query, refresh, expectedReplay }, signal),
    ...(simulation ? { replay: (action: ReplayAction) => request('replay', { action }) } : {}),
  }
}

export const api: StudioApiClient = createApiClient(false)
