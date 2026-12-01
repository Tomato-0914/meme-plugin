"""Offline regression tests; all network calls and manifests are controlled."""
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

HELPER = Path(__file__).resolve().parents[1] / 'resources/deploy/python_assets.py'
if not HELPER.exists():
    HELPER = Path(__file__).with_name('python_assets.py')
spec = importlib.util.spec_from_file_location('python_assets', HELPER)
assets = importlib.util.module_from_spec(spec)
spec.loader.exec_module(assets)


class AssetsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'memes'
        self.root.mkdir()
        self.state = Path(self.tmp.name) / 'state'
        self.state.mkdir()
        self.payload = {name: ('official-' + name).encode() for name in assets.CRITICAL}
        self.payload['other/images/base.png'] = b'another-official-image'
        self.manifest = json.dumps([{'path': n, 'hash': hashlib.md5(b).hexdigest()} for n, b in self.payload.items()]).encode()
        self.pin = patch.object(assets, 'MANIFEST_SHA256', hashlib.sha256(self.manifest).hexdigest())
        self.pin.start()
        self.addCleanup(self.pin.stop)
        self.calls = []

    def downloader(self, url, limit):
        self.calls.append(url)
        if url.endswith('resource_list.json'):
            return self.manifest
        name = url.split('/meme_generator/memes/')[-1]
        return self.payload[name]

    def runtime(self):
        r = assets.Assets(self.root, self.state, ['https://official.test/'])
        r.fetch = self.downloader
        return r

    def test_complete_repair_and_report(self):
        r = self.runtime()
        state = r.run()
        self.assertEqual(state['ready'], 6)
        self.assertEqual(state['downloaded'], 6)
        self.assertTrue(state['petpet_ready'])
        self.assertEqual(json.loads((self.state / 'resources.json').read_text())['missing'], [])
        self.assertFalse(list(self.root.rglob('.meme-asset-*')))

    def test_petpet_downloaded_before_others(self):
        self.runtime().run()
        calls = [u.split('/meme_generator/memes/')[-1] for u in self.calls if '/meme_generator/memes/' in u]
        self.assertEqual(set(calls[:5]), set(assets.CRITICAL))
        self.assertEqual(calls[5], 'other/images/base.png')

    def test_repeated_repair_does_not_redownload_existing_assets(self):
        self.runtime().run()
        self.calls.clear()
        state = self.runtime().run()
        self.assertEqual(state['downloaded'], 0)
        self.assertEqual(len(self.calls), 1)

    def test_corrupted_file_is_repaired(self):
        self.runtime().run()
        (self.root / assets.CRITICAL[0]).write_bytes(b'broken')
        self.assertEqual(self.runtime().run()['downloaded'], 1)

    def test_checksum_mismatch_never_published(self):
        r = self.runtime()
        def bad(url, limit):
            return self.manifest if url.endswith('resource_list.json') else b'html-error-page'
        r.fetch = bad
        report = r.run()
        self.assertEqual(report['ready'], 0)
        self.assertEqual(report['downloaded'], 0)
        self.assertFalse(report['petpet_ready'])
        self.assertFalse(list(self.root.rglob('*.png')))

    def test_partial_download_not_reported_complete(self):
        r = self.runtime()
        def fail_one(url, limit):
            if url.endswith('/petpet/images/2.png'):
                raise TimeoutError('network')
            return self.downloader(url, limit)
        r.fetch = fail_one
        report = r.run()
        self.assertFalse(report['petpet_ready'])
        self.assertEqual(report['missing'], ['petpet/images/2.png'])

    def test_manifest_hash_guard(self):
        with self.assertRaises(ValueError):
            assets.parse_manifest(b'[]')

    def test_unsafe_manifest_path_rejected(self):
        for name in ['../../outside.png', '/outside.png', 'C:/outside.png', 'a\\outside.png']:
            raw = json.dumps([{'path': name, 'hash': '0' * 32}]).encode()
            with patch.object(assets, 'MANIFEST_SHA256', hashlib.sha256(raw).hexdigest()):
                with self.assertRaises(ValueError):
                    assets.parse_manifest(raw)

    def test_duplicate_manifest_rejected(self):
        items = json.loads(self.manifest)
        raw = json.dumps(items + [items[0]]).encode()
        with patch.object(assets, 'MANIFEST_SHA256', hashlib.sha256(raw).hexdigest()):
            with self.assertRaises(ValueError):
                assets.parse_manifest(raw)

    def test_symlink_escape_refused(self):
        outside = Path(self.tmp.name) / 'outside'
        outside.mkdir()
        try:
            (self.root / 'petpet').symlink_to(outside, target_is_directory=True)
        except OSError:
            self.skipTest('symlink permission unavailable')
        with self.assertRaises(ValueError):
            assets.safe_target(self.root, assets.CRITICAL[0])
        self.assertFalse(list(outside.iterdir()))

    def test_cached_manifest_allows_offline_existing_assets(self):
        self.runtime().run()
        r = self.runtime()
        r.fetch = lambda *a: (_ for _ in ()).throw(TimeoutError('offline'))
        report = r.run()
        self.assertEqual(report['ready'], 6)
        self.assertEqual(report['downloaded'], 0)

    def test_network_failure_without_cache_is_explicit(self):
        r = self.runtime()
        r.fetch = lambda *a: (_ for _ in ()).throw(TimeoutError('offline'))
        with self.assertRaisesRegex(ValueError, '下载失败'):
            r.run()

    def test_proxy_and_configured_mirror_preserved(self):
        class C:
            resource_url = 'https://private.test/'
            resource_urls = ['https://raw.githubusercontent.com/MeetWq/meme-generator/']
        result = assets.candidates(C(), 'https://proxy.test/')
        self.assertEqual(result[0], C.resource_url)
        self.assertIn('https://proxy.test/https://raw.githubusercontent.com/MeetWq/meme-generator/', result)

    def test_user_config_and_community_repository_untouched(self):
        config = Path(self.tmp.name) / 'config.toml'
        repo = Path(self.tmp.name) / 'repos'
        repo.mkdir()
        config.write_bytes(b'user-settings')
        (repo / 'custom.py').write_bytes(b'user-template')
        self.runtime().run()
        self.assertEqual(config.read_bytes(), b'user-settings')
        self.assertEqual((repo / 'custom.py').read_bytes(), b'user-template')


if __name__ == '__main__':
    unittest.main()
