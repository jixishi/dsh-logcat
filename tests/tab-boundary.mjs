import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// Load the real bundle and React peers. Server rendering checks the initial
// render only; effects, browser error recovery and layout need live UI checks.
const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
const require = createRequire(import.meta.url)
function load(tab) {
  let bundle
  runInNewContext(source.replace('return module.exports;',
    'return { LogcatPanel, PanelController, TabBoundary, StatusMessage, savedTab, TAB_NAMES };'), {
    window: { __ModuleLoader__: { load(value) { bundle = value } } },
    localStorage: { getItem: key => key === 'dsh-logcat-tab' ? tab : null },
    URLSearchParams, AbortController,
  })
  // The server entry does not need the browser-only createRoot or scheduler.
  return bundle.factory(id => id === 'react-dom/client' ? {} : require(id))
}

test('all saved tabs render under React with no device or network', () => {
  for (const tab of ['log', 'screen', 're', 'apps', 'files', 'performance']) {
    const { LogcatPanel, PanelController, TAB_NAMES } = load(tab)
    const controller = new PanelController()
    controller.open()
    const html = renderToStaticMarkup(h(LogcatPanel, { controller }))
    assert.equal(html.match(/class="lc-tab"/g).length, 6)
    assert.equal(html.match(/class="lc-status-message"/g)?.length, 1)
    assert.match(html, /class="lc-status".*插件版本.*class="lc-status-message" role="status".*日志行密度/s)
    assert.match(html, new RegExp(`aria-pressed="true"[^>]*>${TAB_NAMES[tab]}</button>`))
    if (tab === 'log') assert.match(html, />崩溃<\/button>/)
    if (tab === 'screen') assert.match(html, /lc-screen-toggle" disabled=""[^>]*>.*停止投屏<\/button>/)
    if (tab === 'performance') assert.match(html, /请选择在线设备|请先选择在线设备/)
  }
})

test('操作提示提供完整悬停文本，错误与普通复制结果分开标记', () => {
  const { StatusMessage } = load('apps')
  const render = message => renderToStaticMarkup(h(StatusMessage, { message }))
  const success = render({ text: '已复制到剪贴板' })
  assert.match(success, /title="已复制到剪贴板">已复制到剪贴板<\/span>/)
  assert.doesNotMatch(success, /data-error/)
  const text = '删除失败：' + '很长的文件名'.repeat(40)
  const failure = render({ text, error: true })
  assert.match(failure, /data-error=""/)
  assert.ok(failure.includes(`title="${text}">${text}</span>`))
  assert.doesNotMatch(source, /lc-apps-note|lc-ins-note|lc-presets-note|window\.alert\(/)
})

test('invalid saved tabs including inherited keys fall back to logs', () => {
  for (const tab of [null, 'toString', '__proto__', 'old']) assert.equal(load(tab).savedTab(), 'log')
})

test('tab content is deferred; error details are bounded and do not retain query strings', () => {
  const { TabBoundary } = load('log')
  const error = new Error('https://example.org/path?secret=do-not-copy ' + 'x'.repeat(15000))
  const boundary = new TabBoundary({ label: '日志', renderView() { throw error } })
  const child = boundary.render()
  assert.throws(() => child.type(child.props), error)
  boundary.state = TabBoundary.getDerivedStateFromError(error)
  assert.ok(boundary.state.failure.length <= 12000)
  assert.doesNotMatch(boundary.state.failure, /do-not-copy/)
  const fallback = renderToStaticMarkup(boundary.render())
  assert.match(fallback, /日志显示失败/)
  assert.match(fallback, /重试显示/)
  assert.match(fallback, /复制错误详情/)
  assert.ok(TabBoundary.getDerivedStateFromError({ get stack() { throw error } }).failure)
})
