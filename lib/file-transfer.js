// Local-authorized Android file preview and bounded file transfers.
//
// The host (lib/index.js) supplies the adb helpers and path policy.
//   GET  /file-get?serial=&path=       stream a regular file to the browser
//   GET  /file-preview?serial=&path=   read-only text / small image preview, raw bytes out
//   POST /file-upload?serial=&dir=&name=  raw-byte upload to a fixed set of shared dirs
//
// No route ever uses root (su). Preview refuses directories and special files, and re-checks the
// real byte count after the read so a file that grows past the ceiling is not served. Upload
// never pushes to the user's final name: it pushes to a random sibling temp name, verifies the
// device-side size, then commits with a non-overwriting `mv -n` (toybox supports it) and removes
// only its own temp file. The target directory is resolved with `readlink -f` so a symlink
// cannot redirect the write outside the allow-list, offline devices are refused up front, and
// concurrent uploads to the same name are serialized in-process.
import { createWriteStream } from 'node:fs'
import { promises as fsp } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { pipeline } from 'node:stream/promises'

/** Hard response ceilings from the spec. */
export const FILE_TRANSFER_LIMITS = Object.freeze({
  text: 1024 * 1024, // 1 MiB
  image: 5 * 1024 * 1024, // 5 MiB
  upload: 64 * 1024 * 1024, // 64 MiB
})

/** Shared dirs the upload route may write to, and their subdirectories. */
const UPLOAD_ROOTS = Object.freeze([
  '/sdcard/Download',
  '/sdcard/Documents',
  '/storage/emulated/0/Download',
  '/storage/emulated/0/Documents',
  '/data/local/tmp',
])

// `readlink -f` of an allowed dir is still an allowed dir: `/sdcard` resolves to
// `/storage/emulated/0` on modern Android, and either spelling is accepted here.
const CANONICAL_UPLOAD_ROOTS = UPLOAD_ROOTS

const IMAGE_BY_EXT = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
})

function imageTypeForName(name) {
  const match = /\.([A-Za-z0-9]+)$/.exec(name)
  if (match === null) return ''
  return IMAGE_BY_EXT[match[1].toLowerCase()] ?? ''
}

/** Validate that the bytes really are the image type their extension claims. */
function matchesImageSignature(buf, type) {
  if (type === 'image/png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  }
  if (type === 'image/jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  }
  if (type === 'image/webp') {
    return buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP'
  }
  return false
}

/**
 * A single upload file name: no separators, no control chars, no single quote (it is embedded
 * in a single-quoted shell word). Unicode and spaces are preserved ("兼容中文空格").
 */
function safeRemoteName(name) {
  const raw = typeof name === 'string' ? name : ''
  if (raw === '' || raw === '.' || raw === '..') return null
  if (raw.length > 255) return null
  if (raw.includes('/') || raw.includes('\0') || raw.includes("'")) return null
  if (/[\x00-\x1f\x7f]/.test(raw)) return null
  if (raw.trim() === '') return null
  return raw
}

function isAllowedUploadDir(dir) {
  return UPLOAD_ROOTS.some((root) => dir === root || dir.startsWith(root + '/'))
}

/** The resolved (realpath) directory must still sit inside an allowed root. */
function isAllowedCanonicalDir(real) {
  if (typeof real !== 'string' || real === '' || real === '/') return false
  return CANONICAL_UPLOAD_ROOTS.some((root) => real === root || real.startsWith(root + '/'))
}

/** A random sibling temp name: same directory, so the final `mv -n` stays on one filesystem. */
function uploadTempName() {
  return `.dsh-upload-${randomBytes(12).toString('hex')}.tmp`
}

/**
 * Stream a raw request body into a host temp file, enforcing a byte ceiling.
 * Rejects with `err.code === 'TOO_LARGE'` past the limit, and always removes the temp file.
 */
function readBodyToTemp(req, limit) {
  const tmp = join(tmpdir(), `dsh-upload-${Date.now()}-${randomBytes(6).toString('hex')}`)
  return new Promise((resolve, reject) => {
    const out = createWriteStream(tmp)
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      try { req.pause?.() } catch { /* already paused */ }
      out.once('close', () => { fsp.unlink(tmp).catch(() => {}) })
      out.destroy()
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        const error = new Error('body too large')
        error.code = 'TOO_LARGE'
        fail(error)
        return
      }
      if (!out.write(chunk)) {
        try { req.pause?.() } catch { /* already paused */ }
      }
    })
    out.on('drain', () => { if (!settled) { try { req.resume?.() } catch { /* gone */ } } })
    req.on('end', () => { if (!settled) out.end() })
    req.on('aborted', () => fail(new Error('request aborted')))
    req.on('close', () => { if (!settled && req.readableEnded !== true) fail(new Error('request aborted')) })
    req.on('error', (error) => fail(error))
    out.on('error', (error) => fail(error))
    // Resolve on 'close' (not 'finish'): the fd is definitely released then, so the caller's
    // unlink works on Windows too.
    out.on('close', () => {
      if (settled) return
      settled = true
      resolve({ tmp, size })
    })
  })
}

export function fileTransferRoutes({ engine, API_BASE, isLoopbackRequest, writeJson, safeRemoteDir, runAdbFull, runAdbBinaryCapped, spawnAdb = spawn, limits = {} } = {}) {
  const TEXT_MAX = limits.text ?? FILE_TRANSFER_LIMITS.text
  const IMAGE_MAX = limits.image ?? FILE_TRANSFER_LIMITS.image
  const UPLOAD_MAX = limits.upload ?? FILE_TRANSFER_LIMITS.upload

  // Only a connected, authorized device may be used: an offline/unauthorized serial is refused
  // exactly like a missing one, so no adb command ever runs against it.
  const firstDevice = () => [...engine.devices.keys()].find((serial) => engine.devices.get(serial)?.state === 'device') ?? ''
  const resolveSerial = (url) => {
    const requested = url.searchParams.get('serial')
    const serial = requested ?? firstDevice()
    if (serial === '' || serial === null) return ''
    return engine.devices.get(serial)?.state === 'device' ? serial : ''
  }

  /** In-process mutex per target file so two uploads cannot both stage+commit the same name. */
  const uploadLocks = new Map()
  function withUploadLock(key, task) {
    const previous = uploadLocks.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(() => undefined, () => undefined)
    uploadLocks.set(key, tail)
    tail.then(() => { if (uploadLocks.get(key) === tail) uploadLocks.delete(key) })
    return run
  }

  /**
   * One shell probe answers: does the dir exist, where does it really point, does the final
   * name already exist, and (when staging) is our random temp name still free?
   * The verdict is a single token plus an optional `real=` line.
   */
  const probeUpload = async (serial, dir, remote, temp) => {
    const script = [
      `d='${dir}'`,
      `n='${remote}'`,
      'if [ ! -d "$d" ]; then echo nodir; exit 0; fi',
      'rp=$(readlink -f "$d" 2>/dev/null)',
      'if [ -z "$rp" ]; then rp=$(cd "$d" 2>/dev/null && pwd -P 2>/dev/null); fi',
      'if [ -z "$rp" ]; then echo noreal; exit 0; fi',
      'echo "real=$rp"',
      'if [ -e "$n" ] || [ -L "$n" ]; then echo exists; exit 0; fi',
      ...(temp === null ? [] : [
        `t='${temp}'`,
        'if [ -e "$t" ] || [ -L "$t" ]; then echo tmpexists; exit 0; fi',
      ]),
      'echo ok',
    ].join('\n')
    const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', script], 15000)
    if (!result.ok) {
      return { verdict: 'error', message: (result.stderr || result.stdout || 'probe failed').trim().slice(0, 200) }
    }
    const lines = String(result.stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
    const real = lines.find((line) => line.startsWith('real='))?.slice(5) ?? ''
    const flags = lines.filter((line) => !line.startsWith('real='))
    for (const verdict of ['nodir', 'noreal', 'exists', 'tmpexists']) {
      if (flags.includes(verdict)) return { verdict, real }
    }
    if (!flags.includes('ok')) return { verdict: 'error', message: `unexpected probe result: ${flags.join(',') || '(empty)'}` }
    if (!isAllowedCanonicalDir(real)) return { verdict: 'outside', real }
    return { verdict: 'ok', real }
  }

  /**
   * Commit the staged temp file with a non-overwriting move. `mv -n` never clobbers; when the
   * destination appeared meanwhile the temp file survives and we report a conflict. `-T` is
   * deliberately avoided (not every toybox has it), and the explicit `-d` check keeps a
   * directory from being treated as a destination.
   */
  const commitScript = (temp, remote) => [
    `t='${temp}'`,
    `n='${remote}'`,
    'if [ -d "$n" ]; then echo conflict; exit 0; fi',
    'if [ -e "$n" ] || [ -L "$n" ]; then echo exists; exit 0; fi',
    'mv -n "$t" "$n" 2>/dev/null',
    'mvrc=$?',
    'if [ "$mvrc" -ne 0 ]; then echo mvfailed; exit 0; fi',
    'if [ -e "$t" ] || [ -L "$t" ]; then echo conflict; exit 0; fi',
    'if [ ! -f "$n" ]; then echo conflict; exit 0; fi',
    'echo committed',
  ].join('\n')

  /** Remove only the temp names this request created (never the final user file). */
  const cleanupUploadTemp = async (serial, paths) => {
    const unique = [...new Set(paths.filter((path) => typeof path === 'string' && path !== ''))]
    if (unique.length === 0) return
    try {
      await runAdbFull(engine.adb, ['-s', serial, 'shell', `rm -f ${unique.map((path) => `'${path}'`).join(' ')}`], 15000)
    } catch { /* best effort */ }
  }

  const downloadHandler = async (req, res) => {
    if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
    if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
    if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const serial = resolveSerial(url)
    if (serial === '') { writeJson(res, 400, { error: 'device not attached or offline' }); return }
    const target = safeRemoteDir(url.searchParams.get('path') ?? '')
    if (target === null || target === '/') { writeJson(res, 400, { error: 'invalid path' }); return }
    const stat = await runAdbFull(engine.adb, ['-s', serial, 'shell', `[ -f '${target}' ] && [ -r '${target}' ] && stat -L -c %s '${target}' 2>/dev/null`], 10000)
    if (res.destroyed || req.aborted) return
    const text = String(stat.stdout ?? '').trim()
    if (!stat.ok || !/^\d+$/.test(text)) { writeJson(res, 400, { error: 'not a readable regular file' }); return }
    const size = Number(text)
    if (size > 256 * 1024 * 1024) { writeJson(res, 413, { error: 'download limit: 256 MiB' }); return }

    let child, timer
    const stop = () => {
      if (!child || res.writableFinished) return
      if (child.exitCode == null && !child.killed) child.kill()
      child.stdout.destroy()
    }
    try {
      // No PTY, no mixed stderr. Let pipeline propagate HTTP backpressure and client disconnects.
      child = spawnAdb(engine.adb, ['-s', serial, 'shell', '-T', `cat '${target}' 2>/dev/null`], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      const exit = new Promise((resolve) => {
        child.once('error', () => resolve(-1))
        child.once('close', resolve)
      })
      res.once('close', stop)
      timer = setTimeout(() => { stop(); res.destroy() }, 120000)
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(target))}`,
        'content-length': size,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      await pipeline(child.stdout, async function* (source) {
        let bytes = 0, last
        for await (const chunk of source) {
          bytes += chunk.length
          if (bytes > size) throw new Error('file grew during download')
          // Withhold the final chunk until adb succeeds, otherwise Content-Length could
          // make a failed or changing file look like a successful browser download.
          if (bytes === size) last = chunk
          else yield chunk
        }
        if (bytes !== size || await exit !== 0) throw new Error('incomplete download')
        if (last) yield last
      }, res)
    } catch {
      stop()
      if (!res.destroyed && !res.headersSent) writeJson(res, 500, { error: 'download failed' })
      else if (!res.destroyed) res.destroy()
    } finally {
      clearTimeout(timer)
      res.off('close', stop)
    }
  }

  const previewHandler = async (req, res) => {
    if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
    if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
    if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }

    const url = new URL(req.url ?? '/', 'http://localhost')
    const serial = resolveSerial(url)
    if (serial === '') { writeJson(res, 400, { error: 'device not attached or offline' }); return }

    const target = safeRemoteDir(url.searchParams.get('path') ?? '')
    if (target === null || target === '/') { writeJson(res, 400, { error: 'invalid path' }); return }

    const name = target.slice(target.lastIndexOf('/') + 1)
    const imageType = imageTypeForName(name)
    const cap = imageType === '' ? TEXT_MAX : IMAGE_MAX

    // `-f` is true only for a regular file, so directories, block/char devices, fifos and
    // sockets are all refused before anything is read.
    const probe = await runAdbFull(engine.adb, ['-s', serial, 'shell', `if [ -f '${target}' ]; then stat -c %s '${target}' 2>/dev/null || echo -1; else echo -1; fi`], 15000)
    const size = Number.parseInt((probe.stdout ?? '').trim(), 10)
    if (!Number.isFinite(size) || size < 0) { writeJson(res, 400, { error: 'not a regular file or unreadable' }); return }
    if (size > cap) { writeJson(res, 413, { error: `file is ${size} bytes; preview limit is ${cap}` }); return }

    let data
    try {
      data = await runAdbBinaryCapped(engine.adb, ['-s', serial, 'exec-out', `cat '${target}'`], 60000, cap + 65536)
    } catch (error) {
      writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) }); return
    }
    // The stat above can race a growing file; the bytes actually read are the real ceiling.
    if (data.length > cap) {
      writeJson(res, 413, { error: `file grew past the preview limit (${data.length} > ${cap})` })
      return
    }

    const headers = { 'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-length': data.length }
    if (imageType !== '') {
      if (!matchesImageSignature(data, imageType)) { writeJson(res, 415, { error: `file is not a valid ${imageType}` }); return }
      res.writeHead(200, { 'content-type': imageType, ...headers })
      res.end(data)
      return
    }
    if (data.includes(0)) { writeJson(res, 415, { error: 'not a text file' }); return }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', ...headers })
    res.end(data)
  }

  const uploadHandler = async (req, res) => {
    if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
    if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
    if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }

    const url = new URL(req.url ?? '/', 'http://localhost')
    const serial = resolveSerial(url)
    if (serial === '') { writeJson(res, 400, { error: 'device not attached or offline' }); return }

    const dir = safeRemoteDir(url.searchParams.get('dir') ?? '/sdcard/Download')
    if (dir === null) { writeJson(res, 400, { error: 'invalid directory' }); return }
    if (!isAllowedUploadDir(dir)) { writeJson(res, 403, { error: 'directory not allowed for upload' }); return }
    const name = safeRemoteName(url.searchParams.get('name') ?? '')
    if (name === null) { writeJson(res, 400, { error: 'invalid file name' }); return }
    const remote = dir + '/' + name

    const rejectProbe = (probe) => {
      if (probe.verdict === 'nodir') { writeJson(res, 400, { error: `directory not found: ${dir}` }); return true }
      if (probe.verdict === 'noreal') { writeJson(res, 400, { error: `cannot resolve target directory: ${dir}` }); return true }
      if (probe.verdict === 'outside') { writeJson(res, 403, { error: 'directory resolves outside the upload allow-list' }); return true }
      if (probe.verdict === 'exists') { writeJson(res, 409, { error: 'file already exists (overwrite refused)', name }); return true }
      if (probe.verdict !== 'ok') { writeJson(res, 500, { error: probe.message ?? `unexpected probe result: ${probe.verdict}` }); return true }
      return false
    }

    // Early refusal: a missing/unresolvable dir, a symlink escape or an existing file stops the
    // request before the (possibly large) body is streamed. Re-checked under the lock later.
    // Browser aborts are best-effort: skip unstarted pushes and never commit a staged
    // sibling after noticing a disconnect. A move already submitted cannot be recalled.
    const cancelled = () => req.aborted === true || res.destroyed === true || res.closed === true
    const initial = await probeUpload(serial, dir, remote, null)
    if (cancelled() || rejectProbe(initial)) return

    let staged = null
    let bytes = 0
    try {
      staged = await readBodyToTemp(req, UPLOAD_MAX)
      bytes = staged.size
    } catch (error) {
      if (error?.code === 'TOO_LARGE') { writeJson(res, 413, { error: 'body too large (max 64 MiB)' }); return }
      writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) }); return
    }

    try {
      if (bytes > UPLOAD_MAX) { writeJson(res, 413, { error: 'body too large (max 64 MiB)' }); return }
      await withUploadLock(`${serial}\0${remote}`, async () => {
        if (cancelled()) return
        // A fresh random name per attempt; retry only when the device says it is taken.
        let temp = null
        for (let attempt = 0; attempt < 3 && temp === null; attempt += 1) {
          const candidate = dir + '/' + uploadTempName()
          const probe = await probeUpload(serial, dir, remote, candidate)
          if (cancelled()) return
          if (probe.verdict === 'tmpexists') continue
          if (rejectProbe(probe)) return
          temp = candidate
        }
        if (temp === null) { writeJson(res, 500, { error: 'could not allocate a temporary upload name' }); return }

        let commitAttempted = false
        let committed = false
        try {
          const push = await runAdbFull(engine.adb, ['-s', serial, 'push', staged.tmp, temp], Math.min(180000, 60000 + Math.ceil(bytes / (1024 * 1024)) * 2000))
          if (cancelled()) return
          if (!push.ok) { writeJson(res, 500, { error: (push.stderr || push.stdout || `push failed (exit ${push.code})`).trim().slice(0, 400) }); return }

          // Size is confirmed on the staged sibling before anything is committed.
          const verify = await runAdbFull(engine.adb, ['-s', serial, 'shell', `stat -c %s '${temp}' 2>/dev/null || echo -1`], 15000)
          if (cancelled()) return
          const stagedSize = Number.parseInt((verify.stdout ?? '').trim(), 10)
          if (!Number.isFinite(stagedSize) || stagedSize < 0) { writeJson(res, 500, { error: 'could not verify the uploaded size on device' }); return }
          if (stagedSize !== bytes) { writeJson(res, 500, { error: `size mismatch: sent ${bytes} bytes, device staged ${stagedSize}` }); return }

          commitAttempted = true
          const commit = await runAdbFull(engine.adb, ['-s', serial, 'shell', commitScript(temp, remote)], 15000)
          if (!commit.ok) { writeJson(res, 500, { error: (commit.stderr || commit.stdout || 'commit failed').trim().slice(0, 200) }); return }
          const verdict = String(commit.stdout ?? '').trim().split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')[0] ?? ''
          if (verdict === 'committed') { committed = true; writeJson(res, 200, { ok: true, bytes }); return }
          if (verdict === 'exists') { writeJson(res, 409, { error: 'file already exists (overwrite refused)', name }); return }
          if (verdict === 'mvfailed') { writeJson(res, 500, { error: 'device rejected the atomic move (mv -n)' }); return }
          writeJson(res, 409, { error: 'target changed concurrently (overwrite refused)', name })
        } finally {
          // On success the temp name is already gone (renamed to the final file); otherwise
          // remove only the names this request generated. If a directory raced into the final
          // name, `mv` may have nested our temp inside it, so that path is cleaned too.
          if (!committed) {
            const paths = [temp]
            if (commitAttempted) paths.push(remote + '/' + basename(temp))
            await cleanupUploadTemp(serial, paths)
          }
        }
      })
    } catch (error) {
      if (res.headersSent !== true) writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
    } finally {
      try { await fsp.unlink(staged.tmp) } catch { /* already gone */ }
    }
  }

  return [
    { kind: 'exact', path: API_BASE + '/file-preview', handler: previewHandler },
    { kind: 'exact', path: API_BASE + '/file-upload', handler: uploadHandler },
    { kind: 'exact', path: API_BASE + '/file-get', handler: downloadHandler },
  ]
}
