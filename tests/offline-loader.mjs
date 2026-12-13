// In tests: import './offline-loader.mjs'; then await import('../lib/index.js').
// Static imports are resolved before this module runs. Only selfcheck opts into
// the I/O guards below, so other tests can use their own fixtures and mocks.
import { registerHooks } from 'node:module'
import { readFileSync as read, statSync as stat } from 'node:fs'

export const defineTool = (definition) => definition

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: import.meta.url, shortCircuit: true }
    return next(specifier, context)
  },
})

// Redirect only the host's own imports, not the Node loader or dependencies.
export function guardHostIO() {
  const host = new URL('../lib/', import.meta.url).href
  const guarded = new Set(['child_process', 'net', 'os', 'fs', 'fs/promises'])
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(host) && guarded.has(specifier.replace(/^node:/, ''))) {
        return { url: import.meta.url, shortCircuit: true }
      }
      return next(specifier, context)
    },
  })
}

function blocked() {
  process.exitCode = 1 // Also fail if production code catches the exception.
  throw new Error('Unexpected external I/O in offline selfcheck')
}

const manifest = new URL('../package.json', import.meta.url).href
export const readFileSync = (url, encoding) => url?.href === manifest ? read(url, encoding) : blocked()
export const statSync = (url) => url?.href === manifest ? stat(url) : blocked()
export const homedir = () => '/offline'
export const promises = new Proxy({}, { get: blocked })
export {
  blocked as spawn, blocked as execFile, blocked as connect, blocked as tmpdir,
  blocked as existsSync, blocked as mkdirSync, blocked as createReadStream, blocked as createWriteStream,
}
