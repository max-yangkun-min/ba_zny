"""Materialize the shared runtime into self-contained connector snapshots."""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
HEADER = b"# Generated from builtin/connector_runtime/mail.py; run scripts/sync_mail_connectors.py.\n"


def sync(check=False):
    source = HEADER + (ROOT / "builtin/connector_runtime/mail.py").read_bytes()
    stale = []
    for provider in ("qq-mail", "netease-mail"):
        target = ROOT / "builtin/connectors" / provider / "server.py"
        if check:
            if not target.exists() or target.read_bytes() != source:
                stale.append(provider)
        else:
            target.write_bytes(source)
    if stale:
        raise SystemExit("Run python3 scripts/sync_mail_connectors.py: " + ", ".join(stale))


if __name__ == "__main__":
    sync(check="--check" in sys.argv)
