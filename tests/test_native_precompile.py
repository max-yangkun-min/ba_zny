"""Offline checks for release precompile and workflow-owned helper bootstrap."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
HELPER = REPO_ROOT / "cicd/precompile_native_extensions.sh"
WORKFLOWS = tuple(
    REPO_ROOT / f".github/workflows/{name}-image-release.yml"
    for name in ("app", "dev")
)


class NativePrecompileTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="native-precompile-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / "old source"
        self.source.mkdir()
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "commands"
        self.output = self.root / "output"
        self.env = {
            **os.environ,
            "PATH": f"{self.bin}:{os.environ['PATH']}",
            "COMMAND_LOG": str(self.log),
            "GITHUB_OUTPUT": str(self.output),
            "GITHUB_WORKSPACE": str(self.source),
            "BUILD_PYTHON": "/pinned build/python",
            "CCACHE_DIR": str(self.root / "cold cache"),
            "COMPILE_STATUS": "0",
            "STATS_STATUS": "0",
        }
        self.fake(
            "python3",
            '[ -f "$1" ] || exit 2\ncat "$1"\n',
        )
        self.fake(
            "uv",
            'printf "uv cwd=%s\\n" "$PWD" >> "$COMMAND_LOG"\n'
            'printf "arg=%s\\n" "$@" >> "$COMMAND_LOG"\n'
            'exit "$COMPILE_STATUS"\n',
        )
        self.fake(
            "ccache",
            'printf "ccache %s\\n" "$*" >> "$COMMAND_LOG"\n'
            '[ "$1" != "-s" ] || exit "$STATS_STATUS"\n',
        )

    def fake(self, name, body):
        path = self.bin / name
        path.write_text("#!/usr/bin/env bash\nset -eu\n" + body)
        path.chmod(0o755)

    def builder_help(self, text):
        scripts = self.source / "scripts"
        scripts.mkdir()
        (scripts / "build_native_extensions.py").write_text(text)

    def run_helper(self, helper=HELPER):
        return subprocess.run(
            ["bash", str(helper), str(self.source)],
            env=self.env,
            cwd=self.root,
            capture_output=True,
            text=True,
            check=False,
        )

    def assert_fallback(self):
        result = self.run_helper()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.output.read_text(), "compiled=false\n")
        self.assertIn("Docker fallback", result.stdout)
        self.assertFalse(self.log.exists())
        self.assertFalse(Path(self.env["CCACHE_DIR"]).exists())

    def test_missing_target_build_script_falls_back(self):
        self.assert_fallback()

    def test_old_cli_falls_back(self):
        self.builder_help("usage: build_native_extensions.py --check\n")
        self.assert_fallback()

    def test_failed_help_falls_back_even_if_option_is_printed(self):
        self.builder_help("--build-dir\n")
        self.fake("python3", 'cat "$1"\nexit 1\n')
        self.assert_fallback()

    def test_current_cli_compiles_with_cold_cache_and_pinned_dependencies(self):
        self.builder_help("usage: --build-dir PATH\n")
        result = self.run_helper()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.output.read_text(), "compiled=true\n")
        self.assertTrue(Path(self.env["CCACHE_DIR"]).is_dir())
        self.assertEqual(
            self.log.read_text().splitlines(),
            [
                "ccache -M 500M",
                "ccache -z",
                f"uv cwd={self.source}",
                "arg=tool", "arg=run", "arg=--python",
                "arg=/pinned build/python", "arg=--from", "arg=cython==3.2.9",
                "arg=--with", "arg=setuptools==80.9.0", "arg=python",
                "arg=scripts/build_native_extensions.py", "arg=--build-dir",
                f"arg={self.source}/.native-build-cache", "ccache -s -v",
            ],
        )

    def test_current_cli_failure_stops_build_and_reports_false(self):
        self.builder_help("--build-dir\n")
        self.env["COMPILE_STATUS"] = "7"
        result = self.run_helper()
        self.assertEqual(result.returncode, 7)
        self.assertEqual(self.output.read_text(), "compiled=false\n")
        self.assertNotIn("ccache -s", self.log.read_text())
        self.assertNotIn("Docker fallback", result.stdout)

    def test_stats_failure_is_not_reported_as_success(self):
        self.builder_help("--build-dir\n")
        self.env["STATS_STATUS"] = "9"
        result = self.run_helper()
        self.assertEqual(result.returncode, 9)
        self.assertEqual(self.output.read_text(), "compiled=false\n")

    def test_both_workflows_preserve_workflow_helper_for_old_source(self):
        for workflow in WORKFLOWS:
            with self.subTest(workflow=workflow.name):
                text = workflow.read_text()
                build_job = text.split("  build-and-push:\n", 1)[1].split(
                    "  publish-manifest:\n", 1
                )[0]
                self.assertRegex(
                    build_job,
                    r"ref: \$\{\{ github.workflow_sha \}\}\n"
                    r"          path: .release-tools\n"
                    r"          sparse-checkout: cicd/precompile_native_extensions.sh\n"
                    r"          sparse-checkout-cone-mode: false\n"
                    r"          persist-credentials: false",
                )
                self.assertLess(
                    build_job.index("github.workflow_sha"),
                    build_job.index("needs.prepare.outputs.source_ref"),
                )
                self.assertIn('echo "sha=$(git rev-parse HEAD)"', build_job)
                self.assertIn(':ccache-${{ matrix.arch }}', build_job)
                self.assertIn("if: steps.compile.outputs.compiled == 'true'", build_job)
                self.assertIn(
                    'bash "${RUNNER_TEMP}/precompile_native_extensions.sh" '
                    '"${GITHUB_WORKSPACE}"', build_job,
                )
                self.assertNotIn("cython==", build_job)
                self.assertNotIn("github.event.repository.default_branch", build_job)
                bootstrap = re.search(
                    r"      - name: Preserve native precompile helper outside source checkout\n"
                    r"        shell: bash\n        run: \|\n(.*?)\n\n",
                    build_job, re.DOTALL,
                )
                self.assertIsNotNone(bootstrap)
                checkout = self.source / ".release-tools/cicd"
                checkout.mkdir(parents=True)
                shutil.copyfile(HELPER, checkout / HELPER.name)
                self.env["RUNNER_TEMP"] = str(self.root / "runner temp")
                Path(self.env["RUNNER_TEMP"]).mkdir(exist_ok=True)
                result = subprocess.run(
                    ["bash", "-e", "-c", bootstrap[1]], cwd=self.source,
                    env=self.env, capture_output=True, text=True, check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse((self.source / ".release-tools").exists())
                preserved = Path(self.env["RUNNER_TEMP"]) / HELPER.name
                self.assertEqual(preserved.read_bytes(), HELPER.read_bytes())
                self.assertEqual(list(self.source.iterdir()), [])
                self.output.unlink(missing_ok=True)
                result = self.run_helper(preserved)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.output.read_text(), "compiled=false\n")


if __name__ == "__main__":
    unittest.main()
