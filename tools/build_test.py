import os
import json
import shutil
import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

import build
import dependencies
import runtime_artifact


class BuildTests(unittest.TestCase):
    def test_cross_build_reports_unsupported_host_and_python_before_preparing(self):
        with patch.object(dependencies.platform, 'machine', return_value='aarch64'), \
             patch.object(dependencies, 'run') as run:
            with self.assertRaisesRegex(ValueError, 'x86-64 Linux host'):
                dependencies.prepare_arm64(2)
            run.assert_not_called()
        with patch.object(dependencies.platform, 'machine', return_value='x86_64'), \
             patch.object(dependencies, 'tarfile', SimpleNamespace()), \
             patch.object(dependencies, 'run') as run:
            with self.assertRaisesRegex(ValueError, 'tarfile extraction filters'):
                dependencies.prepare_arm64(2)
            run.assert_not_called()

    def test_prepares_dependencies_before_configuring_release_and_installs_result(self):
        for target, preset in (("local", "dev"), ("arm64", "linux-arm64")):
            with self.subTest(target=target), tempfile.TemporaryDirectory() as directory:
                output = pathlib.Path(directory) / "runtime"
                calls = []
                with patch.object(sys, "argv", ["build.py", "--target", target, "--jobs", "2", "--output", str(output)]), \
                     patch.object(build, "require"), \
                     patch.object(build.subprocess, "run", return_value=SimpleNamespace(returncode=0)), \
                     patch.object(build, "prepare_arm64", side_effect=lambda jobs: calls.append(("prepare", jobs, {}))), \
                     patch.object(build, "run", side_effect=lambda *args, **kwargs: calls.append(("run", args, kwargs))), \
                     patch.object(build, "checked_runtime"):
                    build.main()
                if target == "arm64":
                    self.assertEqual(calls[0][:2], ("prepare", 2))
                else:
                    self.assertEqual(calls[0][1][1], build.ROOT / "tools/skia65/build.py")
                configure = calls[1]
                self.assertEqual(configure[1][:3], ("cmake", "--preset", preset))
                self.assertIn("-DCMAKE_BUILD_TYPE=Release", configure[1])
                if target == "local":
                    self.assertIn("-DBUILD_TESTING=OFF", configure[1])
                    self.assertIn("-DPMJS_BUILD_SKIA65_COMPONENT=OFF", configure[1])
                    self.assertIn("-DPMJS_SKIA65_COMPONENT_DIR=" + str(calls[0][1][5]), configure[1])
                else:
                    self.assertIn("PMJS_SKIA65_COMPONENT_DIR", configure[2]["env"])
                self.assertTrue(output.is_dir())

    def test_rebuild_repairs_payload_permissions_and_changed_bundled_library(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            source, output = root / "source", root / "runtime"
            payload = {"bin/pmjs": "launcher", "lib/pmjs_native.node": "addon",
                       "share/pmjs/tools/pmjs.mjs": "entry", "share/pmjs/js/graphics.js": "graphics",
                       "lib/libfixture.so": "library-v1", "build-info.json": json.dumps({"schema": 1})}
            for name, text in payload.items():
                file = source / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(text)
            (source / "bin/pmjs").chmod(0o755)
            configured = []

            def run(*args, **kwargs):
                if args[:2] == ("cmake", "--preset"):
                    configured.append(args)
                if args[:2] == ("cmake", "--install"):
                    stage = pathlib.Path(args[args.index("--prefix") + 1])
                    shutil.copytree(source, stage, dirs_exist_ok=True)

            with patch.object(sys, "argv", ["build.py", "--output", str(output)]), \
                 patch.object(build, "require"), \
                 patch.object(build.subprocess, "run", return_value=SimpleNamespace(returncode=0)), \
                 patch.object(build, "run", side_effect=run):
                build.main()
                (output / "share/pmjs/js/graphics.js").unlink()
                (output / "lib/libfixture.so").write_text("corrupt")
                (output / "bin/pmjs").chmod(0o644)
                build.main()
                self.assertEqual((output / "share/pmjs/js/graphics.js").read_text(), "graphics")
                self.assertEqual((output / "lib/libfixture.so").read_text(), "library-v1")
                self.assertTrue(os.access(output / "bin/pmjs", os.X_OK))
                (source / "lib/libfixture.so").write_text("library-v2")
                build.main()
                self.assertEqual((output / "lib/libfixture.so").read_text(), "library-v2")
                self.assertEqual(len(configured), 3)

    def test_preparation_failure_preserves_existing_installation(self):
        with tempfile.TemporaryDirectory() as directory:
            output = pathlib.Path(directory) / "runtime"
            output.mkdir()
            marker = output / "build-info.json"
            marker.write_text("original")
            with patch.object(sys, "argv", ["build.py", "--target", "arm64", "--jobs", "3", "--output", str(output)]), \
                 patch.object(build, "require"), patch.object(build, "recognize_runtime"), \
                 patch.object(build, "prepare_arm64", side_effect=ValueError("missing tool")) as prepare, \
                 patch.object(build, "run") as run:
                with self.assertRaisesRegex(ValueError, "missing tool"):
                    build.main()
                prepare.assert_called_once_with(3)
                run.assert_not_called()
            self.assertEqual(marker.read_text(), "original")

    def test_shared_digest_cache_detects_same_size_mtime_restore_and_symlink_target_edit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            target = root / "target.bin"
            link = root / "link.bin"
            target.write_bytes(b"AAAA")
            link.symlink_to(target)
            cache = {}

            first = runtime_artifact.cached_digest(target, cache, key="target")
            first_link = runtime_artifact.cached_digest(link, cache, key="link")
            self.assertEqual(first, first_link)

            stat = target.stat()
            target.write_bytes(b"BBBB")
            os.utime(target, ns=(stat.st_atime_ns, stat.st_mtime_ns))

            self.assertNotEqual(runtime_artifact.cached_digest(target, cache, key="target"), first)
            self.assertNotEqual(runtime_artifact.cached_digest(link, cache, key="link"), first_link)
            with patch.object(runtime_artifact, 'digest', wraps=runtime_artifact.digest) as digest:
                self.assertEqual(runtime_artifact.cached_digest(target, None), runtime_artifact.digest(target))
                self.assertEqual(digest.call_count, 2)


if __name__ == "__main__":
    unittest.main()
