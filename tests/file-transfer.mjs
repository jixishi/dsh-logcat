// Offline unit tests for lib/file-transfer.js — mocked adb + mocked req/res, no device.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { Readable, Writable, PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import { fileTransferRoutes, FILE_TRANSFER_LIMITS } from '../lib/file-transfer.js'

const API_BASE = '/api/dsh-logcat'

// Faithful copy of the host's safeRemoteDir contract (lib/index.js).
function safeRemoteDir(dir) {
  const raw = typeof dir === 'string' ? dir.trim() : ''
  if (raw === '' || raw.includes('\0')) return null
  if (!raw.startsWith('/')) return null
  if (raw.length > 512) return null
  if (/[\r\n;&|`$<>"'\\*?]/.test(raw)) return null
  const segments = raw.split('/').filter((s) => s !== '' && s !== '.')
  if (segments.some((s) => s === '..')) return null
  return '/' + segments.join('/')
}

function writeJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function makeRes() {
  return {
    status: 0,
    headers: null,
    body: Buffer.alloc(0),
    writeHead(status, headers) { this.status = status; this.headers = headers; return this },
    end(body) { this.body = body === undefined ? Buffer.alloc(0) : (Buffer.isBuffer(body) ? body : Buffer.from(String(body))) },
  }
}

function makeReq({ method = 'GET', url = '/', body = null, loopback = true } = {}) {
  const req = body === null ? Readable.from([]) : Readable.from([body])
  req.method = method
  req.url = url
  req.headers = { host: 'localhost' }
  req.socket = { remoteAddress: loopback ? '127.0.0.1' : '10.1.2.3' }
  return req
}

function build({
  runAdbFull,
  runAdbBinaryCapped,
  spawnAdb = () => { throw new Error('unexpected spawn') },
  limits = {},
  adb = '/mock/adb',
  devices = [['S1', { state: 'device' }], ['OFF', { state: 'offline' }]],
} = {}) {
  const engine = { adb, devices: new Map(devices) }
  const calls = []
  const routes = fileTransferRoutes({
    engine,
    API_BASE,
    isLoopbackRequest: (req) => req.socket?.remoteAddress === '127.0.0.1',
    writeJson,
    safeRemoteDir,
    spawnAdb,
    runAdbFull: async (...args) => { calls.push(args); return runAdbFull ? runAdbFull(...args) : { ok: true, code: 0, stdout: '', stderr: '' } },
    runAdbBinaryCapped: async (...args) => { calls.push(args); return runAdbBinaryCapped ? runAdbBinaryCapped(...args) : Buffer.alloc(0) },
    limits,
  })
  const find = (suffix) => routes.find((route) => route.path === API_BASE + suffix)
  return { engine, calls, routes, preview: find('/file-preview'), upload: find('/file-upload'), download: find('/file-get') }
}

/**
 * Stateful fake adb for the upload flow. The probe script starts with `d='…'`, the commit
 * script contains `mv -n`, and staging is verified with `stat -c %s`.
 */
function fakeAdb(options = {}) {
  const state = {
    dirReal: options.dirReal ?? '/storage/emulated/0/Download',
    dirExists: options.dirExists ?? true,
    readlinkFails: options.readlinkFails ?? false,
    targetExists: options.targetExists ?? false,
    tmpCollisions: options.tmpCollisions ?? 0,
    pushOk: options.pushOk ?? true,
    statSize: options.statSize,
    commitVerdict: options.commitVerdict ?? 'committed',
    commitOk: options.commitOk ?? true,
    calls: [],
    pushes: [],
    commits: [],
    cleanups: [],
  }
  const handler = async (adb, args) => {
    state.calls.push(args)
    if (args.includes('push')) {
      state.pushes.push({ local: args[3], remote: args[4] })
      // Read the staged bytes now: the handler removes its host temp file on the way out.
      state.pushedContent = existsSync(args[3]) ? readFileSync(args[3]) : null
      if (!state.pushOk) return { ok: false, code: 1, stdout: '', stderr: 'push failed: no space left' }
      return { ok: true, code: 0, stdout: '1 file pushed', stderr: '' }
    }
    const cmd = String(args[3] ?? '')
    if (cmd.startsWith("d='")) {
      const lines = []
      if (!state.dirExists) lines.push('nodir')
      else if (state.readlinkFails) lines.push('noreal')
      else {
        lines.push('real=' + state.dirReal)
        if (state.targetExists) lines.push('exists')
        else if (state.tmpCollisions > 0 && /\nt='/.test(cmd)) { state.tmpCollisions -= 1; lines.push('tmpexists') }
        else lines.push('ok')
      }
      return { ok: true, code: 0, stdout: lines.join('\n') + '\n', stderr: '' }
    }
    if (cmd.includes('mv -n')) {
      const temp = /t='([^']*)'/.exec(cmd)?.[1] ?? ''
      const remote = /n='([^']*)'/.exec(cmd)?.[1] ?? ''
      state.commits.push({ cmd, temp, remote, verdict: state.commitVerdict })
      if (!state.commitOk) return { ok: false, code: 1, stdout: '', stderr: 'shell died' }
      if (state.commitVerdict === 'committed') state.targetExists = true
      return { ok: true, code: 0, stdout: state.commitVerdict + '\n', stderr: '' }
    }
    if (cmd.includes('stat -c %s')) {
      const path = /stat -c %s '([^']*)'/.exec(cmd)?.[1] ?? ''
      const size = typeof state.statSize === 'function' ? state.statSize(path) : state.statSize
      return { ok: true, code: 0, stdout: String(size === undefined ? 0 : size), stderr: '' }
    }
    if (cmd.includes('rm -f')) {
      state.cleanups.push(cmd)
      return { ok: true, code: 0, stdout: '', stderr: '' }
    }
    return { ok: true, code: 0, stdout: '', stderr: '' }
  }
  return { state, handler }
}

const json = (res) => JSON.parse(res.body.toString('utf8'))

test('declared limits match the spec', () => {
  assert.deepEqual(FILE_TRANSFER_LIMITS, { text: 1024 * 1024, image: 5 * 1024 * 1024, upload: 64 * 1024 * 1024 })
})

test('exposes exactly the three transfer routes under API_BASE', () => {
  const h = build()
  assert.deepEqual(h.routes.map((r) => [r.kind, r.path]), [
    ['exact', API_BASE + '/file-preview'],
    ['exact', API_BASE + '/file-upload'],
    ['exact', API_BASE + '/file-get'],
  ])
})

test('download checks device, path, method, regular file and 256 MiB ceiling before spawn', async () => {
  let spawns = 0
  const url = `${API_BASE}/file-get?serial=S1&path=/sdcard/a.bin`
  for (const [options, size, status] of [
    [{ loopback: false }, '1', 403], [{ method: 'POST' }, '1', 405],
    [{ url: url.replace('S1', 'OFF') }, '1', 400], [{ url: url + '/../other' }, '1', 400],
    [{}, '-1', 400], [{}, '', 400], [{}, String(256 * 1024 * 1024 + 1), 413],
  ]) {
    const h = build({ runAdbFull: async () => ({ ok: true, stdout: size }), spawnAdb() { spawns++ } })
    const res = makeRes()
    await h.download.handler(makeReq({ url, ...options }), res)
    assert.equal(res.status, status)
  }
  assert.equal(spawns, 0)
})

function startStream(size) {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.kill = () => { child.killed = true; child.emit('close', -1) }
  const received = []
  const res = new Writable({ write(chunk, _, done) { received.push(chunk); done() } })
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers; res.headersSent = true }
  const h = build({ runAdbFull: async () => ({ ok: true, stdout: `${size}\n` }), spawnAdb(_, args) { child.args = args; return child } })
  const request = makeReq({ url: `${API_BASE}/file-get?serial=S1&path=/sdcard/a%20b.bin` })
  const complete = h.download.handler(request, res)
  return { child, received, res, complete, calls: h.calls }
}

test('download streams before exit, quotes paths, waits for adb before the last bytes', async () => {
  const { child, res, received, complete, calls } = startStream(4)
  child.stdout.write(Buffer.from([0, 13]))
  await new Promise(setImmediate)
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-length'], 4)
  assert.match(calls[0][1][3], /-f '\/sdcard\/a b.bin'/)
  assert.deepEqual(child.args, ['-s', 'S1', 'shell', '-T', "cat '/sdcard/a b.bin' 2>/dev/null"])
  assert.deepEqual(Buffer.concat(received), Buffer.from([0, 13]))
  child.stdout.end(Buffer.from([10, 255]))
  await new Promise(setImmediate)
  assert.equal(Buffer.concat(received).length, 2)
  child.emit('close', 0)
  await complete
  assert.equal(res.writableFinished, true)
  assert.deepEqual(Buffer.concat(received), Buffer.from([0, 13, 10, 255]))
})

test('download never reports success after truncated, oversized or failed adb output', async () => {
  for (const [data, code] of [['short', 0], ['toolong', 0], ['failed', 1]]) {
    const { child, res, complete, received } = startStream(6)
    await new Promise(setImmediate)
    child.stdout.end(data)
    child.emit('close', code)
    await complete
    assert.equal(res.destroyed, true)
    assert.equal(res.writableFinished, false)
    assert.ok(Buffer.concat(received).length < 6)
  }
})

test('download stops the adb reader on HTTP disconnect', async () => {
  const { child, res, complete } = startStream(100)
  await new Promise(setImmediate)
  res.destroy()
  await complete
  assert.equal(child.killed, true)
})

test('upload disconnects during push or verification clean up without committing', async () => {
  for (const phase of ['push', 'stat -c']) {
    const res = makeRes()
    const { handler, state } = fakeAdb({ statSize: 1 })
    const h = build({ runAdbFull: async (adb, args) => {
      const result = await handler(adb, args)
      if (args[2] === phase || args[3].startsWith(phase)) res.destroyed = true
      return result
    } })
    await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&name=cancel.bin`, body: Buffer.from('x') }), res)
    assert.equal(state.commits.length, 0)
    assert.equal(state.cleanups.length, 1)
    assert.equal(existsSync(state.pushes[0].local), false)
    assert.ok(state.cleanups[0].includes(state.pushes[0].remote))
    assert.ok(!state.cleanups[0].includes('cancel.bin'))
  }
})

test('preview returns raw text bytes with nosniff/no-store and quotes odd paths', async () => {
  const payload = Buffer.from('hello 世界\n', 'utf8')
  const seen = []
  const h = build({
    runAdbFull: async (adb, args) => { seen.push(args); return { ok: true, code: 0, stdout: String(payload.length), stderr: '' } },
    runAdbBinaryCapped: async (adb, args) => { seen.push(args); return payload },
  })
  const target = '/sdcard/Download/笔记 2026.txt'
  const res = makeRes()
  await h.preview.handler(makeReq({ url: `${API_BASE}/file-preview?serial=S1&path=${encodeURIComponent(target)}` }), res)
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'text/plain; charset=utf-8')
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.deepEqual(res.body, payload)
  const statCmd = seen.find((args) => String(args[3]).includes('stat -c %s'))
  assert.ok(statCmd[3].includes(`'${target}'`), 'path must be single-quoted intact')
  const catCmd = seen.find((args) => String(args[3]).startsWith('cat '))
  assert.ok(catCmd[3].includes(`'${target}'`), 'cat must receive the quoted path')
  for (const args of seen) assert.ok(!String(args[3]).includes('su '), 'preview must never use root')
})

test('preview enforces the text ceiling before reading', async () => {
  let binaryCalled = false
  const h = build({
    limits: { text: 4 },
    runAdbFull: async () => ({ ok: true, code: 0, stdout: '5', stderr: '' }),
    runAdbBinaryCapped: async () => { binaryCalled = true; return Buffer.alloc(0) },
  })
  const res = makeRes()
  await h.preview.handler(makeReq({ url: `${API_BASE}/file-preview?serial=S1&path=${encodeURIComponent('/sdcard/Download/a.txt')}` }), res)
  assert.equal(res.status, 413)
  assert.match(json(res).error, /preview limit/)
  assert.equal(binaryCalled, false)
})

test('preview re-checks the bytes actually read against the ceiling', async () => {
  // The stat said 4 bytes, but the file grew before `cat`: the read bytes win.
  const h = build({
    limits: { text: 4 },
    runAdbFull: async () => ({ ok: true, code: 0, stdout: '4', stderr: '' }),
    runAdbBinaryCapped: async () => Buffer.from('12345'),
  })
  const res = makeRes()
  await h.preview.handler(makeReq({ url: `${API_BASE}/file-preview?serial=S1&path=${encodeURIComponent('/sdcard/Download/growing.txt')}` }), res)
  assert.equal(res.status, 413)
  assert.match(json(res).error, /preview limit/)
  assert.equal(res.body.includes(Buffer.from('12345')), false)
})

test('preview serves a small PNG with the image content type', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
  const h = build({
    runAdbFull: async () => ({ ok: true, code: 0, stdout: String(png.length), stderr: '' }),
    runAdbBinaryCapped: async () => png,
  })
  const res = makeRes()
  await h.preview.handler(makeReq({ url: `${API_BASE}/file-preview?serial=S1&path=${encodeURIComponent('/data/local/tmp/shot.png')}` }), res)
  assert.equal(res.status, 200)
  assert.equal(res.headers['content-type'], 'image/png')
  assert.deepEqual(res.body, png)
})

test('preview rejects an image whose bytes are not that format', async () => {
  const h = build({
    runAdbFull: async () => ({ ok: true, code: 0, stdout: '4', stderr: '' }),
    runAdbBinaryCapped: async () => Buffer.from('nope'),
  })
  const res = makeRes()
  await h.preview.handler(makeReq({ url: `${API_BASE}/file-preview?serial=S1&path=${encodeURIComponent('/sdcard/Download/x.png')}` }), res)
  assert.equal(res.status, 415)
})

test('preview refuses binary content in text mode', async () => {
  const h = build({
    runAdbFull: async () => ({ ok: true, code: 0, stdout: '3', stderr: '' }),
    runAdbBinaryCapped: async () => Buffer.from([1, 0, 2]),
  })
  const res = makeRes()
  await h.preview.handler(makeReq({ url: `${API_BASE}/file-preview?serial=S1&path=${encodeURIComponent('/sdcard/Download/data.bin')}` }), res)
  assert.equal(res.status, 415)
})

test('preview refuses directories and special files', async () => {
  const h = build({ runAdbFull: async () => ({ ok: true, code: 0, stdout: '-1', stderr: '' }) })
  for (const path of ['/sdcard/Download', '/dev/null', '/dev/block/mmcblk0']) {
    const res = makeRes()
    await h.preview.handler(makeReq({ url: `${API_BASE}/file-preview?serial=S1&path=${encodeURIComponent(path)}` }), res)
    assert.equal(res.status, 400)
    assert.match(json(res).error, /not a regular file/)
  }
})

test('preview rejects invalid and traversal paths', async () => {
  const h = build()
  for (const path of ['/', 'relative/x', '/sdcard/../../etc/passwd']) {
    const res = makeRes()
    await h.preview.handler(makeReq({ url: `${API_BASE}/file-preview?serial=S1&path=${encodeURIComponent(path)}` }), res)
    assert.equal(res.status, 400)
  }
  assert.equal(h.calls.length, 0, 'invalid paths never reach adb')
})

test('both routes refuse an offline or unattached device', async () => {
  const h = build()
  let res = makeRes()
  await h.preview.handler(makeReq({ url: `${API_BASE}/file-preview?serial=OFF&path=%2Fdata%2Flocal%2Ftmp%2Fa.txt` }), res)
  assert.equal(res.status, 400)
  assert.match(json(res).error, /device not attached/)
  res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=OFF&name=a.txt`, body: Buffer.from('x') }), res)
  assert.equal(res.status, 400)
  assert.match(json(res).error, /device not attached/)

  // No serial at all and only an offline device attached: nothing may run.
  const offlineOnly = build({ devices: [['OFF', { state: 'offline' }]] })
  res = makeRes()
  await offlineOnly.preview.handler(makeReq({ url: `${API_BASE}/file-preview?path=%2Fdata%2Flocal%2Ftmp%2Fa.txt` }), res)
  assert.equal(res.status, 400)
  assert.equal(h.calls.length + offlineOnly.calls.length, 0, 'offline devices never reach adb')
})

test('both routes are loopback-only and method-checked', async () => {
  const h = build()
  let res = makeRes()
  await h.preview.handler(makeReq({ loopback: false, url: `${API_BASE}/file-preview?serial=S1&path=%2Fx` }), res)
  assert.equal(res.status, 403)
  res = makeRes()
  await h.preview.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-preview?serial=S1&path=%2Fx` }), res)
  assert.equal(res.status, 405)
  res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', loopback: false, url: `${API_BASE}/file-upload?serial=S1&name=a.txt` }), res)
  assert.equal(res.status, 403)
  res = makeRes()
  await h.upload.handler(makeReq({ method: 'GET', url: `${API_BASE}/file-upload?serial=S1&name=a.txt` }), res)
  assert.equal(res.status, 405)
})

test('routes report a missing adb or unattached device', async () => {
  let res = makeRes()
  await build({ adb: null }).preview.handler(makeReq({ url: `${API_BASE}/file-preview?serial=S1&path=%2Fx` }), res)
  assert.equal(res.status, 500)
  res = makeRes()
  await build().preview.handler(makeReq({ url: `${API_BASE}/file-preview?serial=NOPE&path=%2Fx` }), res)
  assert.equal(res.status, 400)
  assert.match(json(res).error, /device not attached/)
})

test('upload stages to a random sibling, verifies size, then commits with mv -n', async () => {
  const body = Buffer.from('uploaded 内容\n', 'utf8')
  const fake = fakeAdb({ statSize: body.length })
  const h = build({ runAdbFull: fake.handler })
  const res = makeRes()
  const url = `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/sdcard/Download')}&name=${encodeURIComponent('报告 2026.txt')}`
  await h.upload.handler(makeReq({ method: 'POST', url, body }), res)

  assert.equal(res.status, 200)
  assert.deepEqual(json(res), { ok: true, bytes: body.length })
  assert.equal(fake.state.pushes.length, 1)
  const pushed = fake.state.pushes[0]
  assert.match(pushed.remote, /^\/sdcard\/Download\/\.dsh-upload-[0-9a-f]{24}\.tmp$/)
  assert.notEqual(pushed.remote, '/sdcard/Download/报告 2026.txt', 'must not push to the user file directly')
  assert.deepEqual(fake.state.pushedContent, body)
  assert.equal(existsSync(pushed.local), false, 'host temp file must be removed')

  assert.equal(fake.state.commits.length, 1)
  const commit = fake.state.commits[0]
  assert.match(commit.cmd, /mv -n/, 'commit must be a non-overwriting move')
  assert.equal(commit.temp, pushed.remote)
  assert.equal(commit.remote, '/sdcard/Download/报告 2026.txt')
  for (const args of fake.state.calls) assert.ok(!String(args[3] ?? '').includes('su '), 'upload must never use root')
})

test('upload refuses directories outside the shared allow-list', async () => {
  const h = build()
  for (const dir of ['/sdcard/DCIM', '/data/data/com.example', '/sdcard/Downloads', '/storage/emulated/0/DCIM']) {
    const res = makeRes()
    await h.upload.handler(makeReq({
      method: 'POST',
      url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent(dir)}&name=a.txt`,
      body: Buffer.from('x'),
    }), res)
    assert.equal(res.status, 403, `${dir} must be refused`)
  }
  assert.equal(h.calls.length, 0)
})

test('upload allows every documented root and its subdirectories after realpath', async () => {
  const cases = [
    ['/sdcard/Download', '/storage/emulated/0/Download'],
    ['/sdcard/Documents', '/storage/emulated/0/Documents'],
    ['/storage/emulated/0/Download', '/storage/emulated/0/Download'],
    ['/storage/emulated/0/Documents', '/storage/emulated/0/Documents'],
    ['/data/local/tmp', '/data/local/tmp'],
    ['/data/local/tmp/sub dir/中文', '/data/local/tmp/sub dir/中文'],
  ]
  for (const [dir, real] of cases) {
    const fake = fakeAdb({ dirReal: real, statSize: 1 })
    const h = build({ runAdbFull: fake.handler })
    const res = makeRes()
    await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent(dir)}&name=a.txt`, body: Buffer.from('x') }), res)
    assert.equal(res.status, 200, `${dir} must be allowed`)
    assert.equal(fake.state.commits[0].remote, dir + '/a.txt')
  }
})

test('upload refuses a symlinked directory that resolves outside the allow-list', async () => {
  for (const [dir, real] of [
    ['/sdcard/Download/link', '/data/data/com.example/files'],
    ['/data/local/tmp/link', '/system/bin'],
  ]) {
    const fake = fakeAdb({ dirReal: real })
    const h = build({ runAdbFull: fake.handler })
    const res = makeRes()
    await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent(dir)}&name=a.txt`, body: Buffer.from('x') }), res)
    assert.equal(res.status, 403, `${dir} -> ${real} must be refused`)
    assert.match(json(res).error, /allow-list/)
    assert.equal(fake.state.pushes.length, 0, 'an escaped directory is never pushed to')
  }
})

test('upload refuses a directory it cannot resolve', async () => {
  const fake = fakeAdb({ readlinkFails: true })
  const h = build({ runAdbFull: fake.handler })
  const res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/data/local/tmp')}&name=a.txt`, body: Buffer.from('x') }), res)
  assert.equal(res.status, 400)
  assert.match(json(res).error, /cannot resolve target directory/)
  assert.equal(fake.state.pushes.length, 0)
})

test('upload validates directory existence and file names', async () => {
  const missing = fakeAdb({ dirExists: false })
  let res = makeRes()
  await build({ runAdbFull: missing.handler }).upload.handler(
    makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/sdcard/Documents')}&name=a.txt`, body: Buffer.from('x') }), res)
  assert.equal(res.status, 400)
  assert.match(json(res).error, /directory not found/)

  const h = build()
  for (const name of ['', '..', '../evil', 'a/b', "quote'.txt"]) {
    res = makeRes()
    await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&name=${encodeURIComponent(name)}`, body: Buffer.from('x') }), res)
    assert.equal(res.status, 400, `name ${JSON.stringify(name)} must be rejected`)
  }
  assert.equal(h.calls.length, 0)
})

test('upload refuses to overwrite an existing file and never pushes', async () => {
  const fake = fakeAdb({ targetExists: true })
  const h = build({ runAdbFull: fake.handler })
  const res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/data/local/tmp')}&name=keep.bin`, body: Buffer.from('new') }), res)
  assert.equal(res.status, 409)
  assert.match(json(res).error, /overwrite refused/)
  assert.equal(fake.state.pushes.length, 0)
  assert.equal(fake.state.commits.length, 0)
})

test('upload retries with a fresh temp name when the random name is taken', async () => {
  const body = Buffer.from('collision')
  const fake = fakeAdb({ statSize: body.length, tmpCollisions: 1 })
  const h = build({ runAdbFull: fake.handler })
  const res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/data/local/tmp')}&name=race.bin`, body }), res)
  assert.equal(res.status, 200)
  assert.equal(fake.state.pushes.length, 1)
  assert.match(fake.state.pushes[0].remote, /^\/data\/local\/tmp\/\.dsh-upload-[0-9a-f]{24}\.tmp$/)
})

test('upload rejects a staged size mismatch before committing and cleans the temp', async () => {
  const body = Buffer.from('mismatch')
  const fake = fakeAdb({ statSize: body.length + 1 })
  const h = build({ runAdbFull: fake.handler })
  const res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/data/local/tmp')}&name=bad.bin`, body }), res)
  assert.equal(res.status, 500)
  assert.match(json(res).error, /size mismatch/)
  assert.equal(fake.state.commits.length, 0, 'never commit an unverified size')
  const temp = fake.state.pushes[0].remote
  assert.ok(fake.state.cleanups.some((cmd) => cmd.includes(temp)), 'the staged temp must be removed')
})

test('upload refuses to commit when the staged size cannot be read back', async () => {
  const body = Buffer.from('unknown')
  const fake = fakeAdb({ statSize: -1 })
  const h = build({ runAdbFull: fake.handler })
  const res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/data/local/tmp')}&name=u.bin`, body }), res)
  assert.equal(res.status, 500)
  assert.match(json(res).error, /could not verify/)
  assert.equal(fake.state.commits.length, 0)
})

test('upload reports a concurrent commit conflict and removes only its own temp', async () => {
  const body = Buffer.from('loser')
  const fake = fakeAdb({ statSize: body.length, commitVerdict: 'conflict' })
  const h = build({ runAdbFull: fake.handler })
  const res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/data/local/tmp')}&name=keep.bin`, body }), res)
  assert.equal(res.status, 409)
  assert.match(json(res).error, /concurrently/)
  const temp = fake.state.pushes[0].remote
  const tempBase = temp.slice(temp.lastIndexOf('/') + 1)
  const cleanup = fake.state.cleanups.join('\n')
  assert.ok(cleanup.includes(temp), 'own temp is removed')
  assert.ok(cleanup.includes(`/data/local/tmp/keep.bin/${tempBase}`), 'a temp nested by a directory race is removed too')
  assert.equal(cleanup.includes("'/data/local/tmp/keep.bin'"), false, 'the final name is never removed')
})

test('upload cleans its temp when the push fails', async () => {
  const fake = fakeAdb({ pushOk: false })
  const h = build({ runAdbFull: fake.handler })
  const res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/data/local/tmp')}&name=fail.bin`, body: Buffer.from('x') }), res)
  assert.equal(res.status, 500)
  assert.match(json(res).error, /push failed/)
  assert.equal(fake.state.commits.length, 0)
  const temp = fake.state.pushes[0].remote
  assert.ok(fake.state.cleanups.some((cmd) => cmd.includes(temp)))
})

test('upload surfaces a failed commit as an error', async () => {
  const body = Buffer.from('x')
  const fake = fakeAdb({ statSize: body.length, commitOk: false })
  const h = build({ runAdbFull: fake.handler })
  const res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/data/local/tmp')}&name=e.bin`, body }), res)
  assert.equal(res.status, 500)
  assert.match(json(res).error, /shell died/)
  assert.ok(fake.state.cleanups.some((cmd) => cmd.includes(fake.state.pushes[0].remote)))
})

test('concurrent uploads of the same name commit exactly once', async () => {
  const body = Buffer.from('same-name race')
  const fake = fakeAdb({ statSize: body.length })
  const h = build({ runAdbFull: fake.handler })
  const url = `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/data/local/tmp')}&name=race.bin`
  const first = makeRes()
  const second = makeRes()
  await Promise.all([
    h.upload.handler(makeReq({ method: 'POST', url, body }), first),
    h.upload.handler(makeReq({ method: 'POST', url, body }), second),
  ])
  assert.deepEqual([first.status, second.status].sort(), [200, 409])
  assert.equal(fake.state.pushes.length, 1, 'only one request may stage the target')
  assert.equal(fake.state.commits.length, 1, 'only one request may commit the target')
})

test('upload enforces the body ceiling', async () => {
  const fake = fakeAdb()
  const h = build({ limits: { upload: 8 }, runAdbFull: fake.handler })
  const res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&dir=${encodeURIComponent('/data/local/tmp')}&name=big.bin`, body: Buffer.alloc(9) }), res)
  assert.equal(res.status, 413)
  assert.equal(fake.state.pushes.length, 0)
})

test('upload defaults to /sdcard/Download when dir is omitted', async () => {
  const fake = fakeAdb({ dirReal: '/storage/emulated/0/Download', statSize: 1 })
  const h = build({ runAdbFull: fake.handler })
  const res = makeRes()
  await h.upload.handler(makeReq({ method: 'POST', url: `${API_BASE}/file-upload?serial=S1&name=a.txt`, body: Buffer.from('x') }), res)
  assert.equal(res.status, 200)
  assert.equal(fake.state.commits[0].remote, '/sdcard/Download/a.txt')
})
