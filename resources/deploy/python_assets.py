#!/usr/bin/env python3
"""Repair official 0.1.14 image assets inside the explicitly supplied venv.

The upstream wheel omits images. Download the pinned manifest with GET (not a
font HEAD probe), prioritise petpet, check every MD5, and publish atomically.
No user configuration, system interpreter or community repository is changed.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import hashlib
import importlib.metadata
import json
import os
from pathlib import Path, PurePosixPath
import re
import sys
import tempfile
import time
import urllib.request

MANIFEST_SHA256 = '04c19a9879c3965cd5f8eaad7f571a44f04508575e4b483675601e65a4c55c8b'
DEFAULT_URLS = [
    'https://raw.githubusercontent.com/MeetWq/meme-generator/',
    'https://fastly.jsdelivr.net/gh/MeetWq/meme-generator@',
]
CRITICAL = ['petpet/images/{}.png'.format(i) for i in range(5)]


def parse_manifest(raw):
    if hashlib.sha256(raw).hexdigest() != MANIFEST_SHA256:
        raise ValueError('素材清单与已验证的 0.1.14 版本不一致')
    items = json.loads(raw)
    if not isinstance(items, list) or not items:
        raise ValueError('素材清单为空或格式错误')
    seen = set()
    for item in items:
        name, digest = item.get('path', ''), item.get('hash', '')
        parts = PurePosixPath(name).parts
        if (not parts or PurePosixPath(name).is_absolute() or '..' in parts or
                any(c in name for c in ['\\', ':', '\x00']) or name in seen or
                not re.fullmatch(r'[0-9a-f]{32}', digest)):
            raise ValueError('素材清单含不安全路径或错误校验值')
        seen.add(name)
    if not set(CRITICAL).issubset(seen):
        raise ValueError('素材清单缺少摸头所需图片')
    return items


def safe_target(root, name):
    target = root.joinpath(*PurePosixPath(name).parts)
    if root.is_symlink() or root.resolve() not in target.resolve().parents:
        raise ValueError('素材路径超出虚拟环境')
    current = target
    while current != root:
        if current.is_symlink():
            raise ValueError('素材路径是符号链接，停止写入')
        current = current.parent
    return target


def valid_file(target, digest):
    try:
        return target.is_file() and hashlib.md5(target.read_bytes()).hexdigest() == digest
    except OSError:
        return False


def publish(target, content):
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = None
    try:
        with tempfile.NamedTemporaryFile(dir=target.parent, prefix='.meme-asset-', delete=False) as f:
            temp = Path(f.name)
            f.write(content)
        os.replace(temp, target)
    finally:
        if temp and temp.exists():
            temp.unlink()


def candidates(config, proxy=''):
    bases = []
    configured = [config.resource_url] if config.resource_url else []
    configured.extend(config.resource_urls)
    for base in [*configured, *DEFAULT_URLS]:
        if not isinstance(base, str) or not base.startswith(('http://', 'https://')):
            continue
        if not base.endswith(('/', '@')):
            base += '/'
        if proxy and base.startswith('https://raw.githubusercontent.com/'):
            candidate = proxy.rstrip('/') + '/' + base
            if candidate not in bases:
                bases.append(candidate)
        if base not in bases:
            bases.append(base)
    return bases


class Assets:
    def __init__(self, root, state_dir, bases, seconds=280):
        self.root, self.state_dir, self.bases = Path(root), Path(state_dir), bases
        self.deadline = time.monotonic() + seconds
        self.items = []
        self.source = ''
        self.downloaded = 0

    def fetch(self, url, limit):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('素材下载时间已到')
        request = urllib.request.Request(url, headers={'User-Agent': 'meme-plugin/asset-repair'})
        with urllib.request.urlopen(request, timeout=min(8, remaining)) as response:
            if response.status != 200:
                raise ValueError('素材响应不是 HTTP 200')
            data = response.read(limit + 1)
        if len(data) > limit:
            raise ValueError('素材文件超过安全大小限制')
        return data

    def manifest(self):
        cache = self.state_dir / 'resource-list-0.1.14.json'
        for base in self.bases:
            try:
                raw = self.fetch(base + 'v0.1.14/resources/resource_list.json', 1024 * 1024)
                self.items = parse_manifest(raw)
                self.source = base
                publish(cache, raw)
                return
            except (OSError, ValueError, TimeoutError):
                continue
        if cache.is_file():
            self.items = parse_manifest(cache.read_bytes())
            return
        raise ValueError('内置素材清单下载失败，请检查网络或配置 GitHub 代理后重试')

    def repair_one(self, item):
        target = safe_target(self.root, item['path'])
        if valid_file(target, item['hash']):
            return False
        for base in dict.fromkeys([self.source, *self.bases]):
            if not base:
                continue
            try:
                raw = self.fetch(base + 'v0.1.14/meme_generator/memes/' + item['path'], 32 * 1024 * 1024)
                if hashlib.md5(raw).hexdigest() != item['hash']:
                    continue
                # Revalidate after the network request, before touching disk.
                target = safe_target(self.root, item['path'])
                publish(target, raw)
                return True
            except (OSError, ValueError, TimeoutError):
                continue
        return False

    def run(self):
        self.manifest()
        critical = [item for item in self.items if item['path'] in CRITICAL]
        others = [item for item in self.items if item['path'] not in CRITICAL]
        # Finish all five hand overlays before spending time on 2,864 other files.
        for group in [critical, others]:
            pending = [item for item in group if not valid_file(safe_target(self.root, item['path']), item['hash'])]
            # Create parents before concurrent path checks; Windows realpath on
            # a simultaneously-created ancestor can otherwise resolve inconsistently.
            for item in pending:
                safe_target(self.root, item['path']).parent.mkdir(parents=True, exist_ok=True)
            with ThreadPoolExecutor(max_workers=10) as pool:
                futures = [pool.submit(self.repair_one, item) for item in pending]
                for future in as_completed(futures):
                    self.downloaded += bool(future.result())
        missing = [item['path'] for item in self.items if not valid_file(safe_target(self.root, item['path']), item['hash'])]
        report = {'version': '0.1.14', 'checked_at': int(time.time()), 'total': len(self.items),
                  'ready': len(self.items) - len(missing), 'downloaded': self.downloaded,
                  'missing': missing, 'petpet_ready': not any(name in missing for name in CRITICAL)}
        publish(self.state_dir / 'resources.json', json.dumps(report, ensure_ascii=False, indent=2).encode('utf-8'))
        return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data-dir', type=Path, required=True)
    parser.add_argument('--git-proxy', default='')
    parser.add_argument('--seconds', type=float, default=280)
    args = parser.parse_args()
    try:
        data = args.data_dir.absolute()
        dist = importlib.metadata.distribution('meme-generator')
        if dist.version.partition('+')[0] != '0.1.14':
            raise ValueError('只支持已验证的 meme-generator 0.1.14 素材')
        root = Path(dist.locate_file('meme_generator/memes'))
        if (data / 'venv').resolve() not in root.resolve().parents:
            raise ValueError('当前解释器不属于指定虚拟环境，停止修复')
        state_dir = data / 'python-runtime'
        if state_dir.is_symlink() or root.is_symlink():
            raise ValueError('素材或运行时目录是符号链接，停止修复')
        if args.git_proxy and not args.git_proxy.startswith(('http://', 'https://')):
            raise ValueError('GitHub 代理前缀必须是 HTTP 或 HTTPS 地址')
        from loguru import logger
        logger.remove()
        from meme_generator.config import meme_config
        report = Assets(root, state_dir, candidates(meme_config.resource, args.git_proxy), args.seconds).run()
        if report['missing']:
            print('::WARN::内置素材 {ready}/{total} 个就绪；仍缺 {missing} 个，发 #meme更新 可继续补齐'.format(
                ready=report['ready'], total=report['total'], missing=len(report['missing'])), flush=True)
            print('::WARN::摸头素材' + ('已就绪' if report['petpet_ready'] else '仍缺失，请检查 GitHub 代理后重试'), flush=True)
        else:
            print('::OK::内置素材 {}/{} 个完整，文件校验通过'.format(report['ready'], report['total']), flush=True)
        print('::ASSETS::' + json.dumps(report, ensure_ascii=False), flush=True)
        return 0
    except Exception as exc:
        # Internal exceptions remain in the caller's deployment log, not group messages.
        import traceback
        traceback.print_exc()
        print('::WARN::内置素材检查或下载未完成，请检查网络或 GitHub 代理后发 #meme更新 重试', flush=True)
        return 1


if __name__ == '__main__':
    sys.exit(main())
