#!/usr/bin/env python3
"""Build protected CPython extension modules for release images.

Cython and setuptools are deliberately imported lazily.  Callers install the
pinned build-only dependencies with ``uv tool run`` so the runtime environment
does not contain a compiler or protection runtime.
"""

from __future__ import annotations

import argparse
import contextlib
import os
import shutil
import subprocess
import sys
import sysconfig
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

SOURCE_ROOTS = (Path("core/src"), Path("host/src"), Path("server/src"))
BUILD_CONFIG_PATHS = frozenset(
    {
        ".github/workflows/ci.yml",
        ".githooks/pre-commit",
        "cicd/Dockerfile",
        "cicd/Dockerfile.release",
        "cicd/Dockerfile.release.dockerignore",
        "local_check.sh",
        "scripts/build_native_extensions.py",
        "scripts/check_native_extensions.sh",
        "tests/test_native_extensions_config.py",
    }
)


@dataclass(frozen=True)
class SourceModule:
    """A Python source file and the import name of its native replacement."""

    path: Path
    repo_relative: Path
    module_name: str


def source_exclusion_reason(repo_relative: Path) -> str | None:
    """Return why a source file must remain Python, or ``None`` if protected."""

    if repo_relative.name == "__init__.py":
        return "package bootstrap"

    parts = repo_relative.parts
    if "tests" in parts or repo_relative.name.startswith("test_"):
        return "test source"

    relative = repo_relative.as_posix()
    if relative == "host/src/blade_agent/host/execution/langchain_runner.py":
        return "sandbox runner copied and executed by source path"
    if relative == "host/src/blade_agent/host/skills/legacy_mcp_adapter.py":
        return "legacy MCP adapter injected into sandboxes as source bytes"
    if (
        relative.startswith("host/src/blade_agent/host/solutions/builtin/")
        and "/skills/" in relative
    ):
        return "builtin Skill source is parsed and dynamically imported"
    if relative.startswith("host/src/blade_agent/host/tokenize/data/"):
        return "tokenizer implementation is loaded from a fixed source path"
    if relative.startswith("server/src/blade_agent/server/scripts/"):
        return "development code generator must remain runnable with python -m"
    if relative == "server/src/blade_agent/services/dev_license_unlock.py":
        return "development-only module removed from release images"

    return None


def discover_modules(project_root: Path) -> tuple[list[SourceModule], dict[str, int]]:
    """Discover all protected modules and summarize explicit source exclusions."""

    modules: list[SourceModule] = []
    exclusions: dict[str, int] = {}

    for source_root_relative in SOURCE_ROOTS:
        source_root = project_root / source_root_relative
        if not source_root.is_dir():
            raise FileNotFoundError(f"source root does not exist: {source_root}")

        for source in sorted(source_root.rglob("*.py")):
            repo_relative = source.relative_to(project_root)
            reason = source_exclusion_reason(repo_relative)
            if reason:
                exclusions[reason] = exclusions.get(reason, 0) + 1
                continue

            import_relative = source.relative_to(source_root).with_suffix("")
            modules.append(
                SourceModule(
                    path=source,
                    repo_relative=repo_relative,
                    module_name=".".join(import_relative.parts),
                )
            )

    return modules, exclusions


def _staged_paths(project_root: Path) -> set[str]:
    result = subprocess.run(
        ["git", "diff", "--cached", "--name-only", "--diff-filter=ACMRD"],
        cwd=project_root,
        check=True,
        capture_output=True,
        text=True,
    )
    return {line for line in result.stdout.splitlines() if line}


def select_staged_modules(
    modules: list[SourceModule], project_root: Path
) -> list[SourceModule]:
    """Limit a pre-commit check to changed modules unless build rules changed."""

    staged = _staged_paths(project_root)
    if staged & BUILD_CONFIG_PATHS:
        return modules

    by_path = {module.repo_relative.as_posix(): module for module in modules}
    return [by_path[path] for path in sorted(staged) if path in by_path]


def _compile_modules(
    modules: list[SourceModule],
    build_root: Path,
    jobs: int,
) -> dict[SourceModule, Path]:
    try:
        from Cython.Build import cythonize
        from Cython.Compiler import Options
        from setuptools import Distribution, Extension
        from setuptools.command.build_ext import build_ext
    except ImportError as exc:  # pragma: no cover - exercised by command line
        raise RuntimeError(
            "Cython and setuptools are required; use scripts/check_native_extensions.sh"
        ) from exc

    c_dir = build_root / "generated-c"
    object_dir = build_root / "objects"
    library_dir = build_root / "extensions"
    c_dir.mkdir(parents=True, exist_ok=True)
    object_dir.mkdir(parents=True, exist_ok=True)
    library_dir.mkdir(parents=True, exist_ok=True)

    Options.docstrings = False
    compile_args: list[str] = []
    if sys.platform.startswith("linux"):
        # CPython API calls dominate these extension modules.  -O2 keeps runtime
        # performance while avoiding the disproportionate build time and debug
        # data size of the Python toolchain's default -O3/-g combination.
        compile_args = [
            "-O2",
            "-g0",
            "-fvisibility=hidden",
            "-Wno-maybe-uninitialized",
            "-Wno-unused-function",
        ]
    extensions = [
        Extension(
            module.module_name,
            [str(module.path)],
            extra_compile_args=compile_args,
        )
        for module in modules
    ]
    cythonized = cythonize(
        extensions,
        build_dir=str(c_dir),
        compiler_directives={
            "annotation_typing": False,
            "binding": True,
            "emit_code_comments": False,
            "language_level": 3,
            "linetrace": False,
            "profile": False,
        },
        force=True,
        nthreads=jobs,
        quiet=True,
    )

    distribution = Distribution(
        {"name": "blade-agent-native-extensions", "ext_modules": cythonized}
    )
    distribution.verbose = 0
    command = build_ext(distribution)
    command.build_lib = str(library_dir)
    command.build_temp = str(object_dir)
    command.force = True
    command.inplace = False
    command.parallel = jobs
    command.ensure_finalized()
    command.run()

    extension_suffix = sysconfig.get_config_var("EXT_SUFFIX")
    if not extension_suffix:
        raise RuntimeError("Python did not report an extension module suffix")

    outputs: dict[SourceModule, Path] = {}
    for module in modules:
        output = library_dir.joinpath(*module.module_name.split("."))
        output = output.with_name(f"{output.name}{extension_suffix}")
        if not output.is_file():
            raise RuntimeError(
                f"native compiler did not produce {module.module_name}: {output}"
            )
        outputs[module] = output
    return outputs


def _strip_extensions(outputs: Iterable[Path]) -> None:
    strip = shutil.which("strip")
    if strip is None or not sys.platform.startswith("linux"):
        return
    for output in outputs:
        subprocess.run(
            [strip, "--strip-unneeded", str(output)],
            check=True,
            stdout=subprocess.DEVNULL,
        )


def _remove_module_bytecode(module: SourceModule) -> None:
    pycache = module.path.parent / "__pycache__"
    if not pycache.is_dir():
        return
    for bytecode in pycache.glob(f"{module.path.stem}.*.pyc"):
        bytecode.unlink()
    try:
        pycache.rmdir()
    except OSError:
        pass


def replace_sources(outputs: dict[SourceModule, Path]) -> None:
    """Install native modules beside package initializers and remove sources."""

    _strip_extensions(outputs.values())
    for module, compiled in outputs.items():
        destination = module.path.with_name(compiled.name)
        shutil.copy2(compiled, destination)
        module.path.unlink()
        _remove_module_bytecode(module)


def verify_replacement(outputs: dict[SourceModule, Path]) -> None:
    extension_suffix = sysconfig.get_config_var("EXT_SUFFIX") or ".so"
    for module in outputs:
        if module.path.exists():
            raise RuntimeError(f"protected source remains in output: {module.path}")
        native = module.path.with_name(f"{module.path.stem}{extension_suffix}")
        if not native.is_file():
            raise RuntimeError(f"native replacement is missing: {native}")
        pycache = module.path.parent / "__pycache__"
        if any(pycache.glob(f"{module.path.stem}.*.pyc")):
            raise RuntimeError(f"protected bytecode remains in output: {module.path}")


def verify_protected(project_root: Path) -> None:
    """Fail if any non-excluded module still ships as Python source.

    Release images may compile on a build runner before the Docker build. This
    assertion guards the source-protection invariant so a build that skipped the
    compile step fails loudly instead of silently shipping readable ``.py``.
    """

    leaked: list[str] = []
    for source_root_relative in SOURCE_ROOTS:
        source_root = project_root / source_root_relative
        if not source_root.is_dir():
            raise FileNotFoundError(f"source root does not exist: {source_root}")
        for source in sorted(source_root.rglob("*.py")):
            repo_relative = source.relative_to(project_root)
            if source_exclusion_reason(repo_relative) is None:
                leaked.append(repo_relative.as_posix())

    if leaked:
        preview = ", ".join(leaked[:5])
        raise RuntimeError(
            f"{len(leaked)} protected module(s) still present as source: {preview}"
        )
    print("Protected-source verification passed: no unprotected .py remains.")


def _format_counts(modules: Iterable[SourceModule]) -> str:
    counts = {root.parts[0]: 0 for root in SOURCE_ROOTS}
    for module in modules:
        counts[module.repo_relative.parts[0]] += 1
    return ", ".join(f"{name}={count}" for name, count in counts.items())


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Compile Blade Agent Python modules into native extensions"
    )
    parser.add_argument(
        "--project-root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="repository-shaped root containing core/src, host/src and server/src",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="compile in a temporary directory without replacing source files",
    )
    parser.add_argument(
        "--staged",
        action="store_true",
        help="with --check, compile only staged protected modules",
    )
    parser.add_argument(
        "--verify-protected",
        action="store_true",
        help=(
            "do not compile; only assert that no unprotected .py source remains "
            "(build-time guard when compilation happened on a separate runner)"
        ),
    )
    parser.add_argument(
        "--jobs",
        type=int,
        default=min(os.cpu_count() or 1, 4),
        help="parallel Cython and native compiler jobs (default: at most 4)",
    )
    parser.add_argument(
        "--build-dir",
        type=Path,
        default=None,
        help=(
            "reuse this stable directory for generated C and object files so a "
            "compiler cache (ccache) can hit across runs; default is a fresh "
            "temporary directory that is removed afterwards"
        ),
    )
    args = parser.parse_args()
    if args.staged and not args.check:
        parser.error("--staged requires --check")
    if args.jobs < 1:
        parser.error("--jobs must be at least 1")
    return args


def main() -> int:
    args = parse_args()
    project_root = args.project_root.resolve()

    if args.verify_protected:
        verify_protected(project_root)
        return 0

    modules, exclusions = discover_modules(project_root)
    if args.staged:
        modules = select_staged_modules(modules, project_root)

    if not modules:
        print("Native extension check skipped: no protected modules changed.")
        return 0

    print(
        f"Building {len(modules)} native modules "
        f"({_format_counts(modules)}), jobs={args.jobs}"
    )
    if not args.staged:
        summary = ", ".join(
            f"{reason}={count}" for reason, count in sorted(exclusions.items())
        )
        print(f"Explicit Python source exclusions: {summary}")

    if args.build_dir is not None:
        build_root = args.build_dir.resolve()
        build_root.mkdir(parents=True, exist_ok=True)
        build_context: contextlib.AbstractContextManager[str] = contextlib.nullcontext(
            str(build_root)
        )
    else:
        build_context = tempfile.TemporaryDirectory(prefix="blade-native-build-")

    with build_context as temporary:
        outputs = _compile_modules(modules, Path(temporary), args.jobs)
        if args.check:
            print(f"Native extension check passed: {len(outputs)} modules compiled.")
            return 0
        replace_sources(outputs)
        verify_replacement(outputs)

    print(f"Native source replacement complete: {len(modules)} modules.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
