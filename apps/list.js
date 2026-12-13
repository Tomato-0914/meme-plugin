import fs from 'node:fs'
import crypto from 'node:crypto'
import _ from 'lodash'
import Config from '../model/config.js'
import MemeIndex from '../model/memeIndex.js'
import { renderGrid } from '../utils/gridImage.js'
import { getImgExt } from '../utils/browser.js'
import { dataPath, ensureDir, unlinkQuietly } from '../utils/file.js'
import { blocked, emptyIndexTip } from '../utils/guard.js'
import { withSendTarget } from '../utils/webLink.js'
import { isQQBot } from '../utils/user.js'
import { logPrefix } from '../constants/path.js'

/** 群里发的 Web 站入口，统一文案；图里不画链接（图上的 URL 点不了） */
function webLine (e) {
  // QQ 官方机器人不让发没报备的网址，带上会整条消息发不出去
  if (!Config.get('enableWeb') || isQQBot(e)) return ''
  // 带上「哪个群、谁触发的」签名，网页里才有「发到本群 / 私发给我」两个按钮
  return `🔍 搜索预览：${withSendTarget(`${Config.getWebUrl()}/memes`, e)}`
}

/**
 * QQBot 翻页按钮：上一页 / 下一页点了直接发指令，第一页不放上一页、最后一页不放下一页；
 * 跳转只把指令填进输入框，用户补上页码再发。
 * 其他适配器不发：OneBot 会丢掉按钮段，但 icqq 之类不一定认识
 * @param {string} name 不带 # 的指令，如「meme列表」「meme分类 鸣潮」
 */
function pageButtons (e, page, totalPages, name = 'meme列表') {
  if (!isQQBot(e) || typeof segment?.button !== 'function' || totalPages < 2) return null
  const prefix = Config.get('forceSharp') === false ? '' : '#'
  const cmd = `${prefix}${name}`
  const row = []
  if (page > 1) row.push({ text: '上一页', callback: `${cmd} ${page - 1}` })
  if (page < totalPages) row.push({ text: '下一页', callback: `${cmd} ${page + 1}` })
  row.push({ text: '跳转', input: `${cmd} ` })
  return segment.button(row)
}

/**
 * 渲染一页列表图，命中缓存就直接用。
 *
 * 和搜索/分类共用自己拼的网格图：服务端 render_list 只画关键词加占位图标，
 * 看不到表情长什么样。列表分页是固定切片、翻页会反复看同一页，所以落盘复用。
 */
async function renderPage (codes, page, totalPages, cacheName) {
  const loc = dataPath('list_cache', cacheName)
  if (Config.get('enablePreviewCache') && fs.existsSync(loc)) return loc
  ensureDir('list_cache')
  return renderGrid(
    codes.map(code => {
      const kws = MemeIndex.infos[code]?.keywords || [code]
      return { key: code, label: '#' + kws[0], sub: kws.slice(1).join(' / ') }
    }),
    {
      title: `表情包列表 · 第 ${page}/${totalPages} 页`,
      // 列表出手机长图：点开后按屏宽上下滑，每页能放得多
      layout: 'long',
      // 不写死「下一页」：不带页码时是随机翻的，指路「再发一次换一批」更贴合，
      // 想按顺序看的人照样能自己指定页码
      footer: `共 ${MemeIndex.memeCount} 个表情　·　再发一次换一批，或 #meme列表 ${page < totalPages ? page + 1 : 1} 看指定页`,
      out: loc
    }
  )
}

export class memeList extends plugin {
  constructor () {
    super({
      name: 'meme列表',
      dsc: '分页查看表情包列表、按分类查看',
      event: 'message',
      priority: 4000,
      rule: [
        {
          // 放开页码：旧版 ^…列表$ 的 $ 锚点让「#meme列表 2」匹配不上
          reg: '^#?meme(s)?列表\\s*(\\d+)?$',
          fnc: 'showList'
        },
        {
          reg: '^#?meme(s)?分类\\s*(.*)$',
          fnc: 'showTags'
        },
        {
          reg: '^#?随机meme(s)?$',
          fnc: 'randomMeme'
        },
        {
          reg: '^#?(meme(s)?新增|新表情)(\\s+\\d+)?$',
          fnc: 'recentNew'
        }
      ]
    })
  }

  /**
   * #meme列表 —— 不带页码时**每次随机翻一页**，带页码就看那一页。
   *
   * 原来不带页码恒定是第 1 页，944 个表情里永远只看得到同样那 24 个，
   * 发第二次没有任何新东西。随机翻页让每次都有新面孔，
   * 想按顺序看的人照样可以 `#meme列表 3`。
   */
  async showList (e) {
    if (blocked(e)) return false
    if (!await MemeIndex.ensureReady()) {
      await e.reply(emptyIndexTip())
      return true
    }

    const pageSize = Config.get('pageSize') || 48
    const codes = MemeIndex.allCodes()
    const totalPages = Math.ceil(codes.length / pageSize)
    // 索引不空但一个都不剩，只能是 blackMemes 把它们全拉黑了。
    // 不判的话下面会回「只有 0 页哦」，看着像插件坏了
    if (totalPages === 0) {
      await e.reply('能看的表情一个都没有了，请主人检查黑名单配置')
      return true
    }
    const m = /(\d+)\s*$/.exec(e.msg)
    let page
    if (m) {
      page = parseInt(m[1])
      if (page < 1) page = 1
      if (page > totalPages) {
        await e.reply(`只有 ${totalPages} 页哦，第 ${page} 页不存在，改成 #meme列表 1 试试`)
        return true
      }
    } else {
      page = _.random(1, totalPages)
    }

    const pageCodes = codes.slice((page - 1) * pageSize, page * pageSize)
    try {
      // 缓存名带上这一页的内容指纹：只按页码命名的话，拉黑一个表情之后
      // （改配置不会清图片缓存）旧图还在，被拉黑的表情继续挂在列表里露脸。
      // 内容一变文件名就变，旧图交给 cleanupStale 24 小时后收走。
      const sig = crypto.createHash('md5').update(pageCodes.join(',')).digest('hex').slice(0, 8)
      const loc = await renderPage(pageCodes, page, totalPages, `page_long_${page}_${pageSize}_${sig}${getImgExt()}`)
      // 页码、总数、翻页指令图里的标题和 footer 都印着了，不再用文字重复一遍。
      // 只有链接非得走文字 —— 图上的 URL 点不了
      const web = webLine(e)
      const parts = [segment.image(`file://${loc}`)]
      if (web) parts.push(web)
      const buttons = pageButtons(e, page, totalPages)
      if (buttons) parts.push(buttons)
      await e.reply(parts)
    } catch (err) {
      logger.error(`${logPrefix} 渲染列表失败: ${err.message}`)
      await e.reply(`列表渲染失败，请稍后重试`)
    }
    return true
  }

  async showTags (e) {
    if (blocked(e)) return false
    if (!await MemeIndex.ensureReady()) {
      await e.reply(emptyIndexTip())
      return true
    }

    // 末尾空格加数字是页码：「#meme分类 鸣潮 2」
    const [, tag, pageArg] = /^(.*?)(?:\s+(\d+))?$/.exec(e.msg.replace(/^#?meme(s)?分类/, '').trim())
    const tags = MemeIndex.getTags()

    // 不带参数：列出所有分类
    if (!tag) {
      let txt = `📂 表情包分类（共 ${tags.length} 个）\n\n`
      txt += tags.map(t => `${t.tag}(${t.count})`).join('  ')
      txt += '\n\n查看某个分类：#meme分类 鸣潮'
      const web = webLine(e)
      if (web) txt += `\n${web}`
      await e.reply(txt)
      return true
    }

    // 带参数：出该分类的预览图
    const codes = MemeIndex.getByTag(tag)
    if (codes.length === 0) {
      const similar = tags.filter(t => t.tag.includes(tag)).slice(0, 5)
      await e.reply(
        `没有「${tag}」这个分类~` +
        (similar.length ? `\n你是想找：${similar.map(t => t.tag).join('、')}` : '\n发 #meme分类 看全部分类')
      )
      return true
    }

    // 和列表一样出 4 列手机长图、按页翻：图里的名字看得清，不再另外补一串文字
    const pageSize = Config.get('pageSize') || 48
    const totalPages = Math.ceil(codes.length / pageSize)
    const page = _.clamp(parseInt(pageArg) || 1, 1, totalPages)
    const shown = codes.slice((page - 1) * pageSize, page * pageSize)
    // 出图这类回复不再附链接：每条都甩一串域名太占版面，入口留在列表和帮助里
    const footer = totalPages > 1
      ? `共 ${codes.length} 个　·　#meme分类 ${tag} ${page < totalPages ? page + 1 : 1} 看${page < totalPages ? '下一页' : '第一页'}`
      : ''

    let loc
    try {
      loc = await renderGrid(
        shown.map(code => {
          const kws = MemeIndex.infos[code]?.keywords || [code]
          return { key: code, label: '#' + kws[0], sub: kws.slice(1).join(' / ') }
        }),
        { title: `📂 ${tag} · ${codes.length} 个表情${totalPages > 1 ? ` · 第 ${page}/${totalPages} 页` : ''}`, footer, layout: 'long' }
      )
      const parts = [segment.image(`file://${loc}`)]
      const buttons = pageButtons(e, page, totalPages, `meme分类 ${tag}`)
      if (buttons) parts.push(buttons)
      await e.reply(parts)
    } catch (err) {
      logger.error(`${logPrefix} 渲染分类失败: ${err.message}`)
      await e.reply(`分类出图失败，请稍后重试`)
    } finally {
      if (loc) unlinkQuietly(loc)
    }
    return true
  }

  async randomMeme (e) {
    if (blocked(e)) return false
    // 索引空了（多半是刚卸载完服务）也要给 emptyIndexTip 那两条出路：
    // 「请先发 #meme更新」在这种情况下只会再撞一次连不上
    if (!await MemeIndex.ensureReady()) {
      await e.reply(emptyIndexTip())
      return true
    }
    const candidates = MemeIndex.randomCandidates()
    if (candidates.length === 0) {
      await e.reply('没有能随机出来的表情，发 #meme列表 挑一个吧')
      return true
    }
    const code = candidates[_.random(0, candidates.length - 1, false)]
    const keyword = MemeIndex.infos[code]?.keywords?.[0]
    if (!keyword) return true
    // 直接调生成逻辑，不靠 return false 让兜底规则接手（那样依赖规则传播顺序，容易断）
    const { memeMaker } = await import('./meme.js')
    const maker = new memeMaker()
    maker.e = e
    e.msg = `#${keyword}`
    return await maker.makeMeme(e)
  }

  /**
   * #meme新增 —— 最近才有的几个表情。
   *
   * 排序键交给 MemeIndex.recentCodes()：优先「本机第一次见到」的时间，
   * 缺了才回退作者标注的日期。只比作者日期是不行的 —— 那是表情作者写的，
   * 跟装机时间无关，实测某次更新拉到的新表情作者标着两个月前，
   * 在按日期排的榜里只到第 26 位，前 24 名里根本看不见（详见 model/firstSeen.js）。
   */
  async recentNew (e) {
    if (blocked(e)) return false
    if (!await MemeIndex.ensureReady()) {
      await e.reply(emptyIndexTip())
      return true
    }

    const m = /(\d+)\s*$/.exec(e.msg)
    const n = m ? _.clamp(parseInt(m[1]), 1, 40) : 24
    const codes = MemeIndex.recentCodes(n)

    if (!codes.length) {
      await e.reply('能看的表情一个都没有了，请主人检查黑名单配置')
      return true
    }

    const count = codes.length
    let loc
    try {
      loc = await renderGrid(
        codes.map(code => {
          const kws = MemeIndex.infos[code]?.keywords || [code]
          return { key: code, label: '#' + kws[0], sub: kws.slice(1).join(' / ') }
        }),
        {
          title: `🆕 最新表情 · ${count} 个`,
          footer: '越靠前越新　·　刚装上的排最前面',
          layout: 'long'
        }
      )
      await e.reply(segment.image(`file://${loc}`))
    } catch (err) {
      logger.error(`${logPrefix} 渲染新增列表失败: ${err.message}`)
      await e.reply(`列表渲染失败，请稍后重试`)
    } finally {
      if (loc) unlinkQuietly(loc)
    }
    return true
  }
}
