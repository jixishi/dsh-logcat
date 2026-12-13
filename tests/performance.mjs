import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parsePerformance, performanceRoute } from '../lib/performance.js'

// Like log-marks, exercise the exact client helpers without a browser or ADB.
const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
const snippet = source.split('// BEGIN PERFORMANCE')[1].split('// END PERFORMANCE')[0]
const names = 'perfPoint, perfSummary, perfCsv, perfAppend, perfStop, PERF_LIMIT, PerformanceTab'
const client = await import('data:text/javascript;base64,' + Buffer.from(snippet + `\nexport { ${names} }`).toString('base64'))
const pkg = 'com.android.settings'
const sample = [
  'PID:11062', 'HZ:100', 'UP:726941.47 5668213.14',
  '11062 (ndroid )settings) S 1071 1071 0 0 -1 1077952832 110127 0 120 0 476 338 0 0 20 0 41 0 63977945 7139233792',
  'VmRSS: 120356 kB', 'Threads: 41', '** MEMINFO in pid 11062 [com.android.settings] **',
  'Java Heap: 7976 29640', 'Native Heap: 7112 11076', 'Graphics: 0 0',
  'TOTAL PSS: 37458 TOTAL RSS: 152380 TOTAL SWAP PSS: 10750',
  '** Graphics info for pid 11062 [com.android.settings] **',
  'Stats since: 714967513112468ns', 'Total frames rendered: 5', 'Janky frames: 1 (20.00%)',
  'Janky frames (legacy): 3 (60.00%)', '95th percentile: 125ms', '95th gpu percentile: 9ms',
  '1700000000.123  320  420 I wm_activity_launch_time: [0,123,com.android.settings/.Settings,326]',
  'NOW:1700000010.567812123', 'END:11062',
].join('\r\n')
const point = { ...parsePerformance(sample, pkg), at: 1700000000000 }

test('reads main-process CPU counters, app summary, cumulative frames and historical launch separately', () => {
  assert.deepEqual(parsePerformance(sample, pkg), {
    pid: 11062, start: 63977945, up: 726941.47, hz: 100, ticks: 814, ageSec: 87162, threads: 41,
    pssKb: 37458, rssKb: 152380, javaKb: 7976, nativeKb: 7112, graphicsKb: 0,
    total: 5, janky: 1, frameEpoch: '714967513112468', p95Ms: 125, launch: { at: 1700000000123, ms: 326 },
  })
})

test('unavailable data is never zero-filled; older summaries fall back to VmRSS and stat thread count', () => {
  const empty = parsePerformance('PID:42\npermission denied\nEND:42', pkg)
  for (const [key, value] of Object.entries(empty)) if (key !== 'pid') assert.equal(value, null, key)
  const old = parsePerformance(sample.replace(/TOTAL PSS:.*?\r/, 'TOTAL: 31839\r').replace('Threads: 41', '').replace('rendered: 5', 'rendered: 0'), pkg)
  assert.equal(old.rssKb, 120356)
  assert.equal(old.pssKb, 31839)
  assert.equal(old.threads, 41)
  assert.equal(old.p95Ms, null)
})

test('discards absent or changing processes and ignores another package’s summaries and launch', () => {
  for (const output of ['MISSING', 'AMBIGUOUS', 'PID:12', 'PID:12\nEND:14', 'PID:12\nEND:12 14']) assert.ok(parsePerformance(output, pkg).error)
  const wrong = parsePerformance(sample, 'com.example.other')
  assert.equal(wrong.pssKb, null)
  assert.equal(wrong.total, null)
  assert.equal(wrong.launch, null)
})

test('launch event must fall within the current process lifetime on the device clock', () => {
  assert.equal(parsePerformance(sample.replace('63977945', '72694000'), pkg).launch, null)
  assert.equal(parsePerformance(sample.replace('NOW:', 'unavailable:'), pkg).launch, null)
  assert.equal(parsePerformance(sample.replace('1700000010', '1699999999'), pkg).launch, null)
  const restarted = { ...point, pid: 11063, launch: null }
  const next = client.perfAppend({ live: [point], run: null }, restarted)
  assert.equal(next.live.length, 1)
  assert.equal(next.live[0].launch, null)
})

function route(runAdb) {
  const engine = { devices: new Map([['phone', { state: 'device' }]]), adb: 'mock' }
  const { handler, path } = performanceRoute({ engine, API_BASE: '/test', isLoopbackRequest: req => !req.remote,
    writeJson: (res, status, data) => Object.assign(res, { status, data }), runAdb })
  assert.equal(path, '/test/performance')
  return async (query, req) => {
    const res = {}
    await handler({ url: path + '?' + new URLSearchParams({ serial: 'phone', package: pkg, ...query }), method: 'GET', ...req }, res)
    return res
  }
}

test('route validates loopback, method, selected device and strict package before running ADB', async () => {
  const get = route(() => assert.fail('unexpected adb call'))
  assert.equal((await get({}, { remote: true })).status, 403)
  assert.equal((await get({}, { method: 'POST' })).status, 405)
  assert.equal((await get({ serial: 'other' })).status, 400)
  for (const name of ['', 'a b', 'x;y', 'a.b\n', 'a..b', '-f', 'a'.repeat(256)]) assert.equal((await get({ package: name })).status, 400)
})

test('concurrent polls coalesce, launch event query is opt-in, and timeout permits retry', async () => {
  const calls = []
  const get = route(async (adb, args, timeout) => {
    assert.equal(timeout, 8000)
    assert.deepEqual(args.slice(0, 3), ['-s', 'phone', 'shell'])
    calls.push(args[3])
    return calls.length === 1 ? null : sample
  })
  assert.deepEqual((await Promise.all([get(), get()])).map(r => r.status), [503, 503])
  assert.equal(calls.length, 1)
  assert.doesNotMatch(calls[0], /logcat|reset|am start|force-stop/)
  const result = await get({ launch: '1' })
  assert.equal(result.data.serial, 'phone')
  assert.equal(result.data.pid, 11062)
  assert.match(calls[1], /logcat -b events -d/)
})

test('CPU is per core, jank is interval-only, resets and missing baselines produce gaps', () => {
  const next = { ...point, ticks: point.ticks + 240, up: point.up + 2, total: 15, janky: 3 }
  assert.equal(client.perfPoint(next, point).cpu, 120)
  assert.equal(client.perfPoint(next, point).jankPct, 20)
  for (const prev of [undefined, { ...point, pid: 7 }, { ...point, start: 2 }, next]) {
    assert.equal(client.perfPoint(next, prev).cpu, null)
    assert.equal(client.perfPoint(next, prev).jankPct, null)
  }
  for (const changes of [{ total: 1 }, { frameEpoch: '123' }, { janky: null }]) assert.equal(client.perfPoint({ ...next, ...changes }, point).frames, null)
  assert.equal(client.perfPoint({ ...next, ticks: null }, point).cpu, null)
  assert.equal(client.perfPoint({ ...next, ticks: point.ticks }, point).cpu, 0)
})

test('recording ignores earlier live baseline, bounds history, keeps the latest pair and compares valid samples only', () => {
  const state = { live: [point], runs: [{ id: 1 }, { id: 2 }], run: { rows: [], pkg, serial: 'phone' } }
  const start = client.perfAppend(state, { ...point, total: 12, janky: 3 })
  assert.equal(start.run.rows[0].frames, null)
  const end = client.perfStop(client.perfAppend(start, { ...point, total: 22, janky: 4 }))
  assert.equal(end.runs.length, 2)
  assert.equal(end.runs[0].id, 2)
  const avg = client.perfSummary([...end.runs[1].rows, { frames: 90, jank: 1, cpu: 0, pssKb: null }])
  assert.equal(avg.jankPct, 2)
  assert.equal(avg.cpu, 0)
  assert.equal(avg.pssKb, 37458)
  assert.equal(client.perfSummary([]).cpu, null)
  const capped = client.perfAppend({ ...state, live: Array(90).fill(point), run: { rows: Array(client.PERF_LIMIT - 1).fill(point) } }, point)
  assert.equal(capped.run, null)
  assert.equal(capped.live.length, 90)
  assert.equal(capped.runs[1].rows.length, client.PERF_LIMIT)
})

test('CSV preserves labels and missing metrics, quotes markers and guards spreadsheet formulas', () => {
  const csv = client.perfCsv({ pkg, serial: 'phone', rows: [{ ...point, mark: '  ="x,y"' }] })
  assert.match(csv, /\ufefftimeISO,device,package/)
  assert.match(csv, /"11062","","37458"/)
  assert.match(csv, /"'  =""x,y"""$/)
  assert.doesNotMatch(csv, /null|NaN|undefined/)
})

test('inactive tab does not start a poll; cleanup aborts and ignores stale responses', async () => {
  const effects = [], requests = [], updates = []
  let release
  const env = { useState: value => [value, v => updates.push(v)], useMemo: fn => fn(), useEffect: fn => effects.push(fn),
    h: () => null, API_BASE: '/mock', fetch: (url, options) => new Promise(resolve => { requests.push(options); release = resolve }) }
  const render = (active) => {
    const props = { active, serial: 'phone', currentPackage: pkg }
    client.PerformanceTab(props)
    return effects.splice(0).map(fn => fn()).find(fn => typeof fn === 'function')
  }
  // Import once more with explicit lexical test doubles, never replace browser globals.
  const body = `export function mount({ ${Object.keys(env)} }) {\n${snippet}\nreturn { PerformanceTab }\n}`
  const { mount } = await import('data:text/javascript;base64,' + Buffer.from(body).toString('base64'))
  const client = mount(env)
  render(false)
  assert.equal(requests.length, 0)
  const cleanup = render(true)
  assert.equal(requests.length, 1)
  cleanup()
  assert.ok(requests[0].signal.aborted)
  const count = updates.length
  release({ ok: true, json: async () => ({ ...point, serial: 'phone', package: pkg }) })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(updates.length, count)
})
