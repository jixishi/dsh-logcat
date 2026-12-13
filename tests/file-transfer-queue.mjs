// Run the actual file hook with deterministic hook slots, XHR events and browser saves.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const start = code.indexOf('const FILE_UPLOAD_LIMIT =')
const end = code.indexOf('//#endregion', start)
assert.ok(start > 0 && end > start)
const next = () => new Promise(setImmediate)
const files = [{ name: 'a b.txt', size: 10 }, { name: 'second', size: 5 }]

function harness(now = Date.now) {
  const requests = [], saved = [], confirmed = [], refreshes = [], slots = []
  const messages = []
  const notify = (text, error) => messages.push({ text, error })
  let cursor = 0, effects = []
  class XHR {
    upload = {}
    open(method, url) { this.method = method; this.url = new URL(url, 'http://localhost') }
    setRequestHeader() {}
    getResponseHeader() { return String(this.length) }
    send(body) { this.body = body; requests.push(this) }
    abort() { this.aborted = true; this.onabort(); this.onloadend() }
    finish(response, status = 200, length = response.size) {
      Object.assign(this, { response, status, length }); this.onload(); this.onloadend()
    }
  }
  const same = (slot, deps) => slot && deps && deps.every((value, i) => value === slot.deps[i])
  const api = {
    API_BASE: '/api', AbortController, XMLHttpRequest: XHR, Date: { now },
    window: { confirm: (msg) => { confirmed.push(msg); return true } },
    document: { body: { appendChild() {} }, createElement: () => ({ click() { saved.push(this.download) }, remove() {} }) },
    setTimeout(fn) { fn() }, URL: { createObjectURL() { return 'blob:file' }, revokeObjectURL() {} },
    h: (type, props, ...children) => ({ type, props, children: children.flat() }), Icon: 'icon',
    useState(value) {
      const slot = slots[cursor++] ??= { value }
      return [slot.value, (update) => { slot.value = typeof update === 'function' ? update(slot.value) : update }]
    },
    useRef(current) { return slots[cursor++] ??= { current } },
    useMemo(build, deps) {
      const i = cursor++
      if (!same(slots[i], deps)) slots[i] = { value: build(), deps }
      return slots[i].value
    },
    useEffect(effect, deps) {
      const i = cursor++
      if (!same(slots[i], deps)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { cleanup: effect(), deps } })
    },
  }
  const hook = runInNewContext(code.slice(start, end) + '\nuseFileTransfer', api)
  const render = (serial = 'S1', dir = '/sdcard/Download', busy = false) => {
    cursor = 0; effects = []
    const result = hook({ serial, dir, busy, notify, onRefresh: () => refreshes.push([serial, dir]) })
    effects.forEach((effect) => effect())
    return result
  }
  const drop = (view, selection = files, items = []) => {
    let prevented = false, stopped = false
    view.dropProps.onDrop({ preventDefault() { prevented = true }, stopPropagation() { stopped = true }, dataTransfer: { files: selection, items } })
    assert.ok(prevented && stopped)
  }
  return { requests, saved, confirmed, refreshes, render, drop, messages }
}

const row = (view, index) => view.queueView.children[index + 1]
const cancel = (view, index) => row(view, index).children.at(-1).props.onClick()
const status = (view, index = 0) => row(view, index).children[2].props.title

test('drop confirms the directory once, queues in order, distinguishes host progress from device commit', async () => {
  let time = 1000
  const { drop, render, requests, confirmed, refreshes } = harness(() => time)
  drop(render())
  assert.equal(confirmed.length, 1)
  assert.match(confirmed[0], /S1\n目录：\/sdcard\/Download/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].body, files[0])
  time += 500
  requests[0].upload.onprogress({ loaded: 5 })
  assert.match(status(render()), /上传至宿主 50%/)
  assert.match(status(render()), /10\s*B\/s/)
  assert.match(status(render(), 1), /等待中/)
  requests[0].upload.onload()
  assert.match(status(render()), /等待设备/)
  assert.doesNotMatch(status(render()), /\/s|100%/)
  const bar = row(render(), 0).children[1].children[1].props
  assert.ok(bar.value > 0 && bar.value === bar.max)
  assert.equal(refreshes.length, 0)
  requests[0].finish({ ok: true, bytes: 10 })
  await next()
  assert.match(status(render()), /已写入设备/)
  assert.equal(requests[1].body, files[1])
  requests[1].finish({}, 409)
  await next()
  assert.match(status(render(), 1), /未覆盖/)
  assert.deepEqual(refreshes, [['S1', '/sdcard/Download']])
  render().queueView.children[0].children.at(-1).props.onClick()
  assert.equal(render().queueView, null)
})

test('file picker supports multiple; invalid drops, oversize files and stale picker never post', async () => {
  const { drop, render, requests, confirmed, messages } = harness()
  drop(render('S1', '/data'))
  drop(render(), files, [{ webkitGetAsEntry: () => ({ isDirectory: true }) }])
  drop(render('S1', '/sdcard/Download', true))
  assert.deepEqual(messages, [
    { text: '设备或目录不可用，请重新选择', error: true },
    { text: '不支持目录，请只拖入文件', error: true },
    { text: '设备或目录不可用，请重新选择', error: true },
  ])
  assert.match(render().uploadButton.children.at(-1).props.title, /可拖入文件/)
  assert.equal(confirmed.length, 0)
  const [input, button] = render().uploadButton.children
  assert.equal(input.props.multiple, true)
  button.props.onClick()
  render('S2')
  input.props.onChange({ currentTarget: { files } })
  assert.equal(requests.length, 0)
  const [picker, pick] = render('S2').uploadButton.children
  pick.props.onClick()
  const currentTarget = { value: 'files', files: [{ name: 'big', size: 64 * 1024 ** 2 + 1 }, ...files] }
  picker.props.onChange({ currentTarget })
  await next()
  assert.equal(currentTarget.value, '')
  assert.match(status(render('S2')), /64 MiB/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url.searchParams.get('name'), 'a b.txt')
  assert.equal(requests[0].url.searchParams.get('serial'), 'S2')
})

test('cancel queued and active transfers, ignore late events and continue with the original directory', async () => {
  const { drop, render, requests, saved } = harness()
  drop(render())
  render().download([files[0]])
  cancel(render(), 1)
  cancel(render(), 0)
  assert.equal(requests[0].aborted, true)
  await next()
  requests[0].upload.onprogress({ loaded: 8 })
  assert.match(status(render()), /不会回滚/)
  assert.match(status(render(), 1), /已取消/)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].url.searchParams.get('path'), '/sdcard/Download/a b.txt')
  requests[1].onprogress({ loaded: 4, total: 10, lengthComputable: true })
  assert.match(status(render(), 2), /40%/)
  cancel(render(), 2)
  requests[1].finish(new Blob(['123']))
  await next()
  assert.deepEqual(saved, [])
})

test('changing directory does not redirect uploads or refresh an old view; device switch drops work', async () => {
  const { render, drop, requests, refreshes } = harness()
  drop(render())
  render('S1', '/sdcard/Documents')
  for (const i of [0, 1]) {
    assert.equal(requests[i].url.searchParams.get('dir'), '/sdcard/Download')
    requests[i].finish({ ok: true, bytes: files[i].size })
    await next()
  }
  assert.deepEqual(refreshes, [])
  const old = render('S1', '/sdcard/Documents')
  drop(old)
  assert.equal(render('S2').queueView, null)
  assert.equal(requests[2].aborted, true)
  old.download(files)
  requests[2].finish({ ok: true, bytes: 10 })
  await next()
  assert.equal(requests.length, 3)
  assert.equal(render('S2').queueView, null)
  assert.deepEqual(refreshes, [])
})

test('browser receives only complete downloads, failed transfers do not block the next job', async () => {
  const { render, requests, saved } = harness()
  render().download(files)
  requests[0].finish(new Blob(['abc']), 200, 4)
  await next()
  assert.match(status(render()), /未保存/)
  assert.deepEqual(saved, [])
  requests[1].finish(new Blob(['hello']))
  await next()
  assert.deepEqual(saved, ['second'])
  assert.match(status(render(), 1), /已交浏览器/)
})
