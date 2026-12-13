import assert from 'node:assert/strict'
import { test } from 'node:test'
import { guardHostIO } from './offline-loader.mjs'

guardHostIO()
const { AdbEngine, apply } = await import('../lib/index.js')

function host(t) {
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false }))
  t.mock.method(AdbEngine.prototype, 'init', async () => false)
  const routes = new Map()
  const tools = new Map()
  const ctx = {
    effect: setup => setup(),
    webServer: {
      register: route => routes.set(route.path, route.handler),
      registerUpgrade() {},
    },
    tools: { register: tool => tools.set(tool.name, tool) },
  }
  apply(ctx, { announceToAgent: false })
  const { engine } = ctx.logcat
  engine.persistDisabled = true
  t.after(() => engine.dispose())
  async function request(path, chunks) {
    const url = '/api/dsh-logcat/' + path
    const req = {
      url, method: chunks ? 'POST' : 'GET',
      socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost' },
      async *[Symbol.asyncIterator]() { yield* chunks },
    }
    const result = {}
    await routes.get(url.split('?')[0])(req, {
      writeHead(status) { assert.equal(result.status, undefined); result.status = status },
      end(body) { result.body = JSON.parse(body) },
    })
    return result
  }
  return { engine, tools, request }
}

const line = (level, msg, pid = 10) => `12-12 12:00:00.001  ${pid}  101 ${level} Test: ${msg}`
const messages = rows => rows.map(row => row.msg)

test('recent stops after matching the limit, without reversing the buffer', () => {
  const engine = new AdbEngine()
  const older = { get raw() { assert.fail('read past the last match') } }
  const rows = [older, { raw: 'One' }, { raw: 'two' }, { raw: 'ONE more' }]
  engine.buffers.set('A', rows)
  assert.deepEqual(engine.recent('A', 2, '', ' ONE ').map(row => row.raw), ['One', 'ONE more'])
  assert.equal(rows[0], older)
  assert.deepEqual(engine.recent('A', 0), [])
})

test('recent tool applies minimum level and package PIDs before limiting; direct queries remain exact', async t => {
  const { engine, tools } = host(t)
  const tool = tools.get('logcat_recent')
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['filter', 'level', 'lines', 'package', 'serial'])
  for (const raw of [line('E', 'Match'), line('F', 'match child', 11), line('I', 'match info'),
    line('F', 'match other', 12), line('E', 'unrelated'), 'match continuation']) engine.pushLine('A', raw)
  assert.deepEqual(messages(engine.recent('A', 5, 'E')), ['Match', 'unrelated', 'match continuation'])
  assert.deepEqual(messages(engine.recent('A', 5, 'E', '', new Set([10]))), ['Match', 'unrelated'])
  const args = { serial: 'A', level: 'E', filter: 'MaTcH', lines: 2 }
  assert.deepEqual(messages((await tool.execute(args)).entries), ['match child', 'match other'])
  engine.setPackage('A', 'demo.app')
  engine.pidsOfPackage = async () => [10, 11]
  const { entries } = await tool.execute(args)
  assert.deepEqual(messages(entries), ['Match', 'match child'])
  assert.deepEqual(Object.keys(entries[0]).sort(), ['level', 'msg', 'pid', 'tag', 'tid', 'ts'])
})

test('history merges disk and live before severity filtering; HTTP keeps exact level and continuations', async t => {
  const { engine, tools, request } = host(t)
  const tool = tools.get('logcat_history')
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['filter', 'level', 'lines', 'serial'])
  const disk = [line('F', 'disk'), line('W', 'warning'), line('E', 'shared')]
  engine.readDiskTail = async () => disk
  for (const raw of [disk.at(-1), 'continuation', line('F', 'live')]) engine.pushLine('A', raw)
  const { entries } = await tool.execute({ serial: 'A', level: 'E' })
  assert.deepEqual(messages(entries), ['disk', 'shared', 'live'])
  assert.deepEqual(messages((await tool.execute({ serial: 'A' })).entries), ['disk', 'warning', 'shared', 'continuation', 'live'])
  const { body } = await request('history?serial=A&level=E')
  assert.deepEqual(messages(body.entries), ['shared', 'continuation'])
})

test('small JSON routes accept exactly 64 KiB and reject an extra byte across chunks before dispatch', async t => {
  const { engine, request } = host(t)
  engine.adb = 'offline'
  const prefix = Buffer.from('{"package":"demo.app","label":"测试"}')
  const payload = Buffer.concat([prefix, Buffer.alloc(64 * 1024 - prefix.length, 32)])
  const chunks = [payload.subarray(0, prefix.length - 3), payload.subarray(prefix.length - 3, 32768), payload.subarray(32768)]
  assert.deepEqual(await request('package', chunks), { status: 200, body: { serial: '', package: 'demo.app' } })
  engine.setPackage('', '')
  for (const route of ['package', 'keyevent', 'wifi-connect', 'wifi-disconnect', 'app-action', 'app-perm', 'mem-search', 'file-rm']) {
    assert.deepEqual(await request(route, [...chunks, Buffer.from(' ')]), { status: 413, body: { error: 'body too large' } }, route)
  }
  assert.equal(engine.packageFor('A'), '')
})
