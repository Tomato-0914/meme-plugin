# meme-plugin 表情包插件

> **QQ 交流群：972915804**

给云崽添加表情包制作、搜索和互动玩法。群里发送 `#摸头 @某人`，就能用头像做表情；也可以引用图片或输入文字生成。

插件负责指令、管理和网页预览，图片由 [meme-generator](https://github.com/MemeCrafters/meme-generator) 生成。可用表情和分类取决于接入的服务及安装的素材。

## 能做什么

- **头像和文字做表情**：支持 @用户、引用图片、多段文字和表情参数，发送 `#摸头详情` 查看具体用法。
- **找表情更方便**：按名字搜索、按分类浏览、查看新表情，列表带真实图片预览。
- **群里互动**：随机 CP、连续整活、表情套娃、全群摸头、每日表情和猜表情，也有群内与跨群排行榜。
- **网页上做图**：浏览、搜索和生成表情；通过机器人在群里发出的链接进入，还可把成品发到本群或私发给自己。
- **部署和管理**：可接已有画图服务，也可一键部署；支持群开关、黑名单和锅巴配置。

完整指令、配置和故障处理见 [使用说明](docs/usage.md)，手动部署与实现细节见 [技术文档](docs/技术细节.md)。

## 安装

在云崽根目录执行，三个源任选一个：

**GitCode**

```bash
git clone --depth=1 https://gitcode.com/ccxhan/meme-plugin.git ./plugins/meme-plugin
```

**Gitee**

```bash
git clone --depth=1 https://gitee.com/longhengmu/meme-plugin.git ./plugins/meme-plugin
```

**GitHub**

```bash
git clone --depth=1 https://github.com/cchanlan/meme-plugin.git ./plugins/meme-plugin
```

插件本体使用云崽已有依赖。下载后按原有托管方式重启云崽，再配置画图服务。

## 接入画图服务

**首次使用必须完成这一步。** 配置可在 `config/config.yaml` 或锅巴面板的「meme 插件」中修改。

| 你的情况 | 操作 |
| --- | --- |
| 使用别人提供的服务 | 把服务地址填入 `memeApiUrl`；无需在本机部署或管理素材仓库 |
| 在本机新建服务 | 机器人主人发送 `#meme部署`，按提示选择 venv 或 Docker；容器 / WSL 环境可使用 `#meme部署 venv` |
| 接入本机已经装好的服务 | 设置 `memeApiUrl`，同时把 `reposDir` 填为该服务实际使用的表情仓库目录 |

一键部署会下载运行环境和素材，需要网络、磁盘空间及相应安装权限，准备方法见 [画图服务说明](docs/usage.md#画图服务)。已有本机服务如果漏填 `reposDir`，更新时可能下载到另一个目录，导致服务仍读取旧素材。

配置完成后发送 `#meme部署状态` 检查，再发 `#摸头` 试用。

## 常用指令

| 指令 | 用途 |
| --- | --- |
| `#meme帮助` | 查看帮助 |
| `#摸头` / `#摸头 @某人` | 用自己或指定用户的头像做表情 |
| `#一巴掌 笨蛋` / `#高低情商 会说话/不会说话` | 生成文字表情，多段文字用 / 分隔 |
| `#meme搜索 猫` / `#meme列表` | 搜索或浏览表情 |
| `#meme分类 学习` / `#meme新增` | 按分类查找或查看新表情 |
| `#抽个cp` / `#整活 @某人` | 随机配对或连续做表情 |
| `#套娃 摸头 踩 恐龙` / `#全群摸头` | 表情套娃或随机抽取群友制作 |
| `#今日表情` / `#猜表情` | 每日表情或猜图互动 |
| `#meme排行` / `#meme总排行` | 查看本群或跨群排行 |
| `#meme开启` / `#meme关闭` | 开关本群功能 |

全部别名、参数和管理指令见 [完整指令](docs/usage.md#指令)。

## 更新

- **更新插件本体**：机器人主人发送 `#meme插件更新`。
- **更新表情素材**：发送 `#meme更新`，适用于本插件管理的本机画图服务；外部服务由服务提供方更新。
- **刷新表情列表**：发送 `#meme刷新`。素材更新或刷新完成后，新表情立即可用，无需先查看列表。

也可在云崽根目录手动更新插件，再按原有托管方式重启云崽：

```bash
git -C ./plugins/meme-plugin pull --ff-only
```

## 配置与常见问题

- 锅巴面板可配置服务地址、触发方式、群权限、网页和资源更新，详见 [配置说明](docs/usage.md#配置)。
- 服务连不上、素材缺失、容器重启后恢复和中文字体问题，见 [使用说明](docs/usage.md)；部署状态会尝试实际生成一张测试图，不向 QQ 发送。
- 网页入口需正确设置对外地址 `webUrl` 并放行对应端口，不使用时可关闭 `enableWeb`，详见 [网页版说明](docs/usage.md#网页版)。
- 卸载画图服务使用 `#meme卸载`，先核对确认清单；默认保留表情仓库。

## 致谢与协议

画图服务和素材来自 [meme-generator](https://github.com/MemeCrafters/meme-generator)、[meme-generator-contrib](https://github.com/MemeCrafters/meme-generator-contrib) 及社区仓库；宿主为 [Yunzai-Bot](https://github.com/yoimiya-kokomi/Yunzai-Bot) / [TRSS-Yunzai](https://github.com/TimeRainStarSky/Yunzai)。

[MIT](LICENSE) © 2026 cchanlan。仅供学习交流，请合理使用表情素材。
