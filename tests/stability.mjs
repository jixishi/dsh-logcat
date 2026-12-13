import assert from 'node:assert/strict'
import { test } from 'node:test'
import { guardHostIO } from './offline-loader.mjs'

guardHostIO()
const { AdbEngine, packagePids, parseLauncherLabels } = await import('../lib/index.js')

test('launcher labels accept spaces and Chinese, ignore server output and incomplete lines', () => {
  const labels = parseLauncherLabels('[server] INFO: List of apps:\r\n * 系统 设置    com.android.settings\r\n - 文档     demo.reader\n - incomplete\n')
  assert.deepEqual([...labels], [['com.android.settings', '系统 设置'], ['demo.reader', '文档']])
})

test('package filters isolate devices and include only the app and its subprocesses', () => {
  const engine = new AdbEngine()
  engine.setPackage('A', 'demo.app')
  engine.setPackage('B', 'demo.other')
  assert.equal(engine.packageFor('A'), 'demo.app')
  assert.equal(engine.packageFor('B'), 'demo.other')
  const ids = packagePids('PID NAME\n 10 demo.app\n11 demo.app:service\n12 demo.app2\n13 demo.app.child', 'demo.app')
  assert.deepEqual(ids, [10, 11])
  engine.buffers.set('A', [10, 11, 12, 13].map(pid => ({ pid })))
  assert.deepEqual(engine.recent('A', 1, '', '', new Set(ids)), [{ pid: 11 }])
  engine.setPackage('', '')
  assert.equal(engine.packageFor('A'), '')
})

test('history keeps repeated lines with the same timestamp and merges live overlap only once', async () => {
  const engine = new AdbEngine()
  engine.persistDisabled = true
  const line = text => `12-12 12:00:00.001  100  101 I Test: ${text}`
  const disk = ['older', 'same', 'same', 'last'].map(line)
  engine.readDiskTail = async () => disk
  for (const raw of [...disk.slice(1), line('new')]) engine.pushLine('A', raw)
  for (let i = 0; i < 2; ++i) {
    const rows = await engine.history('A')
    assert.deepEqual(rows.map(e => e.raw), [...disk, line('new')])
  }
  assert.equal((await engine.history('A', 10, 'I', 'same')).length, 2)
})

test('disconnecting one viewer does not stop another viewer; last close releases all streams', () => {
  const engine = new AdbEngine()
  engine.devices.set('A', { state: 'device' })
  const stopped = []
  engine.setEvents = (_, on) => { if (!on) stopped.push('events') }
  engine.setScreen = (_, on) => { if (!on) stopped.push('screen') }
  engine.setVideo = (_, on) => { if (!on) stopped.push('video') }
  const viewers = [{}, {}]
  for (const ws of viewers) {
    engine.clients.add(ws)
    engine.subscriptions.set(ws, new Map())
    for (const type of ['events', 'screen', 'video']) engine.subscribe(ws, type, 'A', true)
  }
  engine.disconnect(viewers[0])
  assert.deepEqual(stopped, [])
  engine.disconnect(viewers[1])
  engine.disconnect(viewers[1])
  assert.deepEqual(stopped, ['events', 'screen', 'video'])
  assert.equal(engine.clients.size + engine.subscriptions.size, 0)
})

test('late rotation lookup cannot restart a cancelled stream', async () => {
  const engine = new AdbEngine()
  engine.devices.set('A', { state: 'device' })
  engine.adb = 'offline'
  let resolve
  engine.orientedSize = () => new Promise(done => { resolve = done })
  const start = engine.setVideo('A', true)
  await engine.setVideo('A', false)
  resolve('540x1200')
  await start
  assert.equal(engine.videoStreams.size, 0)
})
