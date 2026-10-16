"""Validate, save in this user's sandbox Home, and confirm BA discovery."""
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def main():
    if len(sys.argv) != 2:
        raise ValueError("Usage: save-connector.py <package-directory>")
    source = Path(sys.argv[1]).resolve(strict=True)
    manifest = json.loads((source / "plugin.json").read_text())
    name = manifest.get("name", "")
    if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?", name) or "--" in name or ".." in name:
        raise ValueError("Use a lowercase name of at most 64 letters/digits/single dots or hyphens")
    total = 0
    for path in source.rglob("*"):
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) and not stat.S_ISREG(info.st_mode):
            raise ValueError("Package contains a link or special file")
        if stat.S_ISREG(info.st_mode):
            total += info.st_size
            if info.st_size > 32 << 20 or total > 64 << 20:
                raise ValueError("Package exceeds BA file/package size limits")
    subprocess.run([sys.executable, str(Path(__file__).with_name("check-package.py")), str(source)], check=True)
    base, token = os.environ.get("BLADE_API_URL", ""), os.environ.get("BLADE_API_TOKEN", "")
    if not base or not token:
        raise ValueError("BA identity is missing; package was not saved")
    home = Path.home()
    catalog = home / ".blade/connectors"
    catalog.mkdir(parents=True, exist_ok=True)
    target = catalog / name
    stage = Path(tempfile.mkdtemp(prefix=".save-", dir=catalog))
    backup = None
    try:
        shutil.copytree(source, stage, dirs_exist_ok=True, ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
        # The runtime owns the authoritative package/config contract. Validate
        # the frozen candidate before touching any existing working package.
        request = Request(base.rstrip("/") + "/api/connectors:validate-package",
            data=json.dumps({"directory": stage.name, "name": name}).encode(),
            headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"}, method="POST")
        try:
            with urlopen(request, timeout=30) as response:
                validation = json.load(response)
            if validation.get("valid") is not True:
                raise ValueError("BA did not validate the candidate; existing package was kept")
        except (HTTPError, URLError, TimeoutError, ValueError) as exc:
            code = str(exc.code) if isinstance(exc, HTTPError) else type(exc).__name__
            raise ValueError("BA package validation failed; existing package was kept: " + code) from None
        if target.exists():
            if target.is_symlink() or not target.is_dir():
                raise ValueError("Existing connector path is not a normal directory")
            backups = home / ".blade/connector-backups"
            backups.mkdir(parents=True, exist_ok=True)
            backup = Path(tempfile.mkdtemp(prefix=name + "-", dir=backups)) / name
            target.rename(backup)
        try:
            stage.rename(target)
        except OSError:
            if backup is not None:
                backup.rename(target)
            raise
    finally:
        if stage.exists():
            shutil.rmtree(stage)
    identity = "connector.personal." + name
    result = {"name": identity, "path": str(target), "saved": True, "discovered": False}
    if backup is not None:
        result["backup"] = str(backup)
    request = Request(base.rstrip("/") + "/api/connectors", headers={"Authorization": "Bearer " + token})
    try:
        with urlopen(request, timeout=20) as response:
            items = json.load(response)["connectors"]
        found = next((item for item in items if item.get("name") == identity), None)
        if found is not None:
            result.update(discovered=True, connection_status=found.get("connection", {}).get("status"))
    except (HTTPError, URLError, TimeoutError, ValueError, KeyError) as exc:
        print(json.dumps(result, ensure_ascii=False))
        code = str(exc.code) if isinstance(exc, HTTPError) else type(exc).__name__
        raise ValueError("Saved; BA discovery failed: " + code) from None
    print(json.dumps(result, ensure_ascii=False))
    if not result["discovered"]:
        raise ValueError("Saved; BA did not discover this package. Check its runtime contract")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.CalledProcessError) as exc:
        print("FAIL:", str(exc), file=sys.stderr)
        sys.exit(1)
