import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import vm from 'node:vm'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(process.env.MEME_INDEX_TEST_SOURCE || path.join(root, 'model', 'memeIndex.js'), 'utf8')
const globals = Symbol.for('meme-plugin.index-test.fixtures')
globalThis[globals] ||= new Map()
const priorLogger = globalThis.logger
globalThis.logger ||= { error () {}, warn () {}, mark () {}, info () {} }

function snapshot (entries = { 摸头: 'petpet' }) {
  const infos = {}
  for (const [keyword, code] of Object.entries(entries)) {
    infos[code] ||= { key: code, keywords: [], tags: ['test'],
      params_type: { min_images: 1, max_images: 1, min_texts: 0, max_texts: 0 } }
    infos[code].keywords.push(keyword)
  }
  return { keyMap: { ...entries }, infos, failed: [] }
}

function deferred () {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function fixture (t, initial = snapshot()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meme-index-test-'))
  const data = path.join(dir, 'data')
  fs.mkdirSync(data)
  const control = { config: { blackMemes: [] }, calls: 0,
    fetch: async () => snapshot(), firstSeen: 0 }
  globalThis[globals].set(dir, control)
  const stub = `const c=globalThis[Symbol.for('meme-plugin.index-test.fixtures')].get(${JSON.stringify(dir)});`
  const write = (name, text) => {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  write('package.json', '{"type":"module"}')
  write('model/memeIndex.js', source)
  write('model/config.js', stub + 'export default {get:k=>c.config[k],getApiUrl:()=>"http://fixture"}')
  write('model/memeApi.js', stub + 'export default {fetchAll:()=>{c.calls++;return c.fetch()}}')
  write('model/firstSeen.js', stub + 'export default {sync:keys=>{c.firstSeen++;return keys},exists:()=>true,invalidate(){},sortKey:()=>0}')
  write('utils/file.js', `import path from 'node:path';export const dataPath=n=>path.join(${JSON.stringify(data)},n)`)
  write('constants/path.js', 'export const logPrefix="[test]"')
  write('utils/args.js', 'export const argSchemas=()=>[]')
  const persist = value => {
    write('data/keyMap.json', JSON.stringify(value.keyMap))
    write('data/infos.json', JSON.stringify(value.infos))
  }
  if (initial) persist(initial)
  let n = 0
  const load = async () => (await import(pathToFileURL(path.join(dir, 'model/memeIndex.js')).href + '?generation=' + (++n))).default
  t.after(() => {
    globalThis[globals].delete(dir)
    globalThis[Symbol.for('meme-plugin.index-state.v1')]?.delete(path.join(data, 'keyMap.json'))
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { control, data, load, persist, write }
}

test('model import loads disk without entrypoint or list command', async t => {
  const f = fixture(t)
  const index = await f.load()
  assert.equal(index.match('摸头').code, 'petpet')
  assert.equal(f.control.calls, 0)
})

test('old refresh finishing after new generation import is immediately visible', async t => {
  const f = fixture(t)
  const old = await f.load()
  old.loadFromDisk()
  const gate = deferred()
  f.control.fetch = () => gate.promise
  const updating = old.refreshFromApi()
  const current = await f.load()
  current.loadFromDisk()
  assert.equal(current.match('撅猪'), null)
  gate.resolve(snapshot({ 摸头: 'petpet', 草你: 'new_one', 撅猪: 'new_two' }))
  await updating
  // No list handler and no second loadFromDisk between refresh and first match.
  assert.equal(current.match('撅猪').code, 'new_two')
  assert.equal(current.match('草你').code, 'new_one')
  assert.equal(old.memeCount, current.memeCount)
})

test('clear in current generation also clears older consumers', async t => {
  const f = fixture(t)
  const old = await f.load(); old.loadFromDisk()
  const current = await f.load(); current.loadFromDisk()
  current.clear()
  assert.equal(old.isEmpty, true)
  assert.equal(old.match('摸头'), null)
  assert.equal(fs.existsSync(path.join(f.data, 'keyMap.json')), false)
})

test('hot reload cannot roll updated memory back to stale disk', async t => {
  const f = fixture(t)
  const old = await f.load(); old.loadFromDisk()
  f.control.fetch = async () => snapshot({ 撅猪: 'new' })
  await old.refreshFromApi()
  f.persist(snapshot())
  const current = await f.load()
  current.loadFromDisk()
  assert.equal(current.match('撅猪').code, 'new')
  assert.equal(current.match('摸头'), null)
})

test('concurrent refresh across generations fetches once', async t => {
  const f = fixture(t)
  const a = await f.load(), b = await f.load()
  const gate = deferred(); f.control.fetch = () => gate.promise
  const p1 = a.refreshFromApi(), p2 = b.refreshFromApi()
  assert.equal(p1, p2)
  gate.resolve(snapshot({ 新: 'new' }))
  await Promise.all([p1, p2])
  assert.equal(f.control.calls, 1)
  assert.equal(b.match('新').code, 'new')
})

test('clear discards a delayed old refresh without resurrecting cache', async t => {
  const f = fixture(t)
  const a = await f.load(), b = await f.load()
  const gate = deferred(); f.control.fetch = () => gate.promise
  const pending = a.refreshFromApi()
  const rejected = assert.rejects(pending, /已清理/)
  b.clear()
  gate.resolve(snapshot({ 过期: 'stale' }))
  await rejected
  assert.equal(a.isEmpty, true)
  assert.equal(fs.existsSync(path.join(f.data, 'infos.json')), false)
})

test('new explicit refresh after clear is not reset by old task finally', async t => {
  const f = fixture(t)
  const a = await f.load(), b = await f.load()
  const first = deferred(), second = deferred()
  f.control.fetch = () => first.promise
  const p1 = a.refreshFromApi(); const rejected = assert.rejects(p1, /已清理/)
  b.clear()
  f.control.fetch = () => second.promise
  const p2 = b.refreshFromApi()
  first.resolve(snapshot({ 旧: 'stale' })); await rejected
  assert.equal(a.refreshFromApi(), p2)
  second.resolve(snapshot({ 新: 'fresh' })); await p2
  assert.equal(a.match('新').code, 'fresh')
})

test('same-size keyword remap invalidates blacklists in every generation', async t => {
  const f = fixture(t, snapshot({ 别名: 'old', 另一个: 'new' }))
  const a = await f.load(), b = await f.load()
  f.control.config.blackMemes = ['别名']
  assert.equal(a.isBlocked('old'), true)
  assert.equal(b.isBlocked('old'), true)
  f.control.fetch = async () => snapshot({ 别名: 'new', 另一个: 'old' })
  await a.refreshFromApi()
  assert.equal(b.isBlocked('new'), true)
  assert.equal(b.isBlocked('old'), false)
})

test('first command can await shared initialization without list', async t => {
  const f = fixture(t, null)
  const a = await f.load(), b = await f.load()
  const gate = deferred(); f.control.fetch = () => gate.promise
  const p1 = a.ensureReady(), p2 = b.ensureReady()
  assert.equal(p1, p2)
  gate.resolve(snapshot({ 摸头: 'petpet' }))
  assert.equal(await p1, true)
  assert.equal(await p2, true)
  assert.equal(b.match('摸头').code, 'petpet')
  assert.equal(f.control.calls, 1)
})

test('warm commands never request index API', async t => {
  const f = fixture(t)
  const a = await f.load()
  assert.equal(await a.ensureReady(), true)
  assert.equal(a.match('其他插件指令'), null)
  assert.equal(f.control.calls, 0)
})

test('startup failure is rate limited across generations, explicit refresh can retry', async t => {
  const f = fixture(t, null)
  const a = await f.load(), b = await f.load()
  f.control.fetch = async () => { throw new Error('offline') }
  assert.equal(await a.ensureReady(), false)
  assert.equal(await b.ensureReady(), false)
  assert.equal(f.control.calls, 1)
  f.control.fetch = async () => snapshot()
  await b.refreshFromApi()
  assert.equal(await a.ensureReady(), true)
})

test('failed refresh retains old live snapshot and disk', async t => {
  const f = fixture(t)
  const a = await f.load(), b = await f.load()
  const before = fs.readFileSync(path.join(f.data, 'infos.json'), 'utf8')
  f.control.fetch = async () => { throw new Error('network failure') }
  await assert.rejects(a.refreshFromApi(), /network failure/)
  assert.equal(b.match('摸头').code, 'petpet')
  assert.equal(fs.readFileSync(path.join(f.data, 'infos.json'), 'utf8'), before)
})

for (const [label, invalid] of [
  ['empty', { keyMap: {}, infos: {} }],
  ['null', { keyMap: null, infos: null }],
  ['array', { keyMap: [], infos: [] }],
  ['dangling-keyword', { keyMap: { 新: 'missing' }, infos: snapshot().infos }],
  ['missing-params', { keyMap: { 新: 'bad' }, infos: { bad: {} } }]
]) {
  test('invalid API snapshot '+label+' does not replace healthy cache', async t => {
    const f = fixture(t)
    const a = await f.load(), b = await f.load()
    f.control.fetch = async () => invalid
    await assert.rejects(a.refreshFromApi(), /保留原缓存/)
    assert.equal(b.match('摸头').code, 'petpet')
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.data, 'keyMap.json'))).摸头, 'petpet')
  })
}

for (const [label, raw] of [['broken-json', '{broken'], ['null', 'null'], ['array', '[]']]) {
  test('bad disk '+label+' can recover on first command', async t => {
    const f = fixture(t)
    f.write('data/infos.json', raw)
    const a = await f.load()
    assert.equal(a.isEmpty, true)
    assert.equal(await a.ensureReady(), true)
    assert.equal(a.match('摸头').code, 'petpet')
  })
}

test('missing half of disk snapshot is not used as partial index', async t => {
  const f = fixture(t)
  fs.unlinkSync(path.join(f.data, 'infos.json'))
  const a = await f.load()
  assert.equal(a.isEmpty, true)
  assert.equal(await a.ensureReady(), true)
})

test('two data directories do not share snapshots or pending work', async t => {
  const left = fixture(t, snapshot({ 左: 'left' }))
  const right = fixture(t, snapshot({ 右: 'right' }))
  const a = await left.load(), b = await right.load()
  left.control.fetch = async () => snapshot({ 新左: 'new-left' })
  await a.refreshFromApi()
  assert.equal(b.match('右').code, 'right')
  assert.equal(b.match('新左'), null)
  assert.equal(right.control.calls, 0)
})

test('longest matching, search, web and random use the published snapshot', async t => {
  const f = fixture(t, snapshot({ 摸: 'short', 摸头: 'petpet', 摸鱼: 'fishing' }))
  const a = await f.load()
  assert.equal(a.match('摸鱼 参数').code, 'fishing')
  assert.equal(a.match('摸头详情').rest, '详情')
  f.control.fetch = async () => snapshot({ 草你: 'new', 撅猪: 'pig' })
  const b = await f.load(); await a.refreshFromApi()
  assert.equal(b.search('草你')[0].code, 'new')
  assert.deepEqual(b.allCodes().sort(), ['new', 'pig'])
  assert.equal(b.toWebData().length, 2)
  assert.equal(b.randomCandidates().length, 2)
  assert.equal(b.pairCandidates().length, 0)
  assert.equal(b.getTags()[0].count, 2)
  assert.equal(b.getByTag('test').length, 2)
  assert.equal(b.recentCodes().length, 2)
})

test('successful refresh leaves valid JSON and no temporary files', async t => {
  const f = fixture(t)
  const a = await f.load()
  f.control.fetch = async () => snapshot({ 草你: 'new' })
  await a.refreshFromApi()
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.data, 'keyMap.json'))), { 草你: 'new' })
  assert.ok(JSON.parse(fs.readFileSync(path.join(f.data, 'infos.json'))).new)
  assert.equal(fs.readdirSync(f.data).some(n => n.endsWith('.tmp')), false)
})

test('service recovery retries after cooldown without a list command', async t => {
  const f = fixture(t, null)
  const a = await f.load()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  f.control.fetch = async () => { throw new Error('temporarily offline') }
  assert.equal(await a.ensureReady(), false)
  f.control.fetch = async () => snapshot({ 撅猪: 'juezhu' })
  assert.equal(await a.ensureReady(), false)
  now += 30001
  assert.equal(await a.ensureReady(), true)
  assert.equal(a.match('撅猪').code, 'juezhu')
  assert.equal(f.control.calls, 2)
})

const makerSource = fs.readFileSync(process.env.MEME_MAKER_TEST_SOURCE || path.join(root, 'apps', 'meme.js'), 'utf8')
const precheckStart = makerSource.indexOf('  async makeMeme (e) {')
const precheck = makerSource.slice(precheckStart, makerSource.indexOf('    const { keyword:', precheckStart))
function makerHarness (MemeIndex, blocked = () => false) {
  return new (vm.runInNewContext(`class Harness {${precheck}    return hit\n  }}; Harness`, {
    MemeIndex, blocked, _: { trimStart: s => s.replace(/^#+/, '') }
  }))()
}

test('maker waits for initialization before matching the very first command', async () => {
  const gate = deferred()
  let ready = false, matched = false
  const index = {
    get isEmpty () { return !ready },
    ensureReady: () => gate.promise,
    match: msg => { assert.equal(ready, true); matched = true; return { keyword: msg, code: 'new' } }
  }
  const p = makerHarness(index).makeMeme({ msg: '#撅猪' })
  assert.equal(matched, false)
  ready = true; gate.resolve(true)
  assert.equal((await p).code, 'new')
  assert.equal(matched, true)
})

test('blocked users do not trigger index initialization', async () => {
  let calls = 0
  const index = { ensureReady: () => { calls++; return true }, match: () => null }
  assert.equal(await makerHarness(index, () => true).makeMeme({ msg: '#摸头' }), false)
  assert.equal(calls, 0)
})

test('offline maker and unknown commands silently allow other plugins', async () => {
  let matched = false
  const offline = { ensureReady: async () => false, match: () => { matched = true } }
  assert.equal(await makerHarness(offline).makeMeme({ msg: '#摸头' }), false)
  assert.equal(matched, false)
  const ready = { ensureReady: async () => true, match: () => null }
  assert.equal(await makerHarness(ready).makeMeme({ msg: '#其他插件指令' }), false)
})
test.after(() => {
  if (!priorLogger) delete globalThis.logger
})
