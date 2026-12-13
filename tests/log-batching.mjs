import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { WebSocketServer } from 'ws'
import { guardHostIO } from './offline-loader.mjs'

guardHostIO()
const { AdbEngine, apply } = await import('../lib/index.js')
const line = (text, day = '12-12') => `${day} 12:00:00.001  100  101 I Test: ${text}`

// Exercise the registered upgrade handler without opening a port or running adb.
function fixture(t) {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false }))
  t.mock.method(AdbEngine.prototype, 'init', async () => false)
  t.mock.method(WebSocketServer.prototype, 'handleUpgrade', (_req, ws, _head, accept) => accept(ws))
  let upgrade
  const ctx = {
    effect: setup => setup(), tools: { register() {} },
    webServer: { register() {}, registerUpgrade(route) { upgrade = route } },
  }
  apply(ctx, { announceToAgent: false })
  const { engine } = ctx.logcat
  engine.persistDisabled = true
  for (const serial of ['A', 'B']) engine.devices.set(serial, { serial, state: 'device' })
  t.after(() => engine.dispose())
  const connect = () => {
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, bufferedAmount: 0, frames: [], send(raw) { this.frames.push(JSON.parse(raw)) },
      request(type, serial) { this.emit('message', JSON.stringify({ type, serial, on: true })) },
      close() { this.emit('close') },
    })
    upgrade.handler({ url: upgrade.path, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost' } }, ws)
    assert.equal(ws.frames.shift().type, 'ready')
    ws.history = ws.frames.shift().entries
    return ws
  }
  return { engine, connect }
}

test('1000 lines: every viewer receives two ordered batch frames, except a stalled viewer', t => {
  const { engine, connect } = fixture(t)
  const first = connect(), second = connect(), slow = connect()
  slow.bufferedAmount = 2 ** 21
  for (let i = 0; i < 1000; i++) engine.pushLine('A', line(i))
  assert.equal(engine.recent('A', 1)[0].raw, line(999))
  engine.flushPending()
  assert.deepEqual(first.frames.map(f => [f.type, f.entries.length]), [['lines', 512], ['lines', 488]])
  assert.deepEqual(first.frames.flatMap(f => f.entries.map(e => e.raw)), Array.from({ length: 1000 }, (_, i) => line(i)))
  assert.deepEqual(first.frames, second.frames)
  assert.deepEqual(slow.frames, [])
})

test('stalled panels get one gap per device after recovery even without another batch', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { engine, connect } = fixture(t)
  const fast = connect(), slow = connect(), closed = connect()
  slow.request('events', 'A')
  slow.frames.length = 0
  slow.bufferedAmount = closed.bufferedAmount = 2 ** 21
  for (let i = 0; i < 1000; i++) engine.pushLine('A', line(i))
  engine.pushEventsLine('A', line('event'))
  engine.pushLine('B', line('other'))
  engine.flushPending()
  closed.close()
  t.mock.timers.tick(250)
  assert.equal(engine.logGaps.size, 1)
  assert.deepEqual(slow.frames, [])
  slow.bufferedAmount = 0
  t.mock.timers.tick(250)
  assert.deepEqual(slow.frames, [
    { type: 'log-gap', serial: 'A', lines: 1000, elines: 1 },
    { type: 'log-gap', serial: 'B', lines: 1, elines: 0 },
  ])
  assert.equal(engine.gapTimer, null)
  assert.equal(engine.logGaps.size, 0)
  assert.deepEqual(fast.frames.map(f => f.type), ['lines', 'lines', 'lines'])
  assert.deepEqual(closed.frames, [])
})

test('events unsubscribe and device replay retire only their own gap counters', t => {
  const { engine, connect } = fixture(t)
  const ws = connect()
  ws.request('events', 'A')
  ws.bufferedAmount = 2 ** 21
  engine.pushEventsLine('A', line('event'))
  engine.pushLine('A', line('log'))
  engine.flushPending()
  engine.subscribe(ws, 'events', 'A', false)
  assert.deepEqual(engine.logGaps.get(ws).get('A'), { type: 'log-gap', serial: 'A', lines: 1, elines: 0 })
  ws.request('replay', 'A')
  assert.equal(engine.logGaps.size, 0)
})

test('joining, replaying and subscribing to events respect the snapshot boundary and device', t => {
  const { engine, connect } = fixture(t)
  const first = connect()
  engine.pushLine('A', line('before'))
  const second = connect()
  assert.deepEqual(second.history.map(e => e.raw), [line('before')])
  engine.pushLine('A', line('during'))
  second.request('replay', 'A')
  engine.pushLine('A', line('after'))
  first.request('events', 'A')
  engine.pushEventsLine('A', line('old event'))
  second.request('events', 'A')
  const third = connect()
  third.request('events', 'B')
  engine.pushEventsLine('A', line('new event'))
  engine.pushEventsLine('B', line('other device'))
  engine.flushPending()
  // Each stream has its own snapshot boundary and can flush independently.
  const logs = second.frames.filter(f => f.type === 'history' || f.type === 'lines')
  const events = second.frames.filter(f => f.type === 'ehistory' || f.type === 'elines')
  assert.deepEqual(logs.map(f => f.type), ['lines', 'history', 'lines'])
  assert.deepEqual(events.map(f => f.type), ['ehistory', 'elines'])
  assert.deepEqual(logs.slice(1).flatMap(f => f.entries.map(e => e.raw)), ['before', 'during', 'after'].map(s => line(s)))
  assert.deepEqual(events.flatMap(f => f.entries.map(e => e.raw)), [line('old event'), line('new event')])
  assert.deepEqual(first.frames.filter(f => f.type === 'elines').flatMap(f => f.entries.map(e => e.raw)), [line('old event'), line('new event')])
  assert.deepEqual(third.frames.filter(f => f.type === 'elines').map(f => f.serial), ['B'])
})

test('UTF-8 size limit, timed flush and unplug flush do not leak queued entries', async t => {
  const { engine, connect } = fixture(t)
  const ws = connect()
  engine.pushLine('A', line('测'.repeat(44000)))
  assert.equal(ws.frames.length, 1)
  engine.pushLine('A', line('timeout'))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(ws.frames[1].entries[0].raw, line('timeout'))
  ws.request('events', 'A')
  engine.pushLine('A', line('last'))
  engine.pushEventsLine('A', line('last event'))
  engine.syncDevices(new Map())
  assert.equal(engine.pendingLines.size + engine.pendingEvents.size, 0)
  assert.deepEqual(ws.frames.slice(-2).map(f => f.type), ['lines', 'elines'])
  assert.equal(engine.subscriptions.get(ws).size, 0)
  assert.equal(engine.buffers.size + engine.eventsBuffers.size, 0)
})

test('disk batches skip existing full parts, roll at midnight and drain on dispose', t => {
  const { engine } = fixture(t)
  const writes = [], ends = []
  engine.persistDisabled = false
  engine.pruneLogs = async () => {}
  engine.persistPartBytes = Buffer.byteLength(line('甲') + '\n') * 2
  engine.openPersistStream = (serial, date, part) => ({
    date, part, bytes: date === '12-12' && part === 0 ? engine.persistPartBytes : 0,
    stream: { write(chunk) { writes.push([date, part, chunk]) }, end() { ends.push([date, part]) } },
  })
  for (const raw of [line('甲'), 'continuation', line('乙'), line('丙'), line('next', '12-13')]) engine.pushLine('A', raw)
  engine.dispose()
  assert.deepEqual(writes, [
    ['12-12', 1, line('甲') + '\n' + line('乙') + '\n'], ['12-12', 2, line('丙') + '\n'],
    ['12-13', 0, line('next', '12-13') + '\n'],
  ])
  assert.equal(ends.length, 4)
  assert.equal(engine.flushTimer, null)
})

test('slow disk pauses only the source pipe and resumes once on drain or close', t => {
  const { engine } = fixture(t)
  engine.persistDisabled = false
  for (const [serial, event] of [['A', 'drain'], ['B', 'close']]) {
    let paused = false, resumed = 0
    const stdout = { isPaused: () => paused, pause() { paused = true }, resume() { resumed++; paused = false } }
    const stream = Object.assign(new EventEmitter(), { writableLength: 9 * 1024 ** 2, write() {}, end() {} })
    engine.streams.set(serial, { child: { stdout }, stop() {} })
    engine.logStreams.set(serial, { stream, bytes: 0, date: '12-12', part: 0 })
    for (let i = 0; i < 2; i++) { engine.pushLine(serial, line(i)); engine.flushPending() }
    assert.equal(paused, true)
    stream.emit(event)
    stream.emit('close')
    assert.equal(resumed, 1)
  }
})

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
function section(start, end) {
  const from = client.indexOf(start), to = client.indexOf(end, from)
  assert.ok(from >= 0 && to > from, start)
  return client.slice(from, to)
}

function logPanel() {
  const state = {
    logVisible: true, bodyRef: { current: null }, pausedDrops: { current: 0 }, gaps: { lines: 0, elines: 0 },
    setLogGaps(fn) { state.gaps = fn(state.gaps) },
    tab: 'log', panelOpen: true, serialRef: { current: 'A' }, eventsOn: false, paused: false,
    batchRef: { current: { logs: [], events: [] } }, entriesRef: { current: [] }, eventsRef: { current: [] },
    flushTimer: { current: null }, flushRef: {}, pendingRef: { current: [] }, pausedRef: {}, autoScrollRef: {},
    historyRows: null, dropped: 0, setDroppedCount(v) { state.dropped = typeof v === 'function' ? v(state.dropped) : v },
    setPaused(v) { state.paused = v }, setEntries() {}, setPendingCount() {}, setEventsEntries() {},
    requestAnimationFrame() {}, setTimeout() { return 1 }, clearTimeout() {}, useEffect(fn) { state.sync = fn },
  }
  const { applyFrame, flushLines, togglePause } = runInNewContext([
    section('const appendEntries =', 'const syncDevices ='), section('const applyFrame =', 'applyFrameRef.current = applyFrame;'),
    section('const togglePause =', 'const clearLog ='), '({ applyFrame, flushLines, togglePause })',
  ].join('\n'), state)
  return { state, applyFrame, flushLines, togglePause }
}

test('panel accepts only batches, replaces queued history and caps paused events separately', () => {
  const { state, applyFrame, flushLines, togglePause } = logPanel()
  applyFrame({ serial: 'A', type: 'lines', entries: [1, 2] })
  applyFrame({ serial: 'A', type: 'history', entries: [1, 2] })
  applyFrame({ serial: 'A', type: 'line', entry: 99 })
  applyFrame({ serial: 'A', type: 'lines', entries: [3] })
  applyFrame({ serial: 'B', type: 'lines', entries: [4] })
  applyFrame({ serial: 'A', type: 'elines', entries: [5] })
  flushLines()
  assert.deepEqual(state.entriesRef.current, [1, 2, 3])
  assert.equal(state.eventsRef.current.length, 0)
  state.eventsOn = true
  togglePause()
  applyFrame({ serial: 'A', type: 'eline', entry: -1 })
  applyFrame({ serial: 'A', type: 'elines', entries: Array.from({ length: 803 }, (_, i) => i) })
  applyFrame({ serial: 'A', type: 'lines', entries: [4, 5] })
  flushLines()
  assert.equal(state.dropped, 3)
  assert.deepEqual(state.entriesRef.current, [1, 2, 3, 4, 5])
  togglePause()
  assert.deepEqual(state.eventsRef.current, Array.from({ length: 800 }, (_, i) => i + 3))
})

test('panel distinguishes connection gaps from local pause drops and ignores unrelated events', () => {
  const { state, applyFrame } = logPanel()
  const gap = { type: 'log-gap', lines: 23, elines: 12 }
  applyFrame({ ...gap, serial: 'B' })
  applyFrame({ ...gap, serial: 'A' })
  state.eventsOn = true
  applyFrame({ ...gap, serial: 'A' })
  assert.equal(state.gaps.lines, 46)
  assert.equal(state.gaps.elines, 12)
  assert.equal(state.dropped, 0)
})

test('background log batches stay bounded without UI refreshes and preserve pause overflow', () => {
  const { state, applyFrame, togglePause } = logPanel()
  let renders = 0, latest
  state.logVisible = false
  state.setEntries = rows => { renders++; latest = rows }
  const push = n => applyFrame({ serial: 'A', type: 'lines', entries: Array.from({ length: n }, (_, i) => i) })
  for (let i = 0; i < 20; i++) push(500)
  push(7)
  assert.equal(state.entriesRef.current.length, 5000)
  assert.equal(state.batchRef.current.logs.length, 7)
  assert.equal(state.flushTimer.current, null)
  assert.equal(renders, 0)
  state.logVisible = true
  state.sync()
  assert.equal(latest.length, 5000)
  assert.equal(latest.at(-1), 6)
  togglePause()
  state.logVisible = false
  push(5000); push(70)
  assert.equal(state.dropped, 0)
  state.logVisible = true
  state.sync()
  assert.equal(state.dropped, 4270)
  assert.equal(state.pendingRef.current.length, 800)
})

test('decoded dimensions update tier labels on rotation without changing the saved scale', () => {
  const sizes = [], canvas = { width: 540, height: 1200, getContext: () => ({ drawImage() {} }) }
  const state = {
    videoPainted: { current: false }, screenCanvasRef: { current: canvas }, videoFallbackTimerRef: {},
    videoRetryRef: {}, clearTimeout() {}, recordFrame() {}, setFrameSize(size) { sizes.push(size) },
    videoInfo: { size: '540x1200' }, panelSize: '1080x2400', frameSize: '',
  }
  const { drawVideoFrame, tierLabel, orientTier } = runInNewContext([
    section('const orientTier =', '/** One-click destinations'), section('const tierLabel =', 'const setPackageFilter ='),
    section('const drawVideoFrame =', '/** Configure a fresh VideoDecoder'), '({drawVideoFrame, tierLabel, orientTier})',
  ].join('\n'), state)
  const saved = '540x1200'
  assert.equal(orientTier('1200x540', saved), saved)
  for (const [w, h] of [[540, 1200], [1200, 540], [1200, 540], [540, 1200]]) {
    drawVideoFrame({ displayWidth: w, displayHeight: h, close() {} })
    state.frameSize = sizes.at(-1)
    assert.equal(tierLabel(saved), `${w}x${h}`)
    assert.equal(tierLabel('1080x2400'), `${w * 2}x${h * 2}`)
  }
  assert.deepEqual(sizes, ['540x1200', '1200x540', '540x1200'])
})

test('PNG uses current bitmap geometry across rotation; video keeps frame and device spaces', () => {
  const sent = []
  const canvas = { width: 1080, height: 2400, getBoundingClientRect: () => ({ left: 10, top: 20, width: 200, height: 100 }) }
  const state = {
    serial: 'A', serialRef: { current: 'A' }, displays: { A: { width: 1080, height: 2400 } }, API_BASE: '',
    screenCanvasRef: { current: canvas }, screenDragRef: {}, screenHasFrame: true, screenPath: { current: 'png' },
    showRipple() {}, async fetch(_, options) { sent.push(JSON.parse(options.body)) },
  }
  const { screenMouseDown: down, screenMouseUp: up, screenToDevice: map } = runInNewContext(
    section('const screenToDevice =', 'const bindScreen =') + '\n({screenMouseDown, screenMouseUp, screenToDevice})', state)
  const center = { button: 0, clientX: 110, clientY: 70 }
  down(center)
  Object.assign(canvas, { width: 2400, height: 1080 })
  up(center)
  assert.equal(sent.length, 0)
  down(center); up(center)
  assert.deepEqual(sent.pop(), { serial: 'A', command: 'input tap 1200 540' })
  const edge = map({ clientX: 210, clientY: 120 })
  assert.deepEqual([edge.x, edge.y, edge.dh], [2399, 1079, 1080])
  assert.equal(map({ clientX: 211, clientY: 120 }), null)
  Object.assign(canvas, { width: 540, height: 1200 })
  state.screenPath.current = 'video'
  down(center); up(center)
  assert.deepEqual(sent.pop(), { serial: 'A', command: 'input tap 540 1200', frame: { x: 270, y: 600, w: 540, h: 1200 } })
  Object.assign(canvas, { width: 1200, height: 540 })
  const target = { button: 0, clientX: 160, clientY: 45 }
  down(target); up(target)
  assert.deepEqual(sent.pop(), { serial: 'A', command: 'input tap 1800 270', frame: { x: 900, y: 135, w: 1200, h: 540 } })
})

test('page visibility delays screen sleep, cancels brief hides and cleans up', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const document = Object.assign(new EventTarget(), { hidden: false })
  const state = {
    document, setTimeout, clearTimeout, useState: initial => [initial, value => { state.values.push(value) }], values: [],
    useEffect(fn) { state.cleanup = fn() },
  }
  runInNewContext(section('const [pageHidden,', 'const logOpen ='), state)
  const hide = hidden => { document.hidden = hidden; document.dispatchEvent(new Event('visibilitychange')) }
  hide(true); t.mock.timers.tick(2999); hide(false); t.mock.timers.tick(3000)
  assert.deepEqual(state.values.splice(0), [false, false, true, false, false])
  hide(true); t.mock.timers.tick(3000); hide(false)
  assert.deepEqual(state.values.splice(0), [true, true, false, false])
  hide(true); state.cleanup(); t.mock.timers.tick(3000); hide(false)
  assert.deepEqual(state.values, [true])
})

test('card visibility follows compact CSS and fullscreen changes without leaking observers', () => {
  const document = new EventTarget()
  let displayed = true, visible, resized
  const state = {
    document, cardsNode: { getClientRects: () => displayed ? [{}] : [] }, setCardsVisible(v) { visible = v },
    ResizeObserver: class { constructor(fn) { resized = fn } observe() {} disconnect() { resized = null } },
    useEffect: fn => fn(),
  }
  const cleanup = runInNewContext(section('useEffect(() => {\n\t\t\t\tif (!cardsNode)', '// Live device stats'), state)
  assert.equal(visible, true)
  displayed = false; resized()
  assert.equal(visible, false)
  displayed = true; resized()
  assert.equal(visible, true)
  document.fullscreenElement = { contains: () => false }
  document.dispatchEvent(new Event('fullscreenchange'))
  assert.equal(visible, false)
  cleanup()
  document.fullscreenElement = null
  document.dispatchEvent(new Event('fullscreenchange'))
  assert.equal(visible, false)
  assert.equal(resized, null)
})

test('card sampling pauses when hidden, ignores late results and restarts with a fresh baseline', async () => {
  const requests = [], rates = [], stats = []
  const state = {
    API_BASE: '', panelOpen: true, serial: 'A', serialRef: { current: 'A' }, pageHidden: false, showCards: false, cardsVisible: true,
    setNetRate: v => rates.push(v), setStats: v => stats.push(v), setSpark() {}, useEffect: fn => fn(),
    fetch: () => new Promise(resolve => requests.push(resolve)), setTimeout(fn) { state.tick = fn }, clearTimeout() { state.tick = null },
  }
  const start = runInNewContext('() => ' + section('// Live device stats', 'const BATTERY_STATUS ='), state)
  const reply = async n => {
    requests.shift()({ json: () => ({ ready: true, sampledAt: n * 1000, netRxBytes: n * 1000, netTxBytes: 0 }) })
    await new Promise(resolve => setImmediate(resolve))
  }
  start()
  state.showCards = true; state.cardsVisible = false; start()
  state.cardsVisible = true; state.pageHidden = true; start()
  assert.equal(requests.length, 0)
  state.pageHidden = false
  const stop = start()
  await reply(1); state.tick(); await reply(3)
  assert.equal(rates.at(-1).kbps, 8)
  state.tick(); stop(); await reply(5)
  assert.equal(stats.length, 2)
  assert.equal(state.tick, null)
  const stopAgain = start()
  await reply(30)
  assert.equal(rates.at(-1), null)
  stopAgain()
})

test('screen sends exactly two taps for a double click and cleans up the throttled wheel handler', () => {
  const commands = []
  let now = 1000, prevented = 0
  const state = {
    serial: 'A', displays: {}, API_BASE: '', screenHasFrame: true, screenDragRef: {}, screenWrapRef: {},
    wheelRef: {}, lastWheelRef: { current: 0 }, Date: { now: () => now }, useMemo: f => f(), showRipple() {},
    screenPath: { current: 'video' }, screenToDevice: () => ({ x: 20, y: 300, dh: 2408, fx: 10, fy: 150, fw: 540, fh: 1204 }),
    async fetch(_, options) { commands.push(JSON.parse(options.body).command) },
  }
  const api = runInNewContext(section('const screenMouseDown =', 'const screenContextMenu =') + '\n({ screenMouseDown, screenMouseUp, bindScreen })', state)
  for (let i = 0; i < 2; i++) { api.screenMouseDown({ button: 0 }); api.screenMouseUp({ button: 0 }) }
  assert.deepEqual(commands, ['input tap 20 300', 'input tap 20 300'])
  const element = new EventTarget()
  api.bindScreen(element)
  const scroll = () => element.dispatchEvent(Object.assign(new Event('wheel'), { deltaY: 80, preventDefault() { prevented++ } }))
  scroll(); scroll(); now += 225; scroll()
  api.bindScreen(null)
  now += 225; scroll()
  assert.equal(prevented, 3)
  assert.deepEqual(commands.slice(2), ['input swipe 20 300 20 220 140', 'input swipe 20 300 20 220 140'])
})

test('manual screen stop survives reconnect, tab and mode changes until explicitly restarted', () => {
  const sent = [], timers = new Set()
  const timer = fn => { timers.add(fn); return fn }
  const state = {
    connected: true, tab: 'screen', panelOpen: true, deviceState: 'device', serial: 'A', hostVideoCapable: true,
    screenFailed: false, screenStopped: false, screenSleeping: false, screenMode: 'video', VideoDecoder: class {}, videoTier: '540x1200',
    WebSocket: { OPEN: 1 }, wsRef: { current: { readyState: 1, send: data => sent.push(JSON.parse(data)) } },
    prevSerialRef: { current: 'A' }, videoTierRef: {}, screenPath: {}, videoPainted: {}, decoderRef: { current: null },
    screenFpsTsRef: {}, fpsPublished: {}, lastWheelRef: {}, screenPendingRef: {}, screenDragRef: {},
    videoFallbackTimerRef: { current: null }, videoFallbackArmRef: {}, videoRetryRef: {}, bitRateFor: () => 2500000,
    setFrameSize(value) { state.hasFrame = !!value }, setScreenFps() {}, setRipples() {}, setVideoInfo() {},
    setInterval: timer, setTimeout: timer, clearInterval: id => timers.delete(id), clearTimeout: id => timers.delete(id),
    useEffect(fn, deps) {
      if (state.deps?.every((v, i) => v === deps[i])) return
      state.cleanup?.()
      state.deps = deps
      state.cleanup = fn()
    },
  }
  const render = runInNewContext(['() => {', section('const screenReady =', 'const live ='),
    section('const closeVideoDecoder =', '/** Paint one decoded'), section('// Live screen stream:', '// Count every frame'), '}'].join('\n'), state)
  for (const mode of ['video', 'png']) {
    state.screenMode = mode
    state.screenStopped = false
    render()
    assert.equal(state.screenPath.current, mode)
    assert.deepEqual(sent.splice(0).filter(m => m.on).map(m => m.type), [mode === 'video' ? 'video' : 'screen'])
    assert.equal(timers.size, mode === 'video' ? 2 : 0)
    state.screenSleeping = true
    render()
    assert.equal(state.screenPath.current, '')
    assert.equal(timers.size, 0)
    assert.deepEqual(sent.splice(0).map(m => m.on), [false, false])
    state.screenSleeping = false
    render()
    assert.equal(state.screenPath.current, mode)
    assert.equal(sent.splice(0).filter(m => m.on).length, 1)
    let closed = false
    if (mode === 'video') state.decoderRef.current = { close() { closed = true } }
    state.hasFrame = true
    state.screenStopped = true
    render()
    assert.deepEqual(sent.splice(0).map(m => [m.type, m.on]), [['video', false], ['screen', false]])
    assert.equal(closed, mode === 'video')
    assert.equal(state.hasFrame, false)
    assert.equal(state.screenPath.current, '')
    for (const change of [{ screenSleeping: true }, { screenSleeping: false }, { tab: 'log' }, { tab: 'screen' }, { connected: false }, { connected: true },
      { screenMode: mode === 'video' ? 'png' : 'video' }, { videoTier: '720x1600' }]) {
      Object.assign(state, change)
      render()
      assert.ok(sent.splice(0).every(m => !m.on))
      assert.equal(timers.size, 0)
    }
  }
  state.screenStopped = false
  render()
  assert.equal(state.screenPath.current, 'video')
  state.cleanup()
  assert.equal(timers.size, 0)
})

test('screen fullscreen includes the toolbar and keeps button activation keys local', async () => {
  const window = new EventTarget(), requests = []
  const document = {
    activeElement: { tagName: 'BUTTON' }, querySelector: () => null, fullscreenElement: null,
    exitFullscreen() { this.fullscreenElement = null },
  }
  const panel = { requestFullscreen() { document.fullscreenElement = this } }
  const event = { currentTarget: { closest: selector => selector === '.lc-screen' ? panel : null } }
  const state = {
    window, document, serial: 'A', screenOn: true, screenHasFrame: true, API_BASE: '',
    useEffect(fn) { state.cleanup = fn() }, async fetch(url) { requests.push(url) },
  }
  const fullscreen = runInNewContext([section('// Physical keyboard', '// Esc closes the panel'),
    section('const toggleScreenFullscreen =', '// ---- H.264 path'), 'toggleScreenFullscreen'].join('\n'), state)
  await fullscreen(event)
  assert.equal(document.fullscreenElement, panel)
  const key = value => window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: value }))
  for (const value of ['Enter', ' ', 'Tab', 'Escape']) assert.equal(key(value), true)
  assert.deepEqual(requests, [])
  await fullscreen(event)
  assert.equal(document.fullscreenElement, null)
  document.activeElement = { tagName: 'BODY' }
  assert.equal(key('Enter'), false)
  assert.deepEqual(requests, ['/keyevent'])
  state.cleanup()
  assert.equal(key('Enter'), true)
})

test('only a matching active video handles server gap notifications', () => {
  const { state, applyFrame } = logPanel()
  let notices = 0
  state.screenPath = { current: 'png' }
  state.awaitVideoKey = () => notices++
  applyFrame({ type: 'svideo-gap', serial: 'A' })
  state.screenPath.current = 'video'
  applyFrame({ type: 'svideo-gap', serial: 'B' })
  applyFrame({ type: 'svideo-gap', serial: 'A' })
  assert.equal(notices, 1)
})

test('video backlog arms fallback once and ignores dependent frames until the next keyframe', () => {
  const decoded = []
  let armed = 0
  const decoder = { state: 'configured', decodeQueueSize: 9, decode: chunk => decoded.push(chunk.type) }
  const state = {
    decoderRef: { current: decoder }, needVideoKey: { current: false }, videoPainted: { current: true },
    videoFallbackArmRef: { current: () => armed++ }, EncodedVideoChunk: class { constructor({ type }) { this.type = type } },
  }
  const decode = runInNewContext(section('const awaitVideoKey =', '// 应用 tab:') + '\ndecodeVideoFrame', state)
  decode({ key: false }); decode({ key: false })
  decoder.decodeQueueSize = 0
  decode({ key: false }); decode({ key: true }); decode({ key: false })
  assert.equal(armed, 1)
  assert.deepEqual(decoded, ['key', 'delta'])
})
