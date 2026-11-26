import hashlib

from blade_agent.host.resources.builtin_packages import builtin_packages


def test_named_package_digests_cover_every_runtime_file():
    packages = builtin_packages()
    assert set(packages) == {"knowledge-library", "official-doc-proofread"}
    for item, root in packages.values():
        digest = hashlib.sha256()
        for package_file in sorted(root.rglob("*")):
            if package_file.is_file() and "__pycache__" not in package_file.parts:
                digest.update(package_file.relative_to(root).as_posix().encode() + b"\0")
                digest.update(package_file.read_bytes() + b"\0")
        assert digest.hexdigest() == item.digest, root
