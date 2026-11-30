import fs from 'node:fs'
import Config from './config.js'
import MemeApi from './memeApi.js'
import FirstSeen from './firstSeen.js'
import { dataPath } from '../utils/file.js'
import { logPrefix } from '../constants/path.js'
import { argSchemas } from '../utils/args.js'

const KEYMAP_FILE = () => dataPath('keyMap.json')
const INFOS_FILE = () => dataPath('infos.json')

/**
 * 热重载可能与几十秒的 #meme更新 交错：旧模块负责刷新，新模块负责消息。
 * 只把数据/进行中的任务放到进程级仓库，方法仍由当前模块定义，避免冻结旧代码。
 * 按实际数据文件路径隔离，不同实例/测试数据目录不能串索引。
 */
const STATE_KEY = Symbol.for('meme-plugin.index-state.v1')
const states = globalThis[STATE_KEY] || (globalThis[STATE_KEY] = new Map())
const statePath = KEYMAP_FILE()
if (!states.has(statePath)) {
  states.set(statePath, {
    keyMap: {}, infos: {}, sortedKeys: [], loaded: false, revision: 0, epoch: 0,
    refreshPromise: null, readyPromise: null, retryAt: 0
  })
}
const state = states.get(statePath)
const RETRY_MS = 30000

/** 完整快照一次发布；同样数量但映射不同也必须作废黑名单缓存。 */
function publish (keyMap, infos) {
  state.keyMap = keyMap
  state.infos = infos
  // 最长匹配，避免短关键词抢走长关键词。
  state.sortedKeys = Object.keys(keyMap).sort((a, b) => b.length - a.length)
  state.loaded = true
  state.revision++
}

function validSnapshot (keyMap, infos) {
  const record = value => value && typeof value === 'object' && !Array.isArray(value)
  return record(keyMap) && record(infos) &&
    Object.values(infos).every(info => record(info) && record(info.params_type)) &&
    Object.entries(keyMap).every(([keyword, code]) =>
      keyword && typeof code === 'string' && Object.prototype.hasOwnProperty.call(infos, code))
}

/** 同目录临时文件 + rename，不给其他模块/进程读到半截 JSON。 */
function writeCache (file, value) {
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    fs.writeFileSync(temp, JSON.stringify(value))
    fs.renameSync(temp, file)
  } finally {
    if (fs.existsSync(temp)) fs.rmSync(temp, { force: true })
  }
}

/** blackMemes 解析缓存留在当前代码模块，数据版本变化时一律失效。 */
let blockCache = { sig: null, set: new Set() }

/**
 * 拉黑的表情 code 集合。
 *
 * 配置里既能填英文 code（如 petpet），也能填中文关键词（如 摸头）——
 * 主人多半只记得关键词。命中关键词时屏蔽的是它背后的整个表情，
 * 所以该表情的其他别名也一起失效，不会从别的名字绕进来。
 *
 * 过滤统一放在索引层：生成、搜索、分类、列表、随机、Web 站全都走这里，
 * 配一处就全局生效，不用在每个 app 里各写一遍。
 */
function blockedCodes () {
  const raw = Config.get('blackMemes') || []
  const list = (Array.isArray(raw) ? raw : [raw]).map(x => String(x).trim()).filter(Boolean)
  // revision 进签名：表情数量不变但映射变了，也要重新解析黑名单。
  const sig = `${list.join('')}|${state.revision}`
  if (blockCache.sig === sig) return blockCache.set

  const set = new Set()
  for (const item of list) {
    if (item in state.infos) set.add(item)
    else if (state.keyMap[item]) set.add(state.keyMap[item])
  }
  blockCache = { sig, set }
  return set
}

const MemeIndex = {
  get keyMap () { return state.keyMap },
  get infos () { return state.infos },
  get sortedKeys () { return state.sortedKeys },

  get memeCount () { return Object.keys(state.infos).length },
  get keywordCount () { return state.sortedKeys.length },
  get isEmpty () { return state.sortedKeys.length === 0 },

  /** 该表情是否被拉黑 —— 站内生成走 code 直连，绕过了 match()，得自己查一次 */
  isBlocked (code) { return blockedCodes().has(code) },

  /** 每个进程/数据目录仅初始化一次；热重载不能把已刷新的内存退回旧磁盘。 */
  loadFromDisk () {
    if (state.loaded) return state.sortedKeys.length
    let keyMap = {}
    let infos = {}
    try {
      if (fs.existsSync(KEYMAP_FILE()) && fs.existsSync(INFOS_FILE())) {
        keyMap = JSON.parse(fs.readFileSync(KEYMAP_FILE(), 'utf-8'))
        infos = JSON.parse(fs.readFileSync(INFOS_FILE(), 'utf-8'))
        if (!validSnapshot(keyMap, infos)) throw new Error('关键词与表情信息缓存不完整')
      }
    } catch (err) {
      logger.error(`${logPrefix} 载入本地缓存失败: ${err.message}`)
      keyMap = {}
      infos = {}
    }
    publish(keyMap, infos)
    if (state.sortedKeys.length) {
      // 老用户首次建立首见记录时记 0，不把整库标成今天新增。
      FirstSeen.sync(Object.keys(state.infos), !FirstSeen.exists())
    }
    return state.sortedKeys.length
  },

  /** 首条制作/列表等指令可等待同一初始化任务，不要求先发列表“唤醒”。 */
  ensureReady () {
    if (!this.isEmpty) return Promise.resolve(true)
    if (state.readyPromise) return state.readyPromise
    if (Date.now() < state.retryAt) return Promise.resolve(false)
    state.retryAt = Date.now() + RETRY_MS
    const pending = this.refreshFromApi().then(() => !this.isEmpty).catch(err => {
      logger.warn(`${logPrefix} 初始化表情索引失败: ${err.message}`)
      return false
    }).finally(() => {
      if (state.readyPromise === pending) state.readyPromise = null
    })
    state.readyPromise = pending
    return pending
  },

  /**
   * 清空索引并删掉磁盘缓存。
   *
   * 卸载本机服务后必须清 —— 否则重启 Yunzai 会从 keyMap.json 把 944 个表情
   * 原样载回来，列表、搜索、Web 站看着一切正常，一发指令才是 fetch failed。
   * 「显示不出来」比「显示得出来但用不了」好懂得多。
   */
  clear () {
    state.epoch++
    state.refreshPromise = null
    state.readyPromise = null
    state.retryAt = Date.now() + RETRY_MS
    publish({}, {})
    blockCache = { sig: null, set: new Set() }
    let removed = 0
    for (const f of [KEYMAP_FILE(), INFOS_FILE()]) {
      try {
        if (fs.existsSync(f)) {
          fs.rmSync(f, { force: true })
          removed++
        }
      } catch (err) {
        logger.error(`${logPrefix} 删除 ${f} 失败: ${err.message}`)
      }
    }
    return removed
  },

  /**
   * 从服务端拉取最新数据并写盘。
   * meme-generator 只在进程启动时扫描 meme_dirs，所以调用方要先重启 meme 服务；
   * 而这里刷的是 Yunzai 侧的第二层缓存 —— 两层都刷了新表情才真能用。
   * @returns {Promise<{count:number, keywordCount:number, added:string[], addedCodes:string[]}>}
   */
  refreshFromApi () {
    if (state.refreshPromise) return state.refreshPromise
    const epoch = state.epoch
    const pending = (async () => {
      const oldKeyMap = { ...state.keyMap }
      const oldCount = Object.keys(state.infos).length
      const { keyMap: newKeyMap, infos: newInfos, failed = [] } = await MemeApi.fetchAll()
      if (epoch !== state.epoch) throw new Error('索引已清理，已丢弃旧刷新结果')
      if (!validSnapshot(newKeyMap, newInfos)) throw new Error('服务端表情数据不完整，已保留原缓存')
      const newCount = Object.keys(newInfos).length
      if (newCount === 0 || Object.keys(newKeyMap).length === 0) {
        throw new Error('从服务端拉到 0 个表情或关键词，已保留原缓存')
      }
      if (oldCount > 0 && newCount < oldCount * 0.5) {
        logger.error(
          `${logPrefix} 表情数从 ${oldCount} 掉到 ${newCount}，疑似服务没扫完 meme_dirs 就被读取；` +
          '若非故意删仓库，等十几秒再发一次 #meme刷新'
        )
      }
      writeCache(KEYMAP_FILE(), newKeyMap)
      writeCache(INFOS_FILE(), newInfos)
      publish(newKeyMap, newInfos)
      state.retryAt = 0
      const added = Object.keys(state.keyMap).filter(k => !(k in oldKeyMap))
      FirstSeen.invalidate()
      const addedCodes = FirstSeen.sync(Object.keys(state.infos), !FirstSeen.exists())
      logger.mark(`${logPrefix} 索引已刷新：${this.memeCount} 个表情 / ${this.keywordCount} 个关键词`)
      return { count: this.memeCount, keywordCount: this.keywordCount, added, addedCodes, failed }
    })().finally(() => {
      if (state.refreshPromise === pending) state.refreshPromise = null
    })
    state.refreshPromise = pending
    return pending
  },

  /**
   * 按「最近才有的」排前面。
   *
   * 排序键优先用本机首见时间，缺了才回退作者标注的日期 —— 详见 model/firstSeen.js。
   * @param {number} limit 取前几个，不给就全部
   */
  recentCodes (limit) {
    const list = this.allCodes()
      .map(code => ({ code, t: FirstSeen.sortKey(code, state.infos[code]) }))
      .sort((a, b) => b.t - a.t)
      .map(x => x.code)
    return limit > 0 ? list.slice(0, limit) : list
  },

  /**
   * 最长匹配。state.sortedKeys 已按长度降序，首个 startsWith 命中即最长。
   * @returns {{keyword: string, code: string, info: object, rest: string}|null}
   */
  match (msg) {
    const blocked = blockedCodes()
    // 跳过被拉黑的表情继续往下找：拉黑「摸头」时，若还有更短的关键词能匹配，
    // 那个表情不该跟着一起哑掉
    const keyword = state.sortedKeys.find(k => msg.startsWith(k) && !blocked.has(state.keyMap[k]))
    if (!keyword) return null
    const code = state.keyMap[keyword]
    return {
      keyword,
      code,
      info: state.infos[code],
      rest: msg.slice(keyword.length)
    }
  },

  /**
   * 搜索表情。同时匹配关键词、tag 和英文 code，按 code 去重。
   * @returns {Array<{code, info, keywords, hitBy}>}
   */
  search (query) {
    const q = query.trim().toLowerCase()
    if (!q) return []
    const blocked = blockedCodes()
    const hits = new Map()
    for (const [code, info] of Object.entries(state.infos)) {
      if (blocked.has(code)) continue
      let hitBy = null
      if ((info.keywords || []).some(k => k.toLowerCase().includes(q))) hitBy = 'keyword'
      else if ((info.tags || []).some(t => t.toLowerCase().includes(q))) hitBy = 'tag'
      else if (code.toLowerCase().includes(q)) hitBy = 'code'
      if (hitBy) hits.set(code, { code, info, keywords: info.keywords || [], hitBy })
    }
    // 关键词命中排前面，其次 tag，最后英文 code
    const order = { keyword: 0, tag: 1, code: 2 }
    return [...hits.values()].sort((a, b) => order[a.hitBy] - order[b.hitBy])
  },

  /**
   * 所有 tag 及其表情数量，只保留数量达标的。
   * tag 很碎：90 个 tag 只覆盖三分之一表情，其中 57 个只含 1 个表情。
   */
  getTags () {
    const blocked = blockedCodes()
    const counter = new Map()
    for (const [code, info] of Object.entries(state.infos)) {
      if (blocked.has(code)) continue
      for (const t of (info.tags || [])) {
        counter.set(t, (counter.get(t) || 0) + 1)
      }
    }
    const min = Config.get('tagMinCount') || 2
    return [...counter.entries()]
      .filter(([, n]) => n >= min)
      .sort((a, b) => b[1] - a[1])
      .map(([tag, count]) => ({ tag, count }))
  },

  /** 某个 tag 下的表情 code */
  getByTag (tag) {
    const t = tag.trim().toLowerCase()
    const blocked = blockedCodes()
    return Object.entries(state.infos)
      .filter(([code, info]) => !blocked.has(code) && (info.tags || []).some(x => x.toLowerCase() === t))
      .map(([code]) => code)
  },

  /** 全部 code，用于分页 */
  allCodes () {
    const blocked = blockedCodes()
    return Object.keys(state.infos).filter(code => !blocked.has(code))
  },

  /** 适合随机的表情：只需一张图、不需要文字 */
  randomCandidates () {
    const blocked = blockedCodes()
    return Object.keys(state.infos).filter(code => {
      if (blocked.has(code)) return false
      const pt = state.infos[code]?.params_type
      return pt && pt.min_images === 1 && pt.min_texts === 0
    })
  },

  /**
   * 适合「两个人」玩法的表情：正好要两张图、不需要文字。
   *
   * 实测 944 个表情里有 52 个满足（抱、击剑、贴、亲、幻影坦克…），
   * 且 `min_images === 2` 的表情**没有一个是同时要文字的**，
   * 所以不用再操心「抽到了却缺文案」。这些表情的两张图有语义（谁在上谁在下），
   * 调用方给的顺序就是出图顺序。
   */
  pairCandidates () {
    const blocked = blockedCodes()
    return Object.keys(state.infos).filter(code => {
      if (blocked.has(code)) return false
      const pt = state.infos[code]?.params_type
      return pt && pt.min_images === 2 && pt.max_images >= 2 && pt.min_texts === 0
    })
  },

  /** 给 web 前端用的精简元数据，按最近更新排前面 */
  toWebData () {
    const blocked = blockedCodes()
    // 排序和 #meme新增 用同一套键：优先本机首见时间，缺了回退作者日期。
    // 原来只比 date_modified 字符串，结果刚 #meme更新 拉到的表情
    // （作者标的日期是几个月前）在站上沉到几十位之后，看着像「没更新成功」
    return Object.entries(state.infos)
      .filter(([code]) => !blocked.has(code))
      .sort((a, b) => FirstSeen.sortKey(b[0], b[1]) - FirstSeen.sortKey(a[0], a[1]))
      .map(([code, info]) => {
      const pt = info.params_type || {}
      return {
        key: code,
        keywords: info.keywords || [],
        tags: info.tags || [],
        minImages: pt.min_images,
        maxImages: pt.max_images,
        minTexts: pt.min_texts,
        maxTexts: pt.max_texts,
        defaultTexts: pt.default_texts || [],
        // 有 user_infos 的表情，名字类参数是从「@ 的那个人」来的；
        // Web 端没有群成员，得让访客自己填个昵称
        needsName: !!info.params_type?.args_type?.args_model?.properties?.user_infos,
        args: argSchemas(info).map(([name, schema]) => ({
          name,
          type: schema.type,
          description: schema.description || '',
          default: schema.default,
          enum: schema.enum || schema.allOf?.[0]?.enum || null
        }))
      }
    })
  }
}

// 模型独立导入也能立即用磁盘索引，不依赖 index.js/列表入口先执行。
MemeIndex.loadFromDisk()

export default MemeIndex
