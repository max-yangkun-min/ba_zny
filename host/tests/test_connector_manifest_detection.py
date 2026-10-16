import json
import pytest
from blade_agent.host.resources.plugin_catalog import _is_connector

@pytest.mark.parametrize("extension", [None, [], "unknown", 1, {"cn.com.bladeai.agent": None}, {"cn.com.bladeai.agent": []}])
def test_non_object_extensions_are_not_connectors(tmp_path, extension):
    (tmp_path / "plugin.json").write_text(json.dumps({"extensions": extension}))
    assert not _is_connector(tmp_path)
