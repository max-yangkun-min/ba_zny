"""Message attachment validation protects the reliable-request boundary."""
import pytest
from pydantic import ValidationError
from blade_agent.server.socket_schemas import ChatSend, PreparedSendOptions


def test_attachment_budget_and_identity_are_shared_by_send_and_queue():
    attachment = {"id": "r", "label": "报告", "content": "完整结果", "data": {"status": "succeeded"}}
    for schema, base in [(ChatSend, {"session_id": "s", "message": "已完成"}), (PreparedSendOptions, {})]:
        assert schema.model_validate({**base, "context_attachments": [attachment]}).context_attachments[0].content == "完整结果"
        for attachments in [[attachment, attachment], [{**attachment, "data": {"result": "汉" * 100000}}], [{**attachment, "files": [{"name": "secret", "session_id": "other", "path": "../secret"}]}]]:
            with pytest.raises(ValidationError):
                schema.model_validate({**base, "context_attachments": attachments})
    assert PreparedSendOptions().model_dump(exclude_none=True, exclude_unset=True) == {}
