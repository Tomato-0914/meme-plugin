import Config from './model/config.js'
import { pluginName } from './constants/path.js'

/**
 * 锅巴面板可视化配置入口
 * 返回 { pluginInfo, configInfo } 给 Guoba-Plugin 读取
 */
export function supportGuoba () {
  return {
    pluginInfo: {
      name: pluginName,
      title: 'meme 插件',
      author: '@cchanlan',
      authorLink: 'https://github.com/cchanlan',
      link: 'https://github.com/cchanlan/meme-plugin',
      isV3: true,
      isV2: false,
      description: '接 meme-generator 做表情包，带 Web 在线预览站、分页列表、搜索出图、资源自动更新与可选一键部署',
      showInMenu: true,
      icon: 'mdi:emoticon-happy-outline',
      iconColor: '#4c8dff'
    },
    configInfo: {
      // 使用锅巴原生页签，共用表单模型，手机端沿用横滑页签和竖排表单。
      // 这里只在 Linux / JiuLi 上实测，Yunzai 生态沿用同一 schema 协议。
      schemas: [
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '服务接入'
        },
        {
          field: 'memeApiUrl',
          label: '服务地址',
          bottomHelpMessage: 'meme-generator 的地址。用现成的远程服务就填它，本机部署填 http://127.0.0.1:2233',
          component: 'Input',
          componentProps: { placeholder: 'http://127.0.0.1:2233' }
        },
        {
          field: 'apiTimeout',
          label: '请求超时(毫秒)',
          component: 'InputNumber',
          componentProps: { min: 5000, max: 120000 }
        },
        {
          field: 'serviceMode',
          label: '服务归属',
          bottomHelpMessage: '决定 #meme更新 要不要拉表情仓库。用别人的服务时拉仓库毫无意义——本机没有 meme-generator 去扫它，白占几个 G。auto 按服务地址自动判断（回环地址算本机），够用；服务在别的机器上、或者容器自带的仓库（别人手工跑的容器）选「外部服务」。用 #meme部署 docker 装的那套算本机服务，插件会自己设好',
          component: 'Select',
          componentProps: {
            options: [
              { label: '自动判断（推荐）', value: 'auto' },
              { label: '本机服务：更新时拉仓库+重启进程', value: 'local' },
              { label: '外部服务：更新时只刷索引', value: 'remote' }
            ]
          }
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '触发设置'
        },
        {
          field: 'forceSharp',
          label: '必须带 # 前缀',
          bottomHelpMessage: '关掉后「摸头」也能触发；关键词后要空一格再跟文字，「爬山去吗」这类聊天不会误触发。改完不用重启',
          component: 'Switch'
        },
        {
          field: 'replyWithQuote',
          label: '发表情时引用回复',
          component: 'Switch'
        },
        {
          field: 'maxFileSize',
          label: '图片大小上限(MB)',
          bottomHelpMessage: '超过这个大小的图直接拒收，不会下载下来再判',
          component: 'InputNumber',
          componentProps: { min: 1, max: 50 }
        },
        {
          field: 'imageTimeout',
          label: '图片下载超时(毫秒)',
          bottomHelpMessage: 'QQ 图床偶发不返回时的兜底，别设太长，整条消息会一直挂着',
          component: 'InputNumber',
          componentProps: { min: 3000, max: 120000, step: 1000 }
        },
        {
          field: 'masterProtect',
          label: '主人保护',
          bottomHelpMessage: '开启后，用打人类表情撅主人会被反撅',
          component: 'Switch'
        },
        {
          field: 'protectList',
          label: '参与保护的表情',
          bottomHelpMessage: '填英文 key（如 lash）。只有列进来的表情才会触发上面的反撅，默认已含 41 个打人类和成人向表情',
          component: 'GTags',
          componentProps: {
            placeholder: '输入表情 key 后回车',
            allowAdd: true,
            allowDel: true
          }
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '随机整活'
        },
        {
          field: 'enableFun',
          label: '启用随机整活',
          bottomHelpMessage: '#抽个cp（随机两个群友配一个双人表情）和 #整活 @某人（连出好几个表情拼一张图）。关掉后这两条指令静默不响应',
          component: 'Switch'
        },
        {
          field: 'funCooldown',
          label: '整活冷却(秒)',
          bottomHelpMessage: '同一个群里两条玩法各自的冷却。一次「整活」要连做好几张图，而 meme 服务是单进程 Python，被连点会把普通 #摸头 一起拖慢。0 为不限',
          component: 'InputNumber',
          componentProps: { min: 0, max: 600 }
        },
        {
          field: 'comboCount',
          label: '整活一次做几个',
          bottomHelpMessage: '上限 9 —— 走网格图时 QQ 气泡里图片最多显示约 420px 宽，8 格已经是「表情名还读得清」的边界',
          component: 'InputNumber',
          componentProps: { min: 1, max: 9 }
        },
        {
          field: 'comboForward',
          label: '整活用合并转发发原图',
          bottomHelpMessage: '表情里有不少是动图，拼成一张网格图只能取首帧、看着像坏了。开着就用合并转发每张原图一条，动图能动；关掉则拼成一张网格图，一眼看全但都是静态。转发发不出去时（适配器不支持、加起来超过 10MB）会自动退回网格图',
          component: 'Switch'
        },
        {
          field: 'funSafeOnly',
          label: '只随机安全表情',
          bottomHelpMessage: '这两条指令是插件替你挑表情，挑中什么就直接发出去。开着会跳过 protectList 里的表情和下面词表命中的表情，避免一次整活里混进成人向的那些。关掉表示「我就是要玩」——#整活 @主人 那条路仍受主人保护',
          component: 'Switch'
        },
        {
          field: 'funExcludeWords',
          label: '整活排除词',
          bottomHelpMessage: '按表情的关键词/分类匹配。protectList 是固定 key 列表，新装一个仓库就会漏；词表对新表情同样生效',
          component: 'GTags',
          componentProps: {
            placeholder: '输入要排除的词后回车',
            allowAdd: true,
            allowDel: true
          }
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '互动玩法'
        },
        {
          field: 'nestMaxSteps',
          label: '套娃最多叠几层',
          bottomHelpMessage: '#套娃 的层数上限。写死最多 5 —— 动图一层就放大不少，再多叠发不出去、生成也慢',
          component: 'InputNumber',
          componentProps: { min: 1, max: 5 }
        },
        {
          field: 'nestMaxSize',
          label: '套娃单层体积上限(MB)',
          bottomHelpMessage: '套娃过程中任何一层成品超过这个大小就停手，已叠好的照发。实测动图链第三层能到 6.7MB',
          component: 'InputNumber',
          componentProps: { min: 1, max: 20 }
        },
        {
          field: 'crowdCount',
          label: '全员表情人数',
          bottomHelpMessage: '#全群摸头 随机抽几个群友，结果一条消息里发原图（动图能动）。上限 9',
          component: 'InputNumber',
          componentProps: { min: 2, max: 9 }
        },
        {
          field: 'enableGuess',
          label: '启用猜表情',
          bottomHelpMessage: '#猜表情 出图让群友猜表情名。关掉后答题监听也一起停（它要拦每条群消息，不玩请关）',
          component: 'Switch'
        },
        {
          field: 'guessTimeout',
          label: '猜表情时限(秒)',
          bottomHelpMessage: '一局的时限，超时出提示公布答案',
          component: 'InputNumber',
          componentProps: { min: 10, max: 300 }
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '权限管理'
        },
        {
          field: 'disabledGroups',
          label: '关掉表情的群',
          bottomHelpMessage: '群管或主人在群里发 #meme关闭 会自动写进这里，#meme开启 移除，一般不用手改。存的是「关掉的群」，所以默认全开、新入的群不用先开一遍',
          component: 'GTags',
          componentProps: {
            placeholder: '输入群号后回车',
            allowAdd: true,
            allowDel: true
          }
        },
        {
          field: 'blackUsers',
          label: '拉黑的用户',
          bottomHelpMessage: '填 QQ 号。这些人发表情相关指令一律不响应，且是静默放行不回提示 —— 回「你被拉黑了」反而给了对方刷屏的抓手',
          component: 'GTags',
          componentProps: {
            placeholder: '输入 QQ 号后回车',
            allowAdd: true,
            allowDel: true
          }
        },
        {
          field: 'blackMemes',
          label: '拉黑的表情',
          bottomHelpMessage: '填英文 key（如 petpet）或中文关键词（如 摸头）都行。按关键词拉黑会连带屏蔽该表情的全部别名，不会从另一个名字绕进来。生成、搜索、分类、列表、随机、Web 预览站全都会查不到',
          component: 'GTags',
          componentProps: {
            placeholder: '输入 key 或关键词后回车',
            allowAdd: true,
            allowDel: true
          }
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '列表搜索'
        },
        {
          field: 'pageSize',
          label: '每页表情数',
          bottomHelpMessage: '列表出手机长图（固定 4 列），每 4 个一行，默认 48 个；太多图会很长、体积也大',
          component: 'InputNumber',
          componentProps: { min: 20, max: 300 }
        },
        {
          field: 'searchMaxPreview',
          label: '搜索最多出图数',
          bottomHelpMessage: '搜索命中超过这个数就只出前 N 个的预览图',
          component: 'InputNumber',
          componentProps: { min: 20, max: 300 }
        },
        {
          field: 'tagMinCount',
          label: '分类最少表情数',
          bottomHelpMessage: 'tag 很碎，只显示表情数达到该值的分类',
          component: 'InputNumber',
          componentProps: { min: 1, max: 20 }
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '出图设置'
        },
        {
          field: 'img_type',
          label: '输出图片类型',
          helpMessage: '插件所有出图（帮助图 / 列表图 / 搜索图 / 详情图 / 榜单图 / 猜表情图）统一用这个格式',
          bottomHelpMessage:
            '改完下次出图就生效，不用重启。' +
            'JPEG 体积小、全平台通用（推荐）；PNG 无损但体积最大；' +
            '⚠️ 选 WebP 之前先看你的适配器：微信（ComWeChat）的图片接口不认 webp，' +
            '会把图降级成「文件」发出去 —— 群友收到的是 xxx.webp 文件卡片而不是图。' +
            'QQ / OneBot 等平台用 webp 最省流量。',
          component: 'Select',
          componentProps: {
            options: [
              { label: 'JPEG（推荐，全平台通用）', value: 'jpeg' },
              { label: 'PNG（无损，体积最大）', value: 'png' },
              { label: 'WebP（体积小，微信下会变成文件）', value: 'webp' }
            ]
          }
        },
        {
          field: 'browserIdleSec',
          label: '浏览器空闲关闭(秒)',
          bottomHelpMessage: '出完图空闲这么久就关掉 Chromium，省下 200MB+ 内存；0 为每张出完立刻关，但每次出图要多等 1~2 秒启动',
          component: 'InputNumber',
          componentProps: { min: 0, max: 3600 }
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '网页预览'
        },
        {
          field: 'enableWeb',
          label: '启用 Web 预览站',
          bottomHelpMessage: '开启后可在浏览器里看每个表情的预览图并一键复制指令',
          component: 'Switch'
        },
        {
          field: 'webPort',
          label: '监听端口',
          component: 'InputNumber',
          componentProps: { min: 1024, max: 65535 }
        },
        {
          field: 'webUrl',
          label: '对外访问地址',
          bottomHelpMessage: '群里发的链接用它，如 http://your-domain.com。留空则用 localhost',
          component: 'Input',
          componentProps: { placeholder: '留空则用 http://localhost:端口' }
        },
        {
          field: 'enableWebMake',
          label: '站内在线生成',
          bottomHelpMessage: 'Web 站详情页里直接传图/填文字/选参数出表情。注意站点是公开的、不带 token，开着就意味着任何能访问该端口的人都能消耗你的 meme 服务算力，所以按 IP 限了频',
          component: 'Switch'
        },
        {
          field: 'webMakeLimit',
          label: '每 IP 每分钟生成次数',
          bottomHelpMessage: '同时进行的生成固定不超过 2 个（meme 服务是单进程 Python，堆并发只会一起变慢）',
          component: 'InputNumber',
          componentProps: { min: 1, max: 120 }
        },
        {
          field: 'enableWebSend',
          label: '站内直接发群/私聊',
          bottomHelpMessage:
            '生成完不用下载再发：从群里链接打开的页面会多出「发到本群 / 私发给我」两个按钮。' +
            '目标跟着链接走（带签名），别人直接打开网址发不了',
          component: 'Switch'
        },
        {
          field: 'webSendLimit',
          label: '每个群每分钟最多发几张',
          bottomHelpMessage: '链接在群里谁都能点，靠这个挡住连点刷屏',
          component: 'InputNumber',
          componentProps: { min: 1, max: 60 }
        },
        {
          field: 'enablePreviewCache',
          label: '预览图落盘缓存',
          bottomHelpMessage: '服务端预览接口没有缓存，建议开启。全量约 166MB',
          component: 'Switch'
        },
        {
          field: 'maxCacheMB',
          label: '缓存容量上限(MB)',
          bottomHelpMessage: '预览图和缩略图各自的上限，超了淘汰最久没读到的。每 6 小时自动维护一次，也可以发 #meme清缓存 立刻清空。0 为不限',
          component: 'InputNumber',
          componentProps: { min: 0, max: 5000, step: 50 }
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '资源更新'
        },
        {
          field: 'memePm2Name',
          label: 'meme 服务的 pm2 进程名',
          bottomHelpMessage: '更新表情后要重启它才会加载新表情。务必填名字——pm2 的数字 ID 会随进程增删而错位',
          component: 'Input',
          componentProps: { placeholder: 'meme' }
        },
        {
          field: 'reposDir',
          label: '表情仓库目录',
          bottomHelpMessage: '机器上已有仓库（如 /opt/meme）就填那个路径，否则插件会另克隆一份而服务读不到，更新不生效。留空则用 data/meme-plugin/repos',
          component: 'Input',
          componentProps: { placeholder: '留空则用 data/meme-plugin/repos' }
        },
        {
          field: 'repos',
          label: '订阅的表情仓库',
          bottomHelpMessage: '#meme更新 会逐个 git pull 这些仓库，并把 memeSubDir 同步进 meme-generator 的 config.toml。memeSubDir 是仓库里存表情的子目录，各仓库不一样：contrib/jj 是 memes，meme_emoji/crazy_emoji 是 emoji，tudou-meme 是 meme。填错会让 meme_dirs 指向不存在的路径，服务扫不到表情',
          component: 'GSubForm',
          componentProps: {
            multiple: true,
            schemas: [
              {
                field: 'name',
                label: '显示名',
                component: 'Input',
                required: true,
                componentProps: { placeholder: 'meme-generator-contrib' }
              },
              {
                field: 'dir',
                label: '目录名',
                component: 'Input',
                required: true,
                componentProps: { placeholder: 'meme-generator-contrib' }
              },
              {
                field: 'url',
                label: 'git 地址',
                component: 'Input',
                required: true,
                componentProps: { placeholder: 'https://github.com/MemeCrafters/meme-generator-contrib' }
              },
              {
                field: 'branch',
                label: '分支',
                component: 'Input',
                componentProps: { placeholder: 'main' }
              },
              {
                field: 'memeSubDir',
                label: '表情子目录',
                component: 'Input',
                componentProps: { placeholder: 'memes' }
              }
            ]
          }
        },
        {
          field: 'gitProxy',
          label: 'GitHub 代理前缀',
          bottomHelpMessage: '默认 https://ghfast.top/ ：国内直连 github.com 基本不通，走镜像才能拉到表情仓库。机器能直连（或配了系统级 git 代理）就清空这一项，直连更快；镜像挂了也清空，直连和另一个镜像会自动兜底',
          component: 'Input'
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '服务部署'
        },
        {
          field: 'pipIndexUrl',
          label: 'pip 镜像源',
          bottomHelpMessage: '仅一键部署时用到',
          component: 'Input'
        },
        {
          field: 'deployPm2Name',
          label: '一键部署的服务名',
          bottomHelpMessage: '默认 meme-plugin，与机器上已有的 meme 服务隔离，避免冲突。venv 方式下是 pm2 进程名，docker 方式下是容器名',
          component: 'Input',
          componentProps: { placeholder: 'meme-plugin' }
        },
        {
          field: 'deployPort',
          label: '一键部署的监听端口',
          bottomHelpMessage: '机器上已经有 meme 服务占着 2233 时改这里，否则新装的那套一起来就撞端口被反复重启。部署成功后服务地址会自动指向它',
          component: 'InputNumber',
          componentProps: { min: 1024, max: 65535 }
        },
        {
          field: 'deployMode',
          label: '一键部署的装法',
          bottomHelpMessage: 'venv=用系统 Python 装、pm2 托管；docker=拉镜像跑容器。部署成功后插件自己写，一般不用手改。它决定 #meme更新 是重启进程还是重建容器',
          component: 'Select',
          componentProps: {
            options: [
              { label: 'venv（Python 直装）', value: 'venv' },
              { label: 'docker（容器）', value: 'docker' }
            ]
          }
        },
        {
          field: 'dockerImage',
          label: 'docker 镜像地址',
          bottomHelpMessage: '默认走南大加速站，国内能直接拉。拉不动就换成官方 ghcr.io/memecrafters/meme-generator:0.1.14，然后重发一次 #meme部署 docker（下过的层不会重下）。tag 要 0.1.x',
          component: 'Input',
          componentProps: { placeholder: 'ghcr.nju.edu.cn/memecrafters/meme-generator:0.1.14' }
        }
      ],
      getConfigData () {
        return Config.getAll()
      },
      setConfigData (data, { Result }) {
        for (const [key, value] of Object.entries(data)) {
          if (value !== undefined) Config.set(key, value)
        }
        return Result.ok({}, '保存成功~')
      }
    }
  }
}
