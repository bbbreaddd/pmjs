#!/usr/bin/env python3
"""Prepare and verify the pinned target Node binary, headers and complete notice."""
import argparse
import fcntl
import hashlib
import json
import os
import shlex
import shutil
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ARM64_PATCHES = ('node-rust-arm64.patch', 'node-v8-marking.patch')
if (ROOT.parent / 'runtime_artifact.py').is_file():
    import sys
    if str(ROOT.parent) not in sys.path:
        sys.path.insert(0, str(ROOT.parent))
    from runtime_artifact import cached_digest, read_digest_cache, write_digest_cache
else:
    cached_digest = None
    read_digest_cache = None
    write_digest_cache = None


def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def inventory(root, *, expected=None, stat_cache=None):
    result = {}
    for file in sorted(root.rglob('*')):
        if not file.is_file() or file.name == 'pmjs-node.json':
            continue
        rel = str(file.relative_to(root))
        if stat_cache is not None and expected is not None and cached_digest is not None:
            result[rel] = cached_digest(file, stat_cache, key=rel, expected=expected.get(rel))
        else:
            result[rel] = digest(file)
    return result


def source_identity(spec):
    if spec.get('build') == 'arm64-pointer-compression':
        return {**spec, 'patches': {name: digest(ROOT / name) for name in ARM64_PATCHES}}
    return spec


def verify(root, spec, *, stat_cache=None):
    record = json.loads((root / 'pmjs-node.json').read_text())
    expected = record.get('files') if isinstance(record.get('files'), dict) else None
    if (record.get('layout') != 'runtime-sdk' or record['source'] != source_identity(spec) or
            expected != inventory(root, expected=expected, stat_cache=stat_cache)):
        raise ValueError('Node SDK identity mismatch; run prepare-node.py to restore it')
    for name in ['bin/node', 'include/node/node_api.h', 'LICENSE']:
        if not (root / name).is_file():
            raise ValueError('Node SDK missing ' + name)


def check_arm64_config(path):
    config = json.loads(path.read_text().split('\n', 1)[1])['variables']
    if config.get('openssl_version', 0) < 0x3000000f:
        raise ValueError('Node configure failed to detect bundled OpenSSL 3 with the ARM64 headers')
    if config.get('v8_enable_pointer_compression') != 1:
        raise ValueError('Node configure did not enable V8 pointer compression')


def build_arm64(source, output, sdk, jobs):
    from llvm_tools import llvm_strip

    def run(*args, env=None):
        subprocess.run([str(arg) for arg in args], cwd=source, env=env, check=True)

    env = os.environ.copy()
    tools = source / 'pmjs-toolchain'
    tools.mkdir()
    libc = sdk / 'zig/lib/libc/include'
    probe_flags = ['--target=aarch64-linux-gnu', '-nostdlibinc']
    for directory in json.loads((ROOT / 'sdk-recipes.json').read_text())['libcIncludes']:
        probe_flags.extend(['-isystem', str(libc / directory)])
    for name, compiler in [('cc', 'clang'), ('c++', 'clang++')]:
        host = shutil.which(compiler + '-20') or shutil.which(compiler)
        if not host:
            raise ValueError('Node ARM64 build requires ' + compiler)
        wrapper = tools / name
        wrapper.write_text(
            '#!/bin/sh\nfor arg in "$@"; do\n'
            f'  if [ "$arg" = -E ]; then exec {shlex.join([host, *probe_flags])} "$@"; fi\n'
            'done\n'
            f'exec {shlex.quote(str(sdk / "bin" / name))} "$@"\n')
        wrapper.chmod(0o755)
        variable = 'CC' if name == 'cc' else 'CXX'
        env[variable] = env[variable + '_target'] = str(wrapper)
        env[variable + '_host'] = host
    archive = tools / 'ar'
    archive.write_text('#!/bin/sh\ncase "$1" in crsT) shift; set -- crs "$@";; esac\n'
                       f'exec {shlex.quote(str(sdk / "bin/ar"))} "$@"\n')
    archive.chmod(0o755)
    env.update(AR=str(archive), AR_target=str(archive),
               CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=str(tools / 'cc'))

    run('git', 'apply', *(ROOT / name for name in ARM64_PATCHES))
    run(sys.executable, 'configure', '--dest-cpu=arm64', '--dest-os=linux',
        '--cross-compiling', '--without-npm', '--with-intl=full-icu',
        '--experimental-enable-pointer-compression', env=env)
    check_arm64_config(source / 'config.gypi')
    run('make', '-C', 'out', f'-j{jobs}', 'BUILDTYPE=Release', 'V=0',
        'CFLAGS=-g0', 'CXXFLAGS=-g0', 'CFLAGS_host=-g0', 'CXXFLAGS_host=-g0', 'node', env=env)
    run(sys.executable, 'tools/install.py', 'install', '--headers-only',
        '--prefix=/', '--dest-dir', output)
    (output / 'bin').mkdir()
    strip, _ = llvm_strip()
    run(strip, '--strip-debug', '-o', output / 'bin/node', source / 'out/Release/node')
    shutil.copyfile(source / 'LICENSE', output / 'LICENSE')


def prepare(root, cache, spec, sdk, jobs):
    stat_file = root.parent / (root.name + '.stat-cache.json')
    stat_cache = read_digest_cache(stat_file) if read_digest_cache is not None else {}
    before = dict(stat_cache)
    try:
        verify(root, spec, stat_cache=stat_cache)
        if write_digest_cache is not None and stat_cache != before:
            write_digest_cache(stat_file, stat_cache)
        print('Node SDK verified:', root)
        return
    except (OSError, ValueError, KeyError):
        stat_cache = {}
    identity = source_identity(spec)
    cache.mkdir(parents=True, exist_ok=True)
    archive = cache / spec['artifact']
    if not archive.is_file() or digest(archive) != spec['sha256']:
        temporary = archive.with_suffix('.part')
        with urllib.request.urlopen(spec['url'], timeout=60) as source, temporary.open('wb') as target:
            shutil.copyfileobj(source, target)
        if digest(temporary) != spec['sha256']:
            raise ValueError('Node archive checksum mismatch')
        temporary.replace(archive)
    stage = root.with_name(root.name + '.stage')
    shutil.rmtree(stage, ignore_errors=True)
    stage.mkdir(parents=True)
    prefix = spec['artifact'].removesuffix('.tar.xz')
    with tarfile.open(archive) as source:
        if spec.get('build') == 'arm64-pointer-compression':
            source.extractall(stage, filter='data')
            extracted = stage / 'runtime-sdk'
            build_arm64(stage / prefix, extracted, sdk, jobs)
            shutil.rmtree(stage / prefix)
        else:
            required = ['bin/node', 'LICENSE', 'include/node/']
            members = [member for member in source.getmembers()
                       if member.name.startswith(prefix + '/') and
                       (member.name.removeprefix(prefix + '/') in required[:2] or
                        member.name.removeprefix(prefix + '/').startswith(required[2]))]
            source.extractall(stage, members=members, filter='data')
            extracted = stage / prefix
    record = {'layout': 'runtime-sdk', 'source': identity, 'files': inventory(extracted)}
    (extracted / 'pmjs-node.json').write_text(json.dumps(record, indent=2) + '\n')
    verify(extracted, spec)
    shutil.rmtree(root, ignore_errors=True)
    extracted.rename(root)
    stage.rmdir()
    print('Node SDK ready:', root)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=ROOT.parent.parent / '.cache/linux-arm64/node')
    parser.add_argument('--cache', type=Path, default=ROOT.parent.parent / '.cache/linux-arm64/downloads')
    parser.add_argument('--spec', type=Path, default=ROOT / 'node.json')
    parser.add_argument('--sdk', type=Path, default=ROOT.parent.parent / '.cache/linux-arm64/sdk')
    parser.add_argument('--jobs', type=int, default=os.cpu_count() or 1)
    parser.add_argument('--verify', action='store_true')
    args = parser.parse_args()
    try:
        spec = json.loads(args.spec.read_text())
        if args.verify:
            verify(args.output.resolve(), spec)
        else:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            with args.output.with_suffix('.lock').open('a') as guard:
                fcntl.flock(guard, fcntl.LOCK_EX)
                if args.jobs < 1:
                    raise ValueError('--jobs must be positive')
                prepare(args.output.resolve(), args.cache.resolve(), spec, args.sdk.resolve(), args.jobs)
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        parser.exit(1, str(error) + '\n')
