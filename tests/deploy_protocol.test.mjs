import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { encodedCommandArgv, cleanPsError } from '../utils/psShell.js'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const source = fs.readFileSync(path.join(root, 'apps', 'deploy.js'), 'utf8')
const method = source.slice(source.indexOf('  runScript (cmd, argv, e) {'), source.lastIndexOf('\n}'))
const Harness = vm.runInNewContext(`class Harness {${method}}; Harness`, {
  spawn, process, dataDir: os.tmpdir(), logPrefix: '[test]', cleanPsError,
  logger: { mark () {}, debug () {}, error () {} }
})
const e = { reply: async () => {} }

function child (text, code = 0) {
  // Deliberately split the protocol and UTF-8 codepoints into individual bytes.
  return `const b=Buffer.from(${JSON.stringify(text)});let n=0;const t=setInterval(()=>{if(n===b.length){clearInterval(t);process.exit(${code})}else {const i=n++;process.stdout.write(b.subarray(i,i+1))}},1)`
}

test('UTF-8 protocol survives partial chunks', async () => {
  const result = await new Harness().runScript(process.execPath, ['-e', child('::STEP::准备 Python\n::OK::依赖检查通过\n::DONE::完成\n')], e)
  assert.equal(result.ok, true)
  assert.equal(result.sawStep, true)
  assert.match(result.messages.join('\n'), /依赖检查通过/)
  assert.doesNotMatch(result.messages.join('\n'), /�/)
})

test('failure without final newline is preserved', async () => {
  const result = await new Harness().runScript(process.execPath, ['-e', child('::STEP::准备 Python\n::FAIL::保留旧环境，下载失败', 1)], e)
  assert.equal(result.ok, false)
  assert.match(result.messages.join('\n'), /保留旧环境，下载失败/)
})

test('PowerShell inline fallback carries explicit helper and fits Windows limit', () => {
  const ps1 = path.join(root, 'resources', 'deploy', 'deploy.ps1')
  const result = encodedCommandArgv(ps1, ['-DataDir', "C:/test space/中文's", '-RuntimeScript', 'C:/plugin/python_runtime.py'])
  assert.equal(result.tooLong, false)
  assert.ok(result.b64.length < 30000)
  const loader = Buffer.from(result.b64, 'base64').toString('utf16le')
  const compressed = /FromBase64String\('([^']+)'\)/.exec(loader)[1]
  const script = zlib.gunzipSync(Buffer.from(compressed, 'base64')).toString('utf8')
  assert.match(script, /-RuntimeScript 'C:\/plugin\/python_runtime\.py'/)
  assert.match(script, /中文''s/)
})
