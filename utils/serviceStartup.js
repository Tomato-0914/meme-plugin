import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import Config from '../model/config.js'
import MemeApi from '../model/memeApi.js'
import { dataDir, logPrefix } from '../constants/path.js'
import { beginTask, endTask } from './lock.js'
import { pm2Async, pm2Processes } from './pm2.js'

const KEY = Symbol.for('meme-plugin.service-startup.v1')
const states = globalThis[KEY] ||= new Map()
const samePath = (a, b) => {
  if (!a || !b) return false
  const x = path.resolve(a); const y = path.resolve(b)
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

function deployment () {
  if (!Config.get('deployed') || String(Config.get('deployMode') || 'venv').toLowerCase() !== 'venv' || !Config.isLocalService()) return null
  const url = new URL(Config.getApiUrl())
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const port = Number(Config.get('deployPort')) || 2233
  // A stale deployed flag must not start a second service after the user changes
  // to a LAN/remote service, reverse proxy, or a different port.
  if (!['localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(host) ||
      url.protocol !== 'http:' || Number(url.port || 80) !== port ||
      !['', '/'].includes(url.pathname) || url.search || url.hash || url.username || url.password) return null
  return { name: String(Config.get('deployPm2Name') || 'meme-plugin'), port, host }
}

function ownedEnvironment (settings) {
  const runtime = path.join(dataDir, 'python-runtime')
  const venv = path.join(dataDir, 'venv')
  const ecosystem = path.join(runtime, 'ecosystem.json')
  const script = path.join(venv, process.platform === 'win32' ? 'Scripts/meme.exe' : 'bin/meme')
  const python = path.join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  for (const directory of [dataDir, runtime, venv]) {
    if (!fs.statSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink()) throw new Error('部署目录不属于可自动恢复的独立环境')
  }
  const owner = JSON.parse(fs.readFileSync(path.join(runtime, '.owner.json'), 'utf8'))
  if (owner.owner !== 'meme-plugin') throw new Error('缺少本插件部署标记，保留现有服务')
  const config = JSON.parse(fs.readFileSync(ecosystem, 'utf8'))
  const app = config.apps?.[0]
  if (config.apps?.length !== 1 || !app || app.name !== settings.name ||
      !samePath(app.cwd, dataDir) || !samePath(path.resolve(app.cwd, app.script || ''), script) ||
      JSON.stringify(app.args) !== '["run"]' ||
      (process.platform === 'win32' ? app.interpreter !== 'none' : !samePath(app.interpreter, python))) {
    throw new Error('已有 PM2 托管配置与部署目录或服务名不一致，停止自动恢复')
  }
  for (const file of [script, python]) {
    if (!fs.statSync(file).isFile() || !fs.statSync(file).size) throw new Error('已有 Python 环境不完整，请发 #meme部署 venv 修复')
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK)
  }
  return { ecosystem, script }
}

function ownsProcess (proc, script) {
  return samePath(proc.pm2_env?.pm_cwd, dataDir) && samePath(proc.pm2_env?.pm_exec_path, script)
}

function portAvailable (settings) {
  return new Promise(resolve => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.once('listening', () => server.close(() => resolve(true)))
    server.listen(settings.port, settings.host === '::1' ? '::1' : '127.0.0.1')
  })
}

async function restore (settings) {
  if (!beginTask('恢复已部署的 meme 服务')) return { state: 'busy' }
  try {
    const owned = ownedEnvironment(settings)
    if (await MemeApi.ping()) return { state: 'running' }
    const list = await pm2Processes()
    if (!list.ok) throw new Error(list.error)
    const matches = list.processes.filter(p => p.name === settings.name)
    if (matches.length) {
      if (matches.length !== 1 || !ownsProcess(matches[0], owned.script)) {
        throw new Error('同名 PM2 进程属于其他程序，停止自动恢复')
      }
      const status = matches[0].pm2_env.status
      if (status === 'stopped' || status === 'stopping') {
        logger.info(`${logPrefix} 已部署的 meme 服务处于停止状态，保留主人手动停止的决定`)
        return { state: 'stopped' }
      }
      if (!['online', 'launching', 'waiting restart'].includes(status)) {
        throw new Error('已有 meme 进程异常，请检查该服务的 PM2 日志')
      }
      if (!await MemeApi.waitReady(45)) throw new Error('已有 meme 进程尚未响应，请检查服务日志')
      return { state: 'running' }
    }
    if (!await portAvailable(settings)) throw new Error('meme 服务端口已被占用，停止自动恢复')
    // The long-task lock prevents deployment/uninstall interleaving. Recheck
    // settings before mutation in case a config panel changed them meanwhile.
    const current = deployment()
    if (!current || current.name !== settings.name || current.port !== settings.port || current.host !== settings.host) return { state: 'skipped' }
    ownedEnvironment(settings)
    logger.mark(`${logPrefix} 正在恢复已部署的 meme 服务（${settings.name}），复用原环境和素材`)
    const started = await pm2Async(['start', owned.ecosystem, '--only', settings.name])
    if (!started.ok) {
      logger.debug(`${logPrefix} PM2 恢复失败：${started.err}`)
      throw new Error('PM2 未能启动已有 meme 服务，请检查服务日志')
    }
    if (!await MemeApi.waitReady(60)) throw new Error('恢复后的 meme 服务尚未响应，请检查服务日志')
    const after = await pm2Processes()
    const proc = after.processes?.find(p => p.name === settings.name)
    if (!after.ok || !proc || !ownsProcess(proc, owned.script) || proc.pm2_env.status !== 'online' || !(proc.pid > 0)) {
      throw new Error('meme 接口已响应，但未能确认恢复后的托管进程')
    }
    logger.info(`${logPrefix} 已恢复 meme 服务（${settings.name}），接口检查通过`)
    return { state: 'restored' }
  } catch (err) {
    // Details stay in logs; no startup message is sent to users or groups.
    logger.warn(`${logPrefix} 已部署服务未自动恢复：${err.message}`)
    return { state: 'failed', error: err.message }
  } finally {
    endTask()
  }
}

/** One background recovery per process/deployment, shared across hot reloads. */
export function restoreManagedService () {
  let settings
  try { settings = deployment() } catch { return Promise.resolve({ state: 'skipped' }) }
  if (!settings) return Promise.resolve({ state: 'skipped' })
  const key = JSON.stringify([path.resolve(dataDir), settings.name, settings.port])
  if (states.has(key)) return states.get(key)
  const pending = restore(settings).then(result => {
    // If startup collided with an explicitly requested task, allow the next
    // normal plugin load to check again after that task is done.
    if (result.state === 'busy') states.delete(key)
    return result
  })
  states.set(key, pending)
  return pending
}
