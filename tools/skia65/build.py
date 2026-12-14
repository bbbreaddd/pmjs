#!/usr/bin/env python3
"""Build the checksum-pinned CPU-only Skia65 text component."""
import argparse
import fcntl
import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))

from provision import ROOT, LOCK, digest
from artifact import configuration, source_hashes, validate
from raster import build_raster, recipe, reusable
from llvm_tools import llvm_strip
from runtime_artifact import cached_digest, read_digest_cache, write_digest_cache


def run(arguments, **kwargs):
    subprocess.run([str(value) for value in arguments], check=True, **kwargs)


def build(options):
    if options.verify:
        validate(options.output.resolve(), options.arch, mask_test=options.mask_test)
        return
    cache = (options.cache or ROOT / (".cache/skia65" if options.arch == "x64" else ".cache/skia65-arm64")).resolve()
    if getattr(options, "explain", False):
        return build_locked(options, cache)
    cache.parent.mkdir(parents=True, exist_ok=True)
    with cache.with_suffix(".lock").open("a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        build_locked(options, cache)


def build_locked(options, cache):
    lock = json.loads(LOCK.read_text())
    sdk = options.sdk.resolve() if options.sdk else None
    if sdk and options.arch != "arm64":
        raise RuntimeError("--sdk is only supported for the ARM64 cross-build")
    stat_file = cache / "stat-cache.json"
    stat_cache = read_digest_cache(stat_file) if options.reuse else None
    before_cache = dict(stat_cache) if stat_cache is not None else None
    def file_digest(path):
        return cached_digest(path, stat_cache)
    if options.arch == "arm64":
        if not sdk:
            raise RuntimeError("ARM64 requires --sdk with the prepared portable SDK")
        compiler = sdk / "zig/zig"
        compiler_version = subprocess.check_output([compiler, "version"], text=True).strip()
        if compiler_version != "0.15.2":
            raise RuntimeError("Skia65 ARM64 requires the portable SDK's pinned Zig 0.15.2")
    else:
        resolved = shutil.which("clang++-20")
        c_compiler = shutil.which("clang-20")
        if not resolved or not c_compiler:
            raise RuntimeError("Skia65 requires Clang " + lock["clangVersion"])
        compiler = pathlib.Path(resolved)
        c_version = subprocess.check_output([c_compiler, "--version"], text=True)
        if "clang version " + lock["clangVersion"] + " " not in c_version:
            raise RuntimeError("Skia65 requires Clang " + lock["clangVersion"])
        compiler_version = subprocess.check_output([compiler, "--version"], text=True)
        if "clang version " + lock["clangVersion"] + " " not in compiler_version:
            raise RuntimeError("Skia65 requires Clang " + lock["clangVersion"])
    strip_path, strip_version = llvm_strip(exact=lock["clangVersion"] if options.arch == "x64" else None)
    strip = pathlib.Path(strip_path)
    compiler_commands = [sdk / "bin/cc", sdk / "bin/c++"] if sdk else [pathlib.Path(c_compiler), compiler]
    args = configuration(options.arch, str(sdk / "bin/ar") if sdk else "llvm-ar-20")
    toolchain = {"compilerSha256": file_digest(compiler), "compilerVersion": compiler_version,
        "drivers": [file_digest(command) for command in compiler_commands],
        "sdk": str(sdk) if sdk else None, "configuration": args, "stripSha256": file_digest(strip)}
    destination = options.output.resolve()
    explain = getattr(options, "explain", False)
    if options.reuse or explain:
        try:
            library_digest = (lambda lib: file_digest(lib)) if stat_cache is not None else None
            validate(destination, options.arch, toolchain, mask_test=options.mask_test, library_digest=library_digest)
            tests = ["pmjs-skia65-mask-test", "pmjs-skia65-raster-test"] if options.mask_test else []
            if all((destination / name).is_file() for name in tests):
                if stat_cache is not None and stat_cache != before_cache:
                    write_digest_cache(stat_file, stat_cache)
                print("Skia65: unchanged verified component" if explain else destination / "libpmjs-skia65.so")
                return
        except RuntimeError as error:
            print(str(error) + ("; build required" if explain else "; rebuilding"), flush=True)
    identity = hashlib.sha256(json.dumps(toolchain, sort_keys=True).encode()).hexdigest()[:16]
    component = destination / ("component-" + identity)
    raster_identity = hashlib.sha256(json.dumps(recipe(toolchain, args), sort_keys=True).encode()).hexdigest()[:16]
    output = destination / ("skia-" + raster_identity)
    if not output.exists():
        for previous in destination.glob("skia-*"):
            if reusable(cache, previous, recipe(toolchain, args)) is None:
                output = previous
                break
    if explain:
        reason = reusable(cache, output, recipe(toolchain, args))
        print("Skia65: upstream raster " + ("rebuild (" + reason + ")" if reason else "unchanged"), flush=True)
        print("Skia65: bridge configuration and build required", flush=True)
        return
    destination.mkdir(parents=True, exist_ok=True)
    adaptations = build_raster(options, cache, output, toolchain, args, sdk,
                               c_compiler if not sdk else None, compiler)
    tools = cache / "tools"
    environment = {**os.environ, "PATH": str(tools) + os.pathsep + os.environ["PATH"]}
    configure = ["cmake", "-S", ROOT / "src/skia65", "-B", component, "-G", "Ninja",
                 "-DCMAKE_BUILD_TYPE=Release", "-DCMAKE_C_COMPILER=" + str(tools / "clang"),
                 "-DCMAKE_CXX_COMPILER=" + str(tools / "clang++"),
                 "-DCMAKE_MAKE_PROGRAM=" + str(tools / "ninja"),
                 "-DPMJS_BUILD_SKIA65_MASK_TEST=" + ("ON" if options.mask_test else "OFF"),
                 "-DPMJS_SKIA65_SOURCE_ROOT=" + str(cache),
                 "-DPMJS_SKIA65_ARCHIVE=" + str(output / "libskia.a")]
    if options.arch == "arm64":
        configure += ["-DCMAKE_SYSTEM_NAME=Linux", "-DCMAKE_SYSTEM_PROCESSOR=aarch64"]
    run(configure, env=environment)
    run(["cmake", "--build", component, "--parallel", options.jobs], env=environment)
    library = component / "libpmjs-skia65.so"
    run([strip, "--strip-debug", library])
    manifest = {"arch": options.arch, "scope": "shared text backend",
        "dependencies": lock, "compilerVersion": compiler_version,
        "compilerSha256": toolchain["compilerSha256"], "configuration": args, "toolchain": toolchain,
        "strip": {"version": strip_version, "sha256": toolchain["stripSha256"], "arguments": ["--strip-debug"]},
        "sources": source_hashes(mask_test=options.mask_test),
        "adaptations": adaptations,
        "librarySha256": digest(library), "libraryBytes": library.stat().st_size,
        "readelfDynamic": subprocess.check_output(["readelf", "-d", library], text=True),
        "exports": subprocess.check_output(["nm", "-D", "--defined-only", library], text=True)}
    exported = {line.split()[-1].split("@@")[0] for line in manifest["exports"].splitlines()}
    expected = {"pmjs_skia65_color_icc", "pmjs_skia65_color_rgb", "pmjs_skia65_color_apply", "pmjs_skia65_color_close", "pmjs_skia65_rect_bgra_strided", "pmjs_skia65_image_bgra_strided", "pmjs_skia65_image_rgba_strided", "pmjs_skia65_image_premul_rgba_strided", "pmjs_skia65_rect_bgra", "pmjs_skia65_image_bgra", "pmjs_skia65_circle_coverage", "pmjs_skia65_path_coverage", "pmjs_skia65_path_bgra", "pmjs_skia65_shadow_bgra", "pmjs_skia65_triangle_coverage", "pmjs_skia65_polygon_coverage", "pmjs_skia65_identity", "pmjs_skia65_font_open",
                "pmjs_skia65_font_close", "pmjs_skia65_measure", "pmjs_skia65_draw", "pmjs_skia65_draw_bgra",
                "pmjs_skia65_draw_bgra_with_bounds",
                "pmjs_skia65_font_open_many", "pmjs_skia65_measure_metrics",
                "pmjs_skia65_get_stats", "pmjs_skia65_cache_limits", "pmjs_skia65_bounds", "pmjs_skia65_set_telemetry", "pmjs_skia65_font_cache_stats"}
    # GNU ld emits an absolute symbol for the version node; LLVM lld does not.
    # Both must export exactly these functions with the same ABI version.
    functions = exported - {"PMJS_SKIA65_2"}
    if functions != expected:
        raise RuntimeError("Incorrect private C ABI exports: extra=" + str(functions - expected) +
                           "; missing=" + str(expected - functions))
    for name in expected:
        if name + "@@PMJS_SKIA65_2" not in manifest["exports"]:
            raise RuntimeError("Unversioned private C ABI export: " + name)
    if any(name in manifest["readelfDynamic"] for name in ["libfreetype", "libharfbuzz", "libfontconfig"]):
        raise RuntimeError("Skia65 unexpectedly links a system font dependency")
    temporary = destination / "libpmjs-skia65.so.tmp"
    published = destination / "libpmjs-skia65.so"
    if not published.exists() or digest(published) != manifest["librarySha256"]:
        shutil.copyfile(library, temporary)
        temporary.replace(published)
    temporary = destination / "manifest.json.tmp"
    temporary.write_text(json.dumps(manifest, indent=2) + "\n")
    temporary.replace(destination / "manifest.json")
    for name in ["pmjs-skia65-mask-test", "pmjs-skia65-raster-test"]:
        if options.mask_test:
            shutil.copyfile(component / name, destination / name)
            (destination / name).chmod(0o755)
    print(destination / "libpmjs-skia65.so")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache", type=pathlib.Path)
    parser.add_argument("--output", type=pathlib.Path, required=True)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--reuse", action="store_true")
    modes.add_argument("--verify", action="store_true")
    modes.add_argument("--explain", action="store_true")
    parser.add_argument("--arch", choices=["x64", "arm64"], default="x64")
    parser.add_argument("--sdk", type=pathlib.Path)
    parser.add_argument("--jobs", type=int, default=4)
    parser.add_argument("--mask-test", action="store_true")
    try:
        build(parser.parse_args())
    except (RuntimeError, ValueError, OSError) as error:
        parser.exit(1, str(error) + "\n")
