import { createHash } from 'node:crypto'

const marker = { ANR: /^ANR in\s+/, FATAL: /^(?:AndroidRuntime:\s*)?FATAL(?: EXCEPTION)?\b/ }

// Only the triggering process/thread and tag can contribute a cause. A nearby
// unrelated exception stays in crash.log, but never becomes part of the key.
export function crashEvidence(entries, kind, ts, pid) {
  const start = entries.findLastIndex(e => e && (!ts || e.ts === ts) && (!pid || e.pid === pid) && marker[kind].test(e.msg.trim()))
  if (start < 0) return {}
  const trigger = entries[start]
  let process = '', targetPid = 0, exceptionType = '', topFrame = '', reason = ''
  for (let i = start; i < entries.length; i++) {
    const e = entries[i]
    if (!e || e.pid !== trigger.pid || e.tag !== trigger.tag || e.tid !== trigger.tid) continue
    const msg = e.msg.trim()
    if (i > start && marker[kind].test(msg)) break
    if (kind === 'ANR') {
      if (i === start) process = /^ANR in\s+([\w.:]+)(?:\s|$|\()/.exec(msg)?.[1] ?? ''
      if (/^PID:\s*\d+$/.test(msg)) targetPid = Number(msg.slice(4))
      if (msg.startsWith('Reason:')) { reason = msg.slice(7).trim(); break }
    } else {
      const proc = /^Process:\s*([\w.:]+),\s*PID:\s*(\d+)$/.exec(msg)
      if (proc && Number(proc[2]) === trigger.pid) { process = proc[1]; targetPid = trigger.pid }
      const cause = /^(?:Caused by:\s*)?((?:[\w$]+\.)+[\w$]*(?:Exception|Error|Throwable))(?::|$)/.exec(msg)
      if (cause && (!exceptionType || msg.startsWith('Caused by:'))) {
        exceptionType = cause[1]
        topFrame = ''
      }
      if (exceptionType && !topFrame) topFrame = /^at\s+([\w.$<>]+\([^()]*\))/.exec(msg)?.[1] ?? ''
    }
  }
  // Exact ANR reasons avoid combining unrelated input timeouts. Do not persist
  // raw reason text in the identifier, or group on truncated/missing evidence.
  const key = kind === 'ANR' ? reason : exceptionType && topFrame
  const issueKey = process && key ? createHash('sha256').update(JSON.stringify([kind, process, exceptionType, key])).digest('hex') : ''
  const category = exceptionType === 'java.lang.OutOfMemoryError' ? 'OOM' : kind
  return { process: process.slice(0, 256), targetPid, exceptionType: exceptionType.slice(0, 200),
    topFrame: topFrame.slice(0, 300), reason: reason.slice(0, 300), issueKey, category }
}

// One time-bounded, read-only sample. Never place free-form log text into a
// shell command. A process name is only a candidate until PackageManager agrees.
export async function crashEnvironment(run, processName) {
  const candidate = processName?.split(':')[0] ?? ''
  const pkg = /^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+$/.test(candidate) ? candidate : ''
  const output = await run('echo MODEL=$(getprop ro.product.model); echo ANDROID=$(getprop ro.build.version.release); '
    + 'echo SDK=$(getprop ro.build.version.sdk); grep -E "^Mem(Total|Available):" /proc/meminfo; '
    + 'top -b -n 1 | head -8' + (pkg ? `; dumpsys package '${pkg}' | grep -E 'Package \\[|version(Name|Code)=' || :` : ''))
  if (!output) return {}
  const value = re => re.exec(output)?.[1]?.trim().slice(0, 100) || undefined
  const env = { model: value(/^MODEL=(.*)$/m), android: value(/^ANDROID=([\w.-]+)$/m), sdk: value(/^SDK=(\d+)$/m),
    totalKb: value(/^MemTotal:\s*(\d+) kB/m), availableKb: value(/^MemAvailable:\s*(\d+) kB/m) }
  const cpu = /^\s*(\d+)%cpu\b.*?\b(\d+)%idle\b/im.exec(output)
  if (cpu && +cpu[1] > 0 && +cpu[2] <= +cpu[1]) env.cpuPct = Math.round(100 * (1 - +cpu[2] / +cpu[1]))
  if (pkg && value(/^\s*Package \[([^\]]+)\]/m) === pkg) {
    env.package = pkg
    env.versionName = value(/^\s*versionName=(.+)$/m)
    env.versionCode = value(/^\s*versionCode=(\d+)/m)
  }
  return env
}
