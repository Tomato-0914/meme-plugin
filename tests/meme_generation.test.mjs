import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
const dir = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(dir)
const source = name => fs.readFileSync(fs.existsSync(path.join(root, name)) ? path.join(root, name) : path.join(dir, path.basename(name)), 'utf8')
const clean = name => source(name).replace(/^import .*\n/gm, '')
const logger = { debug () {}, error () {}, mark () {} }

async function apiFixture(t, handler) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const base = 'http://127.0.0.1:' + server.address().port
  const Config = { get: k => k === 'apiTimeout' ? 2000 : undefined, getApiUrl: () => base, isLocalService: () => true }
  const api = vm.runInNewContext(clean('model/memeApi.js').replace('export default MemeApi', 'MemeApi'), {
    Config, logger, logPrefix: '[test]', fetch, FormData, Blob, Buffer, AbortController, setTimeout, clearTimeout
  })
  return { api, Config }
}
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

function routes(generate) {
  return async (req, res) => {
    if (req.url === '/openapi.json') { res.setHeader('Content-Type', 'application/json'); res.end('{"paths":{}}'); return }
    if (req.method === 'GET') { res.statusCode = 405; res.end('Method Not Allowed'); return }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    generate(req, res, Buffer.concat(chunks))
  }
}

test('registered route with generation 500 is failed, not healthy', async t => {
  const { api } = await apiFixture(t, routes((req, res) => { res.statusCode = 500; res.end('Internal Server Error') }))
  const probe = await api.probeGenerate()
  assert.equal(probe.state, 'failed')
  assert.match(probe.error, /HTTP 500/)
  assert.doesNotMatch(probe.error, /Internal Server Error/)
})

test('probe sends a valid embedded PNG and accepts generated GIF', async t => {
  let payload
  const { api } = await apiFixture(t, routes((req, res, body) => { payload = body; res.setHeader('Content-Type', 'image/gif'); res.end(gif) }))
  assert.equal((await api.probeGenerate()).state, 'ok')
  assert.ok(payload.includes(Buffer.from('89504e470d0a1a0a', 'hex')))
  assert.ok(payload.includes(Buffer.from('name="images"')))
})

test('HTTP 200 HTML is not healthy output', async t => {
  const { api } = await apiFixture(t, routes((req, res) => res.end('<html>proxy landing page</html>')))
  assert.equal((await api.probeGenerate()).state, 'failed')
})

test('route HTTP 500 cannot pass a generation check', async t => {
  const { api } = await apiFixture(t, (req, res) => { res.statusCode = 500; res.end('Internal Server Error') })
  assert.equal((await api.probeGenerate()).state, 'failed')
})

test('all missing paths produce missing result', async t => {
  const { api } = await apiFixture(t, (req, res) => { res.statusCode = 404; res.end('Not Found') })
  assert.equal((await api.probeGenerate()).state, 'missing')
})

test('remote generic failure points to provider and empty 500 is translated', async t => {
  const { api, Config } = await apiFixture(t, routes((req, res) => { res.statusCode = 500; res.end() }))
  Config.isLocalService = () => false
  const result = await api.generate('petpet', new FormData())
  assert.match(result.error, /联系服务提供方/)
  assert.doesNotMatch(result.error, /本机部署可发/)
})

test('existing Chinese validation error remains actionable', async t => {
  const { api } = await apiFixture(t, routes((req, res) => { res.statusCode = 541; res.end('{"detail":"图片数量不符，图片数量应为 1"}') }))
  assert.equal((await api.generate('petpet', new FormData())).error, '图片数量不符，图片数量应为 1')
})

const users = vm.runInNewContext(clean('utils/user.js').replace(/export /g, '') + '\n({targetMentions,getSelfAvatarUrl,getAvatarUrl})', { logger, logPrefix: '[test]', global: {} })
const botAt = { type: 'at', qq: '102030' }
const userAt = { type: 'at', qq: '102030:OPENID_OTHER' }
const event = () => ({ self_id: '102030', bot: { adapter: { id: 'QQBot' } }, message: [botAt, { type: 'text', text: '#摸头' }], sender: { user_id: '102030:OPENID_SELF' } })

test('QQBot synthetic trigger mention is not a target', () => {
  assert.equal(users.targetMentions(event()).length, 0)
})
test('QQBot actual user mention is kept', () => {
  const e = event(); e.message.push(userAt)
  assert.equal(users.targetMentions(e).length, 1)
  assert.equal(users.targetMentions(e)[0].qq, userAt.qq)
})
test('other adapters retain explicitly mentioned bot', () => {
  const e = event(); e.bot.adapter.id = 'OneBotv11'
  assert.equal(users.targetMentions(e)[0].qq, botAt.qq)
})
test('QQBot version id detection supports adapters without adapter object', () => {
  const e = event(); e.bot = { version: { id: 'QQBot' } }
  assert.equal(users.targetMentions(e).length, 0)
})
test('QQBot openid avatar is supplied by adapter unchanged', async () => {
  const e = event(); let requested
  e.group = { pickMember: uid => { requested = uid; return { getAvatarUrl: () => 'https://q.qlogo.cn/qqapp/102030/OPENID_SELF/0' } } }
  assert.equal(await users.getSelfAvatarUrl(e), 'https://q.qlogo.cn/qqapp/102030/OPENID_SELF/0')
  assert.equal(requested, '102030:OPENID_SELF')
})

test('production maker uses sender avatar for QQBot trigger and real target for another mention', async () => {
  for (const withTarget of [false, true]) {
    const e = event(); if (withTarget) e.message.push(userAt)
    e.msg = '#摸头'; e.img = []; e.sender.nickname = 'test'; e.reply = async () => {}
    let images = []
    let posted
    const Config = { get: k => ({ maxFileSize: 10, imageTimeout: 1000 }[k]) }
    const code = clean('apps/meme.js').replace('export class memeMaker', 'class memeMaker') + '\nmemeMaker'
    const klass = vm.runInNewContext(code, {
      Config, logger, logPrefix: '[test]', plugin: class {},
      _: { trimStart: s => s.replace(/^#+/, ''), trim: s => s },
      File: globalThis.File, FormData, fs: { writeFileSync () {} },
      MemeIndex: { ensureReady: async () => true, match: () => ({ keyword: '摸头', code: 'petpet', info: {params_type: {min_images:1,max_images:1,min_texts:0,max_texts:0}} }) },
      MemeApi: { generate: async (key, form) => { posted = form; return { ok: true, buffer: gif, contentType: 'image/gif' } } },
      Stats: { record () {} }, blocked: () => false, handleArgs: () => '',
      targetMentions: users.targetMentions, getSelfAvatarUrl: async () => 'https://avatar/self', getAvatarUrl: async (e, uid) => 'https://avatar/' + uid,
      getMemberInfo: async (e, uid) => ({ qq: uid, text: 'target' }), groupNameOf: () => '',
      fetchImage: async url => { images.push(url); return {buffer:gif,ext:'gif'} },
      ensureDir () {}, dataPath: (...x) => x.join('/'), uniqueName: e => 'test.'+e, unlinkQuietly () {},
      segment: { image: v => ({ type:'image',file:v }) }
    })
    const maker = new klass(); maker.e = e
    assert.equal(await maker.makeMeme(e), true)
    assert.deepEqual(images, [withTarget ? 'https://avatar/' + userAt.qq : 'https://avatar/self'])
    assert.equal(posted.getAll('images').length, 1)
  }
})

test('no-change repository update still repairs builtin assets and probes output', async () => {
  let repaired = 0; let probed = 0; const replies = []
  const code = clean('apps/update.js').replace('export class memeUpdate', 'class memeUpdate') + '\nmemeUpdate'
  const klass = vm.runInNewContext(code, {
    plugin: class {}, Config: {isLocalService:()=>true,get:k=>({deployMode:'venv',repos:[{dir:'repo'}]}[k]),getApiUrl:()=> 'http://127.0.0.1:2233'},
    fs:{existsSync:()=>true}, path, tomlPath:()=>'', venvMemePath:()=>'',
    MemeApi:{ping:async()=>true,probeGenerate:async()=>{probed++;return {state:'ok'}}},
    syncRepos:async()=>({noChange:['repo'],hasUpdates:false}),
    repairBuiltinAssets:async()=>{repaired++;return {attempted:true,message:'assets repaired'}}, logger
  })
  await new klass().update({reply:async text=>replies.push(text)})
  assert.equal(repaired,1);assert.equal(probed,1)
  assert.match(replies.join('\n'),/assets repaired/)
})

test('asset repair skips external, manual and Docker services', async () => {
  for (const overrides of [{local:false,deployed:true}, {local:true,deployed:false}, {local:true,deployed:true,deployMode:'docker'}]) {
    const fn = vm.runInNewContext(clean('utils/pythonAssets.js').replace('export async function', 'async function') + '\nrepairBuiltinAssets', {
      Config: {isLocalService:()=>overrides.local,get:k=>overrides[k]},fs,path,logger
    })
    assert.equal((await fn()).attempted,false)
  }
})

test('asset repair requires ownership marker before executing interpreter', async () => {
  let spawned = false
  const fn = vm.runInNewContext(clean('utils/pythonAssets.js').replace('export async function', 'async function') + '\nrepairBuiltinAssets', {
    Config:{isLocalService:()=>true,get:k=>({deployed:true,deployMode:'venv'}[k])},
    fs:{existsSync:()=>true,readFileSync:()=>'{"owner":"someone-else"}'},
    path,dataDir:'/data',pluginResources:'/plugin/resources',logger,process,
    spawn:()=>{spawned=true}
  })
  assert.equal((await fn()).attempted,false);assert.equal(spawned,false)
})

test('asset repair does not report stale success snapshot after failure', async () => {
  const { EventEmitter } = await import('node:events')
  const child = new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter()
  child.stdout.setEncoding=()=>{};child.stderr.setEncoding=()=>{};child.kill=()=>{}
  let args
  const fn = vm.runInNewContext(clean('utils/pythonAssets.js').replace('export async function', 'async function') + '\nrepairBuiltinAssets', {
    Config:{isLocalService:()=>true,get:k=>({deployed:true,deployMode:'venv',gitProxy:'https://proxy.test/'}[k])},
    fs:{existsSync:()=>true,readFileSync:()=>'{"owner":"meme-plugin","petpet_ready":true,"ready":2869,"total":2869}',statSync:()=>({mtimeMs:0})},
    path,dataDir:'/data',pluginResources:'/plugin/resources',logger,logPrefix:'[test]',process,setTimeout,clearTimeout,
    spawn:(cmd,a,opts)=>{args=a;assert.equal(opts.windowsHide,true);return child}
  })
  const pending=fn();child.stdout.emit('data','  ⚠️ download failed\n');child.emit('close',0)
  const result=await pending
  assert.match(result.message,/未完成/);assert.doesNotMatch(result.message,/2869/)
  assert.ok(args.includes('https://proxy.test/'))
})
