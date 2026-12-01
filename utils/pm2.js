import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

/**
 * 调 pm2 的统一入口。
 *
 * 直接 `execSync('pm2 restart x')` 在 Windows 上很容易失败，原因不是没装：
 * Yunzai 进程的 PATH 停在它启动那一刻，`npm i -g pm2` 之后写进注册表的新 PATH
 * 只对新进程生效，已经跑着的 Yunzai 和它 spawn 出来的子进程都看不见 ——
 * 表现就是「明明装了 pm2」却报 command not found，还容易被误判成进程名填错。
 * 所以先按 PATH 找，找不到就去 npm 全局目录按文件名捞。
 *
 * 另外走 spawnSync + 参数数组而不是拼字符串：进程名带空格也不用自己加引号。
 */

const IS_WIN = process.platform === 'win32'

// 解析一次就够，pm2 装在哪不会在运行期变
let cached
let cachedResolved = false

/**
 * Windows 上除了 .exe 一律得经 shell：
 * - `.cmd`/`.bat` 从 Node 18.20 起不能直接 spawn（会被拒）
 * - **裸名字 `pm2` 也不行** —— CreateProcess 只认 .exe，不查 PATHEXT，
 *   而 npm 全局包在 Windows 上是 `pm2.cmd`，于是 PATH 里明明有也报 ENOENT。
 *   交给 cmd.exe 它才会按 PATHEXT 补后缀找到 .cmd。
 *   顺带避开了 npm 那个 `pm2.ps1` 包装（.ps1 不在 PATHEXT 里，cmd 不会命中它，
 *   而它用 $args 转发会吃掉参数终止符 `--`）。
 */
function needsShell (bin) {
  return IS_WIN && !/\.exe$/i.test(bin)
}

function quote (s) {
  return /[\s&|()<>^"]/.test(s) ? `"${String(s).replace(/"/g, '""')}"` : String(s)
}

/** 拿 `-v` 试一下这个名字/路径能不能直接跑起来 */
function probe (bin) {
  try {
    const r = needsShell(bin)
      ? spawnSync(`${quote(bin)} -v`, { shell: true, stdio: 'ignore', timeout: 20000, windowsHide: true })
      : spawnSync(bin, ['-v'], { stdio: 'ignore', timeout: 20000, windowsHide: true })
    return !r.error && r.status === 0
  } catch {
    return false
  }
}

/** pm2 可能装在哪 —— 按 PATH 之外的常见位置排 */
function candidates () {
  const nodeDir = path.dirname(process.execPath)
  if (IS_WIN) {
    return [
      // npm i -g 的默认落点，也是 Windows 上最常见的一个
      path.join(process.env.APPDATA || '', 'npm', 'pm2.cmd'),
      path.join(nodeDir, 'pm2.cmd'),
      path.join(process.env.ProgramFiles || '', 'nodejs', 'pm2.cmd'),
      path.join(process.env.ALLUSERSPROFILE || '', 'npm', 'pm2.cmd')
    ]
  }
  return [
    // nvm 装的 node，全局包和 node 同一个 bin 目录，而这个目录常常不在 PATH 上
    path.join(nodeDir, 'pm2'),
    '/usr/local/bin/pm2',
    '/usr/bin/pm2',
    path.join(process.env.HOME || '', '.local/bin/pm2')
  ]
}

/**
 * 找到能用的 pm2，找不到返回 null。
 * @returns {string|null}
 */
export function pm2Bin () {
  if (cachedResolved) return cached
  cachedResolved = true
  cached = null
  if (probe('pm2')) {
    cached = 'pm2'
    return cached
  }
  for (const p of candidates()) {
    if (p && fs.existsSync(p) && probe(p)) {
      cached = p
      return cached
    }
  }
  return cached
}

/** 下次调用重新探测（装完 pm2 不用重启 Yunzai 就能被认到） */
export function resetPm2Cache () {
  cachedResolved = false
  cached = null
}

/**
 * 跑一条 pm2 命令。
 * @param {string[]} args 参数数组，如 ['restart', 'meme']
 * @param {{timeout?: number}} opts
 * @returns {{ok: boolean, out: string, err: string, missing: boolean}}
 */
export function pm2 (args = [], { timeout = 120000 } = {}) {
  const bin = pm2Bin()
  if (!bin) {
    return {
      ok: false,
      out: '',
      missing: true,
      err: IS_WIN
        ? '找不到 pm2，重启 Yunzai 后再试一次；没装就先 npm i -g pm2'
        : '找不到 pm2，先装一个：npm i -g pm2'
    }
  }
  const r = needsShell(bin)
    ? spawnSync([bin, ...args].map(quote).join(' '),
      { shell: true, encoding: 'utf-8', timeout, windowsHide: true })
    : spawnSync(bin, args, { encoding: 'utf-8', timeout, windowsHide: true })
  return {
    ok: !r.error && r.status === 0,
    out: String(r.stdout || '').trim(),
    // 被信号杀掉时 stderr 也是空的 —— 不写明的话调用方会把 stdout 第一行
    // （pm2 那句无害的 `Use --update-env...` 提示）当成错误放出来，把人带沟里去
    err: String(r.stderr || '').trim()
      || (r.error ? r.error.message : '')
      || (r.signal ? `pm2 命令被信号 ${r.signal} 终止（多半是同一时刻云崽自己被重启，连带杀了它）` : ''),
    missing: false
  }
}

/**
 * `pm2 jlist` 里指定名字的进程，没有则 null。
 * jlist 是纯 JSON，比 `pm2 list` 的表格好解析。
 */
export function pm2Proc (name) {
  const r = pm2(['jlist'], { timeout: 30000 })
  if (!r.ok || !r.out) return null
  try {
    return parseProcessList(r.out).find(p => p.name === name) || null
  } catch {
    return null
  }
}

/** A cold daemon can prepend [PM2] banners; never treat parse failure as []. */
export function parseProcessList (text) {
  const clean = String(text).replace(/\x1b\[[0-9;]*m/g, '')
  for (const hit of clean.matchAll(/^\s*(?=\[)/gm)) {
    try {
      const list = JSON.parse(clean.slice(hit.index).trim())
      if (Array.isArray(list) && list.every(p => p && typeof p.name === 'string' && p.pm2_env && typeof p.pm2_env === 'object')) return list
    } catch {}
  }
  throw new Error('PM2 进程列表格式异常，停止自动恢复')
}

// On Windows execute the JS entry with Node, avoiding cmd.exe argument expansion.
function asyncInvocation (bin) {
  if (!IS_WIN || /\.exe$/i.test(bin)) return { file: bin, prefix: [] }
  const dirs = path.isAbsolute(bin)
    ? [path.dirname(bin)]
    : [...String(process.env.PATH || '').split(path.delimiter), ...candidates().map(p => path.dirname(p))]
  for (const dir of dirs) {
    const cli = path.join(dir, 'node_modules', 'pm2', 'bin', 'pm2')
    if (dir && fs.existsSync(cli)) return { file: process.execPath, prefix: [cli] }
  }
  return null
}

function runAsync (command, args, timeout) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(command.file, [...command.prefix, ...args], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (err) {
      resolve({ ok: false, out: '', err: err.message, missing: err.code === 'ENOENT' })
      return
    }
    let out = ''; let err = ''; let failure = ''; let settled = false
    const finish = code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: code === 0 && !failure, out: out.trim(), err: failure || err.trim(), missing: false })
    }
    const collect = (type, text) => {
      if (settled) return
      if (type === 'out') out += text
      else err += text
      if (out.length + err.length > 4 * 1024 * 1024) {
        failure = 'PM2 输出过长，停止读取'
        child.kill()
        finish(1)
      }
    }
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
    child.stdout.on('data', text => collect('out', text))
    child.stderr.on('data', text => collect('err', text))
    const timer = setTimeout(() => {
      failure = 'PM2 命令超时'
      child.kill()
      finish(1)
    }, timeout)
    child.once('error', error => { failure = error.message; finish(1) })
    child.once('close', finish)
  })
}

/** Startup recovery must not block the bot event loop while PM2 starts. */
export async function pm2Async (args = [], { timeout = 30000 } = {}) {
  const bins = cachedResolved && cached ? [cached] : ['pm2', ...candidates()]
  for (const bin of [...new Set(bins)]) {
    const command = asyncInvocation(bin)
    if (!command) continue
    if (!cachedResolved || cached !== bin) {
      if (!(await runAsync(command, ['-v'], 10000)).ok) continue
      cached = bin
      cachedResolved = true
    }
    return await runAsync(command, args, timeout)
  }
  return { ok: false, out: '', err: '找不到 PM2，无法恢复已部署服务，请检查 PM2 安装与 PATH', missing: true }
}

export async function pm2Processes () {
  const result = await pm2Async(['jlist'])
  if (!result.ok) return { ok: false, processes: [], error: result.err || '读取 PM2 进程失败' }
  try {
    return { ok: true, processes: parseProcessList(result.out) }
  } catch (err) {
    return { ok: false, processes: [], error: err.message }
  }
}
