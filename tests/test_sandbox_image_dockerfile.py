from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]
DOCKERFILE = REPO_ROOT / "docker/sandbox-images/default/Dockerfile"


def test_node_package_commands_keep_their_relative_symlinks() -> None:
    contents = DOCKERFILE.read_text()

    assert "COPY --from=node-runtime /usr/local/bin/npm" not in contents
    assert "COPY --from=node-runtime /usr/local/bin/npx" not in contents
    assert "ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm" in contents
    assert "ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx" in contents
