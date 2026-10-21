#!/usr/bin/env python3
"""Check bounded concurrency, reject unsafe mutations, and verify exported cases.

Tools are development-only: pass --tlc-jar and --lean explicitly. Nothing is
installed or downloaded, and product startup never invokes this check.
"""
import argparse
import csv
from pathlib import Path
import re
import subprocess
import tempfile


def check_tlc(model: Path, module: str, mutations: dict[str, str], jar: Path, cases: str | None = None) -> None:
    config = (model / f"{module}.cfg").read_text()
    with tempfile.TemporaryDirectory(prefix="ba-runtime-model-") as directory:
        work = Path(directory)
        (work / f"{module}.tla").write_text((model / f"{module}.tla").read_text())
        for name in ["correct", *mutations]:
            cfg = config if name == "correct" else config.replace(f"{name} = TRUE", f"{name} = FALSE")
            path = work / f"{name}.cfg"
            path.write_text(cfg)
            result = subprocess.run(["java", "-XX:+UseParallelGC", "-cp", str(jar.resolve()), "tlc2.TLC", "-workers", "2", "-metadir", str(work / f"states-{name}"), "-config", str(path), f"{module}.tla"], cwd=work, text=True, capture_output=True, timeout=60)
            output = result.stdout + result.stderr
            if name == "correct":
                if result.returncode or "No error has been found" not in output:
                    raise SystemExit(output)
                if cases:
                    exported = set(re.findall(r'"CONTROL_CASE,([^"\n]+)"', output))
                    expected = {",".join(row) for row in csv.reader((model / cases).read_text().splitlines())}
                    if not exported or exported != expected:
                        raise SystemExit(f"{module}: model crash prefixes differ from Go cases: {exported ^ expected}")
                for line in output.splitlines():
                    if "distinct states found" in line:
                        print(f"{module}: {line}")
            elif result.returncode == 0 or re.search(mutations[name], output) is None:
                raise SystemExit(f"Mutation {module}/{name} was not rejected:\n{output}")
            print(f"{module}/{name}: {'passed' if name == 'correct' else 'counterexample detected'}")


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
    check_tlc(model, "Runtime", {"FenceResults": "Invariant NoStaleCommit is violated", "RespectStop": "Invariant ControlPriority is violated", "RespectWait": "Invariant ControlPriority is violated", "ReuseTools": "Invariant NoToolReplay is violated"}, args.tlc_jar)
    check_tlc(model, "ControlRecovery", {"IndependentControl": r"Temporal (?:property ControlEventuallySettles was|properties were) violated", "PersistBeforeAck": "Invariant StopReceipt is violated", "RespectEnd": "Invariant OneEnd is violated"}, args.tlc_jar, "control-recovery-cases.csv")
    print("Lean rules and implementation decision table agree")


if __name__ == "__main__":
    main()
