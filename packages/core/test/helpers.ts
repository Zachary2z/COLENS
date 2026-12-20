import type { Result } from '../src/index.js'

export function copy<T>(input: T): T {
  return JSON.parse(JSON.stringify(input))
}
export function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw Error(JSON.stringify(result.issues))
  return result.value
}
