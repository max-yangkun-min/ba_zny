from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from blade_agent.host.sandbox._docker_persistent import resolve_newest_local_sandbox_image
from blade_agent.host.sandbox._docker_upgrade import local_upgrade_target

REPO = 'registry.example/blade-sandbox'
CONFIGURED = f'{REPO}:v0.0.33'


def image(version, architecture, operating_system='linux'):
    return SimpleNamespace(tags=[f'{REPO}:v0.0.{version}'], attrs={'Architecture': architecture, 'Os': operating_system})


def client(images, arch='x86_64', operating_system='linux'):
    return SimpleNamespace(images=SimpleNamespace(list=Mock(return_value=images), get=Mock()),
                           info=Mock(return_value={'Architecture': arch, 'OSType': operating_system}))


@pytest.mark.parametrize(('arch', 'images', 'expected'), [
    ('x86_64', [image(33, 'amd64'), image(34, 'arm64')], None),
    ('amd64', [image(34, 'amd64'), image(35, 'arm64')], (f'{REPO}:v0.0.34', (0, 0, 34))),
    ('aarch64', [image(34, 'arm64'), image(35, 'amd64')], (f'{REPO}:v0.0.34', (0, 0, 34))),
    ('x86_64', [image(34, 'amd64', 'windows'), image(35, 'arm64')], None),
    ('x86_64', [image(34, None)], None),
], ids=['foreign-only', 'newest-native', 'arm-daemon', 'foreign-os', 'missing-metadata'])
def test_local_auto_selection_matches_daemon_platform(arch, images, expected):
    docker = client(images, arch)
    assert resolve_newest_local_sandbox_image(docker, CONFIGURED) == expected
    docker.info.assert_called_once_with()
    docker.images.list.assert_called_once_with(name=REPO)
    docker.images.get.assert_not_called()


def test_foreign_newer_image_keeps_configured_upgrade_target():
    docker = client([image(34, 'arm64')])
    assert local_upgrade_target(docker, CONFIGURED) == (CONFIGURED, (0, 0, 33))
    docker.images.get.assert_called_once_with(CONFIGURED)


def test_unknown_daemon_platform_does_not_override_configured_image():
    docker = client([image(34, 'amd64')])
    docker.info.side_effect = RuntimeError('unavailable')
    assert resolve_newest_local_sandbox_image(docker, CONFIGURED) is None
