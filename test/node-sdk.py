"""Prepare a minimal verified Node SDK from a local pinned distribution archive."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('node_sdk', ROOT / 'tools/linux-arm64/prepare-node.py')
node = importlib.util.module_from_spec(spec)
spec.loader.exec_module(node)


class NodeSdk(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='pmjs node sdk ')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / 'node-fixture'
        for name in ('bin/node', 'include/node/node_api.h', 'include/node/nested/header.h',
                     'LICENSE', 'bin/npm', 'lib/node_modules/npm/index.js', 'share/doc/readme'):
            file = self.source / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(name)
        (self.source / 'bin/node').chmod(0o755)
        self.cache = self.root / 'cache'
        self.cache.mkdir()
        self.archive = self.cache / 'node-fixture.tar.xz'
        with tarfile.open(self.archive, 'w:xz') as archive:
            archive.add(self.source, arcname=self.source.name)
        self.spec = {'artifact': self.archive.name, 'sha256': node.digest(self.archive), 'url': 'https://invalid.example/node'}
        self.output = self.root / 'sdk'

    def prepare(self, spec=None):
        node.prepare(self.output, self.cache, self.spec if spec is None else spec,
                     sdk=self.root / 'toolchain', jobs=1)

    def test_required_files_reuse_and_corruption_repair(self):
        self.prepare()
        record = json.loads((self.output / 'pmjs-node.json').read_text())
        self.assertEqual(set(record['files']), {'bin/node', 'include/node/node_api.h', 'include/node/nested/header.h', 'LICENSE'})
        self.assertEqual(record['source']['sha256'], node.digest(self.archive))
        original = (self.output / 'bin/node').stat().st_mtime_ns
        self.prepare()
        self.assertEqual((self.output / 'bin/node').stat().st_mtime_ns, original)
        (self.output / 'include/node/node_api.h').write_text('corrupt')
        with self.assertRaisesRegex(ValueError, 'identity mismatch'):
            node.verify(self.output, self.spec)
        self.prepare()
        node.verify(self.output, self.spec)
        self.assertEqual((self.output / 'include/node/node_api.h').read_text(), 'include/node/node_api.h')

        self.prepare()
        header = self.output / 'include/node/node_api.h'
        stat = header.stat()
        header.write_text('X' * len(header.read_text()))
        os.utime(header, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        with self.assertRaisesRegex(ValueError, 'identity mismatch'):
            node.verify(self.output, self.spec)
        self.prepare()
        self.assertEqual(header.read_text(), 'include/node/node_api.h')

    def test_arm64_patch_change_rebuilds_cached_node(self):
        spec = {**self.spec, 'build': 'arm64-pointer-compression'}
        rust_patch = self.root / 'node-rust-arm64.patch'
        rust_patch.write_text('initial')

        def build(source, output, sdk, jobs):
            output.mkdir()
            for name in ('bin', 'include', 'LICENSE'):
                (source / name).rename(output / name)

        with patch.object(node, 'ROOT', self.root), patch.object(node, 'build_arm64', side_effect=build) as compile_node:
            self.prepare(spec)
            self.prepare(spec)
            self.assertEqual(compile_node.call_count, 1)
            rust_patch.write_text('updated')
            with self.assertRaisesRegex(ValueError, 'identity mismatch'):
                node.verify(self.output, spec)
            self.prepare(spec)
            self.assertEqual(compile_node.call_count, 2)
            node.verify(self.output, spec)

    def test_bad_download_does_not_replace_a_working_sdk(self):
        self.prepare()
        before = (self.output / 'pmjs-node.json').read_bytes()
        changed = {**self.spec, 'sha256': '0' * 64}
        with patch.object(node.urllib.request, 'urlopen', return_value=self.archive.open('rb')):
            with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
                self.prepare(changed)
        self.assertEqual((self.output / 'pmjs-node.json').read_bytes(), before)
        node.verify(self.output, self.spec)

    def test_cli_verifies_the_explicit_distribution_specification(self):
        self.prepare()
        manifest = self.root / 'local-node.json'
        manifest.write_text(json.dumps(self.spec))
        subprocess.run([sys.executable, str(ROOT / 'tools/linux-arm64/prepare-node.py'),
                        '--spec', str(manifest), '--output', str(self.output), '--verify'],
                       check=True, capture_output=True, text=True)


if __name__ == '__main__':
    unittest.main()
