import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { guardHostIO } from './offline-loader.mjs'
import { crashEnvironment, crashEvidence } from '../lib/crash.js'

// Only the crash directory uses a fake in-memory filesystem; the existing
// guard still rejects any attempt to execute adb or access a device.
guardHostIO()
const host = new URL('../lib/index.js', import.meta.url).href
const loader = new URL('./offline-loader.mjs', import.meta.url).href
const stub = [
  `export * from ${JSON.stringify(loader)}`,
  'export const files = new Map()',
  'export const existsSync = path => files.has(path)',
  'export const promises = {',
  '  mkdir(path) { files.set(path, null) },',
  '  writeFile(path, text) { files.set(path, text) },',
  '  readFile(path) { return files.get(path) },',
  '  stat(path) { return {size: files.get(path).length} },',
  '  readdir(path) { return [...files.keys()].filter(p => p !== path && files.get(p) === null).map(p => p.split(/[\\\\/]/).at(-1)) },',
  '}',
].join('\n')
const mockUrl = 'data:text/javascript,' + encodeURIComponent(stub)
registerHooks({ resolve(specifier, context, next) {
  return context.parentURL === host && specifier === 'node:fs' ? { url: mockUrl, shortCircuit: true } : next(specifier, context)
} })
const { files } = await import(mockUrl)
const { AdbEngine } = await import('../lib/index.js')
const ts = '06-01 00:00:00.000'
const error = msg => ({ ts, pid: 42, tid: 43, tag: 'AndroidRuntime', msg })
const fatal = [error('FATAL EXCEPTION: main'), error('Process: com.demo:worker, PID: 42'),
  error('java.lang.RuntimeException: outer'), error('at com.demo.App.run(App.java:32)'),
  error('Caused by: java.lang.OutOfMemoryError: allocate 300'), error('at com.demo.Images.load(Images.java:2)')]
const analyze = rows => crashEvidence(rows, 'FATAL', ts, 42)

test('group by process, cause and key frame, excluding volatile text, unrelated events and incomplete evidence', () => {
  const first = analyze(fatal)
  assert.equal(first.category, 'OOM')
  assert.equal(first.process, 'com.demo:worker')
  assert.match(first.issueKey, /^[a-f0-9]{64}$/)
  assert.equal(first.topFrame, 'com.demo.Images.load(Images.java:2)')
  const mixed = [...fatal.slice(0, 4), { ...error('Caused by: other.FailException'), tid: 90 },
    error('Caused by: java.lang.OutOfMemoryError: allocate 4000'), fatal.at(-1)]
  assert.deepEqual(analyze(mixed), first)
  assert.notEqual(analyze([...mixed.slice(0, -1), error('at com.demo.Other.load(Other.java:5)')]).issueKey, first.issueKey)
  assert.ok(!analyze(fatal.slice(0, -1)).issueKey)
  assert.ok(!analyze(fatal.slice(1)).issueKey)
})

test('ANR distinguishes target PID from reporting PID and requires reason', () => {
  const rows = ['ANR in com.demo', 'PID: 502', 'Reason: Input dispatching timed out'].map(error)
  const evidence = crashEvidence(rows, 'ANR', ts, 42)
  assert.equal(evidence.targetPid, 502)
  assert.ok(evidence.issueKey)
  assert.ok(!crashEvidence(rows.slice(0, 2), 'ANR', ts, 42).issueKey)
})

test('sample reports only observed package/OS/CPU/memory values and tolerates missing output', async () => {
  const sample = ['MODEL=Demo 1', 'ANDROID=14', 'SDK=34', 'MemTotal: 2000 kB', 'MemAvailable: 666 kB',
    '800%cpu 100%user 700%idle', '    Package [com.demo] (123)', '    versionCode=7 minSdk=30', '    versionName=2.0'].join('\n')
  const env = await crashEnvironment(async cmd => { assert.match(cmd, /dumpsys package 'com.demo'/); return sample }, 'com.demo:worker')
  assert.deepEqual(env, { model: 'Demo 1', package: 'com.demo', android: '14', sdk: '34', versionCode: '7', versionName: '2.0',
    totalKb: '2000', availableKb: '666', cpuPct: 13 })
  assert.equal((await crashEnvironment(() => sample, 'other.package')).versionCode, undefined)
  assert.deepEqual(await crashEnvironment(cmd => { assert.doesNotMatch(cmd, /dumpsys package/); return null }, 'invalid package'), {})
})

test('capture pins trigger and stack after ring turnover; legacy snapshots are read without mutation', async () => {
  const engine = new AdbEngine()
  engine.persistDisabled = true
  engine.BUFFER_CAP = 5
  const line = e => `${e.ts} ${e.pid} ${e.tid} E ${e.tag}: ${e.msg}`
  let capture
  engine.detectCrash = (serial, entry) => { capture = engine.captureCrash(serial, entry) }
  engine.pushLine('A', line(error('before trigger')))
  engine.pushLine('A', line(fatal[0]))
  for (let i = 0; i < 500; i++) engine.pushLine('A', line({ ...error('other'), pid: 50 }))
  for (const row of fatal.slice(1)) engine.pushLine('A', line(row))
  await capture
  const path = [...files.keys()].find(p => basename(p) === 'meta.json')
  const meta = JSON.parse(files.get(path))
  assert.equal(meta.evidence.issueKey, analyze(fatal).issueKey)
  assert.equal(meta.omitted, 420)
  const root = dirname(dirname(path))
  files.set(root, null)
  const old = join(root, '0101000000000-FATAL')
  files.set(old, null)
  files.set(join(old, 'crash.log'), fatal.map(line).join('\n'))
  files.set(join(old, 'meta.json'), JSON.stringify({ ts, pid: 42, serial: 'A' }))
  files.set(join(root, '999-ANR'), null)
  const before = new Map(files)
  const list = await engine.listCrashes('A')
  assert.deepEqual(files, before)
  assert.equal(list.length, 3)
  const legacy = list.find(c => c.id === basename(old))
  assert.equal(legacy.evidence.issueKey, meta.evidence.issueKey)
  assert.equal(legacy.noteKey, list[0].noteKey)
  assert.equal(legacy.environment, undefined)
  assert.equal(list.find(c => c.id === '999-ANR').evidence, undefined)
})
