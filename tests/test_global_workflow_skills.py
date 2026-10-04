from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys

from blade_agent.host._engine_helpers import prepare_builtin_skill_mount


REPO_ROOT = Path(__file__).resolve().parents[1]



def test_builtin_skills_are_materialized_once_under_workspace(tmp_path: Path) -> None:
    source = tmp_path / "source"
    first = source / "first"
    first.mkdir(parents=True)
    (first / "SKILL.md").write_text("first", encoding="utf-8")
    workspace = tmp_path / "workspace"

    mount = prepare_builtin_skill_mount(workspace, [first])
    assert (mount / "first" / "SKILL.md").read_text(encoding="utf-8") == "first"

    (source / "first" / "SKILL.md").write_text("updated", encoding="utf-8")
    second = source / "second"
    second.mkdir()
    (second / "SKILL.md").write_text("second", encoding="utf-8")
    prepare_builtin_skill_mount(workspace, [first, second])

    assert (mount / "first" / "SKILL.md").read_text(encoding="utf-8") == "updated"
    assert (mount / "second" / "SKILL.md").is_file()


def test_builtin_skills_materialize_under_concurrent_workers(tmp_path: Path) -> None:
    """Concurrent workers must not delete each other's copies.

    Every uvicorn worker runs this during engine init, and the previous
    delete-then-copy implementation lost that race: one worker removed a skill
    tree while another was copying into it, raising ``FileNotFoundError`` on a
    path that existed moments earlier. The worker then failed to bind its port,
    which the entrypoint treats as a startup failure, so the container looped
    through restarts and never served a request.

    Real processes, not threads: the failure came from separate workers each
    with their own interpreter, and the shared state is the filesystem.
    """
    source = tmp_path / "source"
    skill_dirs: list[Path] = []
    for index in range(6):
        skill = source / f"skill-{index}"
        skill.mkdir(parents=True)
        for page in range(25):
            (skill / f"page-{page}.md").write_text(
                f"skill {index} page {page}\n" * 40, encoding="utf-8"
            )
        skill_dirs.append(skill)
    workspace = tmp_path / "workspace"

    script = (
        "import sys\n"
        "from pathlib import Path\n"
        "from blade_agent.host._engine_helpers import "
        "prepare_builtin_skill_mount\n"
        "prepare_builtin_skill_mount(\n"
        "    Path(sys.argv[1]),\n"
        "    [Path(p) for p in sys.argv[2:]],\n"
        ")\n"
    )
    script_path = tmp_path / "worker.py"
    script_path.write_text(script, encoding="utf-8")

    env = dict(os.environ)
    env["PYTHONPATH"] = os.pathsep.join(
        [
            str(REPO_ROOT / "core" / "src"),
            str(REPO_ROOT / "host" / "src"),
            str(REPO_ROOT / "server" / "src"),
            env.get("PYTHONPATH", ""),
        ]
    )
    workers = [
        subprocess.Popen(
            [sys.executable, str(script_path), str(workspace), *map(str, skill_dirs)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        for _ in range(4)
    ]
    failures: list[str] = []
    for worker in workers:
        _, stderr = worker.communicate(timeout=120)
        if worker.returncode != 0:
            failures.append(stderr.decode("utf-8", "replace"))
    assert not failures, "\n\n".join(failures)

    mount = workspace / ".builtin-skills"
    for index in range(6):
        for page in range(25):
            copied = mount / f"skill-{index}" / f"page-{page}.md"
            assert copied.is_file(), copied
            assert copied.read_text(encoding="utf-8") == (
                f"skill {index} page {page}\n" * 40
            )
    # Staging must never live inside the published mount: the sweep at the end
    # of prepare_builtin_skill_mount deletes everything there that is not a
    # shipped skill, which would take out a peer's in-flight copy.
    assert sorted(e.name for e in mount.iterdir()) == sorted(
        f"skill-{index}" for index in range(6)
    )
    # No staging or retired leftovers may survive a clean run.
    staging_root = workspace / ".builtin-skills.staging"
    leftovers = [
        entry.name
        for entry in list(mount.iterdir())
        + (list(staging_root.iterdir()) if staging_root.is_dir() else [])
        if ".staging-" in entry.name or ".retired-" in entry.name
    ]
    assert leftovers == []


def test_builtin_skills_drop_sources_that_are_no_longer_shipped(
    tmp_path: Path,
) -> None:
    """A skill removed from the registry must leave the workspace mount."""
    source = tmp_path / "source"
    kept = source / "kept"
    gone = source / "gone"
    for skill in (kept, gone):
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text(skill.name, encoding="utf-8")
    workspace = tmp_path / "workspace"

    mount = prepare_builtin_skill_mount(workspace, [kept, gone])
    assert (mount / "gone" / "SKILL.md").is_file()

    prepare_builtin_skill_mount(workspace, [kept])
    assert (mount / "kept" / "SKILL.md").is_file()
    assert not (mount / "gone").exists()


def test_staging_is_reaped_only_when_its_owner_is_gone(tmp_path: Path) -> None:
    """Leftovers are keyed on pid so a slow peer is never mistaken for a corpse.

    Age cannot make that call: a copy crawling on a cold disk looks exactly
    like one abandoned by a worker that died mid-publish.
    """
    from blade_agent.host._engine_helpers import _reap_dead_staging

    staging_root = tmp_path / ".builtin-skills.staging"
    staging_root.mkdir()
    alive = staging_root / f".alpha.staging-{os.getpid()}"
    alive.mkdir()
    (alive / "in-flight.md").write_text("copying", encoding="utf-8")
    # PID 2**22 is above the default pid_max on Linux and unused on macOS.
    dead = staging_root / ".beta.staging-4194303"
    dead.mkdir()
    (dead / "abandoned.md").write_text("orphan", encoding="utf-8")
    unrelated = staging_root / "not-a-staging-dir"
    unrelated.mkdir()

    _reap_dead_staging(staging_root)

    assert alive.is_dir(), "a live worker's staging tree must survive"
    assert not dead.exists(), "an abandoned staging tree must be reaped"
    assert unrelated.is_dir(), "entries without a pid suffix are not ours to remove"
