import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { guardHostIO } from './offline-loader.mjs'

// Exercise the registered route and tool together, mocking only the adb boundary.
guardHostIO()
const host = new URL('../lib/index.js', import.meta.url).href
const loader = new URL('./offline-loader.mjs', import.meta.url).href
const stub = 'data:text/javascript,' + encodeURIComponent([
  `export { spawn } from ${JSON.stringify(loader)}`,
  'export const mockAdb = {}',
  'export function execFile(...args) { mockAdb.run(...args) }',
].join('\n'))
registerHooks({ resolve(specifier, context, next) {
  return context.parentURL === host && specifier === 'node:child_process'
    ? { url: stub, shortCircuit: true } : next(specifier, context)
} })
const { mockAdb } = await import(stub)
const { AdbEngine, apply } = await import('../lib/index.js')

function fixture(t, ...responses) {
  let now = 100000
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false }))
  t.mock.method(AdbEngine.prototype, 'init', async () => false)
  const calls = []
  mockAdb.run = (adb, args, options, done) => {
    calls.push(args)
    const result = responses.shift()
    if (result instanceof Error) done(result, '', result.message)
    else done(null, result, '')
  }
  let route, tiers, tool
  const ctx = {
    effect(setup) { return setup() },
    webServer: {
      register(r) {
        if (r.path === '/api/dsh-logcat/stats') route = r
        if (r.path === '/api/dsh-logcat/video-tiers') tiers = r
      },
      registerUpgrade() {},
    },
    tools: { register(def) { if (def.name === 'device_stats') tool = def } },
  }
  apply(ctx, { announceToAgent: false })
  const { engine } = ctx.logcat
  engine.adb = 'mock-adb'
  engine.devices.set('locked', { serial: 'locked', state: 'unauthorized' })
  for (const serial of ['A', 'B']) {
    engine.devices.set(serial, { serial, state: 'device' })
    engine.streams.set(serial, { stop() {} })
  }
  t.after(() => engine.dispose())
  const panel = async (serial = 'A', expected = 200, endpoint = route) => {
    const req = { url: `${endpoint.path}?serial=${serial}`, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost' } }
    let body
    await endpoint.handler(req, {
      writeHead(status) { assert.equal(status, expected) },
      end(text) { body = JSON.parse(text) },
    })
    return body
  }
  return { engine, panel, videoTiers: () => panel('A', 200, tiers), tool, calls, advance(ms) { now += ms } }
}

test('video tiers use the already oriented Android display dimensions for all rotations', async t => {
  const turns = [0, 1, 2, 3, 0]
  const { videoTiers, advance } = fixture(t, ...turns.map(r =>
    `mOverrideDisplayInfo=DisplayInfo{real ${r % 2 ? '2400 x 1080' : '1080 x 2400'}, rotation ${r}}`))
  for (const rotation of turns) {
    advance(2000)
    const body = await videoTiers()
    assert.equal(body.rotation, rotation)
    assert.deepEqual([body.width, body.height], rotation % 2 ? [2400, 1080] : [1080, 2400])
    assert.equal(body.tiers[0].size, `${body.width}x${body.height}`)
    assert.equal(body.tiers[2].size, rotation % 2 ? '1200x540' : '540x1200')
  }
})

const first = [
  'model: Phone X', 'brand: ', 'rel: 14', 'sdk: 34', 'abi: arm64-v8a', 'Physical size: 1080x2400',
  'MemTotal: 2000 kB', 'MemFree: 50 kB', 'MemAvailable: 800 kB',
  '  board temp status: 9', '  status: 2', '  level: 0',
  'cpu 100 0 0 900 0 0 0 0 0 0', 'cpu 110 0 5 940 40 3 1 1 9 0',
  'DSK 4096 100 40', 'IFACE wlan0', 'NET 123 456',
].join('\r\n')

test('first tool call and panel share two tick readings in one shell; keep local metrics and legacy tool fields', async t => {
  const { panel, tool, calls, engine, advance } = fixture(t, first)
  const [sample, body] = await Promise.all([tool.execute({}), panel()])
  assert.deepEqual(sample, { cpu: '20%', cpuPct: 20, memTotalKb: 2000, memFreeKb: 50, memAvailableKb: 800,
    memUsedKb: 1200, memPct: 60, batteryLevel: 0, batteryStatus: '2' })
  for (const key of Object.keys(sample)) assert.ok(key in tool.output.schema.properties)
  assert.match(tool.output.render({}, sample)[0].text, /memAvailableKb: 800/)
  assert.equal(body.cpuPct, 20)
  assert.equal(body.brand, undefined)
  assert.equal(body.androidVersion, '14')
  assert.equal(body.resolution, '1080x2400')
  assert.deepEqual([body.diskTotalBytes, body.diskFreeBytes, body.diskPct], [409600, 163840, 60])
  assert.deepEqual([body.netIface, body.netRxBytes, body.netTxBytes, body.sampledAt], ['wlan0', 123, 456, 100000])
  advance(1999)
  engine.devices.set('A', { serial: 'A', state: 'device' })
  assert.deepEqual(await panel(), body)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].slice(0, 3), ['-s', 'A', 'shell'])
  assert.match(calls[0][3], /MemAvailable/)
  assert.match(calls[0][3], /\/proc\/stat.*&& sleep 0\.2 && .*\/proc\/stat.*\|\| top/)
})

test('warm ticks exclude guest and iowait; no average across counter reset, zero delta or long gap', async t => {
  const { panel, calls, advance } = fixture(t, first, 'cpu 110 0 5 945 45 5 4 6 999 2',
    'cpu 0 0 5 1000 45 5 4 6', 'cpu 0 0 5 1000 45 5 4 6', 'cpu 0 0 5 1020 45 5 4 6',
    'cpu 500 0 5 1020 45 5 4 6', 'cpu 500 0 5 1050 45 5 4 6\ncpu 510 0 5 1080 45 5 4 6')
  await panel()
  for (const expected of [50, undefined, undefined, 0]) {
    advance(2000)
    assert.equal((await panel()).cpuPct, expected)
  }
  assert.doesNotMatch(calls[1][3], /sleep/)
  advance(15001)
  assert.equal((await panel()).cpuPct, undefined)
  assert.match(calls[5][3], /sleep/)
  advance(16000)
  assert.equal((await panel()).cpuPct, 25)
})

test('restricted procfs uses normalized top; distinguish missing, invalid and zero memory values', async t => {
  const { panel, tool, advance } = fixture(t,
    'MemTotal: 1000 kB\nMemFree: 250 kB\n800%cpu 175%user 625%idle',
    'MemTotal: 1000 kB\nMemFree: 250 kB\nMemAvailable: 0 kB\nS[%CPU] %MEM',
    'MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 5000 kB', 'MemTotal: 1000 kB')
  const sample = await tool.execute({ serial: 'A' })
  assert.equal(sample.cpuPct, 22)
  assert.equal(sample.cpu, '800%cpu 175%user 625%idle')
  assert.equal(sample.memPct, 75)
  advance(2000)
  const zero = await panel()
  assert.equal(zero.cpuPct, undefined)
  assert.equal(zero.memPct, 100)
  advance(2000)
  assert.equal((await panel()).memPct, 90)
  advance(2000)
  assert.equal((await panel()).memPct, undefined)
})

test('failures do not poison the cache; only sample authorized devices and isolate serials', async t => {
  const { panel, calls, tool } = fixture(t, new Error('transport closed'), '', first, '100%cpu 100%idle')
  assert.deepEqual(await tool.execute({ serial: 'locked' }), {})
  await panel('offline', 400)
  assert.equal(calls.length, 0)
  await assert.rejects(tool.execute({}), /transport closed/)
  await panel('A', 500)
  const [a, b] = await Promise.all([panel('A'), panel('B')])
  assert.equal(a.cpuPct, 20)
  assert.equal(b.cpuPct, 0)
  assert.deepEqual(calls.map(args => args[1]), ['A', 'A', 'A', 'B'])
})

test('reconnect invalidates both in-flight consumers and starts a new baseline', async t => {
  const { panel, tool, engine, calls } = fixture(t, first, 'cpu 111 0 5 990 40 3 1 1')
  const pending = panel('A', 500)
  const joined = tool.execute({ serial: 'A' })
  engine.streams.set('A', { stop() {} })
  assert.equal((await pending).error, '设备已断开')
  await assert.rejects(joined, /设备已断开/)
  assert.equal((await panel()).cpuPct, undefined)
  assert.equal(calls.length, 2)
  assert.match(calls[1][3], /sleep/)
})
