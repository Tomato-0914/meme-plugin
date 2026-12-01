#!/usr/bin/env python3
"""meme-plugin shared Python deployment (stdlib bootstrap, CPython 3.9+).

Only two pinned upstream wheels have dependency metadata adapted for new Python.
Package code, CLI and resource version stay unchanged. RECORD is rebuilt; normal
pip resolution and pip check remain mandatory. Never install with --no-deps or dependency overrides.
"""
from __future__ import annotations

import argparse
import base64
from contextlib import contextmanager
import csv
from email.parser import BytesParser
import hashlib
import importlib.metadata
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
import zipfile

OWNER = 'meme-plugin'
REVISION = 'memecompat.1'
UV_VERSION = '0.13.10'
MIN_PYTHON = (3, 9)
MAX_PYTHON = (3, 15)
BINARY_PACKAGES = 'Pillow,skia-python,numpy,opencv-python-headless,pydantic-core'
PROFILES = {14: ('11.3.0', False), 15: ('12.3.0', True)}


class DeployError(Exception):
    pass


class CommandError(DeployError):
    def __init__(self, detail):
        self.detail = detail
        super().__init__(detail)


def scrub(text):
    text = re.sub(r'(https?://)[^\s/@]+@', r'\1[redacted]@', str(text))
    return re.sub(r'(?i)([?&](?:access_token|token|password|key|api_key|apikey|secret)=)[^&\s]+', r'\1[redacted]', text)


def output(kind, message):
    print('::{}::{}'.format(kind, scrub(message)), flush=True)


def profile_for(version):
    if version[0] != 3 or not MIN_PYTHON <= tuple(version[:2]) <= MAX_PYTHON:
        return None
    if version[1] in PROFILES:
        return PROFILES[version[1]][0]
    return '10.4.0'


def patch_wheel(source, destination, pillow):
    """Repack only known pure-Python wheels, updating version, metadata and hashes."""
    source, destination = Path(source), Path(destination)
    with zipfile.ZipFile(source) as z:
        files = {n: z.read(n) for n in z.namelist() if not n.endswith('/')}
    metas = [n for n in files if n.endswith('.dist-info/METADATA')]
    if len(metas) != 1:
        raise DeployError('上游 wheel 元数据不完整，停止适配')
    old_meta = metas[0]
    meta = BytesParser().parsebytes(files[old_meta])
    name, version = meta['Name'], meta['Version']
    if (name.lower().replace('_', '-'), version) not in {
        ('meme-generator', '0.1.14'), ('pil-utils', '0.2.2')
    }:
        raise DeployError('上游包版本发生变化，停止适配，避免修改未知版本')
    requirements = meta.get_all('Requires-Dist', [])
    matches = [r for r in requirements if re.match(r'(?i)^pillow(?:\s|[<>=!(;]|$)', r)]
    if len(matches) != 1:
        raise DeployError('上游 Pillow 依赖发生变化，停止适配')
    text = files[old_meta].decode('utf-8')
    local_version = version + '+' + REVISION
    text, n1 = re.subn(r'(?m)^Version: [^\r\n]+', 'Version: ' + local_version, text)
    text, n2 = re.subn(r'(?im)^Requires-Dist: pillow[^\r\n]*',
                      'Requires-Dist: Pillow (==' + pillow + ')', text)
    if n1 != 1 or n2 != 1:
        raise DeployError('无法安全更新依赖元数据')
    old_info = old_meta.rsplit('/', 1)[0]
    new_info = old_info.replace('-' + version + '.dist-info', '-' + local_version + '.dist-info')
    if old_info == new_info or any(n.endswith(('/RECORD.jws', '/RECORD.p7s')) for n in files):
        raise DeployError('wheel 结构不支持安全适配')
    remapped = {}
    for name_in_zip, content in files.items():
        name_in_zip = new_info + name_in_zip[len(old_info):] if name_in_zip.startswith(old_info + '/') else name_in_zip
        if name_in_zip == new_info + '/METADATA':
            content = text.encode('utf-8')
        if name_in_zip != new_info + '/RECORD':
            remapped[name_in_zip] = content
    record_name = new_info + '/RECORD'
    buf = io.StringIO(newline='')
    writer = csv.writer(buf, lineterminator='\n')
    for name_in_zip, content in sorted(remapped.items()):
        digest = base64.urlsafe_b64encode(hashlib.sha256(content).digest()).rstrip(b'=').decode()
        writer.writerow([name_in_zip, 'sha256=' + digest, str(len(content))])
    writer.writerow([record_name, '', ''])
    remapped[record_name] = buf.getvalue().encode()
    filename = source.name.replace('-' + version + '-', '-' + local_version + '-')
    destination.mkdir(parents=True, exist_ok=True)
    target = destination / filename
    with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as z:
        for name_in_zip, content in sorted(remapped.items()):
            z.writestr(name_in_zip, content)
    return target


@contextmanager
def install_lock(root):
    with (root / 'install.lock').open('a+b') as f:
        f.seek(0)
        f.write(b'0')
        f.flush()
        f.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise DeployError('另一项 Python 部署正在运行，请稍后重试') from exc
        try:
            yield
        finally:
            if os.name == 'nt':
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(f.fileno(), fcntl.LOCK_UN)


def probe(root):
    """Import all built-ins and render a real image without reading user config."""
    import importlib.util
    if profile_for(sys.version_info) is None or sys.implementation.name != 'cpython':
        raise DeployError('当前解释器不在已验证的原生兼容范围')
    packages = {n: importlib.metadata.version(n) for n in
                ['meme-generator', 'pil-utils', 'Pillow', 'skia-python']}
    if not packages['meme-generator'].startswith('0.1.'):
        raise DeployError('需要带 HTTP 服务的 meme-generator 0.1.x')
    if sys.version_info.minor >= 14 and packages['Pillow'] != profile_for(sys.version_info):
        raise DeployError('当前 Pillow 与此 Python 版本不匹配')
    with tempfile.TemporaryDirectory(prefix='probe-', dir=root) as temp:
        temp = Path(temp)
        dist = importlib.metadata.distribution('meme-generator')
        dirs_file = dist.locate_file('meme_generator/dirs.py')
        spec = importlib.util.spec_from_file_location('meme_generator.dirs', dirs_file)
        dirs = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(dirs)
        # Windows uses SHGetFolderPath, not APPDATA; patch only this subprocess's
        # path functions before package import. User config/assets stay untouched.
        dirs.user_config_dir = lambda appname, roaming=True: temp / 'config' / appname
        dirs.user_data_dir = lambda appname, roaming=False: temp / 'data' / appname
        dirs.user_cache_dir = lambda appname: temp / 'cache' / appname
        dirs.BASE_CONFIG_DIR = temp / 'config' / 'meme_generator'
        dirs.BASE_DATA_DIR = temp / 'data' / 'meme_generator'
        dirs.BASE_CACHE_DIR = temp / 'cache' / 'meme_generator'
        sys.modules['meme_generator.dirs'] = dirs
        from loguru import logger
        failures = []
        logger.remove()
        logger.add(lambda m: failures.append(str(m)), level='ERROR')
        import meme_generator
        from meme_generator.app import register_routers
        from PIL import Image
        register_routers()
        count = len(meme_generator.get_meme_keys())
        if count < 295 or failures:
            raise DeployError('内置表情加载不完整：{} 项，{} 个错误'.format(count, len(failures)))
        buf = io.BytesIO()
        Image.new('RGB', (32, 32), '#336699').save(buf, 'PNG')
        result = meme_generator.get_meme('pixelate')(images=[buf.getvalue()], texts=[], args={})
        Image.open(result).verify()
    print('::ENV::' + json.dumps({'python': sys.version.split()[0], 'packages': packages,
                                  'templates': count}), flush=True)


class Runtime:
    def __init__(self, data_dir, pip_index='', git_proxy=''):
        self.data = Path(data_dir).absolute()
        self.root = self.data / 'python-runtime'
        self.venv = self.data / 'venv'
        self.pip_index, self.git_proxy = pip_index, git_proxy.rstrip('/')
        if self.data.is_symlink() or self.root.is_symlink() or self.venv.is_symlink():
            raise DeployError('数据或虚拟环境目录是符号链接，为避免误改已停止部署')
        self.data.mkdir(parents=True, exist_ok=True)
        marker = self.root / '.owner.json'
        if self.root.exists() and any(self.root.iterdir()):
            try:
                ours = json.loads(marker.read_text())['owner'] == OWNER
            except (OSError, ValueError, KeyError):
                ours = False
            if not ours:
                raise DeployError('python-runtime 目录不属于本插件，请先改名保留后重试')
        self.root.mkdir(exist_ok=True)
        marker.write_text(json.dumps({'owner': OWNER, 'revision': 1}), encoding='utf-8')
        self.log = self.root / 'deploy.log'
        self.backup = None
        self.created = False
        self.health_error = ''
        self.deadline = time.monotonic() + 780
        self.env = os.environ.copy()
        for key in ['PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV']:
            self.env.pop(key, None)
        self.env.update(PYTHONUTF8='1', PYTHONIOENCODING='utf-8', PYTHONNOUSERSITE='1',
                        PIP_DISABLE_PIP_VERSION_CHECK='1', UV_CACHE_DIR=str(self.root / 'cache'),
                        UV_PYTHON_INSTALL_DIR=str(self.root / 'python'),
                        UV_PYTHON_BIN_DIR=str(self.root / 'bin'))
        self.env.setdefault('PIP_CACHE_DIR', str(self.root / 'pip-cache'))

    def run(self, args, timeout=600, env=None):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise CommandError('Python deployment timed out; check the network and retry')
        timeout = min(timeout, remaining)
        with self.log.open('a', encoding='utf-8') as log:
            log.write('\n[{}] {}\n'.format(time.strftime('%Y-%m-%d %H:%M:%S'),
                                           scrub(json.dumps([str(a) for a in args], ensure_ascii=False))))
            try:
                r = subprocess.run([str(a) for a in args], stdout=subprocess.PIPE,
                                   stderr=subprocess.STDOUT, timeout=timeout, env=env or self.env,
                                   encoding='utf-8', errors='replace', cwd=str(self.data),
                                   creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            except (OSError, subprocess.TimeoutExpired) as exc:
                log.write(scrub(str(exc)) + '\n')
                raise CommandError(str(exc)) from exc
            log.write(scrub(r.stdout) + '\n')
        if r.returncode:
            raise CommandError(r.stdout)
        return r.stdout

    def py(self, directory=None):
        return (directory or self.venv) / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')

    def pip(self, python, *args):
        argv = [python, '-m', 'pip', *args]
        if self.pip_index and args[0] in ('install', 'download'):
            argv.extend(['--index-url', self.pip_index])
        return self.run(argv)

    def info(self, python):
        try:
            s = self.run([python, '-c', 'import sys,json;print(json.dumps([list(sys.version_info[:2]),sys.implementation.name]))'], timeout=20)
            return json.loads(s.strip().splitlines()[-1])
        except (CommandError, ValueError):
            return None

    def healthy(self):
        try:
            meme = self.venv / ('Scripts/meme.exe' if os.name == 'nt' else 'bin/meme')
            if not meme.is_file() or meme.stat().st_size == 0:
                return None
            if os.name != 'nt' and not os.access(meme, os.X_OK):
                return None
            self.pip(self.py(), 'check')
            text = self.run([self.py(), Path(__file__).absolute(), '--probe', self.root], timeout=120)
            return json.loads(next(line[7:] for line in text.splitlines() if line.startswith('::ENV::')))
        except (CommandError, ValueError, StopIteration, OSError) as exc:
            self.health_error = getattr(exc, 'detail', str(exc))
            return None

    def preserve(self):
        if not self.venv.exists():
            return
        if (not (self.venv / 'pyvenv.cfg').exists() and any(self.venv.iterdir())):
            raise DeployError('venv 目录不像 Python 虚拟环境，为保护原文件已停止部署')
        parent = self.root / 'backups'
        parent.mkdir(exist_ok=True)
        self.backup = parent / ('venv-' + time.strftime('%Y%m%d-%H%M%S-') + uuid.uuid4().hex[:8])
        self.venv.rename(self.backup)
        output('OK', '已备份旧虚拟环境，配置和表情仓库不会改动')

    def discard_created(self):
        if self.created and self.venv.exists():
            if self.venv.is_symlink() or self.venv.parent.resolve() != self.data.resolve():
                raise DeployError('虚拟环境路径发生变化，停止清理')
            shutil.rmtree(self.venv)
        self.created = False

    def install(self, python):
        info = self.info(python)
        if not info or info[1] != 'cpython' or profile_for(info[0]) is None:
            raise CommandError('Unsupported Python interpreter; use managed Python')
        minor = info[0][1]
        output('STEP', '准备 Python {}.{} 独立环境'.format(*info[0]))
        self.created = True
        self.run([python, '-m', 'venv', self.venv])
        self.pip(self.py(), 'install', '--upgrade', 'pip')
        packages = ['meme-generator==0.1.14', 'pil-utils==0.2.2']
        if minor in PROFILES:
            pillow, patch_pil = PROFILES[minor]
            output('STEP', '适配 Pillow {}（保留旧版 HTTP 和表情模板接口）'.format(pillow))
            with tempfile.TemporaryDirectory(prefix='wheels-', dir=self.root) as temp:
                temp = Path(temp)
                wanted = ['meme-generator==0.1.14'] + (['pil-utils==0.2.2'] if patch_pil else [])
                self.pip(self.py(), 'download', '--only-binary=:all:', '--no-deps', '--dest', temp, *wanted)
                adapted = [patch_wheel(p, temp / 'adapted', pillow) for p in temp.glob('*.whl')]
                if len(adapted) != len(wanted):
                    raise DeployError('未取得预期的上游 wheel，停止适配')
                packages = [*adapted, *([] if patch_pil else ['pil-utils==0.2.2'])]
                self.pip(self.py(), 'install', '--only-binary=' + BINARY_PACKAGES,
                         *packages, 'Pillow==' + pillow, 'skia-python==144.1')
        else:
            self.pip(self.py(), 'install', '--only-binary=' + BINARY_PACKAGES,
                     *packages, 'Pillow==10.4.0', 'skia-python==144.1')
        state = self.healthy()
        if not state:
            raise CommandError('Environment validation failed; ' + self.health_error)
        return state

    def compatible_failure(self, exc):
        # pip may end a network/SSL failure with a misleading 'No matching distribution'.
        if re.search(r'Retrying|SSLError|CERTIFICATE_VERIFY_FAILED|ConnectionError|Connection refused|'
                     r'Connection reset|Max retries|ReadTimeout|ConnectTimeout|Temporary failure|'
                     r'Network is unreachable|Permission denied|Access is denied|No space left|'
                     r'cannot open shared object|DLL load failed', exc.detail, re.I):
            return False
        return bool(re.search(r'No matching distribution|Could not find a version|requires a different Python|'
                              r'Unsupported Python|Environment validation failed', exc.detail, re.I))

    def managed_python(self):
        # Prefer an already installed stable interpreter; never change global PATH.
        for name in ['python3.12', 'python3.13', 'python3.11', 'python3.10', 'python3.9']:
            candidate = shutil.which(name)
            if candidate and self.info(candidate) == [[3, int(name.split('.')[-1])], 'cpython']:
                return candidate
        uv = shutil.which('uv')
        if uv:
            try:
                version = tuple(int(n) for n in self.run([uv, '--version'], timeout=20).split()[1].split('.'))
                if version < tuple(int(n) for n in UV_VERSION.split('.')):
                    uv = None
            except (CommandError, ValueError, IndexError):
                uv = None
        if not uv:
            bootstrap = self.root / 'bootstrap'
            self.run([sys.executable, '-m', 'venv', bootstrap])
            self.pip(self.py(bootstrap), 'install', 'uv==' + UV_VERSION)
            uv = bootstrap / ('Scripts/uv.exe' if os.name == 'nt' else 'bin/uv')
        env = self.env.copy()
        mirrors = [None]
        if self.git_proxy:
            mirrors.insert(0, self.git_proxy + '/https://github.com/astral-sh/python-build-standalone/releases/download')
        last = None
        install_args = [uv, 'python', 'install', '3.12', '--no-bin']
        if os.name == 'nt':
            install_args.append('--no-registry')
        for mirror in mirrors:
            if mirror:
                env['UV_PYTHON_INSTALL_MIRROR'] = mirror
            else:
                env.pop('UV_PYTHON_INSTALL_MIRROR', None)
            try:
                self.run(install_args, timeout=180, env=env)
                result = self.run([uv, 'python', 'find', '--managed-python', '3.12'], timeout=30, env=env)
                candidate = result.strip().splitlines()[-1]
                if self.info(candidate) == [[3, 12], 'cpython']:
                    return candidate
            except CommandError as exc:
                last = exc
        raise DeployError('独立 Python 3.12 下载失败，请检查 GitHub 代理；详细日志：' + str(self.log)) from last

    def write_pm2_config(self, name):
        # PM2 rewrites an absolute POSIX script containing spaces to bash -c,
        # even with an explicit Python interpreter. A cwd-relative entry fixes it.
        app = {'name': name, 'cwd': str(self.data),
               'script': 'venv/Scripts/meme.exe' if os.name == 'nt' else './venv/bin/meme',
               'interpreter': 'none' if os.name == 'nt' else str(self.py()),
               'args': ['run'], 'env': {'PYTHONUTF8': '1', 'PYTHONIOENCODING': 'utf-8'}}
        target = self.root / 'ecosystem.json'
        target.write_text(json.dumps({'apps': [app]}, ensure_ascii=False, indent=2), encoding='utf-8')
        return target

    def prepare(self):
        with install_lock(self.root):
            if self.py().exists():
                state = self.healthy()
                if state:
                    (self.root / 'environment.json').write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding='utf-8')
                    output('OK', '现有 Python {} 环境和依赖检查通过，复用'.format(state['python']))
                    return state
            output('STEP', '检查并修复 Python 依赖（完整日志保存在 python-runtime/deploy.log）')
            self.preserve()
            try:
                try:
                    state = self.install(sys.executable)
                except CommandError as exc:
                    if not self.compatible_failure(exc):
                        raise
                    output('STEP', '当前解释器或平台依赖不兼容，改用独立兼容版 Python；不修改系统 Python')
                    self.discard_created()
                    state = self.install(self.managed_python())
                (self.root / 'environment.json').write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding='utf-8')
                output('OK', 'Python {} 就绪，依赖一致、{} 个内置表情加载和静态出图检查通过'.format(state['python'], state['templates']))
                if self.backup:
                    # Keep backup until the user has verified actual service startup.
                    output('OK', '旧环境备份保留在 python-runtime/backups，可在确认服务正常后清理')
                return state
            except BaseException:
                self.discard_created()
                if self.backup:
                    self.backup.rename(self.venv)
                    output('OK', '部署未完成，已还原原虚拟环境；配置和仓库未改动')
                raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data-dir')
    parser.add_argument('--pip-index', default='')
    parser.add_argument('--git-proxy', default='')
    parser.add_argument('--probe', type=Path)
    parser.add_argument('--pm2-config', metavar='NAME', help='write a cwd-relative PM2 ecosystem file')
    parser.add_argument('--download', action='store_true', help='download optional assets with a 300s limit')
    args = parser.parse_args()
    runtime = None
    import signal
    def interrupted(signum, frame):
        raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM, interrupted)
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            stream.reconfigure(encoding='utf-8', errors='replace')
    try:
        if args.probe:
            probe(args.probe)
        elif args.data_dir:
            runtime = Runtime(args.data_dir, args.pip_index, args.git_proxy)
            if args.pm2_config:
                runtime.write_pm2_config(args.pm2_config)
                output('OK', 'PM2 托管配置已更新')
            elif args.download:
                assets_script = Path(__file__).with_name('python_assets.py')
                try:
                    with install_lock(runtime.root):
                        text = runtime.run([runtime.py(), assets_script, '--data-dir', runtime.data,
                                            '--git-proxy', args.git_proxy], timeout=300)
                    if re.search(r'::WARN::|No resource url available|download failed|Failed to download|参数.*匹配失败', text, re.I):
                        warnings = [line[8:] for line in text.splitlines() if line.startswith('::WARN::')]
                        print('  ⚠️ 素材下载有失败项，服务仍可启动；详情见 python-runtime/deploy.log', flush=True)
                        for warning in warnings:
                            print('  ⚠️ ' + warning, flush=True)
                    else:
                        output('OK', '素材下载完成')
                except CommandError:
                    print('  ⚠️ 素材下载未完成（超时或有失败项），可稍后重试；详见 python-runtime/deploy.log', flush=True)
            else:
                runtime.prepare()
        else:
            parser.error('--data-dir is required')
    except KeyboardInterrupt:
        output('FAIL', '部署已中断，未完成的虚拟环境更改已回滚')
        return 130
    except Exception as exc:
        if runtime:
            with runtime.log.open('a', encoding='utf-8') as log:
                import traceback
                log.write(scrub(traceback.format_exc()) + '\n')
        if isinstance(exc, CommandError):
            message = 'Python 环境准备失败，请检查网络、pip 镜像或系统依赖；详细日志：' + str(runtime.log)
        else:
            message = str(exc)
        if isinstance(exc, OSError):
            message = '文件或虚拟环境无法写入，请检查目录权限及占用情况；详细日志：' + str(runtime.log if runtime else args.data_dir)
        output('FAIL', message)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
