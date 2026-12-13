// Read-only main-process metrics. Keep CPU baselines on the client so two
// viewers can sample the same process at different intervals independently.
const packagePattern = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/

function sampleCommand(pkg, launch) {
  // Only the validated package name is interpolated. Refuse ambiguous pidof
  // results (e.g. multiple Android profiles) instead of picking one at random.
  return [
    `p=$(pidof ${pkg})`,
    'case "$p" in "") echo MISSING; exit;; *[!0-9]*) echo AMBIGUOUS; exit;; esac',
    'echo PID:$p',
    'echo HZ:$(getconf CLK_TCK)',
    'echo UP:$(cat /proc/uptime)',
    'cat /proc/$p/stat',
    'grep -E "^(VmRSS|Threads):" /proc/$p/status',
    'dumpsys meminfo -s "$p" | grep -E "MEMINFO in pid|Java Heap:|Native Heap:|Graphics:|TOTAL"',
    'dumpsys gfxinfo "$p" | grep -E "Graphics info for pid|Stats since:|Total frames rendered:|Janky frames:|95th percentile:"',
    ...(launch ? [
      `logcat -b events -d -t 800 -v epoch wm_activity_launch_time:I am_activity_launch_time:I '*:S' | grep -F '${pkg}/' | tail -n 1`,
      'echo NOW:$(date +%s.%N)',
    ] : []),
    `echo END:$(pidof ${pkg})`,
  ].join('\n')
}

function number(text) {
  return /^\d+(?:\.\d+)?$/.test(text) && Number.isFinite(+text) ? +text : null
}

function launchEvent(text, pkg, age) {
  // Device clock only. The event doesn't include a PID; reject anything
  // predating the current process rather than attribute it to a restart.
  const now = number(text.match(/^NOW:(\d+\.\d+)\s*$/m)?.[1])
  if (age === null || now === null) return null
  const match = text.match(/^\s*(\d+\.\d+)\s+.*\b(?:wm|am)_activity_launch_time\s*:\s*\[([^\]]+)\]/m)
  if (!match) return null
  const fields = match[2].split(',').map(value => value.trim())
  const component = fields.findIndex(field => field.startsWith(pkg + '/'))
  const ms = number(fields[component + 1])
  const at = Number(match[1]) * 1000
  return component >= 0 && ms !== null && at >= (now - age) * 1000 && at <= now * 1000 && Number.isFinite(new Date(at).getTime()) ? { at, ms } : null
}

export function parsePerformance(text, pkg) {
  if (/^MISSING\b/.test(text)) return { error: '未找到主进程，请核对包名和应用运行状态' }
  if (/^AMBIGUOUS\b/.test(text)) return { error: '存在多个同名进程，无法确定目标用户' }
  const pid = number(text.match(/^PID:(\d+)\s*$/m)?.[1])
  if (!pid || number(text.match(/^END:(\d+)\s*$/m)?.[1]) !== pid) return { error: '采样中进程已变化或设备响应不完整' }

  // /proc/<pid>/stat comm may itself contain spaces and parentheses. After its
  // closing ')' indices 11,12,17,19 are utime, stime, num_threads, starttime.
  const stat = text.match(/^(\d+) \(.*\) (.+)$/m)
  const fields = Number(stat?.[1]) === pid ? stat[2].split(/\s+/) : []
  const user = number(fields[11]), system = number(fields[12])
  const hz = number(text.match(/^HZ:(\d+)/m)?.[1])
  const up = number(text.match(/^UP:([\d.]+)/m)?.[1])
  const start = number(fields[19])
  const age = hz && up !== null && start !== null && up >= start / hz ? up - start / hz : null
  const mem = text.match(/MEMINFO in pid (\d+) \[([^\]]+)\]([\s\S]*?)(?:\*\* Graphics info|^END:)/m)
  const gfx = text.match(/Graphics info for pid (\d+) \[([^\]]+)\]([\s\S]*?)^END:/m)
  const belongs = match => match && +match[1] === pid && match[2] === pkg
  const memory = belongs(mem) ? mem[3] : ''
  const frames = belongs(gfx) ? gfx[3] : ''
  const total = number(frames.match(/Total frames rendered:\s*(\d+)/)?.[1])
  return {
    pid, start, up, hz: hz || null,
    ticks: user !== null && system !== null ? user + system : null,
    ageSec: age === null ? null : Math.floor(age),
    threads: number(text.match(/^Threads:\s*(\d+)/m)?.[1]) ?? number(fields[17]),
    pssKb: number(memory.match(/\bTOTAL(?: PSS)?:\s*(\d+)/)?.[1]),
    rssKb: number(memory.match(/TOTAL RSS:\s*(\d+)/)?.[1]) ?? number(text.match(/^VmRSS:\s*(\d+)\s*kB/m)?.[1]),
    javaKb: number(memory.match(/Java Heap:\s*(\d+)/)?.[1]),
    nativeKb: number(memory.match(/Native Heap:\s*(\d+)/)?.[1]),
    graphicsKb: number(memory.match(/Graphics:\s*(\d+)/)?.[1]),
    // Nanosecond IDs can exceed Number.MAX_SAFE_INTEGER; compare as strings.
    frameEpoch: frames.match(/Stats since:\s*(\d+)/)?.[1] ?? null,
    total, janky: number(frames.match(/Janky frames:\s*(\d+)/)?.[1]),
    p95Ms: total > 0 ? number(frames.match(/95th percentile:\s*([\d.]+)\s*ms/)?.[1]) : null,
    launch: launchEvent(text, pkg, age),
  }
}

export function performanceRoute({ engine, API_BASE, isLoopbackRequest, writeJson, runAdb }) {
  const pending = new Map()
  return {
    kind: 'exact', path: API_BASE + '/performance',
    handler: async (req, res) => {
      if (!isLoopbackRequest(req)) return writeJson(res, 403, { error: 'forbidden: loopback-only' })
      if (req.method !== 'GET') return writeJson(res, 405, { error: 'method not allowed' })
      const params = new URL(req.url, 'http://localhost').searchParams
      const serial = params.get('serial'), pkg = params.get('package')
      if (!serial || engine.devices.get(serial)?.state !== 'device' || !engine.adb) return writeJson(res, 400, { error: '设备未连接' })
      if (!pkg || pkg.length > 255 || !packagePattern.test(pkg)) return writeJson(res, 400, { error: '请填写有效的 Android 包名' })
      const launch = params.get('launch') === '1'
      const key = JSON.stringify([serial, pkg, launch])
      if (!pending.has(key)) {
        const command = sampleCommand(pkg, launch)
        pending.set(key, runAdb(engine.adb, ['-s', serial, 'shell', command], 8000).finally(() => pending.delete(key)))
      }
      const text = await pending.get(key)
      if (!text) return writeJson(res, 503, { error: '设备采样超时或 ADB 不可用' })
      const sample = parsePerformance(text, pkg)
      writeJson(res, sample.error ? 409 : 200, { serial, package: pkg, at: Date.now(), ...sample })
    },
  }
}
