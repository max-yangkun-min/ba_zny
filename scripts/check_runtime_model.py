#!/usr/bin/env python3
"""Check bounded concurrency, reject four unsafe mutations, and refresh Lean rules.

Tools are development-only: pass --tlc-jar and --lean explicitly. Nothing is
installed or downloaded, and product startup never invokes this check.
"""
import argparse
from pathlib import Path
import subprocess
import tempfile


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tlc-jar", type=Path, required=True)
    parser.add_argument("--lean", type=Path, required=True)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    model = root / "ba/internal/runner/verification"
    lean = subprocess.run([str(args.lean.resolve()), str(model / "Recovery.lean")], capture_output=True, text=True, check=True)
    expected = (model / "recovery-cases.csv").read_text()
    if lean.stdout != expected:
        raise SystemExit("Lean decision table changed: regenerate and review recovery-cases.csv")
    config = (model / "Runtime.cfg").read_text()
    mutations = {"FenceResults": "NoStaleCommit", "RespectStop": "ControlPriority", "RespectWait": "ControlPriority", "ReuseTools": "NoToolReplay"}
    with tempfile.TemporaryDirectory(prefix="ba-runtime-model-") as directory:
        work = Path(directory)
        (work / "Runtime.tla").write_text((model / "Runtime.tla").read_text())
        for name in ["correct", *mutations]:
            cfg = config if name == "correct" else config.replace(f"{name} = TRUE", f"{name} = FALSE")
            path = work / f"{name}.cfg"
            path.write_text(cfg)
            result = subprocess.run(["java", "-XX:+UseParallelGC", "-cp", str(args.tlc_jar.resolve()), "tlc2.TLC", "-workers", "2", "-metadir", str(work / f"states-{name}"), "-config", str(path), "Runtime.tla"], cwd=work, text=True, capture_output=True, timeout=60)
            output = result.stdout + result.stderr
            if name == "correct":
                if result.returncode or "No error has been found" not in output:
                    raise SystemExit(output)
                for line in output.splitlines():
                    if "distinct states found" in line:
                        print(line)
            elif result.returncode == 0 or f"Invariant {mutations[name]} is violated" not in output:
                raise SystemExit(f"Mutation {name} was not rejected:\n{output}")
            print(f"{name}: {'passed' if name == 'correct' else 'counterexample detected'}")
    print("Lean rules and implementation decision table agree")


if __name__ == "__main__":
    main()
