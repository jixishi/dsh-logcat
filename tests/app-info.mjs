import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { createIdentityCache, parseAppProcesses, readAppIdentity } from '../lib/app-info.js'

test('processes: user 0, main PID preferred, subprocess-only apps retained, errors unknown', () => {
  const sample = ' UID PID NAME\r\n 0 1 init\r\n10001 12 test.app:service\n10001 13 test.app\n10001 14 test.app:push\n10004 15 test.app2:remote\n110003 16 other.user'
  assert.deepEqual([...parseAppProcesses(sample)], [['test.app', 13], ['test.app2', 15]])
  assert.equal(parseAppProcesses('ps: unknown option'), null)
  assert.equal(parseAppProcesses('UID PID NAME\n'), null)
})

test('cache coalesces, separates serial + version, expires misses early and bounds concurrency', async () => {
  let now = 0, loads = 0
  const cache = createIdentityCache(() => now)
  const app = { package: 'test.app', versionCode: 1 }
  const load = async () => { loads++; return { label: 'Test', icon: null } }
  const pending = [cache('A', app, load), cache('A', app, load), cache('B', app, load)]
  assert.equal(await cache('C', app, load), null)
  await Promise.all(pending)
  assert.equal(loads, 2)
  await cache('A', app, load)
  assert.equal(loads, 2)
  await cache('A', { ...app, versionCode: 2 }, load)
  assert.equal(loads, 3)
  now += 91000
  await cache('A', app, load)
  assert.equal(loads, 4)
})

// Small binary Android resource fixtures. No Android SDK, adb or disk I/O.
function chunk(kind, header, size) {
  const buf = Buffer.alloc(size)
  buf.writeUInt16LE(kind, 0)
  buf.writeUInt16LE(header, 2)
  buf.writeUInt32LE(size, 4)
  return buf
}
function container(kind, size, ...parts) {
  const buf = Buffer.concat([chunk(kind, size, size), ...parts])
  buf.writeUInt32LE(buf.length, 4)
  return buf
}
function pool(items) {
  const data = items.map(item => Buffer.concat([Buffer.from([item.length, Buffer.byteLength(item)]), Buffer.from(item), Buffer.of(0)]))
  const index = Buffer.alloc(items.length * 4)
  let offset = 0
  data.forEach((str, i) => { index.writeUInt32LE(offset, 4 * i); offset += str.length })
  const buf = container(1, 28, index, ...data)
  buf.writeUInt32LE(items.length, 8)
  buf.writeUInt32LE(0x100, 16)
  buf.writeUInt32LE(28 + index.length, 20)
  return buf
}
function manifest() {
  const ids = chunk(0x180, 8, 16), tag = chunk(0x102, 16, 76)
  ids.writeUInt32LE(0x01010001, 8)
  ids.writeUInt32LE(0x01010002, 12)
  tag.writeUInt32LE(2, 20)
  tag.writeUInt16LE(20, 24)
  tag.writeUInt16LE(20, 26)
  tag.writeUInt16LE(2, 28)
  for (const i of [0, 1]) {
    tag.writeUInt32LE(i, 40 + i * 20)
    tag.writeUInt8(1, 51 + i * 20)
    tag.writeUInt32LE(0x7f010000 + i * 65536, 52 + i * 20)
  }
  return container(3, 8, pool(['label', 'icon', 'application']), ids, tag)
}
function resource(type, string, language = '') {
  const buf = chunk(0x201, 48, 68)
  buf.writeUInt8(type, 8)
  buf.writeUInt32LE(1, 12)
  buf.writeUInt32LE(52, 16)
  buf.writeUInt32LE(28, 20)
  buf.write(language, 28)
  buf.writeUInt16LE(8, 52)
  buf.writeUInt8(3, 63)
  buf.writeUInt32LE(string, 64)
  return buf
}
function table(path) {
  const pkg = container(0x200, 288, resource(1, 0), resource(1, 1, 'zh'), resource(2, 2))
  pkg.writeUInt32LE(0x7f, 8)
  return gzipSync(container(2, 12, pool(['Example', '设备名称', path]), pkg))
}
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64')
const path = 'res/mipmap-xhdpi-v4/a.png'
const installed = Buffer.from('zh-Hans-CN\npackage:/data/app/~~abc==/test.app-abc==/base.apk\n')

test('identity only reads bounded manifest, table and manifest-referenced bitmap', async () => {
  const responses = [installed, manifest(), table(path), png]
  const reads = []
  const result = await readAppIdentity('test.app', async (cmd, cap) => {
    reads.push({ cmd, cap })
    return responses.shift()
  })
  assert.equal(result.label, '设备名称')
  assert.equal(result.icon, 'data:image/png;base64,' + png.toString('base64'))
  assert.equal(reads.length, 4)
  assert.ok(reads[1].cmd.includes("'AndroidManifest.xml'"))
  assert.ok(reads[2].cmd.includes("'resources.arsc'"))
  assert.ok(reads[3].cmd.includes("'" + path + "'"))
  assert.ok(reads.every(row => row.cap > 0 && row.cap <= 9 * 1024 * 1024))
})

test('unsupported icons, traversal and shell metacharacters never become file requests', async () => {
  for (const name of ['res/x/icon.xml', 'res/a/../fake.png', "res/a/'fake.png", 'external.png']) {
    const responses = [installed, manifest(), table(name)]
    let calls = 0
    const result = await readAppIdentity('test.app', async () => { calls++; return responses.shift() })
    assert.deepEqual(result, { label: '设备名称', icon: null })
    assert.equal(calls, 3)
  }
  let calls = 0
  const read = async () => { calls++; return Buffer.from("en\npackage:/a'b.apk\n") }
  await readAppIdentity('test.app; false', read)
  assert.equal(calls, 0)
  await readAppIdentity('test.app', read)
  assert.equal(calls, 1)
})

test('truncated resource chunks and disguised or oversized images fail closed', async () => {
  const huge = Buffer.from(png)
  huge.writeUInt32BE(50000, 16)
  for (const image of [huge, Buffer.from('<svg/>'), Buffer.alloc(200 * 1024)]) {
    const data = [installed, manifest(), table(path), image]
    assert.deepEqual(await readAppIdentity('test.app', async () => data.shift()), { label: '设备名称', icon: null })
  }
  const data = [installed, manifest().subarray(0, 100)]
  assert.deepEqual(await readAppIdentity('test.app', async () => data.shift()), { label: null, icon: null })
})
