/**
 * dsh-logcat — host half.
 *
 * Mounts an adb-backed Android Logcat engine:
 *   - probes the adb binary (ANDROID_HOME / SDK defaults / PATH),
 *   - keeps `adb devices` under a 2s poll and AUTO-ATTACHES a `logcat -v
 *     threadtime` stream to every device in debug mode (no GUI needed),
 *   - keeps a per-device ring buffer (2000 lines) and broadcasts new lines
 *     over a WebSocket to every subscribed browser panel,
 *   - exposes /api/dsh-logcat/{status,exec} routes plus the stream upgrade,
 *   - registers the logcat_recent agent tool and a system-prompt section.
 *
 * The browser half (./client) renders the Logcat panel in the web GUI.
 * Everything rides official NPM SDK packages — no dsh source changes.
 */

import { spawn, execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { connect } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { SCRCPY_SERVER_BASE64, SCRCPY_SERVER_VERSION } from './scrcpy-server.js'
import { createIdentityCache, parseAppProcesses, readAppIdentity } from './app-info.js'
import { crashEnvironment, crashEvidence } from './crash.js'
import { buildPairingPayload, makePairingCredentials, qrToSvg } from './qr.js'
import { fileTransferRoutes } from './file-transfer.js'
import { performanceRoute } from './performance.js'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** This package's manifest (name + version), read from the installed location. */
const OWN_MANIFEST = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/**
 * Refresh the version from disk on demand.
 *
 * `OWN_MANIFEST` is evaluated once at import, so a process that outlives an in-place upgrade
 * keeps reporting the version it started with (the panel showed 0.9.2 while the files on
 * disk said 0.9.3). The panel asks for `/status` when it opens, so we re-read there. Guarded
 * by mtime: a 2s poll loop pays one stat, and the file is only parsed when it actually
 * changed. Any failure keeps the import-time value rather than blanking the field.
 */
const MANIFEST_PATH = new URL('../package.json', import.meta.url)
let manifestMtime = -1
function readVersion() {
  try {
    const mtime = statSync(MANIFEST_PATH).mtimeMs
    if (mtime !== manifestMtime) {
      const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'))
      if (typeof manifest.version === 'string' && manifest.version !== '') OWN_MANIFEST.version = manifest.version
      if (typeof manifest.name === 'string' && manifest.name !== '') OWN_MANIFEST.name = manifest.name
      manifestMtime = mtime
    }
  } catch { /* keep the import-time value */ }
  return OWN_MANIFEST.version
}

/** Latest published versions per dist-tag (cached 1h; null until first check). */
let latestVersion = null   // dist-tags.latest (stable)
let previewVersion = null  // dist-tags.preview (experimental)
let lastVersionCheck = 0

/** Simple semver compare: 1 when a > b, -1 when a < b, 0 equal. Prerelease < release. */
function semverCompare(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v ?? '')
    return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? null } : null
  }
  const pa = parse(a)
  const pb = parse(b)
  if (pa === null || pb === null) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1
  }
  if (pa.pre === pb.pre) return 0
  if (pa.pre === null) return 1 // release > prerelease
  if (pb.pre === null) return -1
  return pa.pre > pb.pre ? 1 : -1
}

/** Refresh the cached npm dist-tags of this package (offline-safe). */
async function ensureVersionCheck() {
  if ((latestVersion !== null || previewVersion !== null) && Date.now() - lastVersionCheck < 3600_000) return
  lastVersionCheck = Date.now()
  try {
    const res = await fetch(`https://registry.npmjs.org/-/package/${encodeURIComponent(OWN_MANIFEST.name)}/dist-tags`, {
      signal: AbortSignal.timeout(8000),
    })
    if (res.ok) {
      const tags = await res.json()
      latestVersion = tags.latest ?? null
      previewVersion = tags.preview ?? null
    }
  } catch { /* offline / registry unreachable — keep whatever we had */ }
}

/** Whether this install is a prerelease (preview line). */
function isPreviewLine() {
  return readVersion().includes('-')
}

/** The update hint for the current install, or null when up to date. */
function updateHint() {
  const version = readVersion()
  if (isPreviewLine()) {
    if (previewVersion !== null && semverCompare(previewVersion, version) > 0) {
      return { kind: 'preview', version: previewVersion, text: `新 preview 版本 ${previewVersion} 可更新（npm 标签 preview；正式版 ${latestVersion ?? '?'} 未受影响）` }
    }
    if (previewVersion === null && latestVersion !== null && semverCompare(latestVersion, version) > 0) {
      return { kind: 'stable', version: latestVersion, text: `正式版 ${latestVersion} 已发布，可切回稳定版` }
    }
    return null
  }
  if (latestVersion !== null && semverCompare(latestVersion, version) > 0) {
    return { kind: 'stable', version: latestVersion, text: `新版本 ${latestVersion} 可更新` }
  }
  return null
}

/** Stable cordis plugin name. */
export const name = 'logcat'

/** Services required before the logcat surfaces can mount. */
export const inject = ['webServer', 'tools', 'systemPrompt']

/** Services this plugin provides on ctx (ctx.logcat). */
export const provide = ['logcat']

/** Order of the announcement section within the tool-guidance band. */
const SECTION_ORDER = 152

/** Model-facing announcement: plugin presence, capabilities, and limits. */
export const LOGCAT_GUIDANCE =
  '本机已安装 dsh-logcat 插件（DSH Web GUI 的安卓实机调试/逆向工作台）：自动探测本机 adb 并对已连接的调试设备附加 logcat 流；日志自动落盘（~/.dsh/logcat/logs）支持历史回溯，崩溃/ANR 自动截图快照存档（~/.dsh/logcat/crashes，可用 crash_sessions 查阅）；侧边栏「Logcat」入口打开面板（设备切换、级别/多关键词过滤、按测试包名过滤、截图、崩溃高亮、历史回溯、events 事件视图、内存搜索工作台、屏幕实时投屏与远程操控（点击/滑动/输入）、WiFi 无线连接、APK 安装、一键安装 adb）。' +
  '以下 agent 工具均可用（串口为设备 serial，可用 logcat_devices 获取），构建安卓应用/实机调试/逆向分析时请主动调用：' +
  '设备与状态：logcat_devices（列出设备）、device_info（型号/版本/SDK/分辨率/内存/电量）、device_stats（CPU/内存/电量采样）、app_info（已安装应用的版本号/versionCode/APK 路径）；' +
  '屏幕与多模态：screen_capture（截图存档并嵌入对话图片，配合 input_* 做可视化调试循环，多模态模型可直接看图修 bug）；' +
  '部署与执行：adb_install（本地 APK 装真机）、adb_exec（任意 adb shell 命令）、adb_pull（拉文件）、app_launch（启动应用/指定 Activity）、app_stop（停止应用，破坏性先确认）、input_tap/input_swipe/input_text/input_keyevent（模拟点击/滑动/输入/按键）、ui_dump（界面层级 XML）、activity_current（当前前台 Activity）；' +
  '日志与崩溃：logcat_recent（按级别/关键词/包名读实时日志）、logcat_history（磁盘历史日志回溯）、logcat_crash（崩溃/ANR 捕获+上下文）、logcat_events（events 事件缓冲：应用启动/崩溃/生命周期事件）、crash_sessions（崩溃自动快照历史）、logcat_set_package（锁定当前测试包名）；' +
  '逆向与内存：proc_list（进程列表）、proc_maps（内存映射+so 模块基址）、proc_status（进程状态/内存摘要）、proc_smaps（内存占用明细 Top 区域）、mem_dump（指定地址读内存 hex）、mem_search（内存搜 hex 模式/字符串）、frida_server（frida-server 部署/启停）、frida_script（hook/trace/scan/bypass/dump 常用脚本模板）。' +
  '工作流建议：构建安卓应用 → 确认设备在线后 adb_install 部署、app_launch 启动、logcat_set_package 锁包、logcat_recent/logcat_crash 看崩溃（崩溃会自动截图存档，crash_sessions 可查阅）、ui_dump+input_* 做界面自动化；' +
  '逆向分析 → proc_list 找进程、proc_maps 拿模块基址、mem_dump 读内存、frida_server 起 frida。' +
  '限制：需设备开启 USB 调试并授权本机；读其他应用内存/maps 需要 root 或 debuggable 应用（run-as）；logcat 输出可能含敏感信息；' +
  'adb 命令消耗真实设备资源，破坏性操作（卸载/重启/清数据/杀进程/force-stop）先向用户确认再执行。' +
  '用户提到「Logcat / 安卓日志 / 实机调试 / adb 日志 / 逆向 / 读内存 / 抓包定位」时即指本插件，请据此主动协作。'

/** Dynamic model-facing announcement: base guidance plus live device/package/version facts. */
function logcatGuidance(engine) {
  return () => {
    const devices = engine.deviceList()
    const live = devices.filter((d) => d.state === 'device')
    const deviceLine = live.length > 0
      ? `当前已连接安卓设备：${live.map((d) => `${d.serial}${d.model !== '' ? `（${d.model}）` : ''}`).join('、')}（已授权，可实机调试：安装 APK / 启动应用 / logcat / 截图等）。`
      : '当前无已连接的安卓设备（插上设备并开启 USB 调试后会自动识别）。'
    const pkgLine = live.filter(d => engine.packageFor(d.serial)).map(d =>
      `设备 ${d.serial} 的测试应用：${engine.packageFor(d.serial)}（logcat_recent 默认按它过滤日志）。`).join('\n')
    const versionLine = (() => {
      const hint = updateHint()
      if (hint === null) return ''
      const tag = IS_PREVIEW ? 'preview' : 'stable'
      return `dsh-logcat 更新提醒（${tag} 通道）：${hint.text}（升级：dsh plugin --profile web update 或 add dsh-logcat@${hint.kind === 'preview' ? 'preview' : 'latest'}，然后重启 GUI）。`
    })()
    return `${LOGCAT_GUIDANCE}\n${deviceLine}${pkgLine !== '' ? `\n${pkgLine}` : ''}${versionLine !== '' ? `\n${versionLine}` : ''}`
  }
}

/** ---------------------------------------------------------------- adb */

/** Where the plugin can self-install adb platform-tools (~/.dsh/adb). */
function bundledAdbRoot(home = homedir()) {
  return join(home, '.dsh', 'adb')
}

/**
 * Candidate adb(.exe) locations, in probe order — cross-platform.
 *
 * The PATH fallback in init() only helps when adb is already on PATH, and a GUI launched from
 * a desktop icon (especially macOS) frequently hands the app a minimal PATH without
 * /opt/homebrew/bin or /usr/local/bin. So besides the Android Studio SDK defaults for each
 * platform we probe the usual package-manager locations directly.
 */
export function adbCandidates(platform = process.platform, home = homedir()) {
  const exe = platform === 'win32' ? 'adb.exe' : 'adb'
  const list = []

  // 1. Explicit SDK roots from the environment (all platforms).
  for (const root of [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, process.env.ANDROID_SDK]) {
    if (root) list.push(join(root, 'platform-tools', exe), join(root, 'platform-tools', 'adb'))
  }

  // 2. Android Studio's default SDK location, per platform.
  const sdkRoots = platform === 'win32'
    ? [join(home, 'AppData', 'Local', 'Android', 'Sdk')]
    : platform === 'darwin'
      ? [join(home, 'Library', 'Android', 'sdk'), join(home, 'Library', 'Android', 'Sdk')]
      : [join(home, 'Android', 'Sdk'), join(home, 'Android', 'sdk')]
  for (const root of sdkRoots) list.push(join(root, 'platform-tools', exe), join(root, 'platform-tools', 'adb'))

  // 3. Package-manager and distro installs (Linux/macOS only, kept platform-accurate).
  if (platform === 'darwin') {
    for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) list.push(join(dir, 'adb'))
    for (const dir of ['/opt/homebrew/share/android-commandlinetools/platform-tools', '/usr/local/share/android-sdk/platform-tools']) {
      list.push(join(dir, 'adb'))
    }
  } else if (platform !== 'win32') {
    for (const dir of ['/usr/bin', '/usr/local/bin', '/snap/bin']) list.push(join(dir, 'adb'))
    for (const dir of ['/usr/lib/android-sdk/platform-tools', '/usr/local/share/android-sdk/platform-tools']) {
      list.push(join(dir, 'adb'))
    }
  }

  // 4. Plugin-managed install (the one-click platform-tools download).
  list.push(join(bundledAdbRoot(home), 'platform-tools', exe))

  // De-duplicate, keeping first occurrence order.
  return [...new Set(list)]
}

/**
 * Every directory on PATH, so a PATH-provided adb can be probed with the same
 * existsSync + `adb version` validation as the fixed candidates (execFile alone would only
 * tell us it failed, not which binary we got).
 */
function pathDirs() {
  const raw = process.env.PATH ?? process.env.Path ?? ''
  return raw.split(process.platform === 'win32' ? ';' : ':').map((s) => s.trim()).filter(Boolean)
}

/** Official platform-tools zip mirrors for this host, in preference order. */
function platformToolsUrls() {
  const file = {
    win32: 'platform-tools-latest-windows.zip',
    darwin: 'platform-tools-latest-darwin.zip',
    linux: 'platform-tools-latest-linux.zip',
  }[process.platform] ?? 'platform-tools-latest-linux.zip'
  return [
    'https://mirrors.ustc.edu.cn/android/repository/' + file,
    'https://dl.google.com/android/repository/' + file,
  ]
}

/** Download and unpack platform-tools into ~/.dsh/adb. Resolves the adb path. */
export async function installPlatformTools() {
  const { mkdir, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dest = bundledAdbRoot()
  await mkdir(dest, { recursive: true })
  const zipPath = join(tmpdir(), `platform-tools-${Date.now()}.zip`)
  let downloaded = false
  let lastError = null
  for (const url of platformToolsUrls()) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(180000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      await writeFile(zipPath, Buffer.from(await response.arrayBuffer()))
      downloaded = true
      break
    } catch (error) {
      lastError = error
    }
  }
  if (!downloaded) throw new Error(`download failed from all mirrors: ${lastError?.message ?? 'unknown'}`)
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb'
  try {
    if (process.platform === 'win32') {
      // PowerShell ships with Windows; Expand-Archive unzips natively.
      await new Promise((resolve, reject) => {
        execFile('powershell', ['-NoProfile', '-Command', `Expand-Archive -Force -LiteralPath '${zipPath}' -DestinationPath '${dest}'`], { timeout: 180000, windowsHide: true }, (error) => {
          if (error) reject(new Error('unzip failed: ' + (error.message ?? String(error))))
          else resolve()
        })
      })
    } else {
      // `unzip` is present on macOS and most distros; fall back to Python's zipfile when it
      // is not (minimal containers), so the one-click setup still works on Linux.
      const unzipOnce = (cmd, args) => new Promise((resolve, reject) => {
        execFile(cmd, args, { timeout: 180000 }, (error) => {
          if (error) reject(new Error(`${cmd} failed: ` + (error.message ?? String(error))))
          else resolve()
        })
      })
      try {
        await unzipOnce('unzip', ['-o', zipPath, '-d', dest])
      } catch {
        await unzipOnce('python3', ['-m', 'zipfile', '-e', zipPath, dest])
      }
      // ZIPs do not always carry the exec bit through extraction; adb is useless without it.
      await fsp.chmod(join(dest, 'platform-tools', exe), 0o755).catch(() => {})
    }
  } finally {
    await rm(zipPath, { force: true })
  }
  return join(dest, 'platform-tools', exe)
}

/** Run one short adb command, returning stdout (or null on failure). */
function runAdb(adb, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    try {
      execFile(adb, args, { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
        if (error) resolve(null)
        else resolve(String(stdout))
      })
    } catch {
      // spawn itself threw (EPERM/EACCES/ENOENT at spawn time) — degrade, never crash.
      resolve(null)
    }
  })
}

/** Run one adb command and return { ok, code, stdout, stderr }. */
function runAdbFull(adb, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    try {
      execFile(adb, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === 'number' ? error.code : null
          const timedOut = error.killed === true || error.signal === 'SIGTERM'
          resolve({ ok: false, code, timedOut, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        } else {
          resolve({ ok: true, code: 0, timedOut: false, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        }
      })
    } catch {
      resolve({ ok: false, code: null, timedOut: false, stdout: '', stderr: '' })
    }
  })
}

/**
 * Run an adb command that reads a secret from stdin.
 *
 * `adb pair <host>:<port>` prompts for the pairing code and reads it from stdin; passing it
 * as an argv would expose it in the process list, which is why wadb and Android Studio both
 * feed it on stdin. `execFile` has no `input` option, so this drives the child directly.
 */
function runAdbWithInput(adb, args, input, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(adb, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch {
      resolve({ ok: false, code: null, timedOut: false, stdout: '', stderr: 'spawn failed' })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const done = (result) => { if (!settled) { settled = true; resolve(result) } }

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      done({ ok: false, code: null, timedOut: true, stdout, stderr })
    }, timeoutMs)

    child.stdout.on('data', (d) => { stdout += String(d) })
    child.stderr.on('data', (d) => { stderr += String(d) })
    child.on('error', (error) => {
      clearTimeout(timer)
      done({ ok: false, code: null, timedOut: false, stdout, stderr: stderr || String(error) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ ok: code === 0, code, timedOut: false, stdout, stderr })
    })
    // The prompt is printed before the read, so writing immediately is safe.
    try { child.stdin.end(input + '\n') } catch { /* child already exited */ }
  })
}

/** Run one adb command that emits binary (e.g. exec-out screencap), returning a Buffer. */
function runAdbBinary(adb, args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    try {
      execFile(adb, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer' }, (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      })
    } catch (error) {
      reject(error)
    }
  })
}

/** Like runAdbBinary but with a caller-chosen buffer ceiling (file downloads). */
function runAdbBinaryCapped(adb, args, timeoutMs, maxBuffer) {
  return new Promise((resolve, reject) => {
    try {
      execFile(adb, args, { timeout: timeoutMs, windowsHide: true, maxBuffer, encoding: 'buffer' }, (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      })
    } catch (error) {
      reject(error)
    }
  })
}

/** threadtime line: "08-18 14:23:45.678  1234  5678 I Tag    : message" */
const THREADTIME_RE = /^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEF])\s+([^:]*?)\s*:\s?(.*)$/

/** Parse one logcat line into an entry (null when not parseable). */
function parseLogcatLine(raw) {
  const match = THREADTIME_RE.exec(raw)
  if (match === null) return null
  return {
    ts: match[1],
    pid: Number.parseInt(match[2], 10),
    tid: Number.parseInt(match[3], 10),
    level: match[4],
    tag: match[5].trim(),
    msg: match[6],
    raw,
    cont: false,
  }
}

const LOG_LEVELS = ['V', 'D', 'I', 'W', 'E', 'F']

// Filter before counting matches, then restore chronological order for callers.
function logTail(entries, lines, level, filter, pids, minLevel) {
  const limit = Math.floor(lines)
  const needle = filter.trim().toLowerCase()
  const floor = minLevel ? LOG_LEVELS.indexOf(level) : -1
  const picked = []
  for (let i = entries.length - 1; i >= 0 && picked.length < limit; i--) {
    const entry = entries[i]
    if (pids !== null && !pids.has(entry.pid)) continue
    if (floor >= 0) {
      if (LOG_LEVELS.indexOf(entry.level) < floor) continue
    } else if (level !== '' && entry.level !== '' && entry.level !== level) continue
    if (needle !== '' && !entry.raw.toLowerCase().includes(needle)) continue
    picked.push(entry)
  }
  return picked.reverse()
}

/** Parse `adb devices -l` output into serial -> { state, model } map. */
function parseDevices(output) {
  const devices = new Map()
  const lines = String(output ?? '').split(/\r?\n/)
  for (const line of lines) {
    const parts = line.split(/\s+/)
    if (parts.length < 2 || parts[0] === 'List' || parts[0] === '*') continue
    const serial = parts[0]
    const state = parts[1]
    let model = ''
    for (const field of parts.slice(2)) {
      if (field.startsWith('model:')) model = field.slice('model:'.length)
    }
    devices.set(serial, { serial, state, model })
  }
  return devices
}

/** ------------------------------------------------------------ engine */

/** One attached logcat stream (per device). */
class DeviceStream {
  constructor(adb, serial, onLine, onExit, extraArgs = []) {
    this.adb = adb
    this.serial = serial
    this.onLine = onLine
    this.onExit = onExit
    this.extraArgs = extraArgs
    this.child = null
    this.restartTimer = null
    this.stopped = false
    this.starts = 0
  }

  start() {
    if (this.stopped || this.child !== null) return
    this.starts += 1
    let child
    try {
      child = spawn(this.adb, ['-s', this.serial, 'logcat', '-v', 'threadtime', ...this.extraArgs], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch {
      // spawn threw synchronously (e.g. adb binary vanished / blocked) — back off and retry.
      if (!this.stopped) this.restartTimer = setTimeout(() => this.start(), 5000)
      return
    }
    this.child = child
    child.stderr.on('data', () => { /* adb warnings ignored */ })
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (!this.stopped) this.onLine(String(line))
    })
    child.on('exit', (code) => {
      this.child = null
      if (this.stopped) return
      // Auto-restart with backoff (adb occasionally drops the stream).
      this.restartTimer = setTimeout(() => this.start(), 2500)
      this.onExit(code)
    })
    child.on('error', () => {
      this.child = null
      if (this.stopped) return
      this.restartTimer = setTimeout(() => this.start(), 5000)
    })
  }

  stop() {
    this.stopped = true
    if (this.restartTimer !== null) clearTimeout(this.restartTimer)
    this.restartTimer = null
    if (this.child !== null) {
      try { this.child.kill() } catch { /* gone */ }
      this.child = null
    }
  }
}

/** Incremental Annex-B H.264 parser: groups NAL units into access units and emits AVCC frames. */
class H264Framer {
  constructor(onFrame, onInit) {
    this.buf = Buffer.alloc(0)
    this.parts = []
    this.hasVcl = false
    this.hasIdr = false
    this.sps = null
    this.pps = null
    this.initSent = false
    this.onFrame = onFrame
    this.onInit = onInit
  }

  /** Exponential-Golomb ue(v) reading, starting at byte `fromByte` of `nal`. */
  readUe(nal, fromByte) {
    const bitAt = (p) => ((nal[p >> 3] >> (7 - (p & 7))) & 1)
    const total = nal.length * 8
    let pos = fromByte * 8
    let zeros = 0
    while (pos < total && bitAt(pos) === 0) { zeros += 1; pos += 1 }
    if (pos >= total) return -1
    pos += 1
    let value = 0
    for (let k = 0; k < zeros && pos < total; k++) { value = (value << 1) | bitAt(pos); pos += 1 }
    return (1 << zeros) - 1 + value
  }

  /** Feed raw bytes; complete access units are emitted as AVCC frames. */
  push(chunk) {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk])
    if (this.buf.length > 8 * 1024 * 1024) { this.buf = this.buf.subarray(this.buf.length - 1024 * 1024) } // runaway guard
    const nals = []
    let lastStart = -1
    let i = 0
    while (i + 3 <= this.buf.length) {
      const is4 = i + 4 <= this.buf.length && this.buf[i] === 0 && this.buf[i + 1] === 0 && this.buf[i + 2] === 0 && this.buf[i + 3] === 1
      const is3 = !is4 && this.buf[i] === 0 && this.buf[i + 1] === 0 && this.buf[i + 2] === 1
      if (is4 || is3) {
        if (lastStart >= 0) nals.push([lastStart, i])
        lastStart = i
        i += is4 ? 4 : 3
        continue
      }
      i += 1
    }
    if (lastStart < 0) return
    for (const [s, e] of nals) this.handleNal(this.buf.subarray(s, e))
    // Keep the trailing NAL (possibly incomplete) for the next chunk.
    this.buf = this.buf.subarray(lastStart)
  }

  /** Classify one NAL (with its start code) and fold it into the current access unit. */
  handleNal(raw) {
    let off = 0
    if (raw.length >= 4 && raw[0] === 0 && raw[1] === 0 && raw[2] === 0 && raw[3] === 1) off = 4
    else if (raw.length >= 3 && raw[0] === 0 && raw[1] === 0 && raw[2] === 1) off = 3
    const nal = raw.subarray(off)
    if (nal.length === 0) return
    const type = nal[0] & 0x1f
    if (type === 7) {
      if (this.hasVcl) this.flush()
      this.sps = Buffer.from(nal)
      this.sendInitIfReady()
      return
    }
    if (type === 8) {
      if (this.hasVcl) this.flush()
      this.pps = Buffer.from(nal)
      this.sendInitIfReady()
      return
    }
    if (type === 9 || type === 6) {
      // AUD / SEI: a new access unit begins; SEI is dropped (not needed for decoding).
      if (this.hasVcl) this.flush()
      return
    }
    if (type === 1 || type === 5) {
      const firstMb = this.readUe(nal, 1)
      if (firstMb === 0 && this.hasVcl) this.flush()
      this.parts.push(nal)
      this.hasVcl = true
      if (type === 5) this.hasIdr = true
      return
    }
    if (this.hasVcl) this.parts.push(nal)
  }

  /** Emit the buffered access unit as one AVCC frame (4-byte length prefixes). */
  flush() {
    if (!this.hasVcl || this.parts.length === 0) {
      this.parts = []
      this.hasVcl = false
      this.hasIdr = false
      return
    }
    let size = 0
    for (const p of this.parts) size += 4 + p.length
    const out = Buffer.allocUnsafe(size)
    let o = 0
    for (const p of this.parts) {
      out.writeUInt32BE(p.length, o)
      p.copy(out, o + 4)
      o += 4 + p.length
    }
    const key = this.hasIdr
    this.parts = []
    this.hasVcl = false
    this.hasIdr = false
    this.onFrame(out, key)
  }

  /** Build the avcC description + codec string once SPS and PPS are known. */
  buildInit() {
    if (this.sps === null || this.pps === null) return null
    const sps = this.sps
    const pps = this.pps
    const avcC = Buffer.alloc(11 + sps.length + pps.length)
    let o = 0
    avcC[o++] = 1
    avcC[o++] = sps[1]
    avcC[o++] = sps[2]
    avcC[o++] = sps[3]
    avcC[o++] = 0xfc | 3 // lengthSizeMinusOne
    avcC[o++] = 0xe0 | 1 // numOfSequenceParameterSets
    avcC.writeUInt16BE(sps.length, o); o += 2
    sps.copy(avcC, o); o += sps.length
    avcC[o++] = 1 // numOfPictureParameterSets
    avcC.writeUInt16BE(pps.length, o); o += 2
    pps.copy(avcC, o); o += pps.length
    return { codec: 'avc1.' + sps.subarray(1, 4).toString('hex'), avcC: avcC.subarray(0, o) }
  }

  sendInitIfReady() {
    if (this.initSent) return
    const init = this.buildInit()
    if (init === null) return
    this.initSent = true
    this.onInit(init)
  }
}

/** One H.264 screen stream (scrcpy-server session) per device. */
/** Where the embedded scrcpy-server is deployed on the device. */
const REMOTE_SCRCPY_JAR = '/data/local/tmp/scrcpy-server.jar'

/**
 * Parser for the scrcpy-server video protocol (v3.x, the version vendored in
 * lib/scrcpy-server.js).
 *
 * Layout on the video socket, verified byte-for-byte against a real capture from the
 * device (.tmp/check-scrcpy-framer.mjs asserts every offset below):
 *    1 byte    dummy/ready byte before the first socket's metadata
 *   64 bytes   device name, NUL padded
 *    1 byte    spare/padding byte between the name and the codec metadata
 *   12 bytes   codec metadata: codec id u32, width u32, height u32
 *   packets    each prefixed by a 12-byte header:
 *              u1 config flag | u1 key flag | u62 PTS | u32 packet size
 *
 * Offsets from the capture: name at 1..64, codec meta at 65..76, first packet header
 * at 77..88, first Annex-B byte at 89.
 *
 * Each packet payload is one Annex-B access unit. WebCodecs wants an avcC
 * description plus 4-byte-length-prefixed AVCC chunks, so packets are converted
 * here; config packets (SPS/PPS) build the avcC instead of becoming chunks.
 *
 * Exported so the protocol can be verified against a captured stream.
 */
export class ScrcpyVideoFramer {
  constructor(onFrame, onInit, onError) {
    this.buf = Buffer.alloc(0)
    this.onFrame = onFrame
    this.onInit = onInit
    this.onError = onError ?? (() => {})
    this.state = 'deviceName'
    this.sps = null
    this.pps = null
  }

  push(chunk) {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk])
    // A stalled parse must never grow without bound.
    if (this.buf.length > 32 * 1024 * 1024) this.buf = this.buf.subarray(this.buf.length - 4 * 1024 * 1024)
    while (true) {
      if (this.state === 'deviceName') {
        if (this.buf.length < 64) return
        // The capture starts with a NUL byte: the name itself is "PJZ110" at offset 1,
        // so treat the whole 64-byte field as the padded name and strip the NULs.
        this.deviceName = this.buf.subarray(0, 64).toString('latin1').replace(/\0/g, '').trim()
        this.buf = this.buf.subarray(64)
        this.state = 'codecFlag'
        continue
      }
      if (this.state === 'codecFlag') {
        if (this.buf.length < 1) return
        this.codecMetaPresent = this.buf[0] !== 0
        this.buf = this.buf.subarray(1)
        this.state = 'codecMeta'
        continue
      }
      if (this.state === 'codecMeta') {
        if (this.buf.length < 12) return
        const codecId = this.buf.readUInt32BE(0)
        const width = this.buf.readUInt32BE(4)
        const height = this.buf.readUInt32BE(8)
        this.buf = this.buf.subarray(12)
        if (codecId !== 0x68323634 && codecId !== 0x68323635) {
          // 0x68323634 = 'h264', 0x68323635 = 'h265'. Only H.264 is requested, so any
          // other id means the server ignored video_codec=h264.
          this.onError(`unexpected codec id 0x${codecId.toString(16)} (expected h264)`)
          this.state = 'dead'
          return
        }
        this.width = width
        this.height = height
        this.state = 'packets'
        continue
      }
      if (this.state === 'dead') { this.buf = Buffer.alloc(0); return }

      if (this.buf.length < 12) return
      // The 12-byte header is one big-endian word: the two packet flags are the two most
      // significant bits of the PTS, not separate bytes. Reading them as buf[0]/buf[1]
      // silently turns every key frame into a delta frame, and a decoder that never sees
      // an IDR never paints a picture.
      const word = this.buf.readBigUInt64BE(0)
      const isConfig = (word >> 63n & 1n) === 1n
      const isKey = (word >> 62n & 1n) === 1n
      const pts = word & 0x3fffffffffffffffn
      const size = this.buf.readUInt32BE(8)
      if (size > 16 * 1024 * 1024) {
        this.onError(`implausible packet size ${size}`)
        this.state = 'dead'
        return
      }
      if (this.buf.length < 12 + size) return
      const payload = this.buf.subarray(12, 12 + size)
      this.buf = this.buf.subarray(12 + size)

      if (isConfig) {
        this.absorbConfig(payload)
        continue
      }
      const avcc = annexBToAvcc(payload)
      if (avcc === null) continue
      // Rotation may deliver SPS and PPS in separate packets before the next IDR.
      if (isKey && this.configPending) this.emitInit()
      this.onFrame(avcc, isKey, Number(pts) / 1000)
    }
  }

  /** Collect SPS (nal 7) and PPS (nal 8) from a config packet. */
  absorbConfig(payload) {
    let i = 0
    while (i + 3 < payload.length) {
      let startLen = 0
      if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 0 && payload[i + 3] === 1) startLen = 4
      else if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 1) startLen = 3
      if (startLen === 0) { i += 1; continue }
      const nalStart = i + startLen
      if (nalStart >= payload.length) break
      const type = payload[nalStart] & 0x1f
      // The NAL runs until the next start code.
      let end = payload.length
      for (let k = nalStart + 1; k + 3 <= payload.length; k++) {
        if (payload[k] === 0 && payload[k + 1] === 0 && payload[k + 2] === 1) { end = k; break }
        if (k + 4 <= payload.length && payload[k] === 0 && payload[k + 1] === 0 && payload[k + 2] === 0 && payload[k + 3] === 1) { end = k; break }
      }
      const nal = payload.subarray(nalStart, end)
      if (type === 7) this.sps = Buffer.from(nal)
      else if (type === 8) this.pps = Buffer.from(nal)
      i = end
    }
    this.configPending = true
    if (!this.lastSps) this.emitInit()
  }

  /** Build and publish the avcC record once both parameter sets are known. */
  emitInit() {
    if (this.sps === null || this.pps === null) return
    this.configPending = false
    const sps = this.sps
    const pps = this.pps
    if (this.lastSps?.equals(sps) && this.lastPps?.equals(pps)) return
    this.lastSps = sps
    this.lastPps = pps
    const avcC = Buffer.alloc(11 + sps.length + pps.length)
    let o = 0
    avcC[o++] = 1
    avcC[o++] = sps[1]
    avcC[o++] = sps[2]
    avcC[o++] = sps[3]
    avcC[o++] = 0xfc | 3            // lengthSizeMinusOne
    avcC[o++] = 0xe0 | 1            // numOfSequenceParameterSets
    avcC.writeUInt16BE(sps.length, o); o += 2
    sps.copy(avcC, o); o += sps.length
    avcC[o++] = 1                   // numOfPictureParameterSets
    avcC.writeUInt16BE(pps.length, o); o += 2
    pps.copy(avcC, o); o += pps.length
    this.onInit({
      codec: 'avc1.' + sps.subarray(1, 4).toString('hex'),
      avcC: avcC.subarray(0, o),
      width: this.width,
      height: this.height,
    })
  }
}

/**
 * scrcpy control-channel client.
 *
 * Input used to travel as `adb shell input tap x y`, which boots a fresh app_process (a
 * Java VM) for every gesture: measured 731 ms per tap on the reference device. scrcpy's
 * server keeps one Java process alive and injects through InputManager.injectInputEvent(),
 * so a gesture is a ~20-byte socket write. This class speaks that protocol.
 *
 * Message layout (server/src/main/java/com/genymobile/scrcpy/control/ControlMessageReader.java):
 *
 *   inject touch:  u8 type=2 | u8 action | i64 pointerId | i32 x | i32 y
 *                  u16 screenW | u16 screenH | i16 pressure(u16 fixed) | i32 actionButton | i32 buttons
 *   inject keycode: u8 type=0 | u8 action | i32 keycode | i32 repeat | i32 metaState
 *
 * All big-endian, matching Java's DataInputStream.
 */
class ScrcpyController {
  constructor(adb, serial, port) {
    this.adb = adb
    this.serial = serial
    this.port = port
    this.socket = null
    this.connected = false
    this.pending = null
    this.pointerDown = false
    this.lastError = ''
  }

  connect() {
    if (this.socket !== null) return Promise.resolve(this.connected)
    return new Promise((resolve) => {
      const socket = connect(this.port, '127.0.0.1')
      this.socket = socket
      let settled = false
      const settle = (ok) => { if (!settled) { settled = true; this.connected = ok; resolve(ok) } }
      socket.on('connect', () => settle(true))
      socket.on('error', (error) => { this.lastError = error.message; settle(false) })
      socket.on('close', () => { this.connected = false; this.socket = null })
      // Guard against a tunnel that accepts but never completes.
      setTimeout(() => settle(false), 2000)
    })
  }

  /** Write one already-encoded message; resolves false when the channel is down. */
  send(buffer) {
    if (this.socket === null || this.connected !== true) return false
    try { this.socket.write(buffer); return true } catch { this.connected = false; return false }
  }

  /** Encode an ACTION_* touch event (0=down, 1=up, 2=move). */
  touch(action, x, y, width, height) {
    const buf = Buffer.alloc(1 + 1 + 8 + 4 + 4 + 2 + 2 + 2 + 4 + 4)
    let o = 0
    buf.writeUInt8(2, o); o += 1                    // TYPE_INJECT_TOUCH_EVENT
    buf.writeUInt8(action, o); o += 1
    buf.writeBigInt64BE(0x7fffffffffffffffn, o); o += 8   // pointerId: virtual mouse pointer
    buf.writeInt32BE(x, o); o += 4
    buf.writeInt32BE(y, o); o += 4
    buf.writeUInt16BE(width & 0xffff, o); o += 2
    buf.writeUInt16BE(height & 0xffff, o); o += 2
    buf.writeUInt16BE(0xffff, o); o += 2             // pressure 1.0 as u16 fixed point
    buf.writeInt32BE(action === 0 ? 1 : 0, o); o += 4 // actionButton: BUTTON_PRIMARY on down
    buf.writeInt32BE(0, o)                            // buttons: 0 (none held)
    return this.send(buf)
  }

  /** Encode an ACTION_* key event (0=down, 1=up). */
  keycode(action, keycode, repeat = 0, metaState = 0) {
    const buf = Buffer.alloc(1 + 1 + 4 + 4 + 4)
    let o = 0
    buf.writeUInt8(0, o); o += 1
    buf.writeUInt8(action, o); o += 1
    buf.writeInt32BE(keycode, o); o += 4
    buf.writeInt32BE(repeat, o); o += 4
    buf.writeInt32BE(metaState, o)
    return this.send(buf)
  }

  close() {
    if (this.socket !== null) { try { this.socket.destroy() } catch { /* gone */ } this.socket = null }
    this.connected = false
  }
}

/** Convert one Annex-B access unit to a 4-byte-length-prefixed AVCC buffer. */function annexBToAvcc(nal) {
  const parts = []
  let last = -1
  let i = 0
  while (i + 3 <= nal.length) {
    if (nal[i] === 0 && nal[i + 1] === 0 && nal[i + 2] === 0 && nal[i + 3] === 1) {
      if (last >= 0) parts.push(nal.subarray(last, i))
      i += 4
      last = i
      continue
    }
    if (nal[i] === 0 && nal[i + 1] === 0 && nal[i + 2] === 1) {
      if (last >= 0) parts.push(nal.subarray(last, i))
      i += 3
      last = i
      continue
    }
    i += 1
  }
  if (last < 0) return null
  parts.push(nal.subarray(last))
  let size = 0
  for (const p of parts) size += 4 + p.length
  const out = Buffer.allocUnsafe(size)
  let o = 0
  for (const p of parts) {
    out.writeUInt32BE(p.length, o)
    p.copy(out, o + 4)
    o += 4 + p.length
  }
  return out
}

class VideoStream {
  constructor(adb, serial, opts, handlers) {
    this.adb = adb
    this.serial = serial
    this.opts = opts                 // { size, bitRate }
    this.onFrame = handlers.onFrame
    this.onInit = handlers.onInit
    this.onState = handlers.onState
    this.child = null
    this.stopped = false
    this.restartTimer = null
    this.framer = null
    this.controller = null
    this.socket = null
    this.frames = 0
    this.bytes = 0
    this.startedAt = 0
    this.lastError = ''
    this.lastFrameAt = 0
    this.lastIdle = false
    this.watchTimer = null
    // Diagnostics: how many launches this session needed (startup churn shows up here).
    this.starts = 0
  }

  start() {
    if (this.stopped || this.child !== null) return
    // Deploy the official scrcpy-server once, open an adb tunnel, then let the server
    // drive MediaCodec itself. Unlike the old `screenrecord --time-limit 179` pipe this
    // holds the encoder for as long as the panel wants a stream.
    void this.launch()
  }

  /**
   * Write the embedded scrcpy-server to the device, once per host session.
   *
   * The jar is 90 KB → 121 KB of base64, which cannot travel as a single `adb shell`
   * argument: Windows rejects a CreateProcess command line beyond ~32 KB, so the whole
   * write fails and no tunnel is ever established. It is therefore sent in chunks and
   * appended with `>>`. A size check skips the transfer when the file is already correct.
   */
  async deployServer() {
    const expectedBytes = Buffer.from(SCRCPY_SERVER_BASE64, 'base64').length
    const check = await runAdbFull(this.adb, ['-s', this.serial, 'shell',
      `stat -c %s ${REMOTE_SCRCPY_JAR} 2>/dev/null || echo -1`], 10000)
    const present = Number.parseInt((check.stdout ?? '').trim(), 10)
    if (present === expectedBytes) return true

    // 12 KB of base64 per call keeps every command line far below the limit.
    const CHUNK = 12 * 1024
    const clear = await runAdbFull(this.adb, ['-s', this.serial, 'shell',
      `rm -f ${REMOTE_SCRCPY_JAR}`], 10000)
    if (clear.ok !== true) {
      this.lastError = `cannot clear ${REMOTE_SCRCPY_JAR}`
      return false
    }
    for (let offset = 0; offset < SCRCPY_SERVER_BASE64.length; offset += CHUNK) {
      if (this.stopped) return false
      const slice = SCRCPY_SERVER_BASE64.slice(offset, offset + CHUNK)
      const part = await runAdbFull(this.adb, ['-s', this.serial, 'shell',
        `echo ${slice} | base64 -d >> ${REMOTE_SCRCPY_JAR}`], 30000)
      if (part.ok !== true) {
        this.lastError = `deploy chunk @${offset} failed: ${(part.stderr || part.stdout || '').trim().slice(-160)}`
        return false
      }
    }
    const verify = await runAdbFull(this.adb, ['-s', this.serial, 'shell',
      `chmod 600 ${REMOTE_SCRCPY_JAR} && stat -c %s ${REMOTE_SCRCPY_JAR}`], 15000)
    const size = Number.parseInt((verify.stdout ?? '').trim(), 10)
    if (size !== expectedBytes) {
      this.lastError = `deployed size ${size} != ${expectedBytes}`
      return false
    }
    return true
  }

  /**
   * Wake the panel before starting the encoder.
   *
   * scrcpy captures the display surface; while the device is asleep (`Display Power:
   * state=OFF`) `MediaCodec` gets no frames and the server either idles or exits, which is
   * the "视频流启动超时" the panel showed after the phone had been left alone. Waking costs
   * one shell call and makes the occasional startup failure disappear at its source.
   * @returns true when the device had to be woken.
   */
  async wakeDevice() {
    const probe = await runAdbFull(this.adb, ['-s', this.serial, 'shell',
      `dumpsys power | grep -E "Display Power|mWakefulness" | head -3`], 8000)
    const text = probe.stdout ?? ''
    const asleep = /state=(OFF|DOZE|DOZE_SUSPEND)/i.test(text) || /mWakefulness=(Asleep|Dozing)/i.test(text)
    if (!asleep) return false
    await runAdbFull(this.adb, ['-s', this.serial, 'shell', 'input keyevent 224'], 8000)
    await new Promise((resolve) => setTimeout(resolve, 400))
    return true
  }

  /**
   * Start one scrcpy-server session.
   *
   * Direction: `tunnel_forward=true` makes the *device* listen on
   * localabstract:scrcpy_<scid> and the host connect through `adb forward`. scrcpy's
   * default is the reverse (host listens, device connects); forward is used here because
   * the host already owns the adb child process and can tear the tunnel down with it.
   */
  async launch() {
    if (this.stopped) return
    this.starts += 1
    await this.wakeDevice()
    if (this.stopped) return
    const deployed = await this.deployServer()
    if (this.stopped) return
    if (deployed !== true) {
      this.scheduleRestart(3000)
      return
    }

    // Both connections use the same per-session listener. Let adb allocate a
    // free port; never kill unrelated scrcpy processes or replace their forwards.
    const scid = Math.floor(Math.random() * 0x7fffffff).toString(16).padStart(8, '0')
    this.scid = scid
    const fwd = await runAdbFull(this.adb, ['-s', this.serial, 'forward',
      'tcp:0', `localabstract:scrcpy_${scid}`], 15000)
    const port = Number(fwd.stdout.trim())
    if (!fwd.ok || !Number.isInteger(port) || port < 1 || port > 65535) {
      this.lastError = `adb forward failed: ${(fwd.stderr || fwd.stdout || '').trim().slice(-200)}`
      this.scheduleRestart(3000)
      return
    }
    this.tcpPort = port
    if (this.stopped) { this.dropForward(); return }

    const [w, h] = String(this.opts.size).split('x')
    const args = ['-s', this.serial, 'shell',
      `CLASSPATH=${REMOTE_SCRCPY_JAR} app_process / com.genymobile.scrcpy.Server`, SCRCPY_SERVER_VERSION,
      `scid=${scid}`,
      'log_level=warn',
      'audio=false',
      // control=true gives us scrcpy's own long-lived input channel: events are written
      // to the control socket and injected with InputManager.injectInputEvent(), so a tap
      // costs one small write instead of spawning `input` (a fresh JVM per gesture).
      'control=true',
      'cleanup=false',
      'tunnel_forward=true',
      // max_size is the LONG-EDGE cap, so the larger of (w, h) is the right value:
      // the panel's tiers are already expressed as the short/long pair it wants.
      `max_size=${Math.max(Number(w) || 540, Number(h) || 1200)}`,
      // 0 = no cap: let the encoder follow the display's own refresh rate. A device on a
      // 120 Hz panel then produces up to 120 fps instead of being pinned to 60, which is
      // what keeps motion smooth when the panel asks for every frame.
      'max_fps=0',
      'video_codec=h264',
      `video_bit_rate=${this.opts.bitRate}`]

    let child
    try {
      child = spawn(this.adb, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.dropForward()
      this.scheduleRestart(3000)
      return
    }
    this.child = child
    this.startedAt = Date.now()
    this.lastFrameAt = 0
    this.lastIdle = false
    this.lastError = ''
    this.frames = 0
    this.bytes = 0

    const done = (error) => {
      if (this.child !== child) return
      if (error instanceof Error) this.lastError = error.message
      this.releaseSession()
      if (this.stopped) return
      this.onState({ running: true, restarted: true, error: this.lastError })
      this.scheduleRestart(500)
    }
    child.once('error', done)
    child.once('exit', done)

    let stderrText = ''
    child.stderr.on('data', (c) => {
      stderrText = (stderrText + String(c)).slice(-600)
      this.lastError = stderrText.trim().slice(-300) || this.lastError
    })

    // The server needs a moment to bind the abstract socket, and `adb forward` accepts the
    // TCP connection *before* the device side is listening — a bare `connect` therefore
    // succeeds against a socket that is already dead. Two rules keep startup reliable:
    //   · a connection that closes before any payload simply means "not listening yet", so
    //     retry it;
    //   · wait for the protocol's first byte, not just a successful TCP handshake.
    await new Promise((resolve) => setTimeout(resolve, 500))
    if (this.stopped) return
    let socket = null
    let firstChunk = null
    for (let attempt = 0; attempt < 8 && socket === null; attempt += 1) {
      if (this.stopped || this.child !== child) return
      const candidate = connect(port, '127.0.0.1')
      this.socket = candidate
      const outcome = await new Promise((resolve) => {
        let settled = false
        let idle = null
        const finish = (value) => {
          if (settled) return
          settled = true
          if (idle !== null) clearTimeout(idle)
          resolve(value)
        }
        candidate.once('data', (chunk) => finish({ ok: true, chunk }))
        candidate.once('error', () => finish({ ok: false }))
        candidate.once('close', () => finish({ ok: false }))
        idle = setTimeout(() => finish({ ok: false }), 4000)
      })
      if (outcome.ok) { socket = candidate; firstChunk = outcome.chunk; break }
      try { candidate.destroy() } catch { /* gone */ }
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    if (this.stopped || this.child !== child) return
    if (socket === null) {
      done(new Error('投屏服务未返回首包'))
      return
    }
    this.socket = socket
    socket.on('error', (error) => { this.lastError = 'tunnel: ' + error.message })
    socket.once('close', () => done())
    socket.on('data', (chunk) => {
      this.bytes += chunk.length
      if (this.framer !== null) this.framer.push(chunk)
    })

    this.framer = new ScrcpyVideoFramer(
      (frame, key) => { this.frames += 1; this.lastFrameAt = Date.now(); this.onFrame(frame, key) },
      (init) => this.onInit(init),
      (error) => { this.lastError = error },
    )
    // The chunk that proved the tunnel is alive was consumed by the probe; hand it to the
    // framer now that one exists.
    if (firstChunk !== null) {
      this.bytes += firstChunk.length
      this.framer.push(firstChunk)
    }

    // Second connection for the control socket. scrcpy's server accepts its sockets in a
    // fixed order (video, then audio, then control), so this must connect after the video
    // socket, not before.
    const controller = new ScrcpyController(this.adb, this.serial, port)
    this.controller = controller
    // Fire-and-forget on purpose. Awaiting this inside launch() stalled the whole launch
    // path (measured: taps degraded to 948 ms p50 and one call took 8.7 s), so the
    // handshake runs alongside frame delivery instead.
    void controller.connect().then((ok) => {
      if (!ok && this.controller === controller) this.lastError = 'control channel: ' + (controller.lastError || 'unavailable')
    })

    if (this.watchTimer !== null) clearInterval(this.watchTimer)
    this.watchTimer = setInterval(() => {
      const idle = Date.now() - (this.lastFrameAt || this.startedAt) > 2500
      if (idle !== this.lastIdle) {
        this.lastIdle = idle
        this.onState({ running: true, idle })
      }
    }, 2500)

    this.onState({ running: true, restarted: false })
  }

  scheduleRestart(ms) {
    if (this.stopped) return
    if (this.restartTimer !== null) clearTimeout(this.restartTimer)
    this.restartTimer = setTimeout(() => { this.restartTimer = null; this.start() }, ms)
  }

  stop() {
    this.stopped = true
    if (this.restartTimer !== null) clearTimeout(this.restartTimer)
    this.restartTimer = null
    this.releaseSession()
    this.onState({ running: false })
  }

  dropForward() {
    const port = this.tcpPort
    this.tcpPort = undefined
    if (port) void runAdbFull(this.adb, ['-s', this.serial, 'forward', '--remove', `tcp:${port}`], 8000)
  }

  releaseSession() {
    const child = this.child
    this.child = null
    this.framer = null
    this.initFrame = null
    this.keyFrame = null
    if (this.watchTimer !== null) { clearInterval(this.watchTimer); this.watchTimer = null }
    if (this.socket !== null) {
      try { this.socket.destroy() } catch { /* already closed */ }
      this.socket = null
    }
    if (this.controller !== null && this.controller !== undefined) {
      this.controller.close()
      this.controller = null
    }
    try { child?.kill() } catch { /* gone */ }
    this.dropForward()
  }

  stats() {
    const sec = (Date.now() - this.startedAt) / 1000
    return {
      size: this.opts.size,
      bitRate: this.opts.bitRate,
      fps: sec > 0 ? Math.round((this.frames / sec) * 10) / 10 : 0,
      mbps: sec > 0 ? Math.round((this.bytes * 8 / sec / 1e6) * 100) / 100 : 0,
      idle: Date.now() - (this.lastFrameAt || this.startedAt) > 2500,
      starts: this.starts,
      bytes: this.bytes,
      error: this.lastError || undefined,
    }
  }
}

/** The adb engine: device poll, per-device ring buffers, ws fan-out. */
/**
 * Build the resolution tiers for one device.
 *
 * Tiers are derived from the device's REAL panel size instead of a hard-coded list, so a
 * 1440x3168 phone gets 1440x3168 / 1080x2376 / 720x1584 … rather than the four arbitrary
 * pairs the panel used to ship. Each tier keeps the panel's exact aspect ratio (rounded to
 * even numbers, which is what encoders want) and gets a bitrate scaled by pixel count and
 * the target frame rate.
 *
 * Bitrate model: calibrated against the tier table this replaces, where 720x1600 @30fps
 * was 4 Mbps — about 3.4 bit/pixel/frame. That old table sat slightly *below* linear at the
 * top end (1080x2400 got 6 Mbps where linear gives 9), so 3.0 is used: the conservative
 * side of the measured values. Frame rate then scales at half weight, because a higher
 * frame rate mostly re-sends similar content.
 */
export function buildVideoTiers(width, height, fps = 60) {
  const baseW = Math.max(1, Math.round(Number(width) || 0))
  const baseH = Math.max(1, Math.round(Number(height) || 0))
  if (baseW < 2 || baseH < 2) return []

  // Long edge drives the tier ladder; the short edge follows the panel's ratio.
  const long = Math.max(baseW, baseH)
  const short = Math.min(baseW, baseH)
  const portrait = baseH >= baseW
  const even = (n) => Math.max(2, Math.round(n / 2) * 2)

  const bitrateFor = (w, h) => {
    const pixels = w * h
    const perFrame = pixels * 3.0
    const fpsFactor = Math.max(0.6, 1 + (Math.max(24, fps) - 30) / 60)
    const raw = perFrame * fpsFactor
    return Math.min(48_000_000, Math.max(1_000_000, Math.round(raw / 100_000) * 100_000))
  }

  // Fractions of the panel's long edge, largest first. 1 = native.
  const ladder = [1, 0.75, 0.5, 0.375, 0.25]
  const seen = new Set()
  const tiers = []
  for (const fraction of ladder) {
    const targetLong = even(long * fraction)
    if (targetLong < 240) continue
    const ratio = short / long
    const targetShort = even(targetLong * ratio)
    const w = portrait ? targetShort : targetLong
    const h = portrait ? targetLong : targetShort
    const key = `${w}x${h}`
    if (seen.has(key)) continue
    seen.add(key)
    tiers.push({ size: key, bitRate: bitrateFor(w, h), width: w, height: h, scale: Number(fraction.toFixed(3)) })
  }
  return tiers
}

// Android names secondary processes <package>:<suffix>. Never match a sibling package.
export function packagePids(output, pkg) {
  const pids = new Set()
  for (const line of output.split(/\r?\n/)) {
    const [pid, name] = line.trim().split(/\s+/)
    if (/^\d+$/.test(pid) && (name === pkg || name?.startsWith(pkg + ':'))) pids.add(Number(pid))
  }
  return [...pids]
}

export class AdbEngine {
  constructor() {
    this.adb = null
    this.adbVersion = null
    this.devices = new Map()      // serial -> { serial, state, model }
    this.buffers = new Map()      // serial -> ring buffer array
    this.streams = new Map()      // serial -> DeviceStream
    this.clients = new Set()      // WebSocket panels
    this.subscriptions = new Map() // ws -> Map of stream type to device serial
    this.pendingLines = new Map()
    this.pendingEvents = new Map()
    this.logGaps = new Map()
    this.gapTimer = null
    this.flushTimer = null
    this.timer = null
    this.polling = false
    this.BUFFER_CAP = 2000
    this.currentPackage = ''   // default for the legacy, device-independent agent command
    this.packageFilters = new Map()
    this.videoRequests = new Map()
    // Persistence + extras:
    this.logRoot = join(homedir(), '.dsh', 'logcat')          // logs/ + crashes/ live here
    this.logStreams = new Map()     // serial -> { date, stream } (daily log files)
    this.eventsBuffers = new Map()  // serial -> ring buffer (logcat -b events)
    this.eventsStreams = new Map()  // serial -> DeviceStream (-b events)
    this.lastCrash = new Map()      // serial -> ms timestamp (snapshot throttle)
    this.crashWindows = new Map()   // pin marker + bounded follow-up until the ring turns over
    this.screenLoops = new Map()    // serial -> { timer, busy } (1fps screen stream)
    this.videoStreams = new Map()   // serial -> VideoStream (H.264 screenrecord stream)
    this.displays = new Map()       // serial -> { width, height, rotation, at } (oriented display)
    // Persistence bounds (issue #2): daily part cap, retention window, per-serial
    // total cap, and a kill switch. All overridable from the environment.
    this.persistDisabled = /^(off|0|false|no)$/i.test(String(process.env.DSH_LOGCAT_PERSIST ?? ''))
    this.persistPartBytes = Math.max(8, Number(process.env.DSH_LOGCAT_DAY_MB) || 64) * 1024 * 1024
    this.persistRetainDays = Math.max(1, Number(process.env.DSH_LOGCAT_RETAIN_DAYS) || 14)
    this.persistMaxBytes = Math.max(64, Number(process.env.DSH_LOGCAT_MAX_MB) || 512) * 1024 * 1024
    this.lastPruneAt = new Map()    // serial -> ms (prune throttle)
  }

  /** Serial -> filesystem-safe directory name. */
  safeName(serial) {
    return String(serial).replace(/[\\/:*?"<>|]/g, '_')
  }

  /** Probe and warm the adb server. Returns true when usable. */
  async init() {
    const exe = process.platform === 'win32' ? 'adb.exe' : 'adb'
    const tryCandidate = async (candidate) => {
      if (!existsSync(candidate)) return false
      const version = await runAdb(candidate, ['version'])
      if (version !== null && version.includes('Android Debug Bridge')) {
        this.adb = candidate
        this.adbVersion = version.split(/\r?\n/)[0] ?? ''
        return true
      }
      return false
    }

    for (const candidate of adbCandidates()) {
      if (await tryCandidate(candidate)) break
    }
    // Then every directory on PATH, so a distro/Homebrew adb is found even when the
    // candidates above miss it (and we learn the absolute path, not just a bare name).
    if (this.adb === null) {
      for (const dir of pathDirs()) {
        if (await tryCandidate(join(dir, exe))) break
      }
    }
    if (this.adb === null) {
      // Last resort: hand the bare name to the OS loader and let it search PATH.
      const version = await runAdb('adb', ['version'])
      if (version !== null && version.includes('Android Debug Bridge')) {
        this.adb = 'adb'
        this.adbVersion = version.split(/\r?\n/)[0] ?? ''
      }
    }
    if (this.adb === null) return false
    await runAdb(this.adb, ['start-server'], 15000)
    return true
  }

  startPolling() {
    if (this.disposed || this.timer !== null) return
    this.timer = setInterval(() => { void this.poll() }, 2000)
    void this.poll()
  }

  stopPolling() {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    for (const stream of this.streams.values()) stream.stop()
    this.streams.clear()
  }

  dispose() {
    this.disposed = true
    this.videoRequests.clear()
    this.stopPolling()
    this.flushPending()
    clearTimeout(this.gapTimer)
    this.gapTimer = null
    this.logGaps.clear()
    for (const rec of this.logStreams.values()) { try { rec.stream.end() } catch { /* closed */ } }
    this.logStreams.clear()
    for (const stream of this.eventsStreams.values()) stream.stop()
    this.eventsStreams.clear()
    for (const loop of this.screenLoops.values()) clearInterval(loop.timer)
    this.screenLoops.clear()
    for (const stream of this.videoStreams.values()) stream.stop()
    this.videoStreams.clear()
    for (const ws of this.clients) {
      try { ws.close(1001, 'plugin disposed') } catch { /* closed */ }
    }
    this.clients.clear()
    this.subscriptions.clear()
  }

  async poll() {
    if (this.polling) return
    this.polling = true
    try {
      const output = await runAdb(this.adb, ['devices', '-l'], 8000)
      if (this.disposed || output === null) return
      const next = parseDevices(output)
      const changed = this.syncDevices(next)
      if (changed) this.broadcast({ type: 'devices', devices: this.deviceList(), streaming: [...this.streams.keys()] })
      if (this.videoStreams.size > 0) void this.followRotation()
    } finally {
      this.polling = false
    }
  }

  /** Sync device map with a fresh poll; attach/detach streams. Returns true when the list changed. */
  syncDevices(next) {
    let changed = false
    // Finish the old session before a reconnect can reuse the same serial.
    for (const [serial, prev] of this.devices) {
      if (next.get(serial)?.state === 'device') continue
      if (prev.state === 'device' || !next.has(serial)) {
        this.flushQueue(serial, false)
        this.flushQueue(serial, true)
        for (const gaps of this.logGaps.values()) gaps.delete(serial)
        this.logStreams.get(serial)?.stream.end()
        this.logStreams.delete(serial)
        this.videoRequests.delete(serial)
        this.displays.delete(serial)
        for (const own of this.subscriptions.values()) {
          for (const [type, target] of own) if (target === serial) own.delete(type)
        }
        this.streams.get(serial)?.stop()
        this.streams.delete(serial)
        this.setEvents(serial, false)
        this.setScreen(serial, false)
        this.videoStreams.get(serial)?.stop()
        this.videoStreams.delete(serial)
        if (next.has(serial)) this.broadcast({ type: 'device-state', serial, state: next.get(serial).state })
      }
      if (!next.has(serial)) {
        this.devices.delete(serial)
        this.buffers.delete(serial)
        this.eventsBuffers.delete(serial)
        changed = true
      }
    }
    // Attach new devices / update state.
    for (const [serial, info] of next) {
      const prev = this.devices.get(serial)
      if (prev === undefined || prev.state !== info.state || prev.model !== info.model) changed = true
      this.devices.set(serial, info)
      if (info.state === 'device' && !this.streams.has(serial)) {
        const stream = new DeviceStream(
          this.adb,
          serial,
          (line) => this.pushLine(serial, line),
          () => { /* restart handled inside the stream */ },
        )
        this.streams.set(serial, stream)
        stream.start()
      }
    }
    return changed
  }

  /** Push one raw line into the device ring buffer and fan out. */
  pushLine(serial, raw) {
    const entry = parseLogcatLine(raw) ?? { ts: '', pid: 0, tid: 0, level: '', tag: '', msg: raw, raw, cont: true }
    let buffer = this.buffers.get(serial)
    if (buffer === undefined) {
      buffer = []
      this.buffers.set(serial, buffer)
    }
    buffer.push(entry)
    if (buffer.length > this.BUFFER_CAP) buffer.splice(0, buffer.length - this.BUFFER_CAP)
    this.queueEntry(serial, entry, false)
    const window = this.crashWindows.get(serial)
    if (window) {
      const same = entry.pid === window.entry.pid && entry.tag === window.entry.tag && entry.tid === window.entry.tid
      if (window.rows.length < 400 && (same || window.context < 80)) {
        window.rows.push(entry)
        if (!same) window.context++
      } else window.omitted++
    }
    if (!entry.cont && /FATAL EXCEPTION|ANR in |AndroidRuntime: FATAL/.test(raw)) this.detectCrash(serial, entry)
  }

  // Ring reads and crash detection stay synchronous. Only transport and disk
  // share this bounded queue, which is drained before each history replay.
  queueEntry(serial, entry, events) {
    if (!this.clients.size && (events || this.persistDisabled)) return
    const pending = events ? this.pendingEvents : this.pendingLines
    let batch = pending.get(serial)
    if (!batch) pending.set(serial, batch = { entries: [], bytes: 0 })
    batch.entries.push(entry)
    batch.bytes += Buffer.byteLength(entry.raw) + 1
    if (batch.entries.length >= 512 || batch.bytes >= 128 * 1024) this.flushQueue(serial, events)
    else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushPending(), 25)
      this.flushTimer.unref()
    }
  }

  flushPending() {
    clearTimeout(this.flushTimer)
    this.flushTimer = null
    for (const serial of this.pendingLines.keys()) this.flushQueue(serial, false)
    for (const serial of this.pendingEvents.keys()) this.flushQueue(serial, true)
  }

  flushQueue(serial, events) {
    const pending = events ? this.pendingEvents : this.pendingLines
    const batch = pending.get(serial)
    if (!batch) return
    pending.delete(serial)
    const { entries } = batch
    if (!events && !this.persistDisabled) this.persistMany(serial, entries)
    this.broadcast({ type: events ? 'elines' : 'lines', serial, entries })
  }

  /**
   * Append a batch to the per-device daily log file
   * (~/.dsh/logcat/logs/<serial>/logcat-MM-DD.log, rolled into zero-padded .NNN
   * parts when a day grows past the part cap). Bounded three ways: per-day part
   * cap, per-serial total cap, retention window - plus the DSH_LOGCAT_PERSIST=off
   * kill switch. Cleanup lives in pruneLogs().
   */
  persistMany(serial, entries) {
    let rec = this.logStreams.get(serial)
    let chunk = ''
    for (const entry of entries) {
      if (!entry.ts) continue
      // A batch can cross midnight or a part boundary. Never discard its tail.
      const date = entry.ts.slice(0, 5)
      // On restart several parts of today's log may already be full.
      while (rec?.date !== date || rec.bytes >= this.persistPartBytes) {
        if (chunk) { rec.stream.write(chunk); chunk = '' }
        rec?.stream.end()
        rec = this.openPersistStream(serial, date, rec?.date === date ? rec.part + 1 : 0)
        if (!rec) { this.logStreams.delete(serial); return }
        this.logStreams.set(serial, rec)
        void this.pruneLogs(serial)
      }
      rec.bytes += Buffer.byteLength(entry.raw) + 1
      chunk += entry.raw + '\n'
    }
    if (!chunk) return
    rec.stream.write(chunk)
    // Slow disk: pause this adb pipe rather than accumulating unbounded writes.
    const pipe = this.streams.get(serial)?.child?.stdout
    if (rec.stream.writableLength > 8 * 1024 * 1024 && pipe && !pipe.isPaused()) {
      pipe.pause()
      const writer = rec.stream
      const resume = () => {
        writer.off('drain', resume)
        writer.off('close', resume)
        if (!pipe.destroyed) pipe.resume()
      }
      writer.once('drain', resume)
      writer.once('close', resume)
    }
  }

  /** Open (or roll to) one daily part file; returns { date, part, bytes, stream }. */
  openPersistStream(serial, date, part) {
    const dir = join(this.logRoot, 'logs', this.safeName(serial))
    try { mkdirSync(dir, { recursive: true }) } catch { return null }
    const name = part === 0 ? `logcat-${date}.log` : `logcat-${date}.${String(part).padStart(3, '0')}.log`
    const stream = createWriteStream(join(dir, name), { flags: 'a' })
    let bytes = 0
    try { bytes = statSync(join(dir, name)).size } catch { /* new file */ }
    stream.on('error', () => {
      if (this.logStreams.get(serial)?.stream === stream) this.logStreams.delete(serial)
    })
    return { date, part, bytes, stream }
  }

  /**
   * Enforce the retention window and per-serial size cap by deleting the oldest
   * daily files. Best-effort; throttled to once a minute per device.
   */
  async pruneLogs(serial) {
    const now = Date.now()
    if (now - (this.lastPruneAt.get(serial) ?? 0) < 60_000) return
    this.lastPruneAt.set(serial, now)
    const dir = join(this.logRoot, 'logs', this.safeName(serial))
    let entries = []
    try { entries = await fsp.readdir(dir) } catch { return }
    const files = []
    for (const name of entries) {
      const m = /^logcat-(\d{2}-\d{2})(?:\.(\d{3}))?\.log$/.exec(name)
      if (m === null) continue
      try {
        const stat = await fsp.stat(join(dir, name))
        files.push({ name, date: m[1], part: Number(m[2] ?? 0), size: stat.size, at: stat.mtimeMs })
      } catch { /* gone */ }
    }
    files.sort((a, b) => a.at - b.at || a.part - b.part)
    const keepMs = this.persistRetainDays * 86_400_000
    let total = files.reduce((sum, f) => sum + f.size, 0)
    for (const f of files) {
      if (Date.now() - f.at <= keepMs && total <= this.persistMaxBytes) break
      try { await fsp.rm(join(dir, f.name), { force: true }) } catch { /* gone */ }
      total -= f.size
    }
  }

  /** Read the tail of the on-disk history for a serial (newest-last raw lines). */
  async readDiskTail(serial, capLines) {
    const dir = join(this.logRoot, 'logs', this.safeName(serial))
    if (!existsSync(dir)) return []
    const parts = []
    try {
      for (const f of await fsp.readdir(dir)) {
        const m = /^logcat-(\d{2}-\d{2})(?:\.(\d{3}))?\.log$/.exec(f)
        if (m !== null) {
          const stat = await fsp.stat(join(dir, f)).catch(() => null)
          if (stat) parts.push({ name: f, at: stat.mtimeMs, part: Number(m[2] ?? 0) })
        }
      }
    } catch { return [] }
    parts.sort((a, b) => a.at - b.at || a.part - b.part)
    const names = parts.map((p) => p.name)
    const out = []
    for (let i = names.length - 1; i >= 0 && out.length < capLines; i--) {
      const file = join(dir, names[i])
      let text = ''
      try {
        const stat = await fsp.stat(file)
        const chunk = Math.min(stat.size, Math.max(capLines * 140, 64 * 1024))
        const fd = await fsp.open(file, 'r')
        const buf = Buffer.alloc(chunk)
        try { await fd.read(buf, 0, chunk, stat.size - chunk) } finally { await fd.close() }
        text = buf.toString('utf8')
        if (stat.size > chunk) {
          const nl = text.indexOf('\n')
          if (nl >= 0) text = text.slice(nl + 1)
        }
      } catch { continue }
      const lines = text.split(/\r?\n/).filter(Boolean)
      for (let j = lines.length - 1; j >= 0 && out.length < capLines; j--) out.push(lines[j])
    }
    return out.reverse()
  }

  /**
   * Historical logcat: merge the overlapping disk and live entries before filtering.
   */
  async history(serial, lines = 1000, level = '', filter = '', minLevel = false) {
    const disk = await this.readDiskTail(serial, Math.min(lines * 4, 20000))
    const parsed = disk.map((raw) => parseLogcatLine(raw)).filter((e) => e !== null)
    // Match the ordered disk suffix with the live prefix, not timestamps:
    // distinct lines can share a millisecond and Dec/Jan are not lexically ordered.
    const live = this.buffers.get(serial) ?? []
    const logged = live.filter(entry => entry.ts !== '')
    let cut = parsed.length
    for (let i = Math.max(0, parsed.length - logged.length); i < parsed.length; i++) {
      if (parsed[i].raw !== logged[0]?.raw) continue
      let j = i
      while (j < parsed.length && parsed[j].raw === logged[j - i]?.raw) j++
      if (j === parsed.length) { cut = i; break }
    }
    const merged = parsed.slice(0, cut).concat(live)
    return logTail(merged, lines, level, filter, null, minLevel)
  }

  /** Auto-crash-snapshot: throttle + fire the capture (screenshot + context). */
  detectCrash(serial, entry) {
    const now = Date.now()
    if ((this.lastCrash.get(serial) ?? 0) + 3000 > now) return
    this.lastCrash.set(serial, now)
    void this.captureCrash(serial, entry)
  }

  /** Save screenshot + log context to ~/.dsh/logcat/crashes/<serial>/<stamp>-<kind>/. */
  async captureCrash(serial, entry) {
    if (!serial || /^\.{1,2}$/.test(serial)) return
    const kind = /ANR in /.test(entry.raw) ? 'ANR' : 'FATAL'
    const capturedAt = new Date().toISOString()
    const stamp = entry.ts.replace(/[^\d]/g, '') || String(Date.now())
    const dir = join(this.logRoot, 'crashes', this.safeName(serial), `${stamp}-${kind}`)
    try {
      const before = (this.buffers.get(serial) ?? []).slice(-81)
      if (before.at(-1) !== entry) before.push(entry)
      const window = { entry, rows: before, context: 0, omitted: 0 }
      this.crashWindows.set(serial, window)
      await new Promise((resolve) => setTimeout(resolve, 600))
      this.crashWindows.delete(serial)
      const ctxLines = window.rows.map(e => e.raw).join('\n')
      const evidence = crashEvidence(window.rows, kind, entry.ts, entry.pid)
      await fsp.mkdir(dir, { recursive: true })
      await fsp.writeFile(join(dir, 'crash.log'), ctxLines + '\n', 'utf8')
      let hasScreenshot = false
      let environment = {}
      if (this.adb !== null) {
        const sample = crashEnvironment(sh => runAdb(this.adb, ['-s', serial, 'shell', sh], 4500), evidence.process).catch(() => ({}))
        try {
          const png = await runAdbBinary(this.adb, ['-s', serial, 'exec-out', 'screencap', '-p'], 15000)
          await fsp.writeFile(join(dir, 'screenshot.png'), png)
          hasScreenshot = true
        } catch { /* screenshot is best-effort */ }
        environment = await sample
      }
      const summary = entry.msg.slice(0, 240)
      const meta = { ts: entry.ts, pid: entry.pid, kind, summary, serial, hasScreenshot, capturedAt,
        evidence, environment, omitted: window.omitted }
      await fsp.writeFile(join(dir, 'meta.json'), JSON.stringify(meta), 'utf8')
      this.broadcast({ type: 'crash', crash: { ts: entry.ts, pid: entry.pid, kind, summary, serial, hasScreenshot } })
    } catch { /* snapshot is best-effort */ }
  }

  /** List saved crash snapshots for a serial (newest first). */
  async listCrashes(serial) {
    if (!serial || /^\.{1,2}$/.test(serial)) return []
    const root = join(this.logRoot, 'crashes', this.safeName(serial))
    if (!existsSync(root)) return []
    let names
    try { names = await fsp.readdir(root) } catch { return [] }
    const out = []
    // A bounded, read-only backfill for old snapshots. Do not reread every
    // historical stack on each visit, nor use today's device info for old logs.
    let legacyBudget = 100
    for (const name of names.sort().reverse()) {
      const m = /^(\d+)-(FATAL|ANR)$/.exec(name)
      if (m === null) continue
      const dir = join(root, name)
      let meta = null
      try { meta = JSON.parse(await fsp.readFile(join(dir, 'meta.json'), 'utf8')) } catch { /* no meta */ }
      if (meta?.serial && meta.serial !== serial) continue
      let evidence = meta?.evidence
      if (!evidence && legacyBudget-- > 0) {
        try {
          const file = join(dir, 'crash.log')
          if ((await fsp.stat(file)).size <= 512 * 1024) {
            const lines = (await fsp.readFile(file, 'utf8')).split(/\r?\n/, 400)
            evidence = crashEvidence(lines.map(parseLogcatLine), m[2], meta?.ts, meta?.pid)
          }
        } catch { /* legacy log missing: keep the snapshot visible */ }
      }
      out.push({
        id: name,
        ts: /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/.test(meta?.ts) ? meta.ts : m[1],
        kind: m[2],
        serial,
        noteKey: createHash('sha256').update(JSON.stringify([serial, m[2], evidence?.issueKey || name])).digest('hex'),
        evidence, environment: meta?.environment, capturedAt: meta?.capturedAt, omitted: meta?.omitted,
        hasScreenshot: meta?.hasScreenshot === true || existsSync(join(dir, 'screenshot.png')),
        summary: meta?.summary ?? '',
        pid: meta?.pid ?? 0,
      })
    }
    return out.sort((a, b) => (b.capturedAt || '').toString().localeCompare((a.capturedAt || '').toString()) || b.ts.localeCompare(a.ts))
  }

  /** Start / stop the per-device `logcat -b events` stream (panel-controlled). */
  setEvents(serial, on) {
    const existing = this.eventsStreams.get(serial)
    if (on) {
      if (existing === undefined && this.adb !== null && this.devices.get(serial)?.state === 'device') {
        const stream = new DeviceStream(this.adb, serial, (line) => this.pushEventsLine(serial, line), () => {}, ['-b', 'events'])
        this.eventsStreams.set(serial, stream)
        stream.start()
      }
    } else if (existing !== undefined) {
      existing.stop()
      this.eventsStreams.delete(serial)
    }
  }

  /** Push one events-buffer line into its ring buffer and fan out. */
  pushEventsLine(serial, raw) {
    const entry = parseLogcatLine(raw) ?? { ts: '', pid: 0, tid: 0, level: '', tag: '', msg: raw, raw, cont: true }
    let buffer = this.eventsBuffers.get(serial)
    if (buffer === undefined) { buffer = []; this.eventsBuffers.set(serial, buffer) }
    buffer.push(entry)
    if (buffer.length > this.BUFFER_CAP) buffer.splice(0, buffer.length - this.BUFFER_CAP)
    this.queueEntry(serial, entry, true)
  }

  /** Recent entries of the events buffer (newest-last). */
  eventsRecent(serial, lines = 200, filter = '') {
    return logTail(this.eventsBuffers.get(serial) ?? [], lines, '', filter, null, false)
  }

  /** Start / stop the screen-stream loop for a device (panel live view). */
  setScreen(serial, on) {
    const existing = this.screenLoops.get(serial)
    if (on) {
      if (existing === undefined && this.adb !== null && this.devices.get(serial)?.state === 'device') {
        const loop = { timer: null, busy: false, lastPng: null }
        this.screenLoops.set(serial, loop)
        const tick = () => {
          if (loop.busy || this.screenLoops.get(serial) !== loop) return
          loop.busy = true
          void this.captureScreenFrame(serial, loop).finally(() => { loop.busy = false })
        }
        // 500ms cadence: screencap itself takes 300-700ms, so the busy flag
        // throttles naturally; static screens are deduped by byte comparison.
        loop.timer = setInterval(tick, 500)
        tick()
      }
    } else if (existing !== undefined) {
      clearInterval(existing.timer)
      this.screenLoops.delete(serial)
    }
  }

  /** Capture one frame and broadcast it as a binary WS frame (deduped when the picture is unchanged). */
  async captureScreenFrame(serial, loop) {
    try {
      const png = await runAdbBinary(this.adb, ['-s', serial, 'exec-out', 'screencap', '-p'], 8000)
      if (png.length < 100) return
      if (this.screenLoops.get(serial) !== loop) return
      this.broadcastBinary({ type: 'simage', serial, len: png.length, ts: Date.now() }, png)
    } catch { /* frame dropped */ }
  }

  /** Current oriented display geometry, not the natural panel dimensions. */
  async displayState(serial, maxAgeMs = 1200) {
    const cached = this.displays.get(serial)
    const now = Date.now()
    if (cached !== undefined && now - cached.at < maxAgeMs) return cached
    let next = cached ?? null
    try {
      const out = await runAdb(this.adb, ['-s', serial, 'shell', 'dumpsys display | grep -m1 mOverrideDisplayInfo'], 6000)
      if (typeof out === 'string' && out !== '') {
        const size = /real (\d+) x (\d+)/.exec(out)
        const rot = /rotation (\d+)/.exec(out)
        if (size !== null) {
          next = { width: Number(size[1]), height: Number(size[2]), rotation: rot === null ? 0 : Number(rot[1]), at: now }
        }
      }
    } catch { /* keep the last known geometry */ }
    if (next !== null) this.displays.set(serial, next)
    return next
  }



  /** Swap a stream size when the device's current rotation contradicts it (the letterbox case). */
  async orientedSize(serial, size) {
    const [w, h] = String(size).split('x').map(Number)
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return size
    const disp = await this.displayState(serial)
    if (disp === null) return size
    if ((w > h) === (disp.width > disp.height)) return size
    return `${h}x${w}`
  }

  /** Latest known oriented geometry per device (exposed to the panel for touch mapping). */
  displaySnapshot() {
    const out = {}
    for (const [serial, d] of this.displays) out[serial] = { width: d.width, height: d.height, rotation: d.rotation }
    return out
  }

  /** scrcpy rotates in place: its max_size caps the long edge in both orientations. */
  async followRotation() {
    for (const [serial, stream] of [...this.videoStreams]) {
      const baseSize = stream.opts.baseSize
      if (typeof baseSize !== 'string') continue
      const want = await this.orientedSize(serial, baseSize)
      if (this.videoStreams.get(serial) !== stream || want === stream.opts.size) continue
      stream.opts.size = want
      if (stream.initFrame) stream.initFrame.size = want
      this.broadcast({ type: 'video-state', serial, running: true, size: want, display: this.displaySnapshot()[serial] })
    }
  }

  /**
   * Fast path through the scrcpy control channel. Returns null when the channel is not
   * usable, so the caller falls back to the stock shell command.
   *
   * `input tap x y` becomes a down+up pair, `input swipe x1 y1 x2 y2 ms` becomes
   * down, a few moves, then up — which is what the panel's drag does too.
   */
  tryControl(serial, command, frame) {
    const stream = this.videoStreams.get(serial)
    if (stream === undefined || stream.controller === null || stream.controller === undefined) return null
    const ctrl = stream.controller
    if (ctrl.connected !== true) return null
    // PositionMapper.map() discards an event whose declared screen size differs from the
    // video size ("client sends a click relative to a video with wrong dimensions") and
    // then applies its own video->device matrix. So the control channel needs FRAME-space
    // coordinates plus the frame size — not the device coordinates the shell fallback uses.
    // Without a frame payload there is nothing correct to send, so fall back instead.
    if (frame === undefined || frame === null) return null
    const fw = Number(frame.w)
    const fh = Number(frame.h)
    if (!Number.isFinite(fw) || !Number.isFinite(fh) || fw <= 0 || fh <= 0) return null

    const tap = /^input\s+tap\s+(\d+)\s+(\d+)$/.exec(command)
    if (tap !== null) {
      const x = Math.round(Number(frame.x)); const y = Math.round(Number(frame.y))
      if (!ctrl.touch(0, x, y, fw, fh)) return null
      if (!ctrl.touch(1, x, y, fw, fh)) return null
      return { via: 'control' }
    }
    const swipe = /^input\s+swipe\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)(?:\s+(\d+))?$/.exec(command)
    if (swipe !== null) {
      const to = frame.to ?? frame
      const from = frame.from ?? frame
      const x1 = Math.round(Number(from.x)); const y1 = Math.round(Number(from.y))
      const x2 = Math.round(Number(to.x)); const y2 = Math.round(Number(to.y))
      const ms = swipe[5] === undefined ? 300 : Number(swipe[5])
      if (!ctrl.touch(0, x1, y1, fw, fh)) return null
      // Interpolate: a single down/up would register as a flick, not a drag.
      const steps = Math.max(2, Math.min(12, Math.round(ms / 25)))
      for (let i = 1; i <= steps; i++) {
        const t = i / steps
        ctrl.touch(2, Math.round(x1 + (x2 - x1) * t), Math.round(y1 + (y2 - y1) * t), fw, fh)
      }
      if (!ctrl.touch(1, x2, y2, fw, fh)) return null
      return { via: 'control' }
    }
    const key = /^input\s+keyevent\s+(\d+)$/.exec(command)
    if (key !== null) {
      const code = Number(key[1])
      if (!ctrl.keycode(0, code)) return null
      if (!ctrl.keycode(1, code)) return null
      return { via: 'control' }
    }
    return null
  }

  // A hidden panel must not stop another panel's stream. At most one device
  // per stream type per socket; release every subscription on disconnect.
  subscribe(ws, type, serial, on, opts = {}) {
    const own = this.subscriptions.get(ws)
    if (!own || !serial) return
    const old = own.get(type)
    if (old && old !== serial && on) this.subscribe(ws, type, old, false)
    // Forget delivery even if other panels keep this device's stream alive.
    if (old === serial && type === 'screen') this.screenLoops.get(serial)?.delivered?.delete(ws)
    if (old === serial && type === 'video') this.videoStreams.get(serial)?.synced?.delete(ws)
    if (!on) {
      if (old !== serial) return
      own.delete(type)
      if (type === 'events') this.resetGap(ws, serial, 'elines')
      if ([...this.subscriptions.values()].some(other => other.get(type) === serial)) return
    } else {
      if (this.devices.get(serial)?.state !== 'device') return
      own.set(type, serial)
    }
    if (type === 'events') this.setEvents(serial, on)
    if (type === 'screen') this.setScreen(serial, on)
    if (type === 'video') void this.setVideo(serial, on, opts, ws)
  }

  disconnect(ws) {
    this.clients.delete(ws)
    this.logGaps.delete(ws)
    for (const [type, serial] of this.subscriptions.get(ws) ?? []) this.subscribe(ws, type, serial, false)
    this.subscriptions.delete(ws)
  }

  async setVideo(serial, on, opts = {}, viewer = null) {
    if (!on) {
      this.videoRequests.delete(serial)
      const existing = this.videoStreams.get(serial)
      if (existing !== undefined) {
        existing.stop()
        this.videoStreams.delete(serial)
      }
      this.broadcast({ type: 'video-state', serial, running: false })
      return
    }
    const baseSize = typeof opts.size === 'string' && /^\d{2,4}x\d{2,4}$/.test(opts.size) ? opts.size : '540x1200'
    const ticket = Symbol()
    this.videoRequests.set(serial, ticket)
    const size = await this.orientedSize(serial, baseSize)
    if (this.disposed || this.videoRequests.get(serial) !== ticket) return
    const existing = this.videoStreams.get(serial)
    const bitRate = Math.min(Math.max(Number(opts.bitRate) || 2500000, 200000), 20000000)
    if (existing !== undefined) {
      if (existing.opts.bitRate === bitRate && (existing.opts.size === size || existing.opts.size === size.split('x').reverse().join('x'))) {
        if (viewer && existing.keyFrame && !existing.synced?.has(viewer)) {
          this.broadcastBinary({ type: 'svideo', serial, key: true, ts: Date.now() }, existing.keyFrame, viewer)
        }
        return
      }
      existing.stop()
      this.videoStreams.delete(serial)
    }
    if (this.adb === null || this.devices.get(serial)?.state !== 'device') {
      this.broadcast({ type: 'video-state', serial, running: false, error: 'device not attached' })
      return
    }
    const stream = new VideoStream(this.adb, serial, { size, bitRate, baseSize }, {
      onFrame: (frame, key) => {
        if (this.videoStreams.get(serial) !== stream) return
        // A cached IDR can seed a new viewer only while no deltas have intervened.
        stream.keyFrame = key ? frame : null
        this.broadcastBinary({ type: 'svideo', serial, key, ts: Date.now() }, frame)
      },
      onInit: (init) => {
        stream.keyFrame = null
        stream.initFrame = { type: 'svideo-init', serial, codec: init.codec, avcC: init.avcC.toString('base64'), size: stream.opts.size }
      },
      onState: (state) => this.broadcast({ type: 'video-state', serial, size: stream.opts.size, bitRate, display: this.displaySnapshot()[serial], ...state }),
    })
    this.videoStreams.set(serial, stream)
    stream.start()
    this.broadcast({ type: 'video-state', serial, running: true, size, bitRate })
  }

  /** Live encoder stats per device (fps / Mbps / active tier). */
  videoStats() {
    const out = {}
    for (const [serial, stream] of this.videoStreams) out[serial] = stream.stats()
    return out
  }

  /** Broadcast a binary frame: 4-byte header length + JSON header + payload. */
  broadcastBinary(header, payload, viewer = null) {
    const { serial } = header
    const video = header.type === 'svideo'
    const stream = (video ? this.videoStreams : this.screenLoops).get(serial)
    if (!stream) return
    if (video) {
      if (!stream.initFrame) return
      stream.synced ??= new WeakMap() // ws -> encoder config of last successfully delivered key
    } else if (!stream.lastPng?.equals(payload)) {
      // Each capture retries only missing viewers. Never queue an old picture per viewer.
      stream.lastPng = payload
      stream.delivered = new WeakSet()
    }
    let frame
    for (const ws of this.clients) {
      if (viewer && ws !== viewer) continue
      if (this.subscriptions.get(ws)?.get(video ? 'video' : 'screen') !== serial) continue
      if (ws.readyState !== WebSocket.OPEN) continue
      if (!video && stream.delivered.has(ws)) continue
      const needsInit = video && stream.synced.get(ws) !== stream.initFrame
      if (ws.bufferedAmount <= 4 * 1024 * 1024 && (!needsInit || header.key === true)) {
        if (!frame) {
          const headerBuf = Buffer.from(JSON.stringify(header), 'utf8')
          frame = Buffer.alloc(4 + headerBuf.length + payload.length)
          frame.writeUInt32BE(headerBuf.length, 0)
          headerBuf.copy(frame, 4)
          payload.copy(frame, 4 + headerBuf.length)
        }
        try {
          // Keep decoder config and its first IDR ordered, under the same pressure gate.
          if (needsInit) ws.send(JSON.stringify(stream.initFrame))
          ws.send(frame)
          if (needsInit) stream.synced.set(ws, stream.initFrame)
          if (!video) stream.delivered.add(ws)
          continue
        } catch { /* retry screenshot or wait for the next video key */ }
      }
      // One small notice per gap arms the panel's fallback if the encoder goes idle.
      if (video && stream.synced.delete(ws)) {
        try { ws.send(JSON.stringify({ type: 'svideo-gap', serial })) } catch { /* closed */ }
      }
    }
  }

  /** Snapshot of the device list (for routes and the browser). */
  deviceList() {
    return [...this.devices.values()]
  }

  /** Recent buffered entries of a device, newest-last. */
  recent(serial, lines = 200, level = '', filter = '', pids = null, minLevel = false) {
    const buffer = this.buffers.get(serial) ?? []
    return logTail(buffer, lines, level, filter, pids, minLevel)
  }

  packageFor(serial) { return this.packageFilters.get(serial) ?? this.currentPackage }

  setPackage(serial, pkg) {
    if (pkg && !/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/.test(pkg)) throw new Error('包名格式不正确')
    if (serial) this.packageFilters.set(serial, pkg)
    else {
      this.currentPackage = pkg
      this.packageFilters.clear()
    }
    this.broadcast({ type: 'package', serial, package: pkg })
  }

  /** Map a package name to its running pids on a device ([] when not running). */
  async pidsOfPackage(serial, packageName) {
    if (this.adb === null || !/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/.test(packageName)) return []
    const list = await runAdb(this.adb, ['-s', serial, 'shell', 'ps -A -o PID,NAME'], 5000)
    if (list && /^\s*PID\s+NAME\s*$/m.test(list)) return packagePids(list, packageName)
    const output = await runAdb(this.adb, ['-s', serial, 'shell', 'pidof', packageName], 8000)
    if (output === null) return []
    return output.split(/\s+/).map((s) => Number.parseInt(s, 10)).filter((n) => Number.isInteger(n) && n > 0)
  }

  resetGap(ws, serial, type) {
    const gaps = this.logGaps.get(ws)
    const gap = gaps?.get(serial)
    if (!gap) return
    gap[type] = 0
    if (!gap.lines && !gap.elines) gaps.delete(serial)
    if (!gaps.size) this.logGaps.delete(ws)
  }

  // The last batch may be the one that was skipped. Don't wait for more log traffic.
  scheduleGapReport() {
    if (this.gapTimer || !this.logGaps.size || this.disposed) return
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null
      for (const [ws, gaps] of this.logGaps) {
        if (ws.readyState === WebSocket.OPEN) {
          for (const [serial, gap] of gaps) {
            if (ws.bufferedAmount > 1024 * 1024) break
            try { ws.send(JSON.stringify(gap)) } catch { break }
            gaps.delete(serial)
          }
          if (gaps.size) continue
        }
        this.logGaps.delete(ws)
      }
      this.scheduleGapReport()
    }, 250)
    this.gapTimer.unref()
  }

  /** Serialize once, only if at least one panel can receive this frame. */
  broadcast(frame) {
    let payload
    for (const ws of this.clients) {
      if (frame.type === 'elines' && this.subscriptions.get(ws)?.get('events') !== frame.serial) continue
      if (ws.readyState !== WebSocket.OPEN) continue
      if (ws.bufferedAmount > 1024 * 1024) {
        if (frame.type === 'lines' || frame.type === 'elines') {
          let gaps = this.logGaps.get(ws)
          if (!gaps) this.logGaps.set(ws, gaps = new Map())
          let gap = gaps.get(frame.serial)
          if (!gap) gaps.set(frame.serial, gap = { type: 'log-gap', serial: frame.serial, lines: 0, elines: 0 })
          gap[frame.type] += frame.entries.length
          this.scheduleGapReport()
        }
        continue
      }
      payload ??= JSON.stringify(frame)
      try { ws.send(payload) } catch { /* closed */ }
    }
  }
}

/** -------------------------------------------------------------- routes */

const API_BASE = '/api/dsh-logcat'

function isLoopbackRequest(req) {
  const address = req.socket?.remoteAddress ?? ''
  const host = req.headers?.host ?? ''
  const okAddress = address === '::1' || address === '127.0.0.1' || address.startsWith('::ffff:127.') || address.startsWith('127.')
  if (!okAddress) return false
  let hostUrl
  try { hostUrl = new URL('http://' + host) } catch { return false }
  if (hostUrl.hostname !== 'localhost' && !hostUrl.hostname.startsWith('127.')) return false
  return true
}

function writeJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'referrer-policy': 'no-referrer' })
  res.end(JSON.stringify(body))
}

// Only an oversized body returns undefined: the 413 has already been sent.
async function readSmallJson(req, res) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk)
    if (bytes > 64 * 1024) { writeJson(res, 413, { error: 'body too large' }); return }
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return {} }
}

/** The one WebSocket server for logcat fan-out. */
const streamWss = new WebSocketServer({ noServer: true })

/** Named Android keycodes shared by the input_keyevent tool and panel key buttons. */
const KEYCODES = {
  home: 3, back: 4, dial: 5, endcall: 6, volume_up: 24, volume_down: 25, power: 26, camera: 27, clear: 28,
  dpad_up: 19, dpad_down: 20, dpad_left: 21, dpad_right: 22, enter: 66, tab: 61, delete: 67, escape: 111,
  space: 62, backspace: 67, menu: 82, recents: 187, app_switch: 187, wakeup: 224, sleep: 223, search: 84,
}

/**
 * Directory the 文件 tab opens on. /data/local/tmp is where pushed artifacts live
 * (scrcpy-server, frida-server, samples) and it is readable and writable by `shell`, so it
 * makes the useful landing spot — but it is only the *start*, not a fence: the browser can
 * walk up to / and back down anywhere the shell user can read.
 */
const FILE_ROOT = '/data/local/tmp'

/**
 * Validate a device directory path.
 *
 * The path is passed to `ls` through adb, so it must not be able to become a different
 * command: only printable path characters, no traversal, no shell metacharacters. Anywhere
 * the `shell` user may read is allowed (including /), because the device's own permissions
 * are the real boundary — the panel just must not be trickable into shell injection.
 */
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

/** Parent of a device path; '' at /. */
function remoteParent(dir) {
  if (dir === '/') return ''
  const at = dir.lastIndexOf('/')
  return at <= 0 ? '/' : dir.slice(0, at)
}

/**
 * Whether the device has a working `su`.
 *
 * Cached per serial for a minute: the probe costs a round-trip and the answer only changes
 * when the user installs or removes root. The panel shows a checkbox backed by this, so the
 * user is never offered a root toggle that cannot work.
 */
const rootCache = new Map()

export async function detectRoot(engine, serial) {
  const cached = rootCache.get(serial)
  const now = Date.now()
  if (cached !== undefined && now - cached.at < 60000) return cached
  let available = false
  if (engine.adb !== null) {
    const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', 'su -c id 2>/dev/null'], 8000)
    available = result.ok === true && /\buid=0\b/.test(result.stdout ?? '')
  }
  const record = { at: now, available }
  rootCache.set(serial, record)
  return record
}

/**
 * List one directory on the device.
 *
 * Uses `ls -la` rather than `ls -la --color=never` because busybox/toybox differ across
 * Android versions; parseLsLong accepts the long layout and ignores anything else.
 *
 * `useRoot` routes the command through `su -c`, which is what makes /data and other
 * shell-inaccessible trees readable — but only when the device actually has su, otherwise
 * the caller is told so instead of getting a bare "Permission denied".
 */
export async function listRemoteDir(engine, serial, dir, useRoot = false) {
  const safe = safeRemoteDir(dir)
  if (safe === null) return { dir: FILE_ROOT, root: FILE_ROOT, start: FILE_ROOT, parent: remoteParent(FILE_ROOT), entries: [], error: 'invalid directory' }
  const command = useRoot ? `su -c 'ls -la ${safe}' 2>&1` : `ls -la ${safe} 2>&1`
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', command], 15000)
  const out = result.stdout ?? ''
  if (!result.ok || /No such file|Permission denied|Not a directory|inaccessible/.test(out)) {
    // Keep the requested directory and its parent: a failed listing must still let the
    // panel navigate back out instead of stranding the user there.
    const denied = /Permission denied|inaccessible/.test(out)
    return {
      dir: safe,
      root: FILE_ROOT,
      start: FILE_ROOT,
      parent: remoteParent(safe),
      entries: [],
      // A permission failure is not an error the user can fix by retrying: name it as such
      // so the panel can show "无权限（需 root）" instead of a raw shell message.
      error: denied ? `permission denied: ${safe}` : (out.trim().slice(0, 200) || `ls failed (exit ${result.code})`),
      denied,
    }
  }
  return {
    dir: safe,
    // The tab opens on FILE_ROOT but is not fenced to it: `start` tells the panel where to
    // return to, `parent` walks toward / and is empty only at the filesystem root itself.
    root: FILE_ROOT,
    start: FILE_ROOT,
    parent: remoteParent(safe),
    entries: parseLsLong(out),
  }
}

/** Parse one `ls -la` symlink cell: "name -> target". */
function splitSymlink(name) {
  const at = name.indexOf(' -> ')
  return at < 0 ? { name, linkTarget: '' } : { name: name.slice(0, at), linkTarget: name.slice(at + 4) }
}

/**
 * Parse `ls -la` output into entries.
 *
 * Kept pure and exported so the layout can be verified against captured device output
 * without a device attached. Skips the "total N" header, the . / .. rows, and any line
 * that does not match the long layout.
 */
export function parseLsLong(out) {
  const entries = []
  for (const line of String(out ?? '').split(/\r?\n/)) {
    if (line.trim() === '' || /^total\s+\d+/i.test(line)) continue
    // type perms links owner group size date time name…
    const m = /^([\-dlbcps])([rwxsStT\-]{9})\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.*)$/.exec(line)
    if (m === null) continue
    const { name, linkTarget } = splitSymlink(m[9])
    if (name === '.' || name === '..') continue
    entries.push({
      name,
      kind: m[1] === 'd' ? 'dir' : m[1] === 'l' ? 'link' : m[1] === '-' ? 'file' : 'other',
      perms: m[1] + m[2],
      links: Number.parseInt(m[3], 10),
      owner: m[4],
      group: m[5],
      size: Number.parseInt(m[6], 10),
      mtime: `${m[7]} ${m[8]}`,
      linkTarget,
    })
  }
  // Directories first, then links, then files, each alphabetically — the order a file manager shows.
  entries.sort((a, b) => {
    const rank = (e) => (e.kind === 'dir' ? 0 : e.kind === 'link' ? 1 : 2)
    const d = rank(a) - rank(b)
    return d !== 0 ? d : a.name.localeCompare(b.name)
  })
  return entries
}

/** Shared `ps -A` listing (used by proc_list tool and the /processes route). */
export async function listProcesses(engine, serial, needle) {
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', 'ps -A -o PID,PPID,USER,NAME'], 20000)
  const processes = []
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/.exec(line)
    if (m === null) continue
    const name = m[4]
    if (needle !== '' && !name.toLowerCase().includes(needle)) continue
    processes.push({ pid: Number.parseInt(m[1], 10), ppid: Number.parseInt(m[2], 10), user: m[3], name })
  }
  return processes
}

/**
 * Display names for packages the shell cannot give us a label for.
 *
 * `adb shell` exposes no PackageManager label API (`pm list packages` prints names
 * only), so the app browser resolves names from this table first and falls back to a
 * prettified package name. Keep the third-party entries to the popular CN apps and the
 * system entries to AOSP + ColorOS components people actually open.
 */
const APP_LABELS = {
  // AOSP / ColorOS system
  'com.android.settings': '设置',
  'com.android.settings.intelligence': '设置建议',
  'com.android.systemui': '系统界面',
  'com.android.launcher3': '启动器',
  'com.android.launcher': '启动器',
  'com.oppo.launcher': '桌面',
  'com.coloros.launcher': '桌面',
  'com.android.phone': '电话',
  'com.android.dialer': '拨号',
  'com.android.contacts': '联系人',
  'com.android.mms': '信息',
  'com.android.messaging': '信息',
  'com.android.calendar': '日历',
  'com.android.deskclock': '时钟',
  'com.android.camera': '相机',
  'com.android.camera2': '相机',
  'com.oplus.camera': '相机',
  'com.coloros.gallery3d': '相册',
  'com.android.gallery3d': '图库',
  'com.android.documentsui': '文件',
  'com.coloros.filemanager': '文件管理',
  'com.android.music': '音乐',
  'com.coloros.music': '音乐',
  'com.android.providers.downloads.ui': '下载',
  'com.android.vending': 'Google Play 商店',
  'com.google.android.gms': 'Google Play 服务',
  'com.google.android.gsf': 'Google 服务框架',
  'com.android.chrome': 'Chrome',
  'com.android.email': '电子邮件',
  'com.android.calculator2': '计算器',
  'com.oplus.calculator': '计算器',
  'com.android.bluetooth': '蓝牙',
  'com.android.nfc': 'NFC',
  'com.android.shell': 'Shell',
  'com.android.providers.media': '媒体存储',
  'com.android.permissioncontroller': '权限控制器',
  'com.android.inputmethod.latin': 'Android 键盘',
  'com.oplus.securitykeyboard': '安全键盘',
  'com.android.webview': 'Android System WebView',
  'com.android.vpndialogs': 'VPN',
  'com.coloros.wirelesssettings': '无线连接',
  'com.oplus.wirelesssettings': '无线连接',
  'com.android.storagemanager': '存储',
  'com.android.emergency': '紧急信息',
  'com.android.traceur': '系统跟踪',
  'com.android.development': '开发者工具',
  'com.android.managedprovisioning': '工作资料设置',
  'com.coloros.oppopods': '耳机',
  'com.oplus.eyeprotect': '护眼',
  'com.oplus.appdetail': '应用信息',
  'com.oplus.engineermode': '工程模式',
  // Popular third-party apps
  'com.tencent.mm': '微信',
  'com.tencent.mobileqq': 'QQ',
  'com.tencent.tim': 'TIM',
  'com.tencent.wework': '企业微信',
  'com.tencent.mtt': 'QQ 浏览器',
  'com.tencent.qqmusic': 'QQ 音乐',
  'com.tencent.qqlive': '腾讯视频',
  'com.tencent.qqmail': 'QQ 邮箱',
  'com.tencent.weread': '微信读书',
  'com.tencent.ig': 'PUBG MOBILE',
  'com.tencent.lolm': '英雄联盟手游',
  'com.tencent.tmgp.sgame': '王者荣耀',
  'com.tencent.tmgp.pubgmhd': '和平精英',
  'com.eg.android.AlipayGphone': '支付宝',
  'com.alibaba.android.rimet': '钉钉',
  'com.taobao.taobao': '淘宝',
  'com.tmall.wireless': '天猫',
  'com.aliyun.tongyi': '通义',
  'com.jingdong.app.mall': '京东',
  'com.xunmeng.pinduoduo': '拼多多',
  'com.sankuai.meituan': '美团',
  'com.meituan': '美团',
  'com.dianping.v1': '大众点评',
  'com.sina.weibo': '微博',
  'com.xingin.xhs': '小红书',
  'tv.danmaku.bili': '哔哩哔哩',
  'com.zhihu.android': '知乎',
  'com.douban.frodo': '豆瓣',
  'com.netease.cloudmusic': '网易云音乐',
  'com.netease.newsreader.activity': '网易新闻',
  'com.ss.android.ugc.aweme': '抖音',
  'com.ss.android.ugc.aweme.lite': '抖音极速版',
  'com.ss.android.article.news': '今日头条',
  'com.smile.gifmaker': '快手',
  'com.baidu.searchbox': '百度',
  'com.baidu.BaiduMap': '百度地图',
  'com.baidu.netdisk': '百度网盘',
  'com.autonavi.minimap': '高德地图',
  'com.UCMobile': 'UC 浏览器',
  'com.quark.browser': '夸克',
  'com.qiyi.video': '爱奇艺',
  'com.youku.phone': '优酷',
  'com.hunantv.imgo.activity': '芒果 TV',
  'com.kugou.android': '酷狗音乐',
  'com.unionpay': '云闪付',
  'com.icbc': '中国工商银行',
  'com.bankcomm.Bankcomm': '交通银行',
  'com.chinamworld.main': '中国建设银行',
  'com.antfortune.wealth': '蚂蚁财富',
  'com.hexin.plat.android': '同花顺',
  'com.youdao.dict': '有道词典',
  'com.tencent.docs': '腾讯文档',
  'com.microsoft.office.officehubrow': 'Office',
  'com.alicloud.databox': '阿里云盘',
}

/** Package segments too generic to become a display name on their own. */
const GENERIC_LABEL_SEGMENTS = new Set([
  'com', 'org', 'net', 'cn', 'io', 'android', 'google', 'oplus', 'oppo', 'coloros',
  'app', 'apps', 'application', 'client', 'mobile', 'phone', 'lite', 'main', 'service',
  'services', 'core', 'ui', 'theme', 'plugin', 'provider', 'platform', 'oneplus', 'heytap',
])

/**
 * Resolve a display name for one package: the curated table first, then a readable
 * form of the last meaningful package segments (`com.example.my_app` → "My App").
 * @param pkg - Package name.
 * @returns Display name, never empty.
 */
export function appLabel(pkg) {
  const known = APP_LABELS[pkg]
  if (known !== undefined) return known
  const parts = pkg.split('.').filter((part) => part !== '')
  const words = []
  for (let index = parts.length - 1; index >= 0 && words.length < 2; index -= 1) {
    if (GENERIC_LABEL_SEGMENTS.has(parts[index].toLowerCase())) continue
    words.unshift(parts[index])
  }
  const fallback = words.length > 0 ? words : [parts[parts.length - 1] ?? pkg]
  const text = fallback.join(' ')
    .replace(/[_.]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
  if (text === '') return pkg
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Per-device app-list cache: `adb shell` round trips are the expensive part. */
const APPS_CACHE = new Map()
const cachedIdentity = createIdentityCache()
const SCRCPY_SHA256 = createHash('sha256').update(Buffer.from(SCRCPY_SERVER_BASE64, 'base64')).digest('hex')

// The bundled server can ask Android for localized launcher labels without
// installing an APK. Unlisted packages keep their original fallback labels.
export function parseLauncherLabels(output) {
  const labels = new Map()
  for (const line of output.split(/\r?\n/)) {
    const hit = /^\s*[*-]\s+(.+?)\s+([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)\s*$/.exec(line)
    if (hit && hit[1].trim() && hit[1].length <= 160) labels.set(hit[2], hit[1].trim())
  }
  return labels
}

async function launcherLabels(adb, serial) {
  const command = `test "$(sha256sum ${REMOTE_SCRCPY_JAR} 2>/dev/null | cut -d ' ' -f 1)" = '${SCRCPY_SHA256}' && ` +
    `CLASSPATH=${REMOTE_SCRCPY_JAR} app_process / com.genymobile.scrcpy.Server ${SCRCPY_SERVER_VERSION} list_apps=true cleanup=false log_level=info`
  const result = await runAdbFull(adb, ['-s', serial, 'shell', command], 6000)
  return result.ok ? parseLauncherLabels(result.stdout) : new Map()
}

/**
 * List every package visible to user 0, with its system/disabled flags.
 *
 * One shell round trip carries three listings (all / system / disabled) behind
 * section markers, because each `cmd package list packages` call costs a separate
 * adb handshake on this transport.
 * @param engine - adb engine.
 * @param serial - Device serial.
 * @param options - `force` bypasses the 45 s cache.
 * @returns Apps plus counts, and whether the result came from the cache.
 */
export async function listInstalledApps(engine, serial, { force = false } = {}) {
  const cached = APPS_CACHE.get(serial)
  if (!force && cached !== undefined && Date.now() - cached.at < 45000) {
    return { ...cached, cached: true }
  }
  const script = [
    'echo @@ALL',
    'cmd package list packages --user 0 --show-versioncode 2>/dev/null || pm list packages --user 0 2>/dev/null',
    'echo @@SYS',
    'cmd package list packages --user 0 -s 2>/dev/null',
    'echo @@DIS',
    'cmd package list packages --user 0 -d 2>/dev/null',
  ].join('; ')
  const [result, labels] = await Promise.all([
    runAdbFull(engine.adb, ['-s', serial, 'shell', script], 30000),
    launcherLabels(engine.adb, serial),
  ])
  const sections = { all: [], sys: [], dis: [] }
  let current = null
  for (const raw of (result.stdout ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '@@ALL') { current = 'all'; continue }
    if (line === '@@SYS') { current = 'sys'; continue }
    if (line === '@@DIS') { current = 'dis'; continue }
    if (current !== null && line.startsWith('package:')) sections[current].push(line)
  }
  const names = (lines) => new Set(lines.map((line) => line.slice('package:'.length).trim().split(/\s+/)[0]).filter((name) => name !== ''))
  const systemSet = names(sections.sys)
  const disabledSet = names(sections.dis)
  const seen = new Set()
  const apps = []
  for (const line of sections.all) {
    const match = /^package:(\S+?)(?:\s+versionCode:(\d+))?(?:\s|$)/.exec(line)
    if (match === null) continue
    const pkg = match[1]
    if (!/^[A-Za-z0-9_.]+$/.test(pkg) || seen.has(pkg)) continue
    seen.add(pkg)
    apps.push({
      package: pkg,
      label: labels.get(pkg) ?? appLabel(pkg),
      labelSource: labels.has(pkg) ? 'device' : 'fallback',
      versionCode: match[2] !== undefined ? Number.parseInt(match[2], 10) : null,
      system: systemSet.has(pkg),
      disabled: disabledSet.has(pkg),
    })
  }
  if (apps.length === 0 && !result.ok) throw new Error('package listing failed: ' + (result.stderr ?? '').slice(0, 200))
  apps.sort((left, right) => (left.system === right.system
    ? left.label.localeCompare(right.label, 'zh')
    : left.system ? 1 : -1))
  const payload = {
    apps,
    counts: {
      total: apps.length,
      system: apps.filter((app) => app.system).length,
      thirdParty: apps.filter((app) => !app.system).length,
      disabled: apps.filter((app) => app.disabled).length,
    },
    at: Date.now(),
    cached: false,
  }
  APPS_CACHE.set(serial, payload)
  return payload
}

/** Drop one device's cached app list (after install/uninstall/disable). */
export function invalidateAppCache(serial) {
  APPS_CACHE.delete(serial)
}

/**
 * Read one package's install facts from `dumpsys package` + `pm path` + `pidof`.
 * @param engine - adb engine.
 * @param serial - Device serial.
 * @param pkg - Package name (validated by the caller).
 * @returns The parsed facts.
 */
export async function appDetail(engine, serial, pkg) {
  const script = [
    `dumpsys package '${pkg}' 2>/dev/null | sed -n '/^Packages:/,/^$/p' | head -60`,
    'echo @@PATH',
    `pm path '${pkg}' 2>/dev/null`,
    'echo @@PID',
    `pidof '${pkg}' 2>/dev/null`,
    'echo @@DIS',
    `pm list packages --user 0 -d 2>/dev/null | grep -m1 "package:${pkg}$"`,
    'echo @@SYS',
    `pm list packages --user 0 -s 2>/dev/null | grep -m1 "package:${pkg}$"`,
  ].join('; ')
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', script], 20000)
  const out = result.stdout ?? ''
  const field = (pattern) => pattern.exec(out)?.[1]?.trim()
  const pathSection = /@@PATH\r?\n([\s\S]*?)@@PID/.exec(out)?.[1]?.trim() ?? ''
  const pidSection = /@@PID\r?\n([\s\S]*?)@@DIS/.exec(out)?.[1]?.trim() ?? ''
  const installer = field(/^\s+installerPackageName=(\S+)/m) ?? null
  return {
    package: pkg,
    versionName: field(/^\s+versionName=(\S+)/m) ?? null,
    versionCode: field(/^\s+versionCode=(\d+)/m) ?? null,
    codePath: field(/^\s+codePath=(\S+)/m) ?? null,
    dataDir: field(/^\s+dataDir=(\S+)/m) ?? null,
    installer: installer === 'null' ? null : installer,
    firstInstallTime: field(/^\s+(?:timeStamp|firstInstallTime)=(.+)$/m) ?? null,
    lastUpdateTime: field(/^\s+lastUpdateTime=(.+)$/m) ?? null,
    flags: field(/^\s+pkgFlags=\[(.+)\]/m) ?? null,
    minSdk: field(/versionCode=\d+\s+minSdk=(\d+)/m) ?? null,
    targetSdk: field(/minSdk=\d+\s+targetSdk=(\d+)/m) ?? null,
    abi: field(/^\s+primaryCpuAbi=(\S+)/m) ?? null,
    /** Short certificate hashes `dumpsys` prints; enough to compare builds. */
    signatures: (() => {
      const match = /signatures:\[([^\]]*)\]/.exec(out)
      if (match === null) return []
      return match[1].split(',').map((hash) => hash.trim()).filter((hash) => hash !== '').slice(0, 4)
    })(),
    path: /package:(\S+)/.exec(pathSection)?.[1] ?? null,
    pid: /^\d+/.exec(pidSection)?.[0] ?? null,
    system: /@@SYS\r?\npackage:/.test(out),
    disabled: /@@DIS\r?\npackage:/.test(out),
  }
}

/**
 * Run one package action through the shell.
 * @param engine - adb engine.
 * @param serial - Device serial.
 * @param pkg - Package name (validated by the caller).
 * @param action - launch / stop / uninstall / disable / enable / clear.
 * @returns Success plus the command's own output.
 */
export async function appAction(engine, serial, pkg, action) {
  const commands = {
    launch: `monkey -p '${pkg}' -c android.intent.category.LAUNCHER 1`,
    stop: `am force-stop '${pkg}'`,
    uninstall: `pm uninstall --user 0 '${pkg}'`,
    disable: `pm disable-user --user 0 '${pkg}'`,
    enable: `pm enable '${pkg}'`,
    clear: `pm clear '${pkg}'`,
  }
  const command = commands[action]
  if (command === undefined) throw new Error('unknown action: ' + action)
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', command], 30000)
  const output = ((result.stdout ?? '') + (result.stderr ?? '')).trim().slice(0, 2000)
  // Every one of these commands reports failure in text rather than in the exit code.
  const failed = /error|exception|failed|\bfailure\b|cannot|unable|not found|unknown|monkey aborted/i.test(output)
  return { ok: result.ok && !failed, output }
}

/**
 * Read a package's requested permissions and whether each is currently granted.
 *
 * `dumpsys package` is the only shell surface that lists them; the "requested" block
 * names the permissions while the "install"/"runtime permissions" blocks carry the
 * granted bit, so the two are merged here. Granted entries sort last to keep the
 * actionable (ungranted) ones on top.
 * @param engine - adb engine.
 * @param serial - Device serial.
 * @param pkg - Package name (validated by the caller).
 * @returns Permissions with their granted state.
 */
export async function appPermissions(engine, serial, pkg) {
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', `dumpsys package '${pkg}' 2>/dev/null`], 20000)
  return parsePermissions(result.stdout ?? '')
}

/**
 * Parse the requested/granted permission blocks out of one `dumpsys package` dump.
 * @param out - Raw dumpsys output.
 * @returns Permissions, with granted entries sorted last.
 */
function parsePermissions(out) {
  const block = (title) => {
    const pattern = new RegExp('(?:^|\\n)\\s*' + title + ':[^\\n]*\\n((?:[ \\t]+[^\\n]*\\n?)+)')
    const match = pattern.exec(out)
    if (match === null) return []
    return match[1].split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  }
  const granted = new Set()
  for (const title of ['install permissions', 'runtime permissions']) {
    for (const line of block(title)) {
      const match = /^([A-Za-z0-9_.]+):\s*granted=(true|false)/.exec(line)
      if (match !== null && match[2] === 'true') granted.add(match[1])
    }
  }
  const seen = new Set()
  const permissions = []
  for (const line of block('requested permissions')) {
    const name = line.replace(/:.*$/, '').trim()
    if (!/^[A-Za-z0-9_.]+$/.test(name) || seen.has(name)) continue
    seen.add(name)
    permissions.push({ name, granted: granted.has(name), runtime: name.startsWith('android.permission.') })
  }
  permissions.sort((left, right) => (left.granted === right.granted
    ? left.name.localeCompare(right.name)
    : left.granted ? 1 : -1))
  return permissions
}

/**
 * Parse the Activity / Service / Receiver / Provider resolver tables for one package.
 * @param out - Raw `dumpsys package <pkg>` output.
 * @param pkg - Package name, used to filter the tables and shorten component names.
 * @returns Component lists per kind.
 */
function parseComponents(out, pkg) {
  const groups = { activity: new Set(), service: new Set(), receiver: new Set(), provider: new Set() }
  let current = null
  for (const raw of out.split(/\r?\n/)) {
    const header = /^\s*(Activity|Service|Receiver|Provider) Resolver Table:/.exec(raw)
    if (header !== null) { current = header[1].toLowerCase(); continue }
    if (current === null) continue
    const match = /([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)\s+filter/.exec(raw)
    if (match === null || match[1] !== pkg) continue
    const name = match[2].startsWith('.') ? match[2] : '.' + match[2].replace(pkg, '')
    groups[current].add(name)
  }
  const list = (set) => [...set].sort().slice(0, 500)
  return {
    activities: list(groups.activity),
    services: list(groups.service),
    receivers: list(groups.receiver),
    providers: list(groups.provider),
  }
}

/**
 * Everything the right-hand pane needs for one package: permissions (and whether they are
 * editable — `pm grant/revoke` requires root on most devices), plus the component lists.
 * Runs a single dumpsys for both.
 * @param engine - adb engine.
 * @param serial - Device serial.
 * @param pkg - Package name (validated by the caller).
 * @returns Permissions, editability and components.
 */
export async function appExtra(engine, serial, pkg) {
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', `dumpsys package '${pkg}' 2>/dev/null`], 30000)
  const out = result.stdout ?? ''
  const root = await detectRoot(engine, serial)
  return {
    permissions: parsePermissions(out),
    editable: root.available === true,
    components: parseComponents(out, pkg),
  }
}

/**
 * Summarize an APK's zip entries: category counts/sizes plus the largest files.
 * `unzip -l` runs on the device, so a 450 MB APK costs one listing, not a pull.
 * @param engine - adb engine.
 * @param serial - Device serial.
 * @param pkg - Package name (validated by the caller).
 * @returns Entry count, total size, per-category totals and the largest entries.
 */
export async function appApkContents(engine, serial, pkg) {
  const pathResult = await runAdbFull(engine.adb, ['-s', serial, 'shell', `pm path '${pkg}'`], 20000)
  const remote = /package:(\S+)/.exec(pathResult.stdout ?? '')?.[1]
  if (remote === undefined) throw new Error('package not installed: ' + pkg)
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', `unzip -l '${remote}' 2>/dev/null`], 40000)
  const out = result.stdout ?? ''
  const groups = new Map()
  const entries = []
  let total = 0
  for (const raw of out.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(.+?)\s*$/.exec(raw)
    if (match === null) continue
    const size = Number.parseInt(match[1], 10)
    const name = match[2]
    total += size
    entries.push({ name, size })
    const bucket = /^classes\d*\.dex$/.test(name) ? 'classes*.dex'
      : name.startsWith('lib/') ? name.split('/').slice(0, 2).join('/') + '/'
        : name.includes('/') ? name.slice(0, name.indexOf('/') + 1) : '(root)'
    const item = groups.get(bucket) ?? { name: bucket, count: 0, size: 0 }
    item.count += 1
    item.size += size
    groups.set(bucket, item)
  }
  const largest = entries.sort((left, right) => right.size - left.size).slice(0, 8)
  return {
    count: entries.length,
    totalSize: total,
    groups: [...groups.values()].sort((left, right) => right.size - left.size),
    largest,
  }
}

/**
 * Grant or revoke one runtime permission.
 * @param engine - adb engine.
 * @param serial - Device serial.
 * @param pkg - Package name (validated by the caller).
 * @param permission - Permission name (validated by the caller).
 * @param grant - true grants, false revokes.
 * @returns Success plus the command's own output.
 */
export async function setAppPermission(engine, serial, pkg, permission, grant) {
  // `pm grant/revoke` runs as the shell uid, which lacks GRANT/REVOKE_RUNTIME_PERMISSIONS on
  // stock Android: without root the call throws a SecurityException. Say so up front instead
  // of handing the user a stack trace.
  const root = await detectRoot(engine, serial)
  if (root.available !== true) {
    throw new Error('需要 root 才能修改运行时权限：本机 shell 没有 GRANT_RUNTIME_PERMISSIONS / REVOKE_RUNTIME_PERMISSIONS')
  }
  const command = `pm ${grant ? 'grant' : 'revoke'} '${pkg}' '${permission}'`
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', `su -c "${command}"`], 20000)
  const output = ((result.stdout ?? '') + (result.stderr ?? '')).trim().slice(0, 1000)
  const failed = /error|exception|failed|cannot|unable|unknown|not a changeable permission|SecurityException/i.test(output)
  return { ok: result.ok && !failed, output }
}

/**
 * Pull one package's base APK into a fresh temp directory.
 * @param engine - adb engine.
 * @param serial - Device serial.
 * @param pkg - Package name (validated by the caller).
 * @returns The local file, its temp directory (delete after streaming) and the remote path.
 */
export async function pullAppApk(engine, serial, pkg) {
  const pathResult = await runAdbFull(engine.adb, ['-s', serial, 'shell', `pm path '${pkg}'`], 20000)
  const remote = /package:(\S+)/.exec(pathResult.stdout ?? '')?.[1]
  if (remote === undefined) throw new Error('package not installed: ' + pkg)
  const dir = await fsp.mkdtemp(join(tmpdir(), 'dsh-logcat-apk-'))
  const local = join(dir, 'base.apk')
  await new Promise((resolve, reject) => {
    execFile(engine.adb, ['-s', serial, 'pull', remote, local], { timeout: 120000 }, (error) => {
      if (error === null) resolve(undefined)
      else reject(error)
    })
  })
  return { local, dir, remote }
}

/** Search /proc/<pid>/mem for a byte pattern. Throws Error with a friendly message on failure. */
export async function searchMemory(engine, serial, pid, pattern, max) {
  const bytes = pattern.startsWith('hex:')
    ? pattern.slice(4).replace(/\s+/g, '').match(/[0-9a-f]{2}/gi)?.map((b) => b.toLowerCase()) ?? []
    : [...Buffer.from(pattern, 'utf8')].map((b) => b.toString(16).padStart(2, '0'))
  if (bytes.length === 0) throw new Error('could not parse pattern into bytes')
  const printfArg = "\\x" + bytes.join("\\x")
  const sh = `grep -aob -F "$(printf '${printfArg}')" /proc/${pid}/mem 2>&1 | head -${max}`
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', sh], 30000)
  const out = result.stdout ?? ''
  if (!result.ok || /Permission denied|No such file|No such process/.test(out)) {
    throw new Error(`cannot search pid ${pid} memory (need root / debuggable app); output: ${out.slice(0, 200)}`)
  }
  const offsets = []
  for (const line of out.split(/\r?\n/)) {
    const m = /^(\d+):/.exec(line)
    if (m !== null) offsets.push(Number.parseInt(m[1], 10))
  }
  return { offsets, truncated: offsets.length >= max }
}

/** Dump raw memory at an address as od hex text. Throws Error with a friendly message on failure. */
export async function dumpMemory(engine, serial, pid, addr, len) {
  const sh = `dd if=/proc/${pid}/mem bs=1 skip=${addr} count=${len} of=/sdcard/dsh-mem.bin 2>/dev/null && od -A x -t x1 -v /sdcard/dsh-mem.bin && rm /sdcard/dsh-mem.bin || echo DSH_MEM_FAIL`
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', sh], 20000)
  if (!result.ok || result.stdout.includes('DSH_MEM_FAIL') || result.stdout.trim() === '') {
    throw new Error(`cannot read memory at 0x${addr.toString(16)} (need root / debuggable app); output: ${(result.stdout + result.stderr).slice(0, 200)}`)
  }
  return result.stdout.trim()
}

// Polling replaces device records, but a DeviceStream lasts for one connection.
// A reconnect with the same serial must not inherit a cached result or CPU baseline.
const statsByConnection = new WeakMap()

async function sharedStats(engine, serial) {
  const connection = engine.streams.get(serial) ?? engine.devices.get(serial)
  const hit = statsByConnection.get(connection)
  if (hit?.pending) return hit.pending
  const age = Date.now() - hit?.sampledAt
  if (age >= 0 && age < 2000) return hit
  const previous = age >= 0 && age <= 15000 ? hit : undefined
  const pending = collectStats(engine, serial, previous).then(stats => {
    if (connection !== (engine.streams.get(serial) ?? engine.devices.get(serial))) throw new Error('设备已断开')
    return stats
  })
  statsByConnection.set(connection, { pending })
  try {
    const stats = await pending
    statsByConnection.set(connection, stats)
    return stats
  } catch (error) {
    statsByConnection.delete(connection)
    throw error
  }
}

// Linux already accounts for guest time in user/nice. Only use the first eight
// counters, and treat idle and iowait as non-busy. Never use a boot-time average.
function busyPercent(before, after) {
  if (!before || !after || before.length !== after.length) return undefined
  let busy = 0, total = 0
  for (let i = 0; i < after.length; i++) {
    const delta = after[i] - before[i]
    if (delta < 0) return undefined
    if (i !== 3 && i !== 4) busy += delta
    total += delta
  }
  return total > 0 ? Math.round(100 * busy / total) : undefined
}

/** One adb round-trip for both the panel and the one-shot agent tool. */
async function collectStats(engine, serial, previous) {
  // On a cold start take two readings in the same shell. SELinux can deny
  // /proc/stat on retail devices; only those devices need the slower top.
  const probe = "head -1 /proc/stat 2>/dev/null | grep -E '^cpu([[:space:]]+[0-9]+){4,}[[:space:]]*$'"
  const cpuCommand = previous?.cpuTicks ? probe : `${probe} && sleep 0.2 && ${probe}`
  // /proc/net/dev lines are "iface: rx_bytes ... tx_bytes ..." with the counters padded by
  // runs of spaces, and the interface name carries a trailing colon. `tr -s ' '` alone does
  // not remove the LEADING spaces, so `cut -d' ' -f2` picked up the interface name instead
  // of the rx counter and every field shifted by one — the totals were simply wrong.
  //
  // Which interface: the one carrying the default route (wlan0 on Wi-Fi, rmnet_* on
  // cellular). Summing every interface mixes in dormant ones whose counters never reset, so
  // the "used" figure grew to gigabytes of traffic that is not on the active link.
  const sh = 'echo "model: $(getprop ro.product.model)"; echo "brand: $(getprop ro.product.brand)"; '
    + 'echo "rel: $(getprop ro.build.version.release)"; echo "sdk: $(getprop ro.build.version.sdk)"; '
    + 'echo "abi: $(getprop ro.product.cpu.abi)"; wm size; '
    + 'grep -E "^(MemTotal|MemFree|MemAvailable):" /proc/meminfo; '
    + 'dumpsys battery | grep -E "^[[:space:]]*(level|status):"; '
    + `${cpuCommand} || top -b -n 1 | head -8; `
    + 'stat -f -c "DSK %S %b %a" /data 2>/dev/null; '
    + "IF=$(ip route get 8.8.8.8 2>/dev/null | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p' | head -1); "
    + '[ -z "$IF" ] && IF=wlan0; '
    + "echo \"IFACE $IF\"; "
    + "sed 's/^ *//' /proc/net/dev | grep \"^$IF:\" "
    + "| awk -F'[: ]+' -v n=\"$IF\" '{print \"NET\", $2+0, $10+0}'"
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', sh], 20000)
  if (!result.ok || !result.stdout.trim()) throw new Error(result.stderr.trim() || '设备采样失败')
  const sampledAt = Date.now()
  const lines = (result.stdout ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  // `dumpsys battery` indents its fields ("  level: 100"), so match the trimmed line;
  // a startsWith('level') test against the raw line never matched and left these empty.
  const field = (prefix) => {
    const l = lines.find((x) => x.startsWith(prefix + ':'))
    return l?.slice(prefix.length + 1).trim() || undefined
  }
  const kb = (prefix) => {
    const v = field(prefix)
    if (v === undefined) return undefined
    const n = Number(v.replace(/\s*kB$/, ''))
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }
  const totalMemKb = kb('MemTotal') ?? 0
  const freeMemKb = kb('MemFree')
  const reportedAvailable = kb('MemAvailable')
  const availableMemKb = reportedAvailable <= totalMemKb ? reportedAvailable : undefined
  const available = availableMemKb ?? freeMemKb
  const usedMemKb = totalMemKb > 0 && available <= totalMemKb ? totalMemKb - available : undefined

  const ticks = lines.filter(l => /^cpu\s+/.test(l)).map(l => l.split(/\s+/).slice(1, 9).map(Number))
    .filter(row => row.length >= 4 && row.every(n => Number.isSafeInteger(n) && n >= 0))
  const cpuTicks = ticks.at(-1)
  const gap = sampledAt - previous?.sampledAt
  const baseline = ticks.at(-2) ?? (gap > 0 && gap <= 15000 ? previous.cpuTicks : undefined)
  let cpuPct = busyPercent(baseline, cpuTicks)
  // Android top reports aggregate capacity (e.g. 800%cpu on eight cores).
  const top = lines.find(l => /^[\d.]+%cpu\b/i.test(l) && /%idle\b/i.test(l))
  if (cpuPct === undefined && top) {
    const total = Number(/^([\d.]+)%cpu/i.exec(top)?.[1])
    const idle = Number(/([\d.]+)%idle/i.exec(top)?.[1])
    if (total > 0 && idle >= 0 && idle <= total) cpuPct = Math.round(100 * (total - idle) / total)
  }

  // Disk: "DSK <blockSize> <totalBlocks> <freeBlocks>" from `stat -f /data`.
  let diskTotalBytes
  let diskFreeBytes
  const dsk = lines.find((l) => l.startsWith('DSK '))
  if (dsk !== undefined) {
    const [, blockSize, total, free] = dsk.split(/\s+/).map((v, i) => (i === 0 ? v : Number(v)))
    if (Number.isFinite(blockSize) && Number.isFinite(total) && Number.isFinite(free) && blockSize > 0) {
      diskTotalBytes = blockSize * total
      diskFreeBytes = blockSize * free
    }
  }

  // Network: "IFACE <name>" then "NET <rxBytes> <txBytes>" for the interface that carries
  // the default route.
  let netIface
  const ifaceLine = lines.find((l) => l.startsWith('IFACE '))
  if (ifaceLine !== undefined) netIface = ifaceLine.slice(6).trim() || undefined
  let netRxBytes
  let netTxBytes
  const net = lines.find((l) => l.startsWith('NET '))
  if (net !== undefined) {
    const parts = net.split(/\s+/)
    const rx = Number(parts[1])
    const tx = Number(parts[2])
    if (Number.isFinite(rx)) netRxBytes = rx
    if (Number.isFinite(tx)) netTxBytes = tx
  }

  return {
    ready: true,
    serial,
    model: field('model'),
    brand: field('brand'),
    androidVersion: field('rel'),
    sdk: field('sdk'),
    abi: field('abi'),
    resolution: (lines.find((l) => l.startsWith('Physical size')) ?? '').replace('Physical size: ', '') || undefined,
    totalMemKb,
    freeMemKb,
    availableMemKb,
    usedMemKb,
    memPct: usedMemKb !== undefined ? Math.round((usedMemKb / totalMemKb) * 100) : undefined,
    batteryLevel: kb('level'),
    batteryStatus: field('status'),
    cpuTicks,
    cpuPct,
    cpu: top ?? (cpuPct === undefined ? undefined : `${cpuPct}%`),
    diskTotalBytes,
    diskFreeBytes,
    diskPct: diskTotalBytes !== undefined && diskTotalBytes > 0
      ? Math.round(((diskTotalBytes - diskFreeBytes) / diskTotalBytes) * 100)
      : undefined,
    netRxBytes,
    netTxBytes,
    netIface,
    sampledAt,
  }
}

/**
 * QR pairing session state.
 *
 * One session at a time is enough: the QR is single-use and regenerating it is one click.
 * Kept in memory (never persisted) because the pairing secret is meaningless after the scan
 * and should not outlive the process.
 */
let qrSession = null
/** How long a drawn QR code stays valid. Android's own scanner times out around 2 minutes. */
const QR_SESSION_TTL_MS = 120000

/**
 * Look for the phone's `_adb-tls-pairing._tcp` announcement matching our service name.
 *
 * The QR's `S:` value becomes the mDNS instance name, which is what makes this reliable on
 * a network with several phones in pairing mode. `adb mdns services` is the only discovery
 * surface adb exposes; its text format is not a stable contract, so rows that do not parse
 * are skipped rather than guessed at.
 *
 * @returns {Promise<{ host: string, port: number } | null>}
 */
async function findPairingEndpoint(adb, serviceName) {
  const out = await runAdb(adb, ['mdns', 'services'], 6000)
  if (out === null) return null
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || !line.includes('_adb-tls-pairing._tcp')) continue
    // Instance names may contain spaces, so anchor on the service type instead of columns.
    const idx = line.indexOf('_adb-tls-pairing._tcp')
    const instance = line.slice(0, idx).trim()
    if (!instance.startsWith(serviceName)) continue
    // The endpoint is the "<host>:<port>" appearing after the service type.
    const m = /([0-9a-fA-F:.\[\]]+):(\d+)/.exec(line.slice(idx))
    if (m === null) continue
    const port = Number(m[2])
    if (!Number.isFinite(port) || port <= 0) continue
    return { host: m[1].replace(/^\[|\]$/g, ''), port }
  }
  return null
}

/**
 * After a successful pair, find and connect the device's *connection* endpoint.
 *
 * Pairing only installs trust; the device still needs a transport on a different port.
 * The connect service is often advertised before pairing even starts, so this reads a
 * snapshot rather than waiting for a fresh announcement.
 */
async function autoConnectAfterPair(adb, host, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const out = await runAdb(adb, ['mdns', 'services'], 6000)
    if (out !== null) {
      for (const raw of out.split(/\r?\n/)) {
        const line = raw.trim()
        if (!line.includes('_adb-tls-connect._tcp')) continue
        const idx = line.indexOf('_adb-tls-connect._tcp')
        const m = /([0-9a-fA-F:.\[\]]+):(\d+)/.exec(line.slice(idx))
        if (m === null) continue
        const foundHost = m[1].replace(/^\[|\]$/g, '')
        // Prefer an endpoint on the same host we just paired with.
        if (foundHost !== host) continue
        const endpoint = `${foundHost}:${m[2]}`
        const conn = await runAdbFull(adb, ['connect', endpoint], 20000)
        const text = ((conn.stdout || '') + (conn.stderr || '')).trim()
        if (conn.ok && !/failed|cannot|unable/i.test(text)) return { ok: true, output: `connect ${endpoint}: ${text}` }
      }
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return { ok: false, output: '未找到可连接的 _adb-tls-connect 端点（可在手机上查看端口后手动连接）' }
}

/** Build every /api/dsh-logcat route plus the stream upgrade. */
function makeRoutes(engine) {
  const routes = [
    ...fileTransferRoutes({ engine, API_BASE, isLoopbackRequest, writeJson, safeRemoteDir, runAdbFull, runAdbBinaryCapped }),
    {
      kind: 'exact',
      path: API_BASE + '/status',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        await ensureVersionCheck()
        const hint = updateHint()
        writeJson(res, 200, {
          adbPath: engine.adb,
          adbVersion: engine.adbVersion,
          ready: engine.adb !== null,
          devices: engine.deviceList(),
          streaming: [...engine.streams.keys()],
          eventsStreaming: [...engine.eventsStreams.keys()],
          screenCapable: true,
          videoCapable: true,
          videoStreaming: [...engine.videoStreams.keys()],
          videoStats: engine.videoStats(),
          displays: engine.displaySnapshot(),
          currentPackage: engine.currentPackage,
          currentVersion: readVersion(),
          latestVersion,
          previewVersion,
          updateAvailable: hint !== null,
          updateKind: hint?.kind ?? null,
          updateTarget: hint?.version ?? null,
          updateHint: hint?.text ?? null,
        })
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/install-adb',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb !== null) { writeJson(res, 200, { ok: true, already: true, adbPath: engine.adb }); return }
        try {
          const adbPath = await installPlatformTools()
          engine.adb = adbPath
          engine.adbVersion = (await runAdb(adbPath, ['version']))?.split(/\r?\n/)[0] ?? ''
          engine.startPolling()
          writeJson(res, 200, { ok: true, already: false, adbPath })
        } catch (error) {
          writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/exec',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 64 * 1024) { writeJson(res, 413, { error: 'body too large' }); return }
          chunks.push(chunk)
        }
        let body = {}
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* fallthrough */ }
        const serial = typeof body.serial === 'string' ? body.serial : ''
        const command = typeof body.command === 'string' ? body.command : ''
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        if (serial === '' || command === '') { writeJson(res, 400, { error: 'serial and command are required' }); return }
        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 15000
        try {
          // Priority: the scrcpy control channel (one small socket write, ~2 ms) when a
          // stream is running, otherwise the stock `input` command, which costs a JVM boot
          // (~480-730 ms measured) per gesture.
          const controlled = engine.tryControl(serial, command, body.frame)
          if (controlled !== null) {
            writeJson(res, 200, { ok: true, code: 0, stdout: '', stderr: '', via: controlled.via })
            return
          }
          const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', command], timeoutMs)
          writeJson(res, 200, result)
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/package',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if (req.method === 'GET') {
          const serial = new URL(req.url, 'http://localhost').searchParams.get('serial') ?? ''
          if (engine.devices.get(serial)?.state !== 'device') { writeJson(res, 400, { error: '设备未连接' }); return }
          const pkg = engine.packageFor(serial)
          const pids = await engine.pidsOfPackage(serial, pkg)
          writeJson(res, 200, { serial, package: pkg, pids })
          return
        }
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const body = await readSmallJson(req, res)
        if (body === undefined) return
        const pkg = typeof body.package === 'string' ? body.package.trim() : ''
        const serial = typeof body.serial === 'string' ? body.serial : ''
        if (serial && engine.devices.get(serial)?.state !== 'device') { writeJson(res, 400, { error: '设备未连接' }); return }
        try { engine.setPackage(serial, pkg) } catch (error) { writeJson(res, 400, { error: error.message }); return }
        writeJson(res, 200, { serial, package: pkg })
      },
    },
    performanceRoute({ engine, API_BASE, isLoopbackRequest, writeJson, runAdb }),
    {
      kind: 'exact',
      path: API_BASE + '/stats',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 200, { ready: false }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const requested = url.searchParams.get('serial') ?? ''
        if (requested && engine.devices.get(requested)?.state !== 'device') {
          writeJson(res, 400, { serial: requested, error: '所选设备已断开，请重新选择设备' }); return
        }
        const serial = requested !== ''
          ? requested
          : [...engine.devices.keys()].find((s) => engine.devices.get(s).state === 'device') ?? ''
        if (serial === '') { writeJson(res, 200, { ready: false }); return }
        try {
          writeJson(res, 200, await sharedStats(engine, serial))
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/screenshot',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET' && (req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const requested = url.searchParams.get('serial') ?? ''
        const serial = requested !== '' && engine.devices.has(requested)
          ? requested
          : [...engine.devices.keys()][0] ?? ''
        if (serial === '') { writeJson(res, 400, { error: 'no device attached' }); return }
        try {
          const png = await runAdbBinary(engine.adb, ['-s', serial, 'exec-out', 'screencap', '-p'], 20000)
          res.writeHead(200, {
            'content-type': 'image/png',
            'cache-control': 'no-store',
            'content-length': png.length,
            'content-disposition': `inline; filename="logcat-${serial}-${Date.now()}.png"`,
          })
          res.end(png)
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/history',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? ''
        const target = serial !== '' ? serial : [...engine.devices.keys()][0] ?? ''
        if (target === '') { writeJson(res, 200, { serial: '', entries: [] }); return }
        const lines = Math.min(Math.max(Number(url.searchParams.get('lines') ?? 1000) || 1000, 1), 5000)
        const level = url.searchParams.get('level') ?? ''
        const filter = url.searchParams.get('filter') ?? ''
        try {
          const entries = await engine.history(target, lines, level, filter)
          writeJson(res, 200, { serial: target, entries: entries.map((e) => ({ ts: e.ts, pid: e.pid, tid: e.tid, level: e.level, tag: e.tag, msg: e.msg, raw: e.raw, cont: e.cont })) })
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/crashes',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? [...engine.devices.keys()][0] ?? ''
        if (serial === '') { writeJson(res, 200, { crashes: [] }); return }
        try {
          writeJson(res, 200, { crashes: await engine.listCrashes(serial) })
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/crash-file',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? ''
        const id = url.searchParams.get('id') ?? ''
        const file = url.searchParams.get('file') ?? ''
        if (serial === '' || /^\.{1,2}$/.test(serial) || !/^\d+-(FATAL|ANR)$/.test(id) || !/^(screenshot\.png|crash\.log|meta\.json)$/.test(file)) {
          writeJson(res, 400, { error: 'bad params' }); return
        }
        const crashRoot = join(engine.logRoot, 'crashes')
        const full = join(crashRoot, engine.safeName(serial), id, file)
        if (!full.startsWith(crashRoot) || !existsSync(full)) { writeJson(res, 404, { error: 'not found' }); return }
        try {
          const data = await fsp.readFile(full)
          res.writeHead(200, {
            'content-type': file.endsWith('.png') ? 'image/png' : 'text/plain; charset=utf-8',
            'cache-control': 'no-store',
            'content-length': data.length,
          })
          res.end(data)
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/install-apk',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { ok: false, error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? ''
        if (serial === '' || engine.devices.get(serial)?.state !== 'device') {
          writeJson(res, 400, { ok: false, error: `device not attached: ${serial || '(none)'}` }); return
        }
        const { tmpdir } = await import('node:os')
        const tmp = join(tmpdir(), `dsh-apk-${Date.now()}-${Math.random().toString(36).slice(2)}.apk`)
        let settled = false
        const send = (code, body) => { if (!settled) { settled = true; writeJson(res, code, body) } }
        try {
          await new Promise((resolve, reject) => {
            const out = createWriteStream(tmp)
            let size = 0
            req.on('data', (chunk) => {
              size += chunk.length
              if (size > 1024 * 1024 * 1024) { out.destroy(); reject(new Error('APK too large (>1GB)')); return }
            })
            req.on('error', (err) => reject(err))
            out.on('error', (err) => reject(err))
            out.on('finish', () => resolve())
            req.pipe(out)
          })
          const result = await runAdbFull(engine.adb, ['-s', serial, 'install', '-r', tmp], 180000)
          send(200, { ok: result.ok, code: result.code, stdout: result.stdout, stderr: result.stderr })
        } catch (error) {
          send(500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        } finally {
          try { await fsp.unlink(tmp) } catch { /* gone */ }
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/keyevent',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const body = await readSmallJson(req, res)
        if (body === undefined) return
        const serial = typeof body.serial === 'string' ? body.serial : ''
        const key = typeof body.key === 'string' ? body.key : ''
        const code = Number.isInteger(body.code) ? body.code : KEYCODES[key]
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        if (serial === '' || !engine.devices.has(serial)) { writeJson(res, 400, { error: 'device not attached' }); return }
        if (!Number.isInteger(code) || code <= 0) { writeJson(res, 400, { error: `unknown key: ${key || '(none)'}` }); return }
        const controlled = engine.tryControl(serial, `input keyevent ${code}`)
        if (controlled !== null) {
          writeJson(res, 200, { ok: true, code: 0, stdout: '', stderr: '', via: controlled.via })
          return
        }
        const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', `input keyevent ${code}`], 15000)
        writeJson(res, 200, { ok: result.ok, code: result.code, stdout: result.stdout, stderr: result.stderr })
      },
    },
    {
      kind: 'exact',
      // Start a QR pairing session: hand the panel fresh single-use credentials plus the
      // QR SVG. The session lives in memory only — it is worthless once the phone scans it.
      //
      // Note: NO adb requirement here. Drawing the code is a pure JS render, so a machine
      // without adb still gets a scannable QR; `adb pair` only runs later, in the poll
      // handler, which is where the "adb not found" check belongs.
      path: API_BASE + '/wifi-qr',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        const creds = makePairingCredentials()
        const payload = buildPairingPayload(creds)
        let svg = ''
        try { svg = qrToSvg(payload).svg } catch (error) {
          writeJson(res, 500, { error: 'qr render failed: ' + String(error?.message ?? error) })
          return
        }
        qrSession = { ...creds, payload, startedAt: Date.now() }
        writeJson(res, 200, {
          ok: true,
          serviceName: creds.serviceName,
          password: creds.password,
          svg,
          expiresInMs: QR_SESSION_TTL_MS,
        })
      },
    },
    {
      kind: 'exact',
      // Poll for the phone's pairing announcement and complete `adb pair` when it appears.
      // Returns pending until the phone scans, so the panel can show countdown/status.
      path: API_BASE + '/wifi-qr-poll',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if (qrSession === null) { writeJson(res, 409, { ok: false, state: 'none', error: '没有进行中的二维码会话，请重新生成' }); return }
        if (Date.now() - qrSession.startedAt > QR_SESSION_TTL_MS) {
          qrSession = null
          writeJson(res, 200, { ok: false, state: 'expired', error: '二维码已过期，请重新生成' })
          return
        }
        // Pairing is the one step that genuinely needs adb. Report it as a terminal state
        // with an actionable message rather than a bare 500 the panel would show as a
        // generic network error.
        if (engine.adb === null) {
          qrSession = null
          writeJson(res, 200, {
            ok: false,
            state: 'error',
            error: '未找到 adb，无法完成配对。请先安装 Android platform-tools，或用「手动输入」连接已配对的设备。',
          })
          return
        }

        const found = await findPairingEndpoint(engine.adb, qrSession.serviceName)
        if (found === null) {
          writeJson(res, 200, {
            ok: true,
            state: 'pending',
            serviceName: qrSession.serviceName,
            elapsedMs: Date.now() - qrSession.startedAt,
            expiresInMs: Math.max(0, QR_SESSION_TTL_MS - (Date.now() - qrSession.startedAt)),
          })
          return
        }

        // The announcement carries the temporary pairing port. `adb pair` reads the code
        // from stdin so the secret never lands in the process list.
        const pair = await runAdbWithInput(engine.adb, ['pair', `${found.host}:${found.port}`], qrSession.password, 45000)
        const output = ((pair.stdout || '') + (pair.stderr || '')).trim() || `exit ${pair.code}`
        if (!pair.ok) {
          writeJson(res, 200, { ok: false, state: 'pair-failed', endpoint: `${found.host}:${found.port}`, output })
          return
        }

        // Trust is established; a usable transport still needs the *connect* endpoint, which
        // is a different port. Best effort — the panel reports whatever we managed.
        const connect = await autoConnectAfterPair(engine.adb, found.host, 15000)
        qrSession = null
        writeJson(res, 200, {
          ok: true,
          state: 'paired',
          endpoint: `${found.host}:${found.port}`,
          output,
          connected: connect.ok,
          connectOutput: connect.output,
        })
      },
    },
    {
      kind: 'exact',
      // Give up on a pending QR session (panel closes, user cancels, QR regenerated).
      path: API_BASE + '/wifi-qr-cancel',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        qrSession = null
        writeJson(res, 200, { ok: true })
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/wifi-connect',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const body = await readSmallJson(req, res)
        if (body === undefined) return
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const host = typeof body.host === 'string' ? body.host.trim() : ''
        const port = typeof body.port === 'string' ? body.port.trim() : ''
        const code = typeof body.code === 'string' ? body.code.trim() : ''
        if (host === '' || port === '') { writeJson(res, 400, { error: 'host and port are required' }); return }
        const endpoint = `${host}:${port}`
        const logs = []
        if (code !== '') {
          const pair = await runAdbFull(engine.adb, ['pair', endpoint, code], 30000)
          logs.push(`pair ${endpoint}: ` + ((pair.stdout || pair.stderr).trim() || `exit ${pair.code}`))
          if (!pair.ok) { writeJson(res, 200, { ok: false, output: logs.join('\n') }); return }
        }
        const conn = await runAdbFull(engine.adb, ['connect', endpoint], 30000)
        logs.push(`connect ${endpoint}: ` + ((conn.stdout || conn.stderr).trim() || `exit ${conn.code}`))
        writeJson(res, 200, { ok: conn.ok, output: logs.join('\n') })
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/wifi-disconnect',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const body = await readSmallJson(req, res)
        if (body === undefined) return
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const host = typeof body.host === 'string' ? body.host.trim() : ''
        const port = typeof body.port === 'string' ? body.port.trim() : ''
        const endpoint = `${host}:${port}`
        const result = await runAdbFull(engine.adb, ['disconnect', endpoint], 15000)
        writeJson(res, 200, { ok: result.ok, output: (result.stdout || result.stderr).trim() })
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/processes',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? [...engine.devices.keys()].find((s) => engine.devices.get(s).state === 'device') ?? ''
        if (serial === '') { writeJson(res, 200, { processes: [] }); return }
        const filter = (url.searchParams.get('filter') ?? '').toLowerCase()
        try {
          writeJson(res, 200, { processes: await listProcesses(engine, serial, filter) })
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/apps',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const requested = url.searchParams.get('serial') ?? ''
        if (requested !== '' && !engine.devices.has(requested)) { writeJson(res, 400, { error: 'unknown serial' }); return }
        const serial = requested || [...engine.devices.keys()].find((s) => engine.devices.get(s).state === 'device') || ''
        if (serial === '') {
          writeJson(res, 200, { serial: '', apps: [], counts: { total: 0, system: 0, thirdParty: 0, disabled: 0 }, at: Date.now(), cached: false })
          return
        }
        try {
          const listing = await listInstalledApps(engine, serial, { force: url.searchParams.get('force') === '1' })
          writeJson(res, 200, { serial, ...listing })
        } catch (error) {
          writeJson(res, 500, { serial, error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/app-running',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const serial = new URL(req.url ?? '/', 'http://localhost').searchParams.get('serial') ?? ''
        if (!engine.adb || engine.devices.get(serial)?.state !== 'device') { writeJson(res, 400, { error: 'device unavailable' }); return }
        const output = await runAdbFull(engine.adb, ['-s', serial, 'shell', 'ps -A -o UID,PID,NAME'], 5000)
        const pids = output.ok ? parseAppProcesses(output.stdout) : null
        const apps = APPS_CACHE.get(serial)?.apps
        const running = pids && apps ? apps.flatMap(app => pids.has(app.package) ? [[app.package, pids.get(app.package)]] : []) : null
        writeJson(res, 200, { serial, running })
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/app-identity',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams
        const serial = params.get('serial') ?? '', pkg = params.get('package') ?? ''
        const app = APPS_CACHE.get(serial)?.apps.find(row => row.package === pkg)
        if (!app || !engine.adb || engine.devices.get(serial)?.state !== 'device') { writeJson(res, 400, { error: 'package unavailable' }); return }
        const identity = await cachedIdentity(serial, app, () => readAppIdentity(pkg, (command, cap) =>
          runAdbBinaryCapped(engine.adb, ['-s', serial, 'exec-out', command], 8000, cap)))
        if (!identity) { writeJson(res, 429, { error: 'busy' }); return }
        writeJson(res, 200, { serial, package: pkg, versionCode: app.versionCode, ...identity })
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/app-detail',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? ''
        const pkg = url.searchParams.get('package') ?? ''
        if (!engine.devices.has(serial)) { writeJson(res, 400, { error: 'unknown serial' }); return }
        if (!/^[A-Za-z0-9_.]+$/.test(pkg)) { writeJson(res, 400, { error: 'invalid package name' }); return }
        try {
          writeJson(res, 200, { ok: true, detail: await appDetail(engine, serial, pkg) })
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/app-action',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const body = await readSmallJson(req, res)
        if (body === undefined) return
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const serial = typeof body.serial === 'string' ? body.serial : ''
        const pkg = typeof body.package === 'string' ? body.package.trim() : ''
        const action = typeof body.action === 'string' ? body.action : ''
        if (!engine.devices.has(serial)) { writeJson(res, 400, { error: 'unknown serial' }); return }
        if (!/^[A-Za-z0-9_.]+$/.test(pkg)) { writeJson(res, 400, { error: 'invalid package name' }); return }
        if (!['launch', 'stop', 'uninstall', 'disable', 'enable', 'clear'].includes(action)) {
          writeJson(res, 400, { error: 'unknown action' }); return
        }
        try {
          const result = await appAction(engine, serial, pkg, action)
          if (action !== 'launch' && action !== 'stop') invalidateAppCache(serial)
          writeJson(res, 200, { serial, package: pkg, action, ...result })
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/app-perms',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? ''
        const pkg = url.searchParams.get('package') ?? ''
        if (!engine.devices.has(serial)) { writeJson(res, 400, { error: 'unknown serial' }); return }
        if (!/^[A-Za-z0-9_.]+$/.test(pkg)) { writeJson(res, 400, { error: 'invalid package name' }); return }
        try {
          const extra = await appExtra(engine, serial, pkg)
          writeJson(res, 200, { serial, package: pkg, ...extra })
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/app-perm',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const body = await readSmallJson(req, res)
        if (body === undefined) return
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const serial = typeof body.serial === 'string' ? body.serial : ''
        const pkg = typeof body.package === 'string' ? body.package.trim() : ''
        const permission = typeof body.permission === 'string' ? body.permission.trim() : ''
        if (!engine.devices.has(serial)) { writeJson(res, 400, { error: 'unknown serial' }); return }
        if (!/^[A-Za-z0-9_.]+$/.test(pkg)) { writeJson(res, 400, { error: 'invalid package name' }); return }
        if (!/^[A-Za-z0-9_.]+$/.test(permission)) { writeJson(res, 400, { error: 'invalid permission name' }); return }
        try {
          const result = await setAppPermission(engine, serial, pkg, permission, body.grant === true)
          writeJson(res, 200, { serial, package: pkg, permission, grant: body.grant === true, ...result })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          writeJson(res, message.startsWith('需要 root') ? 403 : 500, { error: message })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/app-apk',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? ''
        const pkg = url.searchParams.get('package') ?? ''
        if (!engine.devices.has(serial)) { writeJson(res, 400, { error: 'unknown serial' }); return }
        if (!/^[A-Za-z0-9_.]+$/.test(pkg)) { writeJson(res, 400, { error: 'invalid package name' }); return }
        try {
          const pulled = await pullAppApk(engine, serial, pkg)
          res.writeHead(200, {
            'content-type': 'application/vnd.android.package-archive',
            'content-disposition': `attachment; filename="${pkg}.apk"`,
            'content-length': statSync(pulled.local).size,
            'cache-control': 'no-store',
          })
          const stream = createReadStream(pulled.local)
          stream.on('error', () => { res.destroy(); void fsp.rm(pulled.dir, { recursive: true, force: true }) })
          stream.on('close', () => { void fsp.rm(pulled.dir, { recursive: true, force: true }) })
          stream.pipe(res)
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/app-apk-files',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? ''
        const pkg = url.searchParams.get('package') ?? ''
        if (!engine.devices.has(serial)) { writeJson(res, 400, { error: 'unknown serial' }); return }
        if (!/^[A-Za-z0-9_.]+$/.test(pkg)) { writeJson(res, 400, { error: 'invalid package name' }); return }
        try {
          writeJson(res, 200, { serial, package: pkg, contents: await appApkContents(engine, serial, pkg) })
        } catch (error) {
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/mem-search',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        const body = await readSmallJson(req, res)
        if (body === undefined) return
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const serial = typeof body.serial === 'string' ? body.serial : ''
        const pid = Number(body.pid)
        const pattern = typeof body.pattern === 'string' ? body.pattern.trim() : ''
        const max = Math.min(Math.max(Number(body.maxResults ?? 20) || 20, 1), 200)
        if (serial === '' || !engine.devices.has(serial) || !Number.isInteger(pid) || pid <= 0) {
          writeJson(res, 400, { error: 'serial + valid pid required' }); return
        }
        if (pattern === '') { writeJson(res, 400, { error: 'pattern is required (string or hex:...)' }); return }
        try {
          const result = await searchMemory(engine, serial, pid, pattern, max)
          writeJson(res, 200, { pid, pattern, ...result })
        } catch (error) {
          writeJson(res, 200, { pid, pattern, offsets: [], error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/mem-dump',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? ''
        const pid = Number(url.searchParams.get('pid'))
        const rawAddr = url.searchParams.get('address') ?? ''
        const addr = Number.parseInt(rawAddr.replace(/^0x/i, ''), 16)
        const len = Math.min(Math.max(Number(url.searchParams.get('length') ?? 256) || 256, 1), 65536)
        if (serial === '' || !engine.devices.has(serial) || !Number.isInteger(pid) || pid <= 0 || !Number.isFinite(addr) || addr < 0) {
          writeJson(res, 400, { error: 'serial + valid pid + address required' }); return
        }
        try {
          const hex = await dumpMemory(engine, serial, pid, addr, len)
          writeJson(res, 200, { pid, address: '0x' + addr.toString(16), hex })
        } catch (error) {
          writeJson(res, 200, { pid, address: '0x' + addr.toString(16), error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/maps',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? ''
        const pid = Number(url.searchParams.get('pid'))
        if (serial === '' || !engine.devices.has(serial) || !Number.isInteger(pid) || pid <= 0) {
          writeJson(res, 400, { error: 'serial + valid pid required' }); return
        }
        try {
          writeJson(res, 200, { pid, modules: await listModules(engine, serial, pid) })
        } catch (error) {
          writeJson(res, 200, { pid, modules: [], error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/files',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? [...engine.devices.keys()].find((s) => engine.devices.get(s).state === 'device') ?? ''
        if (serial === '' || !engine.devices.has(serial)) { writeJson(res, 400, { error: 'device not attached' }); return }
        const dir = url.searchParams.get('dir') ?? FILE_ROOT
        const wantRoot = url.searchParams.get('root') === '1'
        try {
          const rootState = await detectRoot(engine, serial)
          if (wantRoot && !rootState.available) {
            // The user asked for root on a device without su: say so plainly instead of
            // returning a shell error that looks like a bug in the browser.
            writeJson(res, 200, {
              dir, root: FILE_ROOT, start: FILE_ROOT, parent: remoteParent(dir), entries: [],
              error: 'noRoot', rootAvailable: false, denied: false,
            })
            return
          }
          const listing = await listRemoteDir(engine, serial, dir, wantRoot)
          writeJson(res, 200, { ...listing, rootAvailable: rootState.available, useRoot: wantRoot })
        } catch (error) {
          writeJson(res, 200, { dir, root: FILE_ROOT, entries: [], error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/root-probe',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? [...engine.devices.keys()].find((s) => engine.devices.get(s).state === 'device') ?? ''
        if (serial === '' || !engine.devices.has(serial)) { writeJson(res, 400, { error: 'device not attached' }); return }
        const state = await detectRoot(engine, serial)
        writeJson(res, 200, { rootAvailable: state.available })
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/video-tiers',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'GET') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? [...engine.devices.keys()].find((s) => engine.devices.get(s).state === 'device') ?? ''
        if (serial === '' || !engine.devices.has(serial)) { writeJson(res, 400, { error: 'device not attached' }); return }
        const disp = await engine.displayState(serial)
        if (disp === null) {
          // No panel geometry: the panel falls back to its built-in list rather than
          // showing an empty dropdown.
          writeJson(res, 200, { width: 0, height: 0, rotation: 0, tiers: [] })
          return
        }
        // DisplayInfo.real already includes the current rotation.
        const { width: w, height: h } = disp
        writeJson(res, 200, {
          width: w,
          height: h,
          rotation: disp.rotation,
          tiers: buildVideoTiers(w, h, 60),
        })
      },
    },
    {
      kind: 'exact',
      path: API_BASE + '/file-rm',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) { writeJson(res, 403, { error: 'forbidden: loopback-only' }); return }
        if ((req.method ?? 'GET') !== 'POST') { writeJson(res, 405, { error: 'method not allowed' }); return }
        if (engine.adb === null) { writeJson(res, 500, { error: 'adb not found' }); return }
        const body = await readSmallJson(req, res)
        if (body === undefined) return
        const serial = typeof body.serial === 'string' ? body.serial : ''
        if (serial === '' || !engine.devices.has(serial)) { writeJson(res, 400, { error: 'device not attached' }); return }
        const target = safeRemoteDir(typeof body.path === 'string' ? body.path : '')
        // Never let a whole top-level directory be removed by a stray click.
        if (target === null || target === '/' || target.split('/').filter(Boolean).length < 2) {
          writeJson(res, 400, { error: 'refusing to remove this path' }); return
        }
        // Android's toybox `rm` has no -d: try removing as an empty directory first (rmdir
        // only succeeds on empty dirs, so a non-empty directory is never wiped), then as a
        // plain file. Either way the non-zero exit of the wrong branch is harmless.
        const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', `rmdir ${target} 2>/dev/null || rm -f ${target} 2>&1`], 15000)
        const out = (result.stdout || result.stderr || '').trim()
        const gone = await runAdbFull(engine.adb, ['-s', serial, 'shell', `test -e ${target} && echo present || echo absent`], 10000)
        const removed = (gone.stdout ?? '').trim() === 'absent'
        writeJson(res, 200, { ok: removed, path: target, output: removed ? '' : (out || 'still present') })
      },
    },
  ]

  const upgrade = {
    path: API_BASE + '/stream',
    handler: (req, socket, head) => {
      if (!isLoopbackRequest(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      streamWss.handleUpgrade(req, socket, head, (ws) => {
        engine.flushPending()
        engine.clients.add(ws)
        engine.subscriptions.set(ws, new Map())
        const url = new URL(req.url ?? '/', 'http://localhost')
        const serial = url.searchParams.get('serial') ?? ''
        // Send the current snapshot, then a history replay for the requested
        // device (or the first attached one), then live lines keep flowing.
        ws.send(JSON.stringify({
          type: 'ready',
          adbPath: engine.adb,
          devices: engine.deviceList(),
          streaming: [...engine.streams.keys()],
          eventsStreaming: [...engine.eventsStreams.keys()],
        }))
        const target = serial !== '' && engine.devices.has(serial)
          ? serial
          : engine.devices.get([...engine.devices.keys()][0])?.serial ?? ''
        if (target !== '') {
          ws.send(JSON.stringify({ type: 'history', serial: target, entries: engine.recent(target, 500) }))
        }
        // Client-driven replay (device switch, pause resume).
        ws.on('message', (data) => {
          let frame
          try { frame = JSON.parse(String(data)) } catch { return }
          if (frame?.type === 'replay' && typeof frame.serial === 'string') {
            engine.flushQueue(frame.serial, false)
            engine.resetGap(ws, frame.serial, 'lines')
            const entries = engine.devices.has(frame.serial) ? engine.recent(frame.serial, 500) : []
            ws.send(JSON.stringify({ type: 'history', serial: frame.serial, entries }))
          } else if (frame?.type === 'events' && typeof frame.serial === 'string') {
            // Panel toggles the per-device logcat -b events stream.
            if (frame.on === true) engine.flushQueue(frame.serial, true)
            engine.subscribe(ws, 'events', frame.serial, frame.on === true)
            if (frame.on === true) {
              ws.send(JSON.stringify({ type: 'ehistory', serial: frame.serial, entries: engine.eventsRecent(frame.serial, 500) }))
            }
          } else if (frame?.type === 'screen' && typeof frame.serial === 'string') {
            // Panel toggles the per-device live screen stream (1fps screencap).
            engine.subscribe(ws, 'screen', frame.serial, frame.on === true)
          } else if (frame?.type === 'video' && typeof frame.serial === 'string') {
            // Panel toggles the H.264 screen stream (screenrecord → 30fps path).
            engine.subscribe(ws, 'video', frame.serial, frame.on === true, { size: frame.size, bitRate: frame.bitRate })
          }
        })
        ws.on('close', () => engine.disconnect(ws))
        ws.on('error', () => engine.disconnect(ws))
      })
    },
  }

  return { routes, upgrade }
}

/** The logcat_recent agent tool. */
function logcatRecentTool(engine) {
  return defineTool({
    name: 'logcat_recent',
    description: 'Read recent Android logcat entries from an attached adb device (dsh-logcat plugin). ' +
      'Triggers: check android logcat, read device logs, debug the app on the phone, view crash logs.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      lines: { type: 'integer', description: 'Max entries to return (default 200, max 2000).' },
      level: { type: 'string', enum: ['V', 'D', 'I', 'W', 'E', 'F'], description: 'Minimum severity filter (V=verbose … F=fatal).' },
      filter: { type: 'string', description: 'Substring to filter the raw line (case-insensitive).' },
      package: { type: 'string', description: 'App package to filter by (pid of the running app); falls back to the package set via logcat_set_package.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ts: { type: 'string', required: true },
                pid: { type: 'integer', required: true },
                tid: { type: 'integer', required: true },
                level: { type: 'string', required: true },
                tag: { type: 'string', required: true },
                msg: { type: 'string', required: true },
              },
            },
          },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const entries = value?.entries ?? []
        if (entries.length === 0) return [{ type: 'text', text: '(no logcat entries)' }]
        const levels = ['V', 'D', 'I', 'W', 'E', 'F']
        const lines = entries.map((e) => {
          const level = e.level !== '' ? e.level : '?'
          const min = levels.indexOf(level)
          const shown = min >= 2 ? level : (min >= 0 ? '·' : ' ')
          return `${e.ts} ${String(e.pid).padStart(5)} ${String(e.tid).padStart(5)} ${shown} ${e.tag.padEnd(16)} : ${e.msg}`
        })
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      if (serial === '') return { entries: [] }
      const lines = Math.min(Math.max(Number(args.lines ?? 200) || 200, 1), 2000)
      const level = typeof args.level === 'string' ? args.level : ''
      const filter = typeof args.filter === 'string' ? args.filter : ''
      const pkg = (typeof args.package === 'string' ? args.package.trim() : '') || engine.packageFor(serial)
      // The declared output schema is strict (additionalProperties: false), so strip the
      // internal raw/cont fields before returning — otherwise DSH rejects the result.
      const toOutput = (list) => list.map((e) => ({ ts: e.ts, pid: e.pid, tid: e.tid, level: e.level, tag: e.tag, msg: e.msg }))
      if (pkg === '') return { entries: toOutput(engine.recent(serial, lines, level, filter, null, true)) }
      const pids = await engine.pidsOfPackage(serial, pkg)
      if (pids.length === 0) {
        return { entries: [], note: `package ${pkg} is not running on ${serial} — start it first (adb_exec: am start -n ...) or pass another package` }
      }
      const byPid = engine.recent(serial, lines, level, filter, new Set(pids), true)
      return byPid.length > 0
        ? { entries: toOutput(byPid) }
        : { entries: [], note: `no buffered logcat lines for package ${pkg} (pids ${pids.join(', ')}); the app may not have logged yet` }
    },
  })
}

/** The logcat_set_package agent tool: set/clear the app package currently under test. */
function logcatSetPackageTool(engine) {
  return defineTool({
    name: 'logcat_set_package',
    description: 'Set (or clear) the Android app package currently under test, so logcat_recent filters by it. ' +
      'Call after installing/starting the app you are debugging (e.g. via adb_exec). ' +
      'Pass an empty string to clear the filter. Triggers: focus logs on one app, filter logcat by package.',
    parameters: {
      package: { type: 'string', description: 'The app package to track, e.g. "com.example.app"; an empty string clears it.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          package: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value?.package ? `tracking package: ${value.package}` : 'package filter cleared' }],
    },
    async execute(args) {
      const pkg = typeof args.package === 'string' ? args.package.trim() : ''
      engine.setPackage('', pkg)
      return { package: pkg }
    },
  })
}

/** The logcat_devices agent tool: list attached adb devices for on-device debugging. */
function logcatDevicesTool(engine) {
  return defineTool({
    name: 'logcat_devices',
    description: 'List currently attached Android devices (serial, model, state) for on-device debugging. ' +
      'Triggers: check adb devices, see which phones are connected, decide whether to debug a build on a real device.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          devices: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                serial: { type: 'string', required: true },
                model: { type: 'string', required: true },
                state: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const devices = value?.devices ?? []
        if (devices.length === 0) return [{ type: 'text', text: '(no devices attached)' }]
        const lines = devices.map((d) => `${d.state.padEnd(11)} ${(d.model || '?').padEnd(22)} ${d.serial}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute() {
      return { devices: engine.deviceList().map(({ serial, model, state }) => ({ serial, model, state })) }
    },
  })
}

/** The adb_exec agent tool: run one adb shell command on a device. */
function adbExecTool(engine) {
  return defineTool({
    name: 'adb_exec',
    description: 'Run one adb shell command on an attached Android device — e.g. install an APK (pm install -r <path>), ' +
      'start an activity (am start -n pkg/.Activity), list processes, take a screenshot (screencap -p /sdcard/x.png), ' +
      'or dump UI (uiautomator dump). NOTE: executes real commands on the user\'s device and consumes device resources — ' +
      'confirm intent before destructive actions (uninstall, reboot, clear data, factory reset).',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      command: { type: 'string', description: 'The shell command to run without the "adb shell" prefix, e.g. "pm list packages | grep com.example" or "am start -n com.example/.MainActivity".' },
      timeoutMs: { type: 'integer', description: 'Command timeout in ms (default 15000, max 120000).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          code: { type: 'integer' },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
        },
      },
      render: (_args, value) => {
        const out = value?.stdout ?? ''
        const err = value?.stderr ?? ''
        const parts = []
        if (out !== '') parts.push(out.trimEnd())
        if (err !== '') parts.push('stderr: ' + err.trimEnd())
        if (parts.length === 0) parts.push(`(exit ${value?.code ?? '?'}, no output)`)
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      const command = typeof args.command === 'string' ? args.command.trim() : ''
      if (engine.adb === null) return { ok: false, code: null, stdout: '', stderr: 'adb not found on this host' }
      if (serial === '') return { ok: false, code: null, stdout: '', stderr: 'no attached device; connect and authorize one first' }
      if (command === '') return { ok: false, code: null, stdout: '', stderr: 'command is required' }
      const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 15000) || 15000, 1000), 120000)
      const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', command], timeoutMs)
      return { ok: result.ok, code: result.code, stdout: result.stdout, stderr: result.stderr }
    },
  })
}

/** The adb_install agent tool: install a local APK onto a device (adb install -r). */
function adbInstallTool(engine) {
  return defineTool({
    name: 'adb_install',
    description: 'Install a local APK file onto an attached Android device (adb install -r). ' +
      'Use after building an APK to deploy it to the real device for debugging. ' +
      'The apkPath is a LOCAL path on this host (e.g. a build output).',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      apkPath: { type: 'string', description: 'Absolute local path to the APK, e.g. "F:/app/build/outputs/apk/debug/app-debug.apk".' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          code: { type: 'integer' },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
        },
      },
      render: (_args, value) => {
        const parts = []
        if (value?.stdout) parts.push(value.stdout.trimEnd())
        if (value?.stderr) parts.push('stderr: ' + value.stderr.trimEnd())
        if (parts.length === 0) parts.push(value?.ok ? 'installed' : `install failed (exit ${value?.code ?? '?'})`)
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      const apkPath = typeof args.apkPath === 'string' ? args.apkPath.trim() : ''
      if (engine.adb === null) return { ok: false, code: null, stdout: '', stderr: 'adb not found on this host' }
      if (serial === '') return { ok: false, code: null, stdout: '', stderr: 'no attached device; connect and authorize one first' }
      if (apkPath === '') return { ok: false, code: null, stdout: '', stderr: 'apkPath is required' }
      if (!existsSync(apkPath)) return { ok: false, code: null, stdout: '', stderr: `APK not found: ${apkPath}` }
      const result = await runAdbFull(engine.adb, ['-s', serial, 'install', '-r', apkPath], 120000)
      return { ok: result.ok, code: result.code, stdout: result.stdout, stderr: result.stderr }
    },
  })
}

/** The adb_pull agent tool: copy a file from the device to this host (adb pull). */
function adbPullTool(engine) {
  return defineTool({
    name: 'adb_pull',
    description: 'Copy a file from an attached Android device to this host (adb pull) — ' +
      'e.g. pull a screenshot saved via adb_exec (screencap -p /sdcard/x.png), a log file, or a bugreport.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      remotePath: { type: 'string', description: 'Path on the device, e.g. "/sdcard/screen.png".' },
      localPath: { type: 'string', description: 'Absolute local destination path, e.g. "F:/shots/screen.png".' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          code: { type: 'integer' },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
          localPath: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const parts = []
        if (value?.ok && value?.localPath) parts.push(`pulled to ${value.localPath}`)
        if (value?.stdout) parts.push(value.stdout.trimEnd())
        if (value?.stderr) parts.push('stderr: ' + value.stderr.trimEnd())
        if (parts.length === 0) parts.push(`pull failed (exit ${value?.code ?? '?'})`)
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      const remotePath = typeof args.remotePath === 'string' ? args.remotePath.trim() : ''
      const localPath = typeof args.localPath === 'string' ? args.localPath.trim() : ''
      if (engine.adb === null) return { ok: false, code: null, stdout: '', stderr: 'adb not found on this host' }
      if (serial === '') return { ok: false, code: null, stdout: '', stderr: 'no attached device; connect and authorize one first' }
      if (remotePath === '' || localPath === '') return { ok: false, code: null, stdout: '', stderr: 'remotePath and localPath are required' }
      const result = await runAdbFull(engine.adb, ['-s', serial, 'pull', remotePath, localPath], 120000)
      return { ok: result.ok, code: result.code, stdout: result.stdout, stderr: result.stderr, localPath: result.ok ? localPath : '' }
    },
  })
}

/** The logcat_crash agent tool: find recent crash/ANR blocks with context. */
function logcatCrashTool(engine) {
  return defineTool({
    name: 'logcat_crash',
    description: 'Find recent Android crash/ANR blocks (FATAL EXCEPTION / ANR in / AndroidRuntime) in the buffered logcat, with surrounding context lines. ' +
      'Triggers: check whether the app crashed, get the exception stack for a crash.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      lines: { type: 'integer', description: 'Scan window into the ring buffer (default 2000, max 2000).' },
      context: { type: 'integer', description: 'Lines of context around each crash marker (default 8).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          crashes: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ts: { type: 'string', required: true },
                pid: { type: 'integer', required: true },
                tag: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                summary: { type: 'string', required: true },
                lines: { type: 'array', required: true, items: { type: 'string' } },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const crashes = value?.crashes ?? []
        if (crashes.length === 0) return [{ type: 'text', text: '(no crash / ANR found in the scanned window)' }]
        const blocks = crashes.map((c) => `${c.ts} [${c.kind}] pid=${c.pid} ${c.tag}\n  ${c.summary}\n  ` + c.lines.join('\n  '))
        return [{ type: 'text', text: blocks.join('\n\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      if (serial === '') return { crashes: [] }
      const scan = Math.min(Math.max(Number(args.lines ?? 2000) || 2000, 1), 2000)
      const context = Math.min(Math.max(Number(args.context ?? 8) || 8, 0), 40)
      const entries = engine.recent(serial, scan)
      const MARKER = /FATAL EXCEPTION|ANR in |AndroidRuntime:/
      const crashes = []
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]
        if (!MARKER.test(e.raw)) continue
        const start = Math.max(0, i - context)
        const end = Math.min(entries.length, i + context + 1)
        const block = entries.slice(start, end)
        const first = block.find((b) => /FATAL EXCEPTION|ANR in /.test(b.raw)) ?? e
        crashes.push({
          ts: first.ts,
          pid: first.pid,
          tag: first.tag,
          kind: /ANR in /.test(first.raw) ? 'ANR' : 'FATAL',
          summary: first.msg.slice(0, 240),
          lines: block.map((b) => b.raw),
        })
        i = end - 1
      }
      return { crashes }
    },
  })
}

/** The device_info agent tool: structured device facts. */
function deviceInfoTool(engine) {
  return defineTool({
    name: 'device_info',
    description: 'Get structured info about an attached Android device (model, brand, Android version, SDK, resolution, ABI, total memory, battery) — ' +
      'for environment/version checks before debugging.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          serial: { type: 'string', required: true },
          model: { type: 'string' },
          brand: { type: 'string' },
          androidVersion: { type: 'string' },
          sdk: { type: 'string' },
          resolution: { type: 'string' },
          abi: { type: 'string' },
          totalMemKb: { type: 'integer' },
          batteryLevel: { type: 'integer' },
          batteryStatus: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const rows = ['model', 'brand', 'androidVersion', 'sdk', 'resolution', 'abi', 'totalMemKb', 'batteryLevel', 'batteryStatus']
          .filter((k) => value?.[k] !== undefined && value[k] !== '')
          .map((k) => `${k}: ${value[k]}`)
        return [{ type: 'text', text: rows.length > 0 ? rows.join('\n') : '(no device)' }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      if (serial === '' || engine.adb === null) return { serial: '' }
      const sh = 'getprop ro.product.model; getprop ro.product.brand; getprop ro.build.version.release; getprop ro.build.version.sdk; getprop ro.product.cpu.abi; wm size; grep MemTotal /proc/meminfo; dumpsys battery | grep -E "level:|status:"'
      const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', sh], 20000)
      const lines = (result.stdout ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      const get = (i) => lines[i] ?? ''
      const memMatch = /MemTotal:\s*(\d+) kB/.exec(lines.find((l) => l.startsWith('MemTotal')) ?? '')
      const levelMatch = /level:\s*(\d+)/.exec(lines.find((l) => l.startsWith('level')) ?? '')
      const statusMatch = /status:\s*(\S+)/.exec(lines.find((l) => l.startsWith('status')) ?? '')
      return {
        serial,
        model: get(0) || undefined,
        brand: get(1) || undefined,
        androidVersion: get(2) || undefined,
        sdk: get(3) || undefined,
        abi: get(4) || undefined,
        resolution: (lines.find((l) => l.startsWith('Physical size')) ?? '').replace('Physical size: ', '') || undefined,
        totalMemKb: memMatch ? Number.parseInt(memMatch[1], 10) : undefined,
        batteryLevel: levelMatch ? Number.parseInt(levelMatch[1], 10) : undefined,
        batteryStatus: statusMatch?.[1] || undefined,
      }
    },
  })
}

/** The device_stats agent tool: one-shot CPU / memory / battery sample. */
function deviceStatsTool(engine) {
  return defineTool({
    name: 'device_stats',
    description: 'Take a one-shot sample of device CPU / memory / battery state — for performance and resource checks while debugging an app.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          cpu: { type: 'string' },
          cpuPct: { type: 'integer' },
          memTotalKb: { type: 'integer' },
          memFreeKb: { type: 'integer' },
          memAvailableKb: { type: 'integer' },
          memUsedKb: { type: 'integer' },
          memPct: { type: 'integer' },
          batteryLevel: { type: 'integer' },
          batteryStatus: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const rows = ['cpu', 'cpuPct', 'memTotalKb', 'memFreeKb', 'memAvailableKb', 'memUsedKb', 'memPct', 'batteryLevel', 'batteryStatus']
          .filter((k) => value?.[k] !== undefined && value[k] !== '')
          .map((k) => `${k}: ${value[k]}`)
        return [{ type: 'text', text: rows.length > 0 ? rows.join('\n') : '(no device)' }]
      },
    },
    async execute(args) {
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial : engine.deviceList().find(d => d.state === 'device')?.serial
      if (engine.adb === null || engine.devices.get(serial)?.state !== 'device') return {}
      const stats = await sharedStats(engine, serial)
      return {
        cpu: stats.cpu,
        cpuPct: stats.cpuPct,
        memTotalKb: stats.totalMemKb,
        memFreeKb: stats.freeMemKb,
        memAvailableKb: stats.availableMemKb,
        memUsedKb: stats.usedMemKb,
        memPct: stats.memPct,
        batteryLevel: stats.batteryLevel,
        batteryStatus: stats.batteryStatus,
      }
    },
  })
}

/** Shared runner for `adb shell input ...` commands. */
function inputShellTool(engine, name, description, argSpec, buildCommand) {
  return defineTool({
    name,
    description,
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      ...argSpec,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          code: { type: 'integer' },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
        },
      },
      render: (_args, value) => {
        const out = value?.stdout ?? ''
        const err = value?.stderr ?? ''
        const parts = []
        if (out !== '') parts.push(out.trimEnd())
        if (err !== '') parts.push('stderr: ' + err.trimEnd())
        if (parts.length === 0) parts.push(value?.ok ? 'done' : `input failed (exit ${value?.code ?? '?'})`)
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      if (engine.adb === null) return { ok: false, code: null, stdout: '', stderr: 'adb not found on this host' }
      if (serial === '') return { ok: false, code: null, stdout: '', stderr: 'no attached device; connect and authorize one first' }
      const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', buildCommand(args)], 15000)
      return { ok: result.ok, code: result.code, stdout: result.stdout, stderr: result.stderr }
    },
  })
}

/** The input_tap agent tool: simulate a tap. */
function inputTapTool(engine) {
  return inputShellTool(engine, 'input_tap',
    'Simulate a tap on the device screen at (x, y) — for UI automation flows. Combine with ui_dump to find element coordinates.',
    { x: { type: 'integer', description: 'X coordinate (pixels).' }, y: { type: 'integer', description: 'Y coordinate (pixels).' } },
    (a) => `input tap ${Number(a.x) | 0} ${Number(a.y) | 0}`)
}

/** The input_swipe agent tool: simulate a swipe. */
function inputSwipeTool(engine) {
  return inputShellTool(engine, 'input_swipe',
    'Simulate a swipe/drag on the device screen from (x1,y1) to (x2,y2), optionally with a duration in ms.',
    {
      x1: { type: 'integer', description: 'Start X.' }, y1: { type: 'integer', description: 'Start Y.' },
      x2: { type: 'integer', description: 'End X.' }, y2: { type: 'integer', description: 'End Y.' },
      duration: { type: 'integer', description: 'Duration in ms (optional, default 200).' },
    },
    (a) => `input swipe ${Number(a.x1) | 0} ${Number(a.y1) | 0} ${Number(a.x2) | 0} ${Number(a.y2) | 0} ${Math.max(Number(a.duration ?? 200) || 200, 0)}`)
}

/** The input_text agent tool: type text (spaces become %s, shell chars escaped). */
function inputTextTool(engine) {
  return inputShellTool(engine, 'input_text',
    'Type text into the focused field on the device (adb shell input text). Spaces are sent as %s; escape special characters as needed.',
    { text: { type: 'string', description: 'The text to type, e.g. "hello world".' } },
    (a) => {
      const raw = typeof a.text === 'string' ? a.text : ''
      const safe = raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/ /g, '%s')
      return `input text "${safe}"`
    })
}

/** The ui_dump agent tool: dump the current UI hierarchy (uiautomator). */
function uiDumpTool(engine) {
  return defineTool({
    name: 'ui_dump',
    description: 'Dump the current UI hierarchy of the device screen as XML (uiautomator dump) — lets you see buttons/text/coordinates on screen for UI automation.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          xml: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.ok !== true || !value.xml) return [{ type: 'text', text: value?.error ?? '(dump failed)' }]
        const xml = value.xml
        const clipped = xml.length > 6000 ? xml.slice(0, 6000) + `\n… (truncated, full ${xml.length} chars)` : xml
        return [{ type: 'text', text: clipped }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      if (engine.adb === null) return { ok: false, error: 'adb not found on this host' }
      if (serial === '') return { ok: false, error: 'no attached device; connect and authorize one first' }
      const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', 'uiautomator dump /sdcard/dsh-ui.xml >/dev/null 2>&1; cat /sdcard/dsh-ui.xml'], 30000)
      const xml = result.stdout.trim()
      if (result.ok && xml.startsWith('<?xml')) return { ok: true, xml }
      return { ok: false, error: (result.stderr || result.stdout || `dump failed (exit ${result.code ?? '?'})`).slice(0, 500) }
    },
  })
}

/** --------------------------------------------------- reverse-engineering */

/** The proc_list agent tool: structured process list. */
function procListTool(engine) {
  return defineTool({
    name: 'proc_list',
    description: 'List running processes on the device (pid, ppid, user, name) — find a process by name before reading its maps / memory.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      filter: { type: 'string', description: 'Optional case-insensitive substring to filter process names, e.g. "game" or "com.example".' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          processes: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                pid: { type: 'integer', required: true },
                ppid: { type: 'integer' },
                user: { type: 'string' },
                name: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const list = value?.processes ?? []
        if (list.length === 0) return [{ type: 'text', text: '(no processes)' }]
        const lines = list.map((p) => `${String(p.pid).padStart(6)} ${(p.user ?? '?').padEnd(10)} ${p.name}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      if (serial === '' || engine.adb === null) return { processes: [] }
      const needle = (typeof args.filter === 'string' ? args.filter.trim() : '').toLowerCase()
      return { processes: await listProcesses(engine, serial, needle) }
    },
  })
}

/** Read /proc/<pid>/maps and return unique file-backed module mappings (base/end/perms/path). Throws on permission failure. */
export async function listModules(engine, serial, pid) {
  const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', `cat /proc/${pid}/maps 2>&1`], 20000)
  if (!result.ok || result.stderr.includes('Permission denied') || /Permission denied|No such file/.test(result.stdout)) {
    throw new Error(`cannot read /proc/${pid}/maps (need root, or a debuggable app via run-as); output: ${(result.stdout || result.stderr).slice(0, 200)}`)
  }
  const seen = new Set()
  const modules = []
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    const m = /^([0-9a-f]+)-([0-9a-f]+)\s+([rwxps-]{4})\s+[0-9a-f]+\s+\S+\s+\d+\s+(.+)$/.exec(line)
    if (m === null) continue
    const path = m[4]
    if (!path.startsWith('/')) continue
    if (seen.has(path)) continue
    seen.add(path)
    modules.push({ base: m[1], end: m[2], perms: m[3], path })
  }
  return modules
}

/** The proc_maps agent tool: memory maps + module bases (reverse engineering core). */
function procMapsTool(engine) {
  return defineTool({
    name: 'proc_maps',
    description: 'Read /proc/<pid>/maps of a process and list memory-mapped modules (shared libraries, so bases) — ' +
      'the foundation for reverse engineering (find module base addresses, offsets, permissions). ' +
      'Note: reading other apps\' maps needs root or a debuggable/rooted device; own-process reads work via run-as on debuggable apps.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      pid: { type: 'integer', description: 'Process id (from proc_list).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pid: { type: 'integer', required: true },
          modules: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                base: { type: 'string', required: true },
                end: { type: 'string' },
                perms: { type: 'string' },
                path: { type: 'string' },
              },
            },
          },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.error) return [{ type: 'text', text: value.error }]
        const mods = value?.modules ?? []
        if (mods.length === 0) return [{ type: 'text', text: `(pid ${value?.pid ?? '?'}: no file-backed mappings)` }]
        const lines = mods.map((m) => `${m.base}${m.end ? '-' + m.end : ''} ${(m.perms ?? '').padEnd(4)} ${m.path}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      const pid = Number(args.pid)
      if (serial === '' || engine.adb === null || !Number.isInteger(pid) || pid <= 0) return { pid: 0, modules: [], error: 'a valid pid is required' }
      try {
        const modules = await listModules(engine, serial, pid)
        return { pid, modules }
      } catch (error) {
        return { pid, modules: [], error: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}

/** The proc_status agent tool: /proc/<pid>/status summary + smaps totals. */
function procStatusTool(engine) {
  return defineTool({
    name: 'proc_status',
    description: 'Read /proc/<pid>/status (state, uid, vm usage, threads) plus smaps Pss totals of a process — memory footprint analysis.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      pid: { type: 'integer', description: 'Process id (from proc_list).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pid: { type: 'integer', required: true },
          name: { type: 'string' },
          state: { type: 'string' },
          uid: { type: 'string' },
          vmSizeKb: { type: 'integer' },
          vmRssKb: { type: 'integer' },
          threads: { type: 'integer' },
          pssKb: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.error) return [{ type: 'text', text: value.error }]
        const rows = ['name', 'state', 'uid', 'vmSizeKb', 'vmRssKb', 'threads', 'pssKb']
          .filter((k) => value?.[k] !== undefined)
          .map((k) => `${k}: ${value[k]}`)
        return [{ type: 'text', text: rows.length > 0 ? rows.join('\n') : `(pid ${value?.pid ?? '?'}: no data)` }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      const pid = Number(args.pid)
      if (serial === '' || engine.adb === null || !Number.isInteger(pid) || pid <= 0) return { pid: 0, error: 'a valid pid is required' }
      const sh = `cat /proc/${pid}/status 2>&1; echo ===SMAPS===; awk '/^Pss:/ {s+=$2} END {print s}' /proc/${pid}/smaps 2>/dev/null; true`
      const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', sh], 20000)
      if (!result.ok || result.stdout.trim() === '' || /No such file|No such process/.test(result.stdout)) {
        return { pid, error: `cannot read /proc/${pid} (need root or debuggable app); output: ${(result.stdout || result.stderr).slice(0, 200)}` }
      }
      const [statusText, , smapsOut] = result.stdout.split(/\r?\n===SMAPS===\r?\n|\n===SMAPS===\n/)
      const field = (k) => { const m = new RegExp(`^${k}:\\s*(.+)$`, 'm').exec(statusText ?? ''); return m ? m[1].trim() : undefined }
      const kb = (k) => { const v = field(k); return v ? Number.parseInt(v, 10) || undefined : undefined }
      return {
        pid,
        name: field('Name'),
        state: field('State'),
        uid: field('Uid'),
        vmSizeKb: kb('VmSize'),
        vmRssKb: kb('VmRSS'),
        threads: kb('Threads'),
        pssKb: Number.parseInt((smapsOut ?? '').trim(), 10) || undefined,
      }
    },
  })
}

/** The mem_dump agent tool: read raw memory at an address (hex). */
function memDumpTool(engine) {
  return defineTool({
    name: 'mem_dump',
    description: 'Dump raw memory of a process at a given address as hex (via /proc/<pid>/mem) — for reverse engineering. ' +
      'Requires root on most devices (or a debuggable app via run-as). Address in hex, length in bytes (max 65536, default 256).',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      pid: { type: 'integer', description: 'Process id (from proc_list).' },
      address: { type: 'string', description: 'Start address in hex, e.g. "0x7a0000" or "7a0000".' },
      length: { type: 'integer', description: 'Bytes to read (default 256, max 65536).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pid: { type: 'integer', required: true },
          address: { type: 'string' },
          hex: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.error) return [{ type: 'text', text: value.error }]
        return [{ type: 'text', text: value?.hex ? `pid ${value.pid} @ ${value.address}:\n${value.hex}` : '(no data)' }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      const pid = Number(args.pid)
      const rawAddr = typeof args.address === 'string' ? args.address.trim() : ''
      const addr = Number.parseInt(rawAddr.replace(/^0x/i, ''), 16)
      const len = Math.min(Math.max(Number(args.length ?? 256) || 256, 1), 65536)
      if (serial === '' || engine.adb === null || !Number.isInteger(pid) || pid <= 0) return { pid: 0, error: 'a valid pid is required' }
      if (!Number.isFinite(addr) || addr < 0) return { pid, error: `invalid address: ${rawAddr}` }
      try {
        const hex = await dumpMemory(engine, serial, pid, addr, len)
        return { pid, address: '0x' + addr.toString(16), hex }
      } catch (error) {
        return { pid, address: '0x' + addr.toString(16), error: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}

/** The frida_server agent tool: deploy / start / stop frida-server. */
function fridaServerTool(engine) {
  return defineTool({
    name: 'frida_server',
    description: 'Manage frida-server on the device for dynamic instrumentation (reverse engineering): ' +
      'status (is it deployed/running), start (push a local frida-server binary and run it), stop (kill it). ' +
      'The frida-server binary must match the device ABI (arm64/arm/x86) — get it from the frida releases page.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      action: { type: 'string', enum: ['status', 'start', 'stop'], description: 'What to do: status / start / stop.' },
      localPath: { type: 'string', description: 'Absolute local path of the frida-server binary (required for start), e.g. "F:/tools/frida-server-16.5.5-android-arm64".' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          running: { type: 'boolean' },
          pid: { type: 'integer' },
          output: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.error) return [{ type: 'text', text: value.error }]
        const parts = []
        if (value?.running !== undefined) parts.push(`running: ${value.running}${value.pid ? ` (pid ${value.pid})` : ''}`)
        if (value?.output) parts.push(value.output.trimEnd())
        return [{ type: 'text', text: parts.length > 0 ? parts.join('\n') : `ok: ${value?.ok}` }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      const action = typeof args.action === 'string' ? args.action : 'status'
      if (engine.adb === null) return { ok: false, error: 'adb not found on this host' }
      if (serial === '') return { ok: false, error: 'no attached device; connect and authorize one first' }
      if (action === 'start') {
        const localPath = typeof args.localPath === 'string' ? args.localPath.trim() : ''
        if (localPath === '' || !existsSync(localPath)) return { ok: false, error: `frida-server binary not found: ${localPath || '(none given)'}` }
        const push = await runAdbFull(engine.adb, ['-s', serial, 'push', localPath, '/data/local/tmp/frida-server'], 120000)
        if (!push.ok) return { ok: false, error: `push failed: ${(push.stderr || push.stdout).slice(0, 200)}` }
        await runAdbFull(engine.adb, ['-s', serial, 'shell', 'chmod 755 /data/local/tmp/frida-server'], 10000)
        const start = await runAdbFull(engine.adb, ['-s', serial, 'shell', 'nohup /data/local/tmp/frida-server >/dev/null 2>&1 &'], 10000)
        if (!start.ok) return { ok: false, error: `start failed: ${(start.stderr || start.stdout).slice(0, 200)}` }
        const check = await runAdbFull(engine.adb, ['-s', serial, 'shell', 'ps -A | grep frida-server | head -1'], 10000)
        const m = /^\s*(\d+)/.exec(check.stdout ?? '')
        return { ok: true, running: m !== null, pid: m ? Number.parseInt(m[1], 10) : undefined, output: 'frida-server started' }
      }
      if (action === 'stop') {
        const stop = await runAdbFull(engine.adb, ['-s', serial, 'shell', 'pkill -f frida-server; echo stopped'], 10000)
        return { ok: stop.ok, running: false, output: 'frida-server stopped' }
      }
      // status
      const exists = await runAdbFull(engine.adb, ['-s', serial, 'shell', 'ls -l /data/local/tmp/frida-server 2>&1'], 10000)
      const running = await runAdbFull(engine.adb, ['-s', serial, 'shell', 'ps -A | grep frida-server | head -1'], 10000)
      const m = /^\s*(\d+)/.exec(running.stdout ?? '')
      return {
        ok: true,
        running: m !== null,
        pid: m ? Number.parseInt(m[1], 10) : undefined,
        output: `deployed: ${exists.ok ? 'yes' : 'no'}\n` + ((running.stdout ?? '').trim() || 'not running'),
      }
    },
  })
}

/** The mem_search agent tool: search process memory for a byte pattern. */
function memSearchTool(engine) {
  return defineTool({
    name: 'mem_search',
    description: 'Search a process\'s memory for a byte pattern — plain ASCII string or hex bytes ("hex:48656c6c6f") — and return byte offsets. ' +
      'Requires root (or a debuggable app via run-as). Scans with grep -aob over /proc/<pid>/mem; very large processes can be slow.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      pid: { type: 'integer', description: 'Process id (from proc_list).' },
      pattern: { type: 'string', description: 'Pattern to search: ASCII string ("hello") or hex bytes ("hex:48656c6c6f").' },
      maxResults: { type: 'integer', description: 'Max matches to return (default 20).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pid: { type: 'integer', required: true },
          pattern: { type: 'string' },
          offsets: { type: 'array', required: true, items: { type: 'integer' } },
          truncated: { type: 'boolean' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.error) return [{ type: 'text', text: value.error }]
        const offs = value?.offsets ?? []
        if (offs.length === 0) return [{ type: 'text', text: `(no match for "${value?.pattern ?? ''}" in pid ${value?.pid ?? '?'})` }]
        const hex = offs.map((o) => '0x' + o.toString(16)).join('\n')
        return [{ type: 'text', text: `pattern "${value.pattern}" in pid ${value.pid}:\n${hex}${value.truncated ? '\n(truncated)' : ''}` }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      const pid = Number(args.pid)
      const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : ''
      const max = Math.min(Math.max(Number(args.maxResults ?? 20) || 20, 1), 200)
      if (serial === '' || engine.adb === null || !Number.isInteger(pid) || pid <= 0) return { pid: 0, offsets: [], error: 'a valid pid is required' }
      if (pattern === '') return { pid, offsets: [], error: 'pattern is required (string or hex:...)' }
      try {
        const { offsets, truncated } = await searchMemory(engine, serial, pid, pattern, max)
        return { pid, pattern, offsets, truncated }
      } catch (error) {
        return { pid, pattern, offsets: [], error: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}

/** The proc_smaps agent tool: per-region memory detail (top Pss regions). */
function procSmapsTool(engine) {
  return defineTool({
    name: 'proc_smaps',
    description: 'Read /proc/<pid>/smaps and return the top memory regions by Pss (size/rss/pss per mapping) — detailed memory footprint analysis. ' +
      'Requires root or matching permissions.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      pid: { type: 'integer', description: 'Process id (from proc_list).' },
      top: { type: 'integer', description: 'Number of top regions to return (default 10, max 50).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pid: { type: 'integer', required: true },
          regions: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                start: { type: 'string', required: true },
                end: { type: 'string' },
                perms: { type: 'string' },
                path: { type: 'string' },
                sizeKb: { type: 'integer' },
                rssKb: { type: 'integer' },
                pssKb: { type: 'integer' },
              },
            },
          },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.error) return [{ type: 'text', text: value.error }]
        const regs = value?.regions ?? []
        if (regs.length === 0) return [{ type: 'text', text: `(pid ${value?.pid ?? '?'}: no regions)` }]
        const lines = regs.map((r) => `${r.start}${r.end ? '-' + r.end : ''} ${(r.perms ?? '').padEnd(4)} pss=${r.pssKb ?? '?'}kB rss=${r.rssKb ?? '?'}kB ${r.path ?? ''}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      const pid = Number(args.pid)
      const top = Math.min(Math.max(Number(args.top ?? 10) || 10, 1), 50)
      if (serial === '' || engine.adb === null || !Number.isInteger(pid) || pid <= 0) return { pid: 0, regions: [], error: 'a valid pid is required' }
      const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', `cat /proc/${pid}/smaps 2>&1; true`], 30000)
      const text = result.stdout ?? ''
      if (!result.ok || /Permission denied|No such file|No such process/.test(text) || text.trim() === '') {
        return { pid, regions: [], error: `cannot read /proc/${pid}/smaps (need root or matching perms); output: ${text.slice(0, 200)}` }
      }
      const regions = []
      let current = null
      for (const line of text.split(/\r?\n/)) {
        const header = /^([0-9a-f]+)-([0-9a-f]+)\s+([rwxps-]{4})\s+\S+\s+\S+\s+\d+\s*(.*)$/.exec(line)
        if (header !== null) {
          current = { start: header[1], end: header[2], perms: header[3], path: header[4] ?? '', sizeKb: 0, rssKb: 0, pssKb: 0 }
          regions.push(current)
          continue
        }
        if (current === null) continue
        const field = /^(Size|Rss|Pss):\s+(\d+) kB$/.exec(line.trim())
        if (field !== null) {
          if (field[1] === 'Size') current.sizeKb = Number.parseInt(field[2], 10)
          else if (field[1] === 'Rss') current.rssKb = Number.parseInt(field[2], 10)
          else current.pssKb = Number.parseInt(field[2], 10)
        }
      }
      const topRegions = regions
        .filter((r) => r.pssKb > 0)
        .sort((a, b) => b.pssKb - a.pssKb)
        .slice(0, top)
        .map(({ start, end, perms, path, sizeKb, rssKb, pssKb }) => ({ start, end, perms, path, sizeKb, rssKb, pssKb }))
      return { pid, regions: topRegions }
    },
  })
}

/** frida script templates (reverse engineering quick starts). */
const FRIDA_TEMPLATES = {
  hook_method: (target, method) => `// hook_method: log args + return of a Java method
// usage: frida -U -f <package> -l hook.js   (or attach to a running app)
Java.perform(function () {
  var clsName = "${target ?? 'com.example.Class'}";
  var methodName = "${method ?? 'method'}";
  var cls = Java.use(clsName);
  cls[methodName].overloads.forEach(function (ov) {
    ov.implementation = function () {
      var args = Array.prototype.slice.call(arguments).map(String).join(", ");
      console.log("[" + clsName + "." + methodName + "] called(" + args + ")");
      var ret = ov.apply(this, arguments);
      console.log("[" + clsName + "." + methodName + "] => " + ret);
      return ret;
    };
  });
  console.log("[*] hooked " + clsName + "." + methodName);
});`,
  trace_native: (target) => `// trace_native: trace a native export, target "libfoo.so!func"
var spec = "${target ?? 'libfoo.so!func'}";
var sep = spec.indexOf("!");
if (sep < 0) { console.log("usage: lib.so!func"); throw 0; }
var moduleName = spec.slice(0, sep);
var funcName = spec.slice(sep + 1);
var base = Module.findBaseAddress(moduleName);
if (!base) { console.log("[!] module not loaded: " + moduleName); throw 0; }
var addr = Module.findExportByName(moduleName, funcName);
if (!addr) { console.log("[!] export not found: " + funcName); throw 0; }
Interceptor.attach(addr, {
  onEnter: function (args) {
    var a = [];
    for (var i = 0; i < 8; i++) a.push(args[i]);
    console.log("[+] " + funcName + "(" + a.join(", ") + ")");
  },
  onLeave: function (retval) { console.log("[+] " + funcName + " => " + retval); }
});
console.log("[*] tracing " + spec + " @ " + addr);`,
  scan_memory: (target) => `// scan_memory: scan all modules for a hex pattern ("hex:48 65 6c 6c 6f" or raw hex)
var pattern = "${target ?? 'hex:48 65 6c 6c 6f'}";
if (pattern.indexOf("hex:") === 0) pattern = pattern.slice(4);
var bytes = pattern.split(/\\s+/).filter(Boolean).map(function (b) { return parseInt(b, 16); });
if (bytes.some(function (b) { return isNaN(b); })) { console.log("[!] bad hex pattern"); throw 0; }
Process.enumerateModules().forEach(function (m) {
  try {
    Memory.scan(m.base, m.size, bytes, {
      onMatch: function (addr, size) {
        console.log("found @ " + addr + " in " + m.name + " (+0x" + addr.sub(m.base).toString(16) + ")");
      },
      onComplete: function () {}
    });
  } catch (e) {}
});
console.log("[*] scanning " + Process.enumerateModules().length + " modules");`,
  bypass_debug: () => `// bypass_debug: basic anti-debug / anti-frida helpers
// 1) observe ptrace (self-attach tricks), 2) hide common frida markers
var ptrace = Module.findExportByName(null, "ptrace");
if (ptrace) {
  Interceptor.attach(ptrace, {
    onEnter: function (args) { console.log("[*] ptrace called, request=" + args[0]); },
    onLeave: function (retval) { if (retval.toInt32() === -1) console.log("[*] ptrace denied (anti-debug active)"); }
  });
}
try {
  Java.perform(function () {
    // neutralize common "is frida running" checks by spamming hooks is out of scope;
    // this template focuses on ptrace observation.
  });
} catch (e) {}
console.log("[*] basic anti-debug helpers installed (ptrace observer)");`,
  dump_class: (target) => `// dump_class: list methods and fields of a Java class
Java.perform(function () {
  var clsName = "${target ?? 'com.example.Class'}";
  var cls = Java.use(clsName);
  console.log("[*] " + clsName + " methods:");
  cls.class.getDeclaredMethods().forEach(function (m) { console.log("  " + m.toString()); });
  console.log("[*] fields:");
  cls.class.getDeclaredFields().forEach(function (f) { console.log("  " + f.toString()); });
});`,
}

/** The frida_script agent tool: generate ready-to-use frida scripts. */
function fridaScriptTool(engine) {
  return defineTool({
    name: 'frida_script',
    description: 'Generate a ready-to-use frida JavaScript script from a built-in template (hook_method / trace_native / scan_memory / bypass_debug / dump_class) ' +
      'and optionally write it to a local file, then use with frida_server + "frida -U -f <pkg> -l <script>".',
    parameters: {
      template: { type: 'string', enum: ['hook_method', 'trace_native', 'scan_memory', 'bypass_debug', 'dump_class'], description: 'Which template to generate.' },
      target: { type: 'string', description: 'Template-specific target: class name (hook_method/dump_class), "lib.so!func" (trace_native), hex pattern (scan_memory).' },
      method: { type: 'string', description: 'Method name for hook_method (optional; hooks the given method of the target class).' },
      output: { type: 'string', description: 'Optional local file path to write the script to, e.g. "F:/tools/hook.js".' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          script: { type: 'string', required: true },
          wroteTo: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.error) return [{ type: 'text', text: value.error }]
        return [{ type: 'text', text: value?.script ?? '' }]
      },
    },
    async execute(args) {
      const template = typeof args.template === 'string' ? args.template : ''
      const target = typeof args.target === 'string' ? args.target.trim() : ''
      const method = typeof args.method === 'string' ? args.method.trim() : ''
      const generator = FRIDA_TEMPLATES[template]
      if (generator === undefined) {
        return { script: '', error: `unknown template: ${template}; pick one of ${Object.keys(FRIDA_TEMPLATES).join(' / ')}` }
      }
      const script = generator(target || undefined, method || undefined)
      const output = typeof args.output === 'string' ? args.output.trim() : ''
      if (output !== '') {
        try {
          const { writeFileSync, mkdirSync } = await import('node:fs')
          mkdirSync(dirname(output), { recursive: true })
          writeFileSync(output, script, 'utf8')
          return { script, wroteTo: output }
        } catch (error) {
          return { script, error: `failed to write ${output}: ${error instanceof Error ? error.message : String(error)}` }
        }
      }
      return { script }
    },
  })
}

/** ------------------------------------------------- new tools (0.6.0) */

/** Strip internal raw/cont fields for strict agent output schemas. */
function logEntryToOutput(list) {
  return list.map((e) => ({ ts: e.ts, pid: e.pid, tid: e.tid, level: e.level, tag: e.tag, msg: e.msg }))
}

/** The logcat_history agent tool: read on-disk log history (persistence). */
function logcatHistoryTool(engine) {
  return defineTool({
    name: 'logcat_history',
    description: 'Read historical logcat entries from disk (dsh-logcat persists every line to ~/.dsh/logcat/logs, so history survives GUI restarts and covers time before the plugin attached). ' +
      'Merges disk history with the live ring buffer (no duplicates), newest last. Triggers: logs from earlier / before this session, look back in time.',
    parameters: {
      serial: { type: 'string', description: 'Device serial (may be an offline device with saved history; optional, defaults to the first attached device).' },
      lines: { type: 'integer', description: 'Max entries to return (default 1000, max 5000).' },
      level: { type: 'string', enum: ['V', 'D', 'I', 'W', 'E', 'F'], description: 'Minimum severity filter.' },
      filter: { type: 'string', description: 'Substring to filter the raw line (case-insensitive).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ts: { type: 'string', required: true },
                pid: { type: 'integer', required: true },
                tid: { type: 'integer', required: true },
                level: { type: 'string', required: true },
                tag: { type: 'string', required: true },
                msg: { type: 'string', required: true },
              },
            },
          },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const entries = value?.entries ?? []
        if (entries.length === 0) return [{ type: 'text', text: '(no history)' }]
        const levels = ['V', 'D', 'I', 'W', 'E', 'F']
        const lines = entries.map((e) => {
          const level = e.level !== '' ? e.level : '?'
          const min = levels.indexOf(level)
          const shown = min >= 2 ? level : (min >= 0 ? '·' : ' ')
          return `${e.ts} ${String(e.pid).padStart(5)} ${String(e.tid).padStart(5)} ${shown} ${e.tag.padEnd(16)} : ${e.msg}`
        })
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      if (serial === '') return { entries: [] }
      const lines = Math.min(Math.max(Number(args.lines ?? 1000) || 1000, 1), 5000)
      const level = typeof args.level === 'string' ? args.level : ''
      const filter = typeof args.filter === 'string' ? args.filter : ''
      try {
        const entries = await engine.history(serial, lines, level, filter, true)
        return { entries: logEntryToOutput(entries) }
      } catch {
        return { entries: [], note: 'failed to read history from disk' }
      }
    },
  })
}

/** The crash_sessions agent tool: list auto-captured crash snapshots. */
function crashSessionsTool(engine) {
  return defineTool({
    name: 'crash_sessions',
    description: 'List auto-captured crash/ANR snapshots — dsh-logcat saves a screenshot + log context to ~/.dsh/logcat/crashes whenever a FATAL EXCEPTION / ANR appears in the stream. ' +
      'Use to review crashes that happened while the plugin was attached. Triggers: check crash history, what crashed earlier, get saved crash context.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      limit: { type: 'integer', description: 'Max sessions to return (default 20, max 100).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          crashes: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                ts: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                pid: { type: 'integer' },
                summary: { type: 'string' },
                hasScreenshot: { type: 'boolean' },
              },
            },
          },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.error) return [{ type: 'text', text: value.error }]
        const crashes = value?.crashes ?? []
        if (crashes.length === 0) return [{ type: 'text', text: '(no saved crash snapshots yet)' }]
        const lines = crashes.map((c) => `${c.ts} [${c.kind}] pid=${c.pid ?? '?'} ${c.hasScreenshot ? '[shot]' : '[no shot]'} ${c.summary}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      if (serial === '') return { crashes: [], error: 'no device; pass a serial that has saved snapshots' }
      const limit = Math.min(Math.max(Number(args.limit ?? 20) || 20, 1), 100)
      try {
        const all = await engine.listCrashes(serial)
        return { crashes: all.slice(0, limit).map(({ id, ts, kind, pid, summary, hasScreenshot }) => ({ id, ts, kind, pid, summary, hasScreenshot })) }
      } catch (error) {
        return { crashes: [], error: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}

/** The logcat_events agent tool: read the Android events buffer. */
function logcatEventsTool(engine) {
  return defineTool({
    name: 'logcat_events',
    description: 'Read the Android events buffer (logcat -b events) — system event tags like am_* (app start/stop/crash), activity lifecycle, input events. ' +
      'Dumps on demand; the Logcat panel\'s events view keeps a live stream. Triggers: app lifecycle events, activity launch/crash events, am_* events.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      lines: { type: 'integer', description: 'Max entries to return (default 200, max 2000).' },
      filter: { type: 'string', description: 'Substring to filter the raw line (case-insensitive).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ts: { type: 'string', required: true },
                pid: { type: 'integer', required: true },
                tid: { type: 'integer', required: true },
                level: { type: 'string', required: true },
                tag: { type: 'string', required: true },
                msg: { type: 'string', required: true },
              },
            },
          },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const entries = value?.entries ?? []
        if (entries.length === 0) return [{ type: 'text', text: '(no events entries)' }]
        const lines = entries.map((e) => `${e.ts} ${String(e.pid).padStart(5)} ${String(e.tid).padStart(5)} ${e.level !== '' ? e.level : ' '} ${e.tag.padEnd(18)} : ${e.msg}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== '' ? args.serial : devices[0]?.serial ?? ''
      if (serial === '' || engine.adb === null) return { entries: [] }
      const lines = Math.min(Math.max(Number(args.lines ?? 200) || 200, 1), 2000)
      const filter = typeof args.filter === 'string' ? args.filter : ''
      let entries = engine.eventsRecent(serial, lines, filter)
      if (entries.length === 0) {
        // No live stream data yet — prime once with a one-shot dump.
        const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', `logcat -d -b events -v threadtime -t ${lines}`], 20000)
        if (result.ok) {
          const parsed = (result.stdout ?? '').split(/\r?\n/).map(parseLogcatLine).filter(Boolean)
          const needle = filter.trim().toLowerCase()
          const picked = parsed.filter((e) => needle === '' || e.raw.toLowerCase().includes(needle))
          entries = picked.slice(-lines)
        }
      }
      return { entries: logEntryToOutput(entries) }
    },
  })
}

/** The app_info agent tool: installed-app version facts. */
function appInfoTool(engine) {
  return defineTool({
    name: 'app_info',
    description: 'Get info about an installed app on a device: version name, version code, APK path (dumpsys package + pm path). ' +
      'Use to check whether the installed build matches the latest one. Triggers: check installed app version, verify deployment.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      package: { type: 'string', description: 'The app package, e.g. "com.example.app".' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          installed: { type: 'boolean' },
          versionName: { type: 'string' },
          versionCode: { type: 'integer' },
          path: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.error) return [{ type: 'text', text: value.error }]
        const rows = ['versionName', 'versionCode', 'path'].filter((k) => value?.[k] !== undefined && value[k] !== '')
        const text = rows.map((k) => `${k}: ${value[k]}`).join('\n')
        return [{ type: 'text', text: value?.installed ? `installed: yes\n${text}` : 'installed: no' }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      const pkg = (typeof args.package === 'string' ? args.package : '').trim().replace(/'/g, '')
      if (engine.adb === null) return { ok: false, error: 'adb not found on this host' }
      if (serial === '') return { ok: false, error: 'no attached device; connect and authorize one first' }
      if (pkg === '') return { ok: false, error: 'package is required' }
      const sh = `dumpsys package '${pkg}' | grep -E "^\\s+versionName=|^\\s+versionCode=" ; pm path '${pkg}'`
      const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', sh], 20000)
      const out = result.stdout ?? ''
      const pathMatch = /package:(\S+)/.exec(out)
      const codeMatch = /versionCode=(\d+)/.exec(out)
      const nameMatch = /versionName=(\S+)/.exec(out)
      const installed = pathMatch !== null || (result.ok && out.includes(pkg))
      return {
        ok: result.ok,
        installed,
        versionName: nameMatch?.[1] || undefined,
        versionCode: codeMatch ? Number.parseInt(codeMatch[1], 10) : undefined,
        path: pathMatch?.[1] || undefined,
      }
    },
  })
}

/** The activity_current agent tool: currently focused activity. */
function activityCurrentTool(engine) {
  return defineTool({
    name: 'activity_current',
    description: 'Get the currently focused/resumed activity of the device (dumpsys activity activities) — know what screen the app is on for UI automation.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          activity: { type: 'string' },
          package: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.error) return [{ type: 'text', text: value.error }]
        return [{ type: 'text', text: value?.activity ? `activity: ${value.activity}${value.package ? `\npackage: ${value.package}` : ''}` : '(no focused activity found)' }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      if (engine.adb === null) return { error: 'adb not found on this host' }
      if (serial === '') return { error: 'no attached device; connect and authorize one first' }
      const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', 'dumpsys activity activities | grep -E "mResumedActivity|topResumedActivity" | head -1'], 20000)
      const line = (result.stdout ?? '').split(/\r?\n/).find((l) => /mResumedActivity|topResumedActivity/.test(l)) ?? ''
      const m = /ActivityRecord\{[^}]*\s+u\d+\s+([^\s}]+)/.exec(line)
      if (m === null) return { error: (result.stdout || result.stderr || '(no focused activity)').slice(0, 200) }
      const component = m[1]
      const [pkg, act] = component.split('/')
      return { activity: component, package: pkg ?? undefined }
    },
  })
}

/** The input_keyevent agent tool: send hardware key events. */
function inputKeyeventTool(engine) {
  return defineTool({
    name: 'input_keyevent',
    description: 'Send a hardware key event to the device (adb shell input keyevent) — home / back / recents / enter / volume / power / wakeup etc. ' +
      'For UI automation and screen control. Keys: ' + Object.keys(KEYCODES).join(', ') + '.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      key: { type: 'string', enum: Object.keys(KEYCODES), description: 'Named key to press.' },
      code: { type: 'integer', description: 'Alternative: raw Android keycode integer (overrides key).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          code: { type: 'integer' },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
        },
      },
      render: (_args, value) => {
        const out = value?.stdout ?? ''
        const err = value?.stderr ?? ''
        const parts = []
        if (out !== '') parts.push(out.trimEnd())
        if (err !== '') parts.push('stderr: ' + err.trimEnd())
        if (parts.length === 0) parts.push(value?.ok ? `keyevent ${value?.code ?? '?'} sent` : `keyevent failed (exit ${value?.code ?? '?'})`)
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      const key = typeof args.key === 'string' ? args.key : ''
      const code = Number.isInteger(args.code) ? args.code : KEYCODES[key]
      if (engine.adb === null) return { ok: false, code: null, stdout: '', stderr: 'adb not found on this host' }
      if (serial === '') return { ok: false, code: null, stdout: '', stderr: 'no attached device; connect and authorize one first' }
      if (!Number.isInteger(code) || code <= 0) return { ok: false, code: null, stdout: '', stderr: `unknown key: ${key || '(none)'}` }
      const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', `input keyevent ${code}`], 15000)
      return { ok: result.ok, code, stdout: result.stdout, stderr: result.stderr }
    },
  })
}

/** The app_launch agent tool: start an app (resolves the launcher activity). */
function appLaunchTool(engine) {
  return defineTool({
    name: 'app_launch',
    description: 'Launch an installed app on the device (am start). Resolves the launcher activity automatically when not given. ' +
      'Triggers: start the app under test, open an app for UI automation.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      package: { type: 'string', description: 'The app package, e.g. "com.example.app".' },
      activity: { type: 'string', description: 'Optional explicit component "pkg/.Activity" (defaults to the launcher activity).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          component: { type: 'string' },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
        },
      },
      render: (_args, value) => {
        const parts = []
        if (value?.component) parts.push('component: ' + value.component)
        if (value?.stdout) parts.push(value.stdout.trimEnd())
        if (value?.stderr) parts.push('stderr: ' + value.stderr.trimEnd())
        if (parts.length === 0) parts.push(value?.ok ? 'launched' : `launch failed (exit ${value?.code ?? '?'})`)
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      const pkg = (typeof args.package === 'string' ? args.package : '').trim().replace(/'/g, '')
      let component = (typeof args.activity === 'string' ? args.activity : '').trim().replace(/'/g, '')
      if (engine.adb === null) return { ok: false, stdout: '', stderr: 'adb not found on this host' }
      if (serial === '') return { ok: false, stdout: '', stderr: 'no attached device; connect and authorize one first' }
      if (pkg === '') return { ok: false, stdout: '', stderr: 'package is required' }
      if (component === '' || !component.includes('/')) {
        const res = await runAdbFull(engine.adb, ['-s', serial, 'shell', `cmd package resolve-activity --brief '${pkg}' | tail -1`], 20000)
        const line = (res.stdout ?? '').split(/\r?\n/).map((s) => s.trim()).find((l) => l.includes('/'))
        if (line === undefined) return { ok: false, stdout: '', stderr: `cannot resolve launcher activity for ${pkg} (is it installed?)` }
        component = line
      }
      const start = await runAdbFull(engine.adb, ['-s', serial, 'shell', `am start -n '${component}'`], 20000)
      return { ok: start.ok, component, stdout: start.stdout, stderr: start.stderr }
    },
  })
}

/** The app_stop agent tool: force-stop an app. */
function appStopTool(engine) {
  return defineTool({
    name: 'app_stop',
    description: 'Force-stop an app on the device (am force-stop) — ends its process and current state. ' +
      'DESTRUCTIVE to the app\'s runtime state (it restarts cold): confirm intent before use.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      package: { type: 'string', description: 'The app package, e.g. "com.example.app".' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          code: { type: 'integer' },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
        },
      },
      render: (_args, value) => {
        const parts = []
        if (value?.stdout) parts.push(value.stdout.trimEnd())
        if (value?.stderr) parts.push('stderr: ' + value.stderr.trimEnd())
        if (parts.length === 0) parts.push(value?.ok ? 'stopped' : `stop failed (exit ${value?.code ?? '?'})`)
        return [{ type: 'text', text: parts.join('\n') }]
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      const pkg = (typeof args.package === 'string' ? args.package : '').trim().replace(/'/g, '')
      if (engine.adb === null) return { ok: false, code: null, stdout: '', stderr: 'adb not found on this host' }
      if (serial === '') return { ok: false, code: null, stdout: '', stderr: 'no attached device; connect and authorize one first' }
      if (pkg === '') return { ok: false, code: null, stdout: '', stderr: 'package is required' }
      const result = await runAdbFull(engine.adb, ['-s', serial, 'shell', `am force-stop '${pkg}'`], 15000)
      return { ok: result.ok, code: result.code, stdout: result.stdout, stderr: result.stderr }
    },
  })
}

/** The screen_capture agent tool: one-shot screenshot for multimodal flows. */
function screenCaptureTool(ctx, engine) {
  return defineTool({
    name: 'screen_capture',
    description: 'Capture the device screen as a PNG — saved to a local file, and embedded into the conversation as an image block so a multimodal model can see the screen (deployment permitting). ' +
      'Pair with input_tap / input_swipe / input_text / input_keyevent for visual debugging loops. Triggers: see the phone screen, screenshot for bug analysis.',
    parameters: {
      serial: { type: 'string', description: 'Device serial from logcat_devices (optional; defaults to the first attached device).' },
      path: { type: 'string', description: 'Optional local file path to save the PNG (default ~/.dsh/logcat/screens/<serial>-<ts>.png).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          path: { type: 'string' },
          size: { type: 'integer' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          embedded: { type: 'boolean' },
          embeddedRef: {
            type: 'object',
            additionalProperties: false,
            properties: {
              attachmentId: { type: 'string', required: true },
              mediaType: { type: 'string', required: true },
              bytes: { type: 'integer', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
            },
          },
          error: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value?.error) return [{ type: 'text', text: value.error }]
        const blocks = []
        if (value?.embeddedRef !== undefined && value?.embeddedRef !== null) {
          blocks.push({ type: 'image', attachment: value.embeddedRef })
        }
        const parts = [`screen captured: ${value?.path ?? '?'} (${value?.size ?? 0} bytes, ${value?.width ?? '?'}x${value?.height ?? '?'})`]
        if (value?.embedded === true) parts.push('(image embedded in this result)')
        blocks.push({ type: 'text', text: parts.join('\n') })
        return blocks
      },
    },
    async execute(args) {
      const devices = engine.deviceList()
      const serial = typeof args.serial === 'string' && args.serial !== ''
        ? args.serial
        : devices.find((d) => d.state === 'device')?.serial ?? ''
      if (engine.adb === null) return { ok: false, error: 'adb not found on this host' }
      if (serial === '') return { ok: false, error: 'no attached device; connect and authorize one first' }
      try {
        const png = await runAdbBinary(engine.adb, ['-s', serial, 'exec-out', 'screencap', '-p'], 15000)
        const screensRoot = join(engine.logRoot, 'screens')
        mkdirSync(screensRoot, { recursive: true })
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const rel = `${engine.safeName(serial)}-${stamp}.png`
        const file = typeof args.path === 'string' && args.path.trim() !== ''
          ? args.path.trim()
          : join(screensRoot, rel)
        await fsp.writeFile(file, png)
        // PNG intrinsic dimensions from the IHDR chunk (bytes 16-23).
        let width
        let height
        if (png.length > 24 && png[0] === 0x89) {
          width = png.readUInt32BE(16)
          height = png.readUInt32BE(20)
        }
        // Embed into the conversation through the attachment service when available.
        let embeddedRef = null
        try {
          const store = typeof ctx.attachments?.saveImage === 'function' ? ctx.attachments : null
          if (store !== null) {
            const ref = await store.saveImage({ data: png, mediaType: 'image/png', name: rel })
            embeddedRef = {
              attachmentId: ref.attachmentId,
              mediaType: ref.mediaType,
              bytes: ref.bytes,
              width: ref.width,
              height: ref.height,
            }
          }
        } catch { /* attachment embed is best-effort */ }
        return {
          ok: true,
          path: file,
          size: png.length,
          width,
          height,
          embedded: embeddedRef !== null,
          embeddedRef,
        }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}

/** ------------------------------------------------------------------ */

/** Mount the adb engine, routes, tool, and announcement. */
export function apply(ctx, config) {
  const resolve = () => ({
    enabled: config?.enabled ?? true,
    announceToAgent: config?.announceToAgent ?? true,
  })

  const engine = new AdbEngine()
  // Observable handle for diagnostics and self-checks. Real cordis contexts
  // reject bare property assignment ("cannot set property without provide"),
  // so publish through ctx.provide when available and fall back to direct
  // assignment for the plain-object stub used by selfcheck.mjs.
  const logcatHandle = {
    engine,
    status: () => ({
      adbPath: engine.adb,
      adbVersion: engine.adbVersion,
      ready: engine.adb !== null,
      devices: engine.deviceList(),
      streaming: [...engine.streams.keys()],
      eventsStreaming: [...engine.eventsStreams.keys()],
      videoStreaming: [...engine.videoStreams.keys()],
      bufferSizes: Object.fromEntries([...engine.buffers.entries()].map(([s, b]) => [s, b.length])),
      currentPackage: engine.currentPackage,
    }),
  }
  if (typeof ctx.provide === 'function') ctx.provide('logcat', logcatHandle)
  else ctx.logcat = logcatHandle
  let inited = false
  const initOnce = () => {
    if (inited) return
    inited = true
    void ensureVersionCheck()
    void engine.init().then((ok) => {
      if (ok) engine.startPolling()
    })
  }

  const { routes, upgrade } = makeRoutes(engine)
  let disposeRoutes
  let disposeTools
  let disposeSection

  const sync = () => {
    const value = resolve()
    if (disposeSection !== undefined) { disposeSection(); disposeSection = undefined }
    if (disposeRoutes !== undefined) { disposeRoutes(); disposeRoutes = undefined }
    if (disposeTools !== undefined) { disposeTools(); disposeTools = undefined }
    if (!value.enabled) return
    if (value.announceToAgent) {
      disposeSection = ctx.systemPrompt.section({
        name: 'plugin:dsh-logcat',
        order: SECTION_ORDER,
        text: logcatGuidance(engine),
      })
    }
    disposeRoutes = ctx.effect(() => {
      const disposers = routes.map((route) => ctx.webServer.register(route))
      const upgradeDisposer = ctx.webServer.registerUpgrade(upgrade)
      return () => {
        for (const dispose of disposers) dispose()
        upgradeDisposer()
      }
    }, 'dsh-logcat: routes')
    disposeTools = ctx.effect(() => {
      const disposers = [
        logcatRecentTool(engine),
        logcatDevicesTool(engine),
        adbExecTool(engine),
        logcatSetPackageTool(engine),
        adbInstallTool(engine),
        adbPullTool(engine),
        logcatCrashTool(engine),
        logcatHistoryTool(engine),
        crashSessionsTool(engine),
        logcatEventsTool(engine),
        appInfoTool(engine),
        activityCurrentTool(engine),
        inputKeyeventTool(engine),
        appLaunchTool(engine),
        appStopTool(engine),
        screenCaptureTool(ctx, engine),
        deviceInfoTool(engine),
        deviceStatsTool(engine),
        inputTapTool(engine),
        inputSwipeTool(engine),
        inputTextTool(engine),
        uiDumpTool(engine),
        procListTool(engine),
        procMapsTool(engine),
        procStatusTool(engine),
        memDumpTool(engine),
        fridaServerTool(engine),
        memSearchTool(engine),
        procSmapsTool(engine),
        fridaScriptTool(engine),
      ].map((tool) => ctx.tools.register(tool))
      return () => { for (const dispose of disposers) dispose() }
    }, 'dsh-logcat: tools')
    initOnce()
  }

  ctx.effect(() => () => {
    engine.dispose()
  }, 'dsh-logcat: engine')

  sync()
}
