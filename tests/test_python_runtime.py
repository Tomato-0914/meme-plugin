"""Offline tests: python -m unittest discover -s tests -p 'test_*.py'."""
import base64
import csv
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

ROOT = Path(__file__).resolve().parents[1]
HELPER = ROOT / 'resources/deploy/python_runtime.py'
if not HELPER.exists():  # Also run directly from an implementation staging folder.
    HELPER = Path(__file__).resolve().parent / 'python_runtime.py'
spec = importlib.util.spec_from_file_location('python_runtime', HELPER)
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='meme-test-')
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def wheel(self, name='meme_generator', version='0.1.14', signed=False):
        p = self.root / (name+'-'+version+'-py3-none-any.whl')
        info = name+'-'+version+'.dist-info'
        with zipfile.ZipFile(p, 'w') as z:
            z.writestr(name+'/version.py', '__version__ = '+repr(version)+'\n')
            z.writestr(info+'/METADATA', 'Metadata-Version: 2.1\nName: '+name.replace('_','-')+'\nVersion: '+version+'\nRequires-Dist: Pillow (>=10.0.0,<11.0.0)\nRequires-Dist: httpx (>=0.20)\n\nOriginal description\n')
            z.writestr(info+'/RECORD', '')
            z.writestr(info+'/LICENSE', 'original license')
            z.writestr(info+'/WHEEL', 'Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n')
            z.writestr(info+'/entry_points.txt', '[console_scripts]\nmeme=meme_generator.cli:main\n')
            if signed:z.writestr(info+'/RECORD.jws','signature')
        return p

    def check_wheel(self, name, version, pillow):
        p=runtime.patch_wheel(self.wheel(name,version),self.root/'adapted',pillow)
        self.assertIn('+'+runtime.REVISION,p.name)
        with zipfile.ZipFile(p) as z:
            self.assertEqual(z.read(name+'/version.py').decode(),'__version__ = '+repr(version)+'\n')
            meta=next(n for n in z.namelist() if n.endswith('/METADATA'))
            text=z.read(meta).decode()
            self.assertIn('Requires-Dist: Pillow (=='+pillow+')',text)
            self.assertIn('Requires-Dist: httpx (>=0.20)',text)
            self.assertIn('Version: '+version+'+'+runtime.REVISION,text)
            record=meta.rsplit('/',1)[0]+'/RECORD'
            rows=list(csv.reader(io.StringIO(z.read(record).decode())))
            self.assertEqual({r[0] for r in rows},set(z.namelist()))
            for n,digest,size in rows:
                if n==record:
                    self.assertEqual((digest,size),('',''));continue
                body=z.read(n)
                actual='sha256='+base64.urlsafe_b64encode(hashlib.sha256(body).digest()).rstrip(b'=').decode()
                self.assertEqual(digest,actual)
                self.assertEqual(int(size),len(body))

    def test_meme_wheel_python314(self):self.check_wheel('meme_generator','0.1.14','11.3.0')
    def test_meme_wheel_python315(self):self.check_wheel('meme_generator','0.1.14','12.3.0')
    def test_pil_wheel_python315(self):self.check_wheel('pil_utils','0.2.2','12.3.0')
    def test_unknown_version_not_patched(self):
        with self.assertRaises(runtime.DeployError):runtime.patch_wheel(self.wheel(version='0.1.13'),self.root/'out','11.3.0')
    def test_signed_wheel_not_patched(self):
        with self.assertRaises(runtime.DeployError):runtime.patch_wheel(self.wheel(signed=True),self.root/'out','11.3.0')
    def test_profiles_all_supported_versions(self):
        for minor in range(9,14):self.assertEqual(runtime.profile_for((3,minor)),'10.4.0')
        self.assertEqual(runtime.profile_for((3,14)),'11.3.0')
        self.assertEqual(runtime.profile_for((3,15)),'12.3.0')
    def test_unsupported_versions_use_fallback(self):
        for v in [(3,8),(3,16),(4,0),(2,7)]:self.assertIsNone(runtime.profile_for(v))
    def test_credentials_scrubbed(self):
        s=runtime.scrub('https://bob:secret@host/simple?token=private&foo=bar')
        self.assertNotIn('secret',s);self.assertNotIn('private',s);self.assertIn('foo=bar',s)
        self.assertNotIn('lone-token',runtime.scrub('https://lone-token@host/simple?api_key=private'))
    def test_owner_marker(self):
        r=runtime.Runtime(self.root)
        self.assertEqual(json.loads((r.root/'.owner.json').read_text())['owner'],'meme-plugin')
        runtime.Runtime(self.root)
    def test_foreign_runtime_refused(self):
        p=self.root/'python-runtime';p.mkdir();(p/'keep.txt').write_text('keep')
        with self.assertRaises(runtime.DeployError):runtime.Runtime(self.root)
        self.assertEqual((p/'keep.txt').read_text(),'keep')
    def test_foreign_venv_refused(self):
        r=runtime.Runtime(self.root);r.venv.mkdir();(r.venv/'important.txt').write_text('keep')
        with self.assertRaises(runtime.DeployError):r.preserve()
        self.assertEqual((r.venv/'important.txt').read_text(),'keep')
    def test_healthy_environment_reused(self):
        r=runtime.Runtime(self.root);r.py().parent.mkdir(parents=True);r.py().write_text('placeholder')
        state={'python':'3.15.2','templates':295}
        with patch.object(r,'healthy',return_value=state),patch.object(r,'install') as install:
            self.assertEqual(r.prepare(),state);install.assert_not_called()
    def original(self,r):
        r.venv.mkdir();(r.venv/'pyvenv.cfg').write_text('original');(r.venv/'keep').write_text('unchanged')
    def failed_install(self,r,message):
        def fail(_):
            r.created=True;r.venv.mkdir();(r.venv/'partial').write_text('partial')
            raise runtime.CommandError(message)
        return fail
    def test_failure_restores_original_environment(self):
        r=runtime.Runtime(self.root);self.original(r)
        with patch.object(r,'install',side_effect=self.failed_install(r,'SSL network error')),patch.object(r,'managed_python') as fallback:
            with self.assertRaises(runtime.CommandError):r.prepare()
            fallback.assert_not_called()
        self.assertEqual((r.venv/'keep').read_text(),'unchanged');self.assertFalse((r.venv/'partial').exists())
    def test_compatibility_failure_uses_fallback(self):
        r=runtime.Runtime(self.root);self.original(r);calls=[]
        def install(py):
            calls.append(py);r.created=True;r.venv.mkdir()
            if len(calls)==1:raise runtime.CommandError('No matching distribution found')
            return {'python':'3.12.16','templates':295}
        with patch.object(r,'install',side_effect=install),patch.object(r,'managed_python',return_value='private-python'):
            self.assertEqual(r.prepare()['python'],'3.12.16')
        self.assertEqual(calls[-1],'private-python');self.assertTrue((r.backup/'keep').exists())
    def test_fallback_failure_restores_original(self):
        r=runtime.Runtime(self.root);self.original(r)
        with patch.object(r,'install',side_effect=self.failed_install(r,'No matching distribution')),patch.object(r,'managed_python',side_effect=runtime.DeployError('download failed')):
            with self.assertRaises(runtime.DeployError):r.prepare()
        self.assertTrue((r.venv/'keep').exists());self.assertFalse((r.venv/'partial').exists())
    def test_lock_contention(self):
        r=runtime.Runtime(self.root)
        with runtime.install_lock(r.root):
            with self.assertRaises(runtime.DeployError):
                with runtime.install_lock(r.root):pass
    def test_directory_with_spaces_and_unicode(self):
        r=runtime.Runtime(self.root/'含 空格 $meta&')
        self.assertEqual(r.info(runtime.sys.executable)[1],'cpython')
    def test_probe_does_not_touch_existing_user_config(self):
        # The runtime probe must override precomputed BASE_* paths as well as funcs.
        source=HELPER.read_text(encoding='utf-8-sig')
        for name in ['BASE_CONFIG_DIR','BASE_DATA_DIR','BASE_CACHE_DIR']:
            self.assertIn('dirs.'+name+' = temp /',source)
    def test_foreign_runtime_symlink_refused(self):
        outside=self.root/'outside';outside.mkdir()
        try:(self.root/'python-runtime').symlink_to(outside,target_is_directory=True)
        except OSError:self.skipTest('symlink permission unavailable')
        with self.assertRaises(runtime.DeployError):runtime.Runtime(self.root)
    def test_keyboard_interrupt_restores_original(self):
        r=runtime.Runtime(self.root);self.original(r)
        def interrupt(_):
            r.created=True;r.venv.mkdir();raise KeyboardInterrupt()
        with patch.object(r,'install',side_effect=interrupt):
            with self.assertRaises(KeyboardInterrupt):r.prepare()
        self.assertTrue((r.venv/'keep').exists())
    def test_optional_asset_warning_is_not_reported_as_success(self):
        with patch('signal.signal'),patch.object(runtime.sys,'argv',['runtime','--data-dir',str(self.root),'--download']),patch.object(runtime.Runtime,'run',return_value='No resource url available.'),patch('builtins.print') as printer:
            self.assertEqual(runtime.main(),0)
        text=' '.join(str(c) for c in printer.call_args_list)
        self.assertIn('有失败项',text);self.assertNotIn('::OK::素材下载完成',text)
    def test_optional_asset_timeout_is_nonfatal(self):
        with patch('signal.signal'),patch.object(runtime.sys,'argv',['runtime','--data-dir',str(self.root),'--download']),patch.object(runtime.Runtime,'run',side_effect=runtime.CommandError('timeout')),patch('builtins.print') as printer:
            self.assertEqual(runtime.main(),0)
        self.assertIn('素材下载未完成',' '.join(str(c) for c in printer.call_args_list))
    def test_pm2_config_has_safe_relative_entrypoint(self):
        r=runtime.Runtime(self.root/'space 中文')
        target=r.write_pm2_config('meme-test')
        app=json.loads(target.read_text(encoding='utf-8'))['apps'][0]
        self.assertNotIn(' ',app['script'])
        self.assertFalse(Path(app['script']).is_absolute())
        self.assertEqual(app['cwd'],str(r.data))
        self.assertEqual(app['args'],['run'])
        self.assertEqual(app['name'],'meme-test')

    def test_missing_or_empty_entrypoint_is_not_healthy(self):
        r=runtime.Runtime(self.root)
        with patch.object(r,'pip') as pip:
            self.assertIsNone(r.healthy());pip.assert_not_called()
            meme=r.venv/('Scripts/meme.exe' if runtime.os.name=='nt' else 'bin/meme')
            meme.parent.mkdir(parents=True);meme.write_bytes(b'')
            self.assertIsNone(r.healthy());pip.assert_not_called()
    def test_classify_compatibility_not_network(self):
        r=runtime.Runtime(self.root)
        for msg in ['No matching distribution','Could not find a version','Unsupported Python interpreter','Environment validation failed']:
            self.assertTrue(r.compatible_failure(runtime.CommandError(msg)))
        for msg in ['SSL certificate error','Permission denied','Connection timed out','Retrying connection refused; No matching distribution','Environment validation failed; DLL load failed']:
            self.assertFalse(r.compatible_failure(runtime.CommandError(msg)))


if __name__=='__main__':unittest.main()
