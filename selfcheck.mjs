// Run with `node selfcheck.mjs`. No adb, registry, user logs or listening sockets.
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { guardHostIO } from './tests/offline-loader.mjs'

guardHostIO()
mock.method(globalThis, 'fetch', async () => ({ ok: false }))
const { AdbEngine, apply, name } = await import('./lib/index.js')
mock.method(AdbEngine.prototype, 'init', async () => false)
const disposeEngine = mock.method(AdbEngine.prototype, 'dispose')

const routes = new Map()
const upgrades = new Map()
const tools = new Map()
const sections = new Map()
const effects = []

function register(registry, key, value) {
  assert.ok(key && !registry.has(key), `Missing or duplicate registration: ${key}`)
  registry.set(key, value)
  return () => registry.delete(key)
}

const ctx = {
  provide(key, value) { this[key] = value },
  effect(setup) {
    const dispose = setup()
    effects.push(dispose)
    return dispose
  },
  webServer: {
    register: (route) => register(routes, route.path, route),
    registerUpgrade: (upgrade) => register(upgrades, upgrade.path, upgrade),
  },
  tools: { register: (tool) => register(tools, tool.name, tool) },
  systemPrompt: { section: (s) => ctx.effect(() => register(sections, s.name, s)) },
}

try {
  assert.equal(name, 'logcat')
  apply(ctx, {})
  assert.equal(tools.size, 30)
  for (const tool of tools.values()) assert.equal(typeof tool.execute, 'function', tool.name)
  assert.ok(sections.has('plugin:dsh-logcat'))
  for (const path of ['status', 'app-running', 'app-identity', 'performance', 'file-get', 'file-upload', 'file-preview']) {
    const route = routes.get('/api/dsh-logcat/' + path)
    assert.equal(route?.kind, 'exact', path)
    assert.equal(typeof route.handler, 'function', path)
  }
  assert.equal(typeof upgrades.get('/api/dsh-logcat/stream')?.handler, 'function')

  const status = ctx.logcat.status()
  assert.equal(status.ready, false)
  assert.deepEqual(status.devices, [])
  assert.deepEqual(await tools.get('logcat_devices').execute({}), { devices: [] })
  assert.deepEqual(await tools.get('logcat_recent').execute({}), { entries: [] })
  console.log(`tools registered: ${tools.size}, HTTP: ${routes.size}, WS: ${upgrades.size}`)
} finally {
  for (const dispose of effects.reverse()) dispose()
}

assert.equal(disposeEngine.mock.callCount(), 1)
for (const registry of [tools, routes, upgrades, sections]) assert.equal(registry.size, 0)
assert.ok(!process.exitCode, 'Offline I/O guard triggered')
console.log('SELFCHECK OK — offline, no devices, registrations released')
