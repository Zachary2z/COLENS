// Test-only substitute for the SDK. No rendering, focus routing or native storage.
import { readFile } from 'node:fs/promises'
export const state = value => ({get: () => value, set: next => { value = next }})
const node = kind => (props, children) => ({
  kind, props, children,
  style() { return this },
  onClick(handler) { this.press = handler; return this },
})
export const Column = node('column'), Row = node('row'), Text = node('text')
export class UIScene {
  container = { registerSceneCleanup: fn => { this.dispose = fn } }
  onCreate() {}
  setFocusWrapEnabled() {}
}
export class KeyEvent {}
export const resources = { resolvePath: id => new URL('../res/' + id.slice(1), import.meta.url) }
export const files = { promises: { readFile } }
const saved = new Map()
export const storage = {
  async get(key) { return saved.get(key) ?? null },
  async set(key, data) { saved.set(key, data) },
}
export const appContext = {
  leaderType: 'mock',
  isSceneVisible: () => true,
  onSceneVisibilityChanged: () => () => {},
  runScene(Scene) {
    const scene = new Scene()
    scene.onCreate()
    return scene
  },
}
