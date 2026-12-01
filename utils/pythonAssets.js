import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import Config from '../model/config.js'
import { dataDir, pluginResources, logPrefix } from '../constants/path.js'

/** Only repair the plugin-owned venv. Never touch an external/manual service. */
export async function repairBuiltinAssets () {
  if (!Config.isLocalService() || !Config.get('deployed') || Config.get('deployMode') === 'docker') return { attempted: false }
  const python = path.join(dataDir, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  const helper = path.join(pluginResources, 'deploy', 'python_runtime.py')
  if (!fs.existsSync(python) || !fs.existsSync(helper) || !fs.existsSync(path.join(pluginResources, 'deploy', 'python_assets.py'))) return { attempted: false }
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(dataDir, 'python-runtime', '.owner.json'), 'utf8'))
    if (owner.owner !== 'meme-plugin') return { attempted: false }
  } catch { return { attempted: false } }
  const startedAt = Date.now()
  const args = ['-u', helper, '--data-dir', dataDir, '--download']
  const proxy = String(Config.get('gitProxy') || '').trim()
  if (proxy) args.push('--git-proxy', proxy)
  return new Promise(resolve => {
    let child
    try {
      child = spawn(python, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      logger.error(`${logPrefix} 内置素材修复未启动: ${err.message}`)
      resolve({ attempted: true, message: '⚠️ 内置素材修复未启动，请查看服务日志' })
      return
    }
    let output = ''
    const collect = chunk => { output = (output + chunk.toString('utf8')).slice(-65536) }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    let finished = false
    const finish = code => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      logger.debug(`${logPrefix} 内置素材修复退出 ${code}: ${output}`)
      // This snapshot describes the download result, not the running service.
      let state
      try {
        const file = path.join(dataDir, 'python-runtime', 'resources.json')
        if (fs.statSync(file).mtimeMs >= startedAt - 1000) state = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch {}
      const message = code === 0 && state
        ? `${state.petpet_ready ? '✅' : '⚠️'} 内置素材：${state.ready}/${state.total} 个就绪，摸头素材${state.petpet_ready ? '完整' : '仍缺失'}${state.missing?.length ? `；还有 ${state.missing.length} 个待补齐，再发 #meme更新 可继续` : ''}`
        : '⚠️ 内置素材检查或下载未完成，请检查网络或 GitHub 代理后发 #meme更新 重试'
      resolve({ attempted: true, message })
    }
    const timer = setTimeout(() => { child.kill(); finish(1) }, 310000)
    child.once('error', () => finish(1))
    child.once('close', finish)
  })
}
