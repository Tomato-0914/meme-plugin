import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(path.join(root, 'utils/serviceStartup.js'), 'utf8').replace(/^import .*\n/gm, '').replace('export function', 'function') + '\nrestoreManagedService'

function fixture (t, options = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'meme-restart-'))
  t.after(() => {
    assert.ok(path.resolve(data).startsWith(path.resolve(os.tmpdir()) + path.sep))
    assert.ok(path.basename(data).startsWith('meme-restart-'))
    fs.rmSync(data, {recursive:true,force:true})
  })
  const runtime = path.join(data,'python-runtime')
  const venv = path.join(data,'venv')
  fs.mkdirSync(runtime);fs.mkdirSync(path.join(venv,'bin'),{recursive:true})
  for(const name of ['meme','python']) fs.writeFileSync(path.join(venv,'bin',name),'fake executable',{mode:0o755})
  fs.writeFileSync(path.join(runtime,'.owner.json'),'{"owner":"meme-plugin"}')
  const script=path.join(venv,'bin/meme')
  const ecosystem=path.join(runtime,'ecosystem.json')
  const app={name:'meme-plugin',cwd:data,script:'./venv/bin/meme',interpreter:path.join(venv,'bin/python'),args:['run']}
  const persist=()=>fs.writeFileSync(ecosystem,JSON.stringify({apps:[app]}))
  persist()
  const cfg={deployed:true,deployMode:'venv',deployPm2Name:'meme-plugin',deployPort:2233,...options.config}
  const state={list:[],started:false,starts:0,lists:0,pings:0,waits:0,lock:false,locks:0,unlocks:0,logs:[],url:options.url || 'http://127.0.0.1:2233',...options}
  const owned=()=>({name:'meme-plugin',pid:123,pm2_env:{pm_cwd:data,pm_exec_path:script,status:'online'}})
  const globalState={}
  const context={fs,path,URL,net:{createServer(){
    const server=new EventEmitter()
    server.close=fn=>fn()
    server.listen=()=>queueMicrotask(()=>server.emit(state.occupied?'error':'listening'))
    return server
  }},Config:{get:k=>cfg[k],isLocalService:()=>state.local!==false,getApiUrl:()=>state.url},
    MemeApi:{ping:async()=>{state.pings++;return !!state.alive},waitReady:async()=>{state.waits++;return state.ready!==false}},
    dataDir:data,logPrefix:'[test]',process:{platform:'linux'},globalThis:globalState,
    beginTask:()=>{state.locks++;if(state.lock)return false;state.lock=true;return true},endTask:()=>{state.unlocks++;state.lock=false},
    logger:{info:t=>state.logs.push(t),warn:t=>state.logs.push(t),mark:t=>state.logs.push(t),debug:t=>state.logs.push(t)},
    pm2Processes:async()=>{state.lists++;if(state.listError)return {ok:false,error:'unreadable'};return {ok:true,processes:state.started?(state.after || [owned()]):state.list}},
    pm2Async:async(args)=>{assert.deepEqual(Array.from(args),['start',ecosystem,'--only','meme-plugin']);state.starts++;await state.gate;if(state.startFailure)return {ok:false,err:'failed'};state.started=true;return {ok:true}}
  }
  const load=()=>vm.runInNewContext(source,{...context})
  return {data,runtime,venv,script,app,persist,cfg,state,owned,load,run:load()}
}

test('missing process is restored from the existing environment and verified',async t=>{
 const f=fixture(t);assert.equal((await f.run()).state,'restored')
 assert.equal(f.state.starts,1);assert.equal(f.state.waits,1);assert.equal(f.state.lists,2);assert.equal(f.state.unlocks,1)
 assert.ok(fs.existsSync(f.script));assert.equal(f.cfg.deployed,true)
})
for(const [name,options] of Object.entries({
 undeployed:{config:{deployed:false}},docker:{config:{deployMode:'docker'}},remoteMode:{local:false},
 lanAddress:{url:'http://192.0.2.1:2233'},changedPort:{url:'http://127.0.0.1:8899'},proxyPath:{url:'http://127.0.0.1:2233/proxy'},https:{url:'https://127.0.0.1:2233'}
}))test(`skip ${name} without starting PM2`,async t=>{
 const f=fixture(t,options);assert.equal((await f.run()).state,'skipped');assert.equal(f.state.lists,0);assert.equal(f.state.starts,0)
})
test('running HTTP service is not restarted',async t=>{
 const f=fixture(t,{alive:true});assert.equal((await f.run()).state,'running');assert.equal(f.state.starts,0);assert.equal(f.state.lists,0)
})
test('manual stopped process stays stopped',async t=>{
 const f=fixture(t);const proc=f.owned();proc.pm2_env.status='stopped';f.state.list=[proc]
 assert.equal((await f.run()).state,'stopped');assert.equal(f.state.starts,0)
})
test('online process still scanning gets a readiness check, no restart',async t=>{
 const f=fixture(t);f.state.list=[f.owned()];assert.equal((await f.run()).state,'running');assert.equal(f.state.waits,1);assert.equal(f.state.starts,0)
})
test('errored process is not blindly restarted',async t=>{
 const f=fixture(t);const proc=f.owned();proc.pm2_env.status='errored';f.state.list=[proc]
 assert.equal((await f.run()).state,'failed');assert.equal(f.state.starts,0)
})
test('foreign process with same name is never touched',async t=>{
 const f=fixture(t);const proc=f.owned();proc.pm2_env.pm_exec_path='/other/app.js';f.state.list=[proc]
 assert.equal((await f.run()).state,'failed');assert.equal(f.state.starts,0)
})
test('unrelated process list does not cause global resurrection',async t=>{
 const f=fixture(t);f.state.list=[{name:'another-service',pm2_env:{status:'online'}}]
 assert.equal((await f.run()).state,'restored');assert.equal(f.state.starts,1)
})
test('unreadable PM2 list is not treated as an empty process list',async t=>{
 const f=fixture(t,{listError:true});assert.equal((await f.run()).state,'failed');assert.equal(f.state.starts,0)
})
test('occupied port does not start a competing service',async t=>{
 const f=fixture(t,{occupied:true});assert.equal((await f.run()).state,'failed');assert.equal(f.state.starts,0)
})
for(const kind of ['missingOwner','foreignOwner','missingPython','foreignScript','foreignCwd','changedName','multipleApps'])test(`reject ${kind}`,async t=>{
 const f=fixture(t)
 if(kind==='missingOwner')fs.unlinkSync(path.join(f.runtime,'.owner.json'))
 if(kind==='foreignOwner')fs.writeFileSync(path.join(f.runtime,'.owner.json'),'{"owner":"other"}')
 if(kind==='missingPython')fs.unlinkSync(path.join(f.venv,'bin/python'))
 if(kind==='foreignScript'){f.app.script='/other/program';f.persist()}
 if(kind==='foreignCwd'){f.app.cwd='/other';f.persist()}
 if(kind==='changedName'){f.app.name='foreign';f.persist()}
 if(kind==='multipleApps')fs.writeFileSync(path.join(f.runtime,'ecosystem.json'),JSON.stringify({apps:[f.app,f.app]}))
 assert.equal((await f.run()).state,'failed');assert.equal(f.state.starts,0);assert.equal(f.state.lists,0)
})
test('concurrent calls and reloaded module generations share one recovery',async t=>{
 let release;const gate=new Promise(r=>{release=r});const f=fixture(t,{gate})
 const first=f.run();const second=f.load()();assert.equal(first,second)
 release();await Promise.all([first,second]);assert.equal(f.state.starts,1)
 assert.equal((await f.load()()).state,'restored');assert.equal(f.state.starts,1)
})
test('busy deployment lock is not released by startup and can retry later',async t=>{
 const f=fixture(t,{lock:true});assert.equal((await f.run()).state,'busy');assert.equal(f.state.unlocks,0)
 f.state.lock=false;assert.equal((await f.load()()).state,'restored')
})
test('PM2 online alone does not pass a failed HTTP readiness check',async t=>{
 const f=fixture(t,{ready:false});assert.equal((await f.run()).state,'failed');assert.equal(f.state.starts,1);assert.equal(f.state.lock,false)
})
test('HTTP responds but wrong process cannot count as successful restoration',async t=>{
 const f=fixture(t,{after:[]});assert.equal((await f.run()).state,'failed')
})
test('failed PM2 start releases task lock',async t=>{
 const f=fixture(t,{startFailure:true});assert.equal((await f.run()).state,'failed');assert.equal(f.state.lock,false)
})

const pm2Source=fs.readFileSync(path.join(root,'utils/pm2.js'),'utf8').replace(/^import .*\n/gm,'').replace(/export /g,'')+'\n({parseProcessList,pm2Async,pm2Processes,asyncInvocation})'
function pm2Fixture(options={}){
 const calls=[]
 const module=vm.runInNewContext(pm2Source,{fs:options.fs||fs,path:options.platform==='win32'?path.win32:path,
  process:{platform:options.platform||process.platform,execPath:options.execPath||process.execPath,env:options.env||process.env},
  spawnSync:()=>{throw Error('async startup called spawnSync')},
  spawn:(file,args,opts)=>{calls.push({file,args:Array.from(args),opts});return options.spawn(file,args,opts)},setTimeout,clearTimeout})
 return {...module,calls}
}
function child(text,code=0){
 const p=new EventEmitter();p.stdout=new EventEmitter();p.stderr=new EventEmitter();p.stdout.setEncoding=()=>{};p.stderr.setEncoding=()=>{};p.kill=()=>{}
 queueMicrotask(()=>{p.stdout.emit('data',text);p.emit('close',code)})
 return p
}
test('PM2 banner before empty JSON list parses correctly',()=>{
 const m=pm2Fixture({spawn:()=>child('')});assert.equal(m.parseProcessList('[PM2] Spawning daemon\n[PM2] Done\n[]').length,0)
})
test('PM2 banner before populated pretty JSON parses correctly',()=>{
 const m=pm2Fixture({spawn:()=>child('')});const p=m.parseProcessList('[PM2] Done\n'+JSON.stringify([{name:'meme-plugin',pm2_env:{status:'online'}}],null,2))
 assert.equal(p[0].name,'meme-plugin')
})
test('malformed PM2 output is rejected',()=>{
 const m=pm2Fixture({spawn:()=>child('')});for(const output of ['','[PM2] failed','{}','[null]','[{"name":"bad"}]'])assert.throws(()=>m.parseProcessList(output))
})
test('asynchronous process list uses no synchronous subprocess calls',async()=>{
 const m=pm2Fixture({platform:'linux',spawn:(file,args)=>child(args[0]==='-v'?'6.0':'[PM2] boot\n[]')})
 const result=await m.pm2Processes();assert.equal(result.ok,true);assert.equal(result.processes.length,0)
 assert.deepEqual(m.calls.map(c=>c.args),[['-v'],['jlist']]);assert.equal(m.calls[0].opts.windowsHide,true)
})
test('Windows async PM2 uses node CLI without shell expansion',async()=>{
 const m=pm2Fixture({platform:'win32',execPath:'C:\\Node\\node.exe',env:{PATH:'C:\\Tools'},fs:{existsSync:p=>p==='C:\\Tools\\node_modules\\pm2\\bin\\pm2'},spawn:(file,args)=>child(args.at(-1)==='-v'?'6.0':'[]')})
 const result=await m.pm2Async(['start','C:\\data & user\\ecosystem.json','--only','meme-plugin'])
 assert.equal(result.ok,true);const c=m.calls.at(-1);assert.equal(c.file,'C:\\Node\\node.exe');assert.equal(c.opts.shell,undefined)
 assert.equal(c.args[2],'C:\\data & user\\ecosystem.json')
})

test('cold index waits for recovery without blocking plugin loading',async()=>{
 const raw=fs.readFileSync(path.join(root,'index.js'),'utf8')
 const code=raw.replace(/^import .*\n/gm,'').replace('const __dirname = path.dirname(fileURLToPath(import.meta.url))',"const __dirname = '/fixture/plugin'").replace('export { apps }','return apps')
 let release;let checked=0;const gate=new Promise(r=>{release=r})
 const context={fs:{readdirSync:()=>[]},path,Config:{get:()=>false,getApiUrl:()=> 'http://fixture'},
  MemeIndex:{loadFromDisk:()=>0,ensureReady:async()=>{checked++;return true}},mkdirs(){},dataDir:'/fixture/data',
  restoreManagedService:()=>gate,runCleanup:()=>({stale:0,deleted:0}),startCleanupTimer(){},
  logger:{info(){},mark(){},warn(){}},logPrefix:'[test]'}
 await vm.runInNewContext('(async()=>{'+code+'})()',context)
 assert.equal(checked,0)
 release({state:'restored'});await new Promise(resolve=>setImmediate(resolve));assert.equal(checked,1)
})

test('async PM2 timeout resolves and terminates only its command process',async()=>{
 let killed=false
 const m=pm2Fixture({platform:'linux',spawn:(file,args)=>{
  if(args[0]==='-v')return child('6.0')
  const p=new EventEmitter();p.stdout=new EventEmitter();p.stderr=new EventEmitter();p.stdout.setEncoding=()=>{};p.stderr.setEncoding=()=>{};p.kill=()=>{killed=true}
  return p
 }})
 const result=await m.pm2Async(['jlist'],{timeout:5})
 assert.equal(result.ok,false);assert.match(result.err,/超时/);assert.equal(killed,true)
})

test('own online state without PID is not successful restoration',async t=>{
 const f=fixture(t);const proc=f.owned();proc.pid=0;f.state.after=[proc]
 assert.equal((await f.run()).state,'failed')
})
