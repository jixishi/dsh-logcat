import assert from 'node:assert/strict'
import { test } from 'node:test'
import { guardHostIO } from './offline-loader.mjs'

guardHostIO()
const { AdbEngine, ScrcpyVideoFramer } = await import('../lib/index.js')

function setup(t, type) {
  const engine = new AdbEngine()
  engine.devices.set('A', { serial: 'A', state: 'device' })
  t.after(() => engine.dispose())
  const viewer = () => {
    const ws = {
      readyState: 1, bufferedAmount: 0, frames: [],
      send(raw) {
        if (typeof raw === 'string') return this.frames.push(JSON.parse(raw))
        const end = 4 + raw.readUInt32BE(0)
        this.frames.push({ ...JSON.parse(raw.subarray(4, end)), payload: raw.subarray(end).toString() })
      },
    }
    engine.clients.add(ws)
    engine.subscriptions.set(ws, new Map([[type, 'A']]))
    return ws
  }
  const fast = viewer(), slow = viewer()
  const send = (payload, key) => engine.broadcastBinary({ type: type === 'screen' ? 'simage' : 'svideo', serial: 'A', key }, Buffer.from(payload))
  return { engine, fast, slow, send, viewer }
}

test('scrcpy rotates in one connection, pairing only changed parameter sets with the next key frame', async t => {
  const { engine, fast, slow } = setup(t, 'video')
  const stream = { opts: { baseSize: '540x1200', size: '540x1200', bitRate: 2500000 }, stop: t.mock.fn() }
  engine.videoStreams.set('A', stream)
  const framer = new ScrcpyVideoFramer(
    (frame, key) => engine.broadcastBinary({ type: 'svideo', serial: 'A', key }, frame),
    init => { stream.initFrame = { type: 'svideo-init', serial: 'A', avcC: init.avcC.toString('hex'), size: stream.opts.size } },
  )
  const header = Buffer.alloc(77)
  header.write('h264', 65)
  header.writeUInt32BE(540, 69); header.writeUInt32BE(1200, 73)
  framer.push(header)
  const packet = (flags, data) => {
    const body = Buffer.from('00000001' + data, 'hex'), prefix = Buffer.alloc(12)
    prefix[0] = flags
    prefix.writeUInt32BE(body.length, 8)
    framer.push(prefix.subarray(0, 7))
    framer.push(Buffer.concat([prefix.subarray(7), body]))
  }
  const portrait = '6742001eaa', landscape = '6742001ebb'
  packet(128, portrait + '000000016811'); packet(64, '65aa')
  packet(128, portrait + '000000016811'); packet(64, '65bb')
  for (const rotated of [true, false]) {
    const size = rotated ? '1200x540' : '540x1200'
    engine.displays.set('A', { width: rotated ? 2400 : 1080, height: rotated ? 1080 : 2400, at: Date.now() })
    await engine.setVideo('A', true, { size, bitRate: 2500000 })
    await engine.followRotation()
    assert.equal(stream.opts.size, size)
    assert.equal(stream.stop.mock.callCount(), 0)
    packet(128, rotated ? landscape : portrait)
    packet(128, rotated ? '6822' : '6811')
    packet(64, '65cc')
  }
  for (const ws of [fast, slow]) {
    const frames = ws.frames.filter(f => f.type !== 'video-state')
    assert.deepEqual(frames.map(f => f.size ?? f.key), ['540x1200', true, true, '1200x540', true, '540x1200', true])
    assert.match(frames[3].avcC, /6742001ebb0100026822$/)
    assert.equal(frames[0].avcC, frames[5].avcC)
  }
})

test('static PNG retries only skipped viewers, keeps latest frame and resets on resubscribe', t => {
  const { engine, fast, slow, send } = setup(t, 'screen')
  engine.screenLoops.set('A', { lastPng: null })
  slow.bufferedAmount = 5 * 1024 * 1024
  send('old'); send('new'); send('new')
  assert.deepEqual(fast.frames.map(f => f.payload), ['old', 'new'])
  assert.equal(slow.frames.length, 0)
  slow.bufferedAmount = 0
  send('new'); send('new')
  assert.deepEqual(slow.frames.map(f => f.payload), ['new'])
  engine.subscribe(slow, 'screen', 'A', false)
  send('new')
  assert.equal(slow.frames.length, 1)
  engine.subscribe(slow, 'screen', 'A', true)
  send('new')
  assert.deepEqual(slow.frames.map(f => f.payload), ['new', 'new'])
  assert.equal(fast.frames.length, 2)
})

test('a failed PNG send is retried on an unchanged picture without resending to peers', t => {
  const { engine, fast, slow, send } = setup(t, 'screen')
  engine.screenLoops.set('A', { lastPng: null })
  const deliver = slow.send
  slow.send = () => { throw new Error('send failed') }
  send('still')
  slow.send = deliver
  send('still'); send('still')
  for (const ws of [fast, slow]) assert.deepEqual(ws.frames.map(f => f.payload), ['still'])
})

test('a late video viewer gets the cached current IDR only when it is still the latest frame', async t => {
  const { engine, fast, slow, send, viewer } = setup(t, 'video')
  const opts = { size: '540x1200', bitRate: 2500000 }
  const stream = { opts, initFrame: { type: 'svideo-init', serial: 'A' }, keyFrame: Buffer.from('still'), stop() {} }
  engine.videoStreams.set('A', stream)
  engine.orientedSize = async () => opts.size
  send('still', true)
  const late = viewer()
  await engine.setVideo('A', true, opts, late)
  assert.deepEqual(late.frames.map(f => f.payload ?? f.type), ['svideo-init', 'still'])
  assert.equal(fast.frames.length, 2)
  assert.equal(slow.frames.length, 2)
  stream.keyFrame = null
  const later = viewer()
  await engine.setVideo('A', true, opts, later)
  send('dependent', false)
  assert.equal(later.frames.length, 0)
  send('next', true)
  assert.deepEqual(later.frames.map(f => f.payload ?? f.type), ['svideo-init', 'next'])
})

test('video skips dependent frames for one viewer only and pairs recovery IDR with current init', t => {
  const { engine, fast, slow, send } = setup(t, 'video')
  const init = codec => ({ type: 'svideo-init', serial: 'A', codec })
  const stream = { initFrame: init('first'), stop() {} }
  engine.videoStreams.set('A', stream)
  send('first-key', true)
  slow.bufferedAmount = 5 * 1024 * 1024
  send('missed', false); send('missed-key', true)
  slow.bufferedAmount = 0
  send('dependent', false)
  assert.deepEqual(slow.frames.map(f => f.payload ?? f.type), ['svideo-init', 'first-key', 'svideo-gap'])
  assert.deepEqual(fast.frames.map(f => f.payload ?? f.type), ['svideo-init', 'first-key', 'missed', 'missed-key', 'dependent'])
  send('recovery', true); send('ok', false)
  assert.deepEqual(slow.frames.slice(-3).map(f => f.payload ?? f.codec), ['first', 'recovery', 'ok'])
  stream.initFrame = init('rotated')
  send('rotated-key', true); send('rotated-delta', false)
  for (const ws of [fast, slow]) assert.deepEqual(ws.frames.slice(-3).map(f => f.payload ?? f.codec), ['rotated', 'rotated-key', 'rotated-delta'])
  engine.disconnect(slow)
  assert.equal(stream.synced.has(slow), false)
  assert.equal(stream.synced.has(fast), true)
})
