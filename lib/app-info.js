// Only read the manifest's application label/icon. Never guess resource names,
// unpack the APK, run app code or return raw file paths to the client.
import { gunzip } from 'node:zlib'
import { promisify } from 'node:util'

const decompress = promisify(gunzip)
const MiB = 1024 * 1024
const ICON_LIMIT = 192 * 1024
const TABLE_LIMIT = 32 * MiB
const imagePath = /^res\/[a-zA-Z0-9_+.-]+(?:\/[a-zA-Z0-9_+.-]+)*\.(?:png|webp)$/i
const empty = Object.freeze({ label: null, icon: null })

// Android binary XML and resources.arsc share little-endian chunk headers
// and string pools. Slice at each boundary so a bad offset fails locally.
function* chunks(buf, offset) {
  for (let count = 0; offset < buf.length; count++) {
    const header = buf.readUInt16LE(offset + 2)
    const size = buf.readUInt32LE(offset + 4)
    if (count > 65535 || header < 8 || size < header || offset + size > buf.length) throw new Error('Invalid resource chunk')
    yield buf.subarray(offset, offset + size)
    offset += size
  }
}

function children(buf, type) {
  const root = chunks(buf, 0).next().value
  if (!root || root.readUInt16LE(0) !== type) throw new Error('Unexpected resource type')
  return chunks(root, root.readUInt16LE(2))
}

function poolString(pool, index) {
  if (!pool || index >= pool.readUInt32LE(8)) return ''
  let at = pool.readUInt32LE(20) + pool.readUInt32LE(pool.readUInt16LE(2) + index * 4)
  const utf8 = (pool.readUInt32LE(16) & 0x100) !== 0
  let length
  if (utf8) {
    at += (pool.readUInt8(at) & 128) ? 2 : 1 // UTF-16 length, then byte length
    length = pool.readUInt8(at++)
    if (length & 128) length = ((length & 127) << 8) + pool.readUInt8(at++)
  } else {
    length = pool.readUInt16LE(at) * 2
    at += 2
  }
  if (length > 1024 || at + length > pool.length) return ''
  return pool.toString(utf8 ? 'utf8' : 'utf16le', at, at + length)
}

function manifestFields(buf) {
  let pool, ids
  const result = {}
  for (const chunk of children(buf, 3)) {
    const kind = chunk.readUInt16LE(0)
    if (kind === 1) pool = chunk
    if (kind === 0x180) ids = chunk.subarray(chunk.readUInt16LE(2))
    if (kind !== 0x102 || !ids) continue
    const ext = chunk.readUInt16LE(2)
    if (poolString(pool, chunk.readUInt32LE(ext + 4)) !== 'application') continue
    const size = chunk.readUInt16LE(ext + 10), count = chunk.readUInt16LE(ext + 12)
    if (size < 20 || count > 1024) break
    let at = ext + chunk.readUInt16LE(ext + 8)
    for (let i = 0; i < count; ++i, at += size) {
      const index = chunk.readUInt32LE(at + 4)
      if (index * 4 >= ids.length) continue
      const attr = ids.readUInt32LE(index * 4)
      const type = chunk.readUInt8(at + 15), value = chunk.readUInt32LE(at + 16)
      if (attr === 0x01010001) result.label = type === 3 ? poolString(pool, value) : type === 1 ? value : null
      if (attr === 0x01010002 && type === 1) result.icon = value
    }
    break
  }
  return result
}

function entryValue(chunk, index) {
  const flags = chunk.readUInt8(9), count = chunk.readUInt32LE(12), offsets = chunk.readUInt16LE(2)
  let offset
  if (flags & 1) { // Sparse index/offset pairs
    let lo = 0, hi = count
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (chunk.readUInt16LE(offsets + mid * 4) < index) lo = mid + 1
      else hi = mid
    }
    if (lo >= count || chunk.readUInt16LE(offsets + lo * 4) !== index) return null
    offset = chunk.readUInt16LE(offsets + lo * 4 + 2) * 4
  } else if (index >= count) return null
  else if (flags & 2) {
    offset = chunk.readUInt16LE(offsets + index * 2) * 4
    if (offset === 0xffff * 4) return null
  } else {
    offset = chunk.readUInt32LE(offsets + index * 4)
    if (offset === 0xffffffff) return null
  }
  const at = chunk.readUInt32LE(16) + offset, entryFlags = chunk.readUInt16LE(at + 2)
  if (entryFlags & 1) return null // complex/bag
  if (entryFlags & 8) return [entryFlags >>> 8, chunk.readUInt32LE(at + 4)]
  const value = at + chunk.readUInt16LE(at)
  return [chunk.readUInt8(value + 3), chunk.readUInt32LE(value + 4)]
}

function readTable(buf, fields, locale) {
  let strings
  const entries = new Map()
  for (const pkg of children(buf, 2)) {
    if (pkg.readUInt16LE(0) === 1) strings = pkg
    if (pkg.readUInt16LE(0) !== 0x200) continue
    const id = pkg.readUInt32LE(8), header = pkg.readUInt16LE(2)
    const typeOffset = header >= 288 ? pkg.readUInt32LE(284) : 0
    for (const chunk of children(pkg, 0x200)) {
      if (chunk.readUInt16LE(0) !== 0x201) continue
      const key = id * 256 + typeOffset + chunk.readUInt8(8)
      if (!entries.has(key)) entries.set(key, [])
      entries.get(key).push(chunk)
    }
  }
  const language = locale.slice(0, 2).toLowerCase()
  const region = locale.split(/[-_]/).slice(1).find(part => part.length === 2)?.toUpperCase()
  function resolve(ref, icon) {
    if (typeof ref !== 'number') return ref
    const seen = new Set()
    for (let depth = 0; depth < 6 && !seen.has(ref); depth++) {
      seen.add(ref)
      let best = -Infinity, selected
      for (const chunk of entries.get(ref >>> 16) ?? []) {
        const lang = chunk.toString('latin1', 28, 30), country = chunk.toString('latin1', 30, 32)
        if (lang !== '\0\0' && lang !== language) continue
        if (country !== '\0\0' && country !== region) continue
        const entry = entryValue(chunk, ref & 65535)
        if (!entry || (entry[0] !== 1 && entry[0] !== 3)) continue
        const value = entry[0] === 1 ? entry[1] : poolString(strings, entry[1])
        if (!value || (icon && typeof value === 'string' && !imagePath.test(value))) continue
        const density = chunk.readUInt16LE(34)
        const score = (lang === language ? 4 : 0) + (country === region ? 2 : 0) +
          (icon ? 1 / (1 + Math.abs((density || 160) - 320)) : 0)
        if (score > best) { best = score; selected = value }
      }
      if (typeof selected !== 'number') return selected
      ref = selected
    }
    return null
  }
  return { label: resolve(fields.label, false), icon: resolve(fields.icon, true) }
}

function cleanLabel(value) {
  if (typeof value !== 'string' || value.length > 160 || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(value)) return null
  return value.trim() || null
}

function iconData(bytes) {
  if (bytes.length < 30 || bytes.length > ICON_LIMIT) return null
  const png = bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' && bytes.toString('ascii', 12, 16) === 'IHDR'
  const webp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
  let w, h
  if (png) { w = bytes.readUInt32BE(16); h = bytes.readUInt32BE(20) }
  else if (webp) {
    const type = bytes.toString('ascii', 12, 16)
    if (type === 'VP8X' && !(bytes[20] & 2)) { w = bytes.readUIntLE(24, 3) + 1; h = bytes.readUIntLE(27, 3) + 1 }
    if (type === 'VP8L') { w = (bytes.readUInt16LE(21) & 0x3fff) + 1; h = ((bytes.readUInt32LE(21) >>> 14) & 0x3fff) + 1 }
    if (type === 'VP8 ') { w = bytes.readUInt16LE(26) & 0x3fff; h = bytes.readUInt16LE(28) & 0x3fff }
  }
  if (!(w > 0 && h > 0 && w <= 1024 && h <= 1024)) return null
  return `data:image/${png ? 'png' : 'webp'};base64,${bytes.toString('base64')}`
}

// read() is a capped adb exec-out transport, never a local shell.
export async function readAppIdentity(pkg, read) {
  if (!/^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)*$/.test(pkg)) return empty
  let label = null
  try {
    const paths = await read(`getprop persist.sys.locale; pm path --user 0 '${pkg}'`, 65536)
    const [locale, first] = paths.toString().split(/\r?\n/)
    const path = /^package:(\/[a-zA-Z0-9_+=~.\/-]+\.apk)$/.exec(first)?.[1]
    if (!path || path.split('/').includes('..')) return empty
    const extract = (file, size) => `unzip -p '${path}' '${file}' 2>/dev/null | head -c ${size + 1}`
    const fields = manifestFields(await read(extract('AndroidManifest.xml', MiB), MiB))
    label = cleanLabel(fields.label)
    if (!fields.icon && typeof fields.label !== 'number') return { label, icon: null }
    const zipped = await read(extract('resources.arsc', TABLE_LIMIT) + ' | gzip -1', 9 * MiB)
    const values = readTable(await decompress(zipped, { maxOutputLength: TABLE_LIMIT }), fields, locale)
    label = cleanLabel(values.label) ?? label
    if (!values.icon || values.icon.split('/').includes('..')) return { label, icon: null }
    return { label, icon: iconData(await read(extract(values.icon, ICON_LIMIT), ICON_LIMIT)) }
  } catch { return { label, icon: null } } // Unsupported formats, split-only resources or device restrictions.
}

export function parseAppProcesses(stdout) {
  if (!/^\s*UID\s+PID\s+NAME\s*$/m.test(stdout)) return null
  const running = new Map()
  let readable = false
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line)
    if (!match || +match[1] >= 100000 || +match[2] < 1) continue // Android user 0 only
    readable = true
    const [pkg, suffix] = match[3].split(':')
    if (!/^[a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+$/.test(pkg)) continue
    if (!suffix || !running.has(pkg)) running.set(pkg, +match[2])
  }
  return readable ? running : null
}

// Cache only display data, not APK resources. Two global readers bound raw
// buffers; duplicate requests share a promise, and misses expire sooner.
export function createIdentityCache(now = Date.now) {
  const cache = new Map(), pending = new Map()
  return async (serial, app, load) => {
    const key = JSON.stringify([serial, app.package, app.versionCode])
    const prior = cache.get(key)
    if (prior?.until > now()) return prior.data
    if (pending.has(key)) return pending.get(key)
    if (pending.size >= 2) return null
    const work = Promise.resolve().then(load).then(data => {
      cache.delete(key)
      if (cache.size >= 96) cache.delete(cache.keys().next().value)
      cache.set(key, { data, until: now() + (data.icon ? 600000 : 90000) })
      return data
    }).finally(() => pending.delete(key))
    pending.set(key, work)
    return work
  }
}
