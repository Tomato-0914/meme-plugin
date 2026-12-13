#!/usr/bin/env bash
# meme-generator 一键部署脚本（可选）
#
# 由 meme-plugin 的 #meme部署 指令调用，也可以手动执行。
# 全程幂等：venv 校验后复用、仓库在就 pull、pm2 有同名就 restart，可重复运行。
#
# 用法: deploy.sh <数据目录> <pm2进程名> [pip镜像] [git代理前缀] [监听端口]

set -o pipefail

DATA_DIR="${1:?缺少数据目录参数}"
PM2_NAME="${2:-meme-plugin}"
PIP_INDEX="${3:-}"
GIT_PROXY="${4:-}"
# 端口做成参数：机器上已经有一个 meme 服务占着 2233 时，
# 新装的这套必须换端口，否则起来就撞端口、pm2 反复重启
PORT="${5:-2233}"

VENV_DIR="$DATA_DIR/venv"
REPOS_DIR="$DATA_DIR/repos"
# config.toml 的位置必须和 meme-generator（nonebot plugin-localstore）算出来的一致，
# 写到别处就是白写：服务照旧读它自己那份，meme_dirs 永远登记不上、只剩内置表情。
# 早先这里写死 $HOME/.config，两种机器上会写错地方 ——
# 设过 XDG_CONFIG_HOME 的 Linux，以及 macOS（它用 ~/Library/Application Support）。
# 插件 Node 侧 utils/memeDirs.js 的 tomlPath() 就是按这套规则找的，两边得对得上。
if [ "$(uname -s)" = "Darwin" ]; then
  CONFIG_DIR="$HOME/Library/Application Support/meme_generator"
else
  CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/meme_generator"
fi
CONFIG_FILE="$CONFIG_DIR/config.toml"

# 订阅的表情仓库：目录名|git地址|分支|表情子目录
# 子目录各仓库不一样（emoji / memes / meme），加新仓库前先确认一下，
# 填错的话 meme_dirs 会指向不存在的路径，服务扫不到表情。
REPOS=(
  "meme_emoji|https://github.com/anyliew/meme_emoji|main|emoji"
  "crazy_emoji|https://github.com/anyliew/crazy_emoji|main|emoji"
  "meme-generator-contrib|https://github.com/MemeCrafters/meme-generator-contrib|main|memes"
  "meme-generator-jj|https://github.com/jinjiao007/meme-generator-jj|master|memes"
  "tudou-meme|https://github.com/LRZ9712/tudou-meme|main|meme"
)

step () { echo "::STEP::$1"; }
ok ()   { echo "::OK::$1"; }
fail () { echo "::FAIL::$1"; exit 1; }

# 直连 GitHub 失败时依次试的公共前缀镜像（与 Node 侧 utils/repos.js 那份保持一致）。
# 真实报障：ArchWSL 里的 TRSS，五个仓库全部 `Connection was reset` / `port 443 after
# 21077 ms`，一个都没拉到，用户只剩 295 个内置表情。锅巴里有 gitProxy 配置项，
# 但默认空着，用户不知道该填什么。下面两个 2026-10-26 用 git ls-remote 实测可用；
# gh-proxy.com 无响应、ghproxy.cc 证书报错已剔除。
GH_MIRRORS=("https://ghfast.top/" "https://ghproxy.net/")
# 本次部署里已经试通的那个，后面的仓库直接跟着用，不用再一条条撞
GH_MIRROR=""

# ── 1. 环境自检 ────────────────────────────────────────
step "检查运行环境"

# 找一个可执行文件：PATH 之外再按常见位置翻一遍。
# 起 Yunzai 的那个环境不一定加载过 nvm/profile —— pm2 明明装了却 command -v 找不到，
# 就是因为它在 ~/.nvm/versions/node/vXX/bin 里而这个目录没进 PATH。
find_bin () {
  local name="$1"; shift
  if command -v "$name" >/dev/null 2>&1; then command -v "$name"; return 0; fi
  local p
  for p in "$@"; do
    [ -n "$p" ] && [ -x "$p" ] && { echo "$p"; return 0; }
  done
  return 1
}

# node 自己所在的目录：npm i -g 装的东西都落在这里
NODE_BIN_DIR=""
command -v node >/dev/null 2>&1 && NODE_BIN_DIR="$(dirname "$(command -v node)")"

# 装包要 root。容器里一般本来就是 root；普通用户只要有免密 sudo 也行 ——
# 要密码的那种就别指望无人值守了，让用户自己跑一条命令比卡在这儿强
as_root () {
  if [ "$(id -u)" = 0 ]; then "$@"
  elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then sudo -n "$@"
  else return 127
  fi
}

# 按系统自带的包管理器装。
# 现在的常见场景是 TRSS 的容器 / WSL 里跑云崽，这些环境基本没预装 git，
# 用户发一条 #meme部署 却卡在「请先安装 git」，他并不知道该用什么命令。
install_pkg () {
  local pkgs="$*" log=/tmp/meme-deploy-pkg.log
  if command -v apt-get >/dev/null 2>&1; then
    as_root apt-get update -qq >"$log" 2>&1
    as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $pkgs >>"$log" 2>&1
  elif command -v dnf >/dev/null 2>&1; then
    as_root dnf install -y -q $pkgs >"$log" 2>&1
  elif command -v yum >/dev/null 2>&1; then
    as_root yum install -y -q $pkgs >"$log" 2>&1
  elif command -v pacman >/dev/null 2>&1; then
    as_root pacman -Sy --noconfirm --needed $pkgs >"$log" 2>&1
  elif command -v apk >/dev/null 2>&1; then
    as_root apk add --no-cache $pkgs >"$log" 2>&1
  else
    echo "  没有识别到 apt / dnf / yum / pacman / apk" >&2
    return 127
  fi
}

# 装失败时把最后一行原因带出来：用户至少能看到是网络还是权限
install_pkg_hint () {
  local lines
  lines=$(tail -3 /tmp/meme-deploy-pkg.log 2>/dev/null | tr '\n' ' ')
  echo "${lines:-(没有输出)}"
}

if ! command -v git >/dev/null 2>&1; then
  step "安装 git（拉表情仓库要用）"
  if install_pkg git && command -v git >/dev/null 2>&1; then
    ok "git 安装完成"
  else
    fail "自动装 git 失败：$(install_pkg_hint)｜请手动装好后重发 #meme部署"
  fi
fi

PM2="$(find_bin pm2 \
  "$NODE_BIN_DIR/pm2" \
  /usr/local/bin/pm2 \
  /usr/bin/pm2 \
  "$HOME/.local/bin/pm2")"

# pm2 缺失就装：容器 / WSL 里跑云崽的机器基本都没有它。
# npm i -g 装完落在 npm 的全局 bin 下，那个目录经常不在 PATH 里，所以装完
# 按 npm prefix -g 再找一次，并把该目录补进本次的 PATH（pm2 自己起来时也要用它）
if [ -z "$PM2" ]; then
  step "安装 pm2（进程守护用）"
  NPM="$(find_bin npm "$NODE_BIN_DIR/npm" /usr/local/bin/npm /usr/bin/npm)"
  [ -n "$NPM" ] || fail "缺少 pm2，自动安装还需要 npm：请先装 Node.js，再重发 #meme部署"
  if ! "$NPM" i -g pm2 >/tmp/meme-deploy-pm2.log 2>&1; then
    # 国内网络拉官方源常超时，换镜像再试一次
    "$NPM" i -g pm2 --registry=https://registry.npmmirror.com >>/tmp/meme-deploy-pm2.log 2>&1
  fi
  PREFIX="$("$NPM" prefix -g 2>/dev/null)"
  [ -n "$PREFIX" ] && [ -d "$PREFIX/bin" ] && PATH="$PREFIX/bin:$PATH"
  export PATH
  PM2="$(find_bin pm2 \
    "$PREFIX/bin/pm2" \
    "$NODE_BIN_DIR/pm2" \
    /usr/local/bin/pm2 \
    /usr/bin/pm2 \
    "$HOME/.local/bin/pm2")"
  [ -n "$PM2" ] || fail "自动装 pm2 失败：$(tail -2 /tmp/meme-deploy-pm2.log 2>/dev/null | tr '\n' ' ')"
  ok "pm2 安装完成"
fi

PY=""
for c in python3 python python3.15 python3.14 python3.13 python3.12 python3.11 python3.10 python3.9; do
  if command -v "$c" >/dev/null 2>&1; then
    ver=$("$c" -c 'import sys;print(f"{sys.version_info[0]}.{sys.version_info[1]}")' 2>/dev/null)
    major=${ver%%.*}; minor=${ver##*.}
    if [ "$major" = "3" ] && [ "$minor" -ge 9 ] 2>/dev/null; then PY="$c"; break; fi
  fi
done

# python 一个都没有（容器镜像里很常见）就装上。Debian / Ubuntu 还要带
# python3-venv，否则下面 python3 -m venv 会报 ensurepip is not available
if [ -z "$PY" ]; then
  step "安装 Python 3（画图服务要用）"
  if install_pkg "python3 python3-venv" || install_pkg python3; then
    for c in python3 python python3.15 python3.14 python3.13 python3.12 python3.11 python3.10 python3.9; do
      if command -v "$c" >/dev/null 2>&1; then
        ver=$("$c" -c 'import sys;print(f"{sys.version_info[0]}.{sys.version_info[1]}")' 2>/dev/null)
        major=${ver%%.*}; minor=${ver##*.}
        if [ "$major" = "3" ] && [ "$minor" -ge 9 ] 2>/dev/null; then PY="$c"; break; fi
      fi
    done
  fi
  if [ -z "$PY" ]; then
    fail "自动装 Python 失败：$(install_pkg_hint)｜需要 3.9 以上，装好后重发 #meme部署"
  fi
  ok "Python 安装完成（$($PY --version 2>&1)）"
fi

# ── 1.5 系统依赖：有就跳过，没有就装 ───────────────────
# 下面三样 pip 装不了，缺了要么建不出虚拟环境、要么服务起不来、要么出图中文是方框。

# 当前系统用的包管理器，用来挑包名（各发行版叫法不一样）
pkg_manager () {
  for m in apt-get dnf yum pacman apk; do
    command -v "$m" >/dev/null 2>&1 && { echo "$m"; return; }
  done
}
PKG_MGR="$(pkg_manager)"

# a) venv / ensurepip：Debian / Ubuntu 的 Python 默认不带，
#    python3 -m venv 会报 ensurepip is not available。
#    光 import ensurepip 测不出来（模块在、里面的 pip 安装包不在），只能真建一个试试
can_venv () {
  local tmp rc
  tmp="$(mktemp -d 2>/dev/null || echo "/tmp/meme-venv-check-$$")"
  "$PY" -m venv "$tmp/v" >/dev/null 2>&1
  rc=$?
  rm -rf "$tmp"
  return $rc
}
if ! can_venv; then
  PYVER=$("$PY" -c 'import sys;print(f"{sys.version_info[0]}.{sys.version_info[1]}")' 2>/dev/null)
  step "安装 Python 虚拟环境组件（python3-venv）"
  install_pkg python3-venv || install_pkg "python${PYVER}-venv"
  if can_venv; then
    ok "python3-venv 安装完成"
  else
    fail "自动装 python3-venv 失败：$(install_pkg_hint)｜请手动安装（Debian/Ubuntu：apt install python3-venv）后重发 #meme部署"
  fi
fi

# b) libEGL / libGL：画图用的 skia-python 要动态加载这两个系统库，
#    缺了服务一启动就报 libEGL.so.1: cannot open shared object file
has_lib () {
  local ldc
  ldc="$(command -v ldconfig || echo /sbin/ldconfig)"
  "$ldc" -p 2>/dev/null | grep -q "$1" && return 0
  ls /usr/lib/"$1" /usr/lib64/"$1" /usr/lib/*-linux-gnu/"$1" /lib/*-linux-gnu/"$1" >/dev/null 2>&1
}
if [ "$(uname -s)" = "Linux" ] && { ! has_lib libEGL.so.1 || ! has_lib libGL.so.1; }; then
  case "$PKG_MGR" in
    apt-get) GL_PKGS="libegl1 libgl1" ;;
    dnf|yum) GL_PKGS="mesa-libEGL mesa-libGL" ;;
    pacman)  GL_PKGS="libglvnd" ;;
    apk)     GL_PKGS="mesa-egl mesa-gl" ;;
    *)       GL_PKGS="" ;;
  esac
  step "安装图形库 libEGL / libGL（画图组件要用）"
  if [ -n "$GL_PKGS" ] && install_pkg $GL_PKGS && has_lib libEGL.so.1 && has_lib libGL.so.1; then
    ok "libEGL / libGL 安装完成"
  else
    fail "自动装 libEGL / libGL 失败：$(install_pkg_hint)｜请手动安装（Debian/Ubuntu：apt install libegl1 libgl1）后重发 #meme部署"
  fi
fi

# c) 中文字体：没有的话表情里的中文和插件出的图都是方框。
#    缺字体不影响服务启动，所以装不上只提示、不中断部署
has_cjk_font () {
  if command -v fc-list >/dev/null 2>&1; then
    [ -n "$(fc-list :lang=zh 2>/dev/null | head -1)" ]
    return
  fi
  find /usr/share/fonts /usr/local/share/fonts "$HOME/.local/share/fonts" "$HOME/.fonts" \
    \( -iname '*cjk*' -o -iname '*wqy*' -o -iname '*sourcehan*' -o -iname '*sarasa*' \) \
    2>/dev/null | grep -q .
}
if [ "$(uname -s)" = "Linux" ] && ! has_cjk_font; then
  case "$PKG_MGR" in
    apt-get) FONT_PKGS="fonts-noto-cjk" ;;
    dnf|yum) FONT_PKGS="google-noto-sans-cjk-fonts" ;;
    pacman)  FONT_PKGS="noto-fonts-cjk" ;;
    apk)     FONT_PKGS="font-noto-cjk" ;;
    *)       FONT_PKGS="" ;;
  esac
  step "安装中文字体"
  if [ -n "$FONT_PKGS" ] && install_pkg $FONT_PKGS && has_cjk_font; then
    ok "中文字体安装完成"
  else
    echo "  ⚠️ 没装上中文字体，出图里的中文可能显示成方框：$(install_pkg_hint)｜可手动安装（Debian/Ubuntu：apt install fonts-noto-cjk）"
  fi
fi

# 彩色 emoji 字体：列表、帮助等出图的标题图标（🌸📂🔍）缺它会显示成方框
has_emoji_font () {
  if command -v fc-list >/dev/null 2>&1; then
    [ -n "$(fc-list ':charset=1f338:color=true' 2>/dev/null | head -1)" ]
    return
  fi
  find /usr/share/fonts /usr/local/share/fonts "$HOME/.local/share/fonts" "$HOME/.fonts" \
    -iname '*emoji*' 2>/dev/null | grep -q .
}
if [ "$(uname -s)" = "Linux" ] && ! has_emoji_font; then
  case "$PKG_MGR" in
    apt-get) EMOJI_PKGS="fonts-noto-color-emoji" ;;
    dnf|yum) EMOJI_PKGS="google-noto-emoji-color-fonts" ;;
    pacman)  EMOJI_PKGS="noto-fonts-emoji" ;;
    apk)     EMOJI_PKGS="font-noto-emoji" ;;
    *)       EMOJI_PKGS="" ;;
  esac
  step "安装 emoji 字体"
  if [ -n "$EMOJI_PKGS" ] && install_pkg $EMOJI_PKGS && has_emoji_font; then
    ok "emoji 字体安装完成（重启 Yunzai 后出图生效）"
  else
    echo "  ⚠️ 没装上 emoji 字体，出图里的图标可能显示成方框：$(install_pkg_hint)｜可手动安装（Debian/Ubuntu：apt install fonts-noto-color-emoji）"
  fi
fi

ok "环境就绪（$($PY --version 2>&1)，git，pm2，系统依赖）"

# ── 2–3. 共用跨版本 Python 部署逻辑 ────────────────────
# 元数据适配、依赖检查、坏环境备份/回滚与专属 Python 兜底均由同一实现负责。
RUNTIME_SCRIPT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/python_runtime.py"
[ -f "$RUNTIME_SCRIPT" ] || fail "Python 部署组件缺失，请完整更新插件后重试"
RUNTIME_ARGS=(--data-dir "$DATA_DIR")
[ -n "$PIP_INDEX" ] && RUNTIME_ARGS+=(--pip-index "$PIP_INDEX")
[ -n "$GIT_PROXY" ] && RUNTIME_ARGS+=(--git-proxy "$GIT_PROXY")
"$PY" -u "$RUNTIME_SCRIPT" "${RUNTIME_ARGS[@]}" || exit 1

# ── 4. 克隆订阅仓库 ───────────────────────────────────
step "拉取表情资源仓库"
mkdir -p "$REPOS_DIR"
MEME_DIRS=""

# 往本轮候选列表 urls 里加一条，已经有的跳过。
# 必须按整串比，不能拿子串判：镜像地址本身就包含直连地址
# （https://ghfast.top/https://github.com/...），子串匹配会让直连那条永远加不进去
add_url () {
  local u="$1" e
  for e in "${urls[@]}"; do [ "$e" = "$u" ] && return 0; done
  urls+=("$u")
}

for item in "${REPOS[@]}"; do
  IFS='|' read -r dir url branch subdir <<< "$item"
  target="$REPOS_DIR/$dir"
  full_url="$url"
  [ -n "$GIT_PROXY" ] && full_url="${GIT_PROXY%/}/$url"

  if [ -d "$target/.git" ]; then
    (cd "$target" && git pull --quiet 2>&1 | tail -2) || echo "  ⚠️ $dir pull 失败，用现有内容"
    echo "  ✓ $dir 已更新"
  else
    # 失败重试前先把残留清掉：clone 断在中途会在目标目录留下半个仓库，
    # 下一次再 clone 就是「already exists and is not an empty directory」，永远好不了
    rm -rf "$target"
    urls=("$full_url")
    # 本次部署里已经探到的镜像优先；然后配置里的前缀（就是 $full_url）、直连、
    # 其余镜像 —— 三条路都留着，前缀镜像自己也会挂，关掉兜底等于锁死在一条死路上
    [ -n "$GH_MIRROR" ] && add_url "$GH_MIRROR$url"
    add_url "$url"
    for m in "${GH_MIRRORS[@]}"; do add_url "$m$url"; done

    cloned=0
    for u in "${urls[@]}"; do
      if err=$(git clone --depth 1 -b "$branch" "$u" "$target" 2>&1); then
        cloned=1
        if [ "$u" != "$url" ]; then
          GH_MIRROR="${u%"$url"}"
          echo "  ✓ $dir 克隆完成（走镜像 $GH_MIRROR）"
        else
          echo "  ✓ $dir 克隆完成"
        fi
        break
      fi
      rm -rf "$target"
    done

    if [ "$cloned" = "0" ]; then
      # 把真实报错带出来：之前是 >/dev/null 2>&1 全吞掉，
      # 用户只看到「克隆失败」，分不清是网络不通、分支名写错还是代理前缀挂了
      echo "  ⚠️ $dir 克隆失败：$(printf '%s' "$err" | grep -v '^Cloning' | tail -1 | cut -c1-140)"
      continue
    fi
  fi
  [ -d "$target/$subdir" ] && MEME_DIRS="$MEME_DIRS\"$target/$subdir\","
done
ok "资源仓库就绪"

# ── 5. 生成 config.toml ───────────────────────────────
step "写入 meme-generator 配置"
mkdir -p "$CONFIG_DIR"
# 已有配置先备份，绝不静默覆盖用户原有的设置
if [ -f "$CONFIG_FILE" ]; then
  backup="$CONFIG_FILE.bak.$(date +%Y%m%d-%H%M%S)"
  cp "$CONFIG_FILE" "$backup"
  echo "  已备份原配置到 $(basename "$backup")"
fi
MEME_DIRS="${MEME_DIRS%,}"
cat > "$CONFIG_FILE" <<EOF
# 由 meme-plugin 的 #meme部署 生成
[meme]
load_builtin_memes = true
meme_dirs = [$MEME_DIRS]
meme_disabled_list = []

[resource]
resource_urls = [
  "https://raw.githubusercontent.com/MeetWq/meme-generator/",
  "https://fastly.jsdelivr.net/gh/MeetWq/meme-generator@",
  "https://raw.gitmirror.com/MeetWq/meme-generator/",
]

[gif]
gif_max_size = 10.0
gif_max_frames = 100

[log]
log_level = "INFO"

[server]
host = ""
port = $PORT
EOF
ok "配置已写入 $CONFIG_FILE"

# ── 6. 下载内置表情资源 ───────────────────────────────
step "下载内置表情素材"
# 必须加超时：这步要从 GitHub 拉几百个文件，国内无代理时会长时间干等
# （实测 6 分钟一个文件都没落盘）。素材缺失只影响用到它的那部分表情，
# 服务本身照样起得来，所以宁可超时跳过，也不要让整个部署卡死在这里。
"$PY" -u "$RUNTIME_SCRIPT" --data-dir "$DATA_DIR" --git-proxy "$GIT_PROXY" --download || exit 1

# ── 7. pm2 起服务 ─────────────────────────────────────
step "启动 meme 服务"
# ecosystem 使用相对入口，避免 PM2 将带空格的绝对路径误判成 bash 命令；
# startOrRestart 同时修正旧托管参数，不复用错误的解释器/入口。
"$PY" -u "$RUNTIME_SCRIPT" --data-dir "$DATA_DIR" --pm2-config "$PM2_NAME" || exit 1
"$PM2" startOrRestart "$DATA_DIR/python-runtime/ecosystem.json" --only "$PM2_NAME" --update-env >/dev/null 2>&1 \
  || fail "pm2 启动失败，请检查托管日志"
ok "服务已启动或重启（$PM2_NAME）"
"$PM2" save >/dev/null 2>&1 && ok "pm2 进程清单已保存；下次云崽启动时插件会恢复此服务"

echo "::DONE::部署完成"
