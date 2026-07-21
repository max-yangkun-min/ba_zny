from pathlib import Path
import re


REPO_ROOT = Path(__file__).resolve().parents[1]
DOCKERFILE = REPO_ROOT / "docker/sandbox-images/default/Dockerfile"


def test_node_package_commands_keep_their_relative_symlinks() -> None:
    contents = DOCKERFILE.read_text()

    assert "COPY --from=node-runtime /usr/local/bin/npm" not in contents
    assert "COPY --from=node-runtime /usr/local/bin/npx" not in contents
    assert "ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm" in contents
    assert "ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx" in contents


def test_minimax_docx_uses_pinned_upstream_and_offline_nuget_cache() -> None:
    contents = DOCKERFILE.read_text()

    assert re.search(r"ARG MINIMAX_DOCX_COMMIT=[0-9a-f]{40}", contents)
    assert re.search(r"ARG MINIMAX_DOCX_ARCHIVE_SHA256=[0-9a-f]{64}", contents)
    assert "MiniMax-AI/skills/archive/${MINIMAX_DOCX_COMMIT}.tar.gz" in contents
    assert "${MINIMAX_DOCX_ARCHIVE_SHA256}  $archive" in contents
    assert "FROM ${DOTNET_SDK_IMAGE} AS minimax-docx-builder" in contents
    assert "dotnet publish \"$project\"" in contents
    assert "COPY --from=minimax-docx-builder /opt/blade/nuget /opt/blade/nuget" in contents
    assert "NUGET_PACKAGES=/opt/blade/nuget" in contents
    assert "COPY --from=minimax-docx-builder /src/minimax-docx/LICENSE" in contents
    assert "minimax-docx --help >/dev/null" in contents
    assert "COPY docker/sandbox-images/default/minimax-docx-src" not in contents
