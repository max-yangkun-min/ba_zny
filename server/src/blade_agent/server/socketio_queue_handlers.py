"""Connect the Python queue business service to the runner and Socket.IO."""

from __future__ import annotations

from blade_agent.host.runner_port import RunTicket

from .deps import get_session_message_queue
from .session_message_queue import QueueSnapshot
from .socketio_bridge import BusinessSocket


def bind_queue_service(sio: BusinessSocket) -> None:
    from blade_agent.server import socketio_handlers

    queue_service = get_session_message_queue()

    async def _session_has_active_run(session_id: str) -> bool:
        engine = socketio_handlers.get_engine()
        state = await engine.runner.state(session_id)
        return state.running or bool(state.maintenance_run_id)

    queue_service.set_run_active_resolver(_session_has_active_run)

    async def _run_id(session_id: str) -> str | None:
        state = await socketio_handlers.get_engine().runner.state(session_id)
        return state.run_id if state.running else None

    async def _send_input(session_id: str, run_id: str, item_id: str, content: str) -> None:
        await socketio_handlers.get_engine().runner.append_input(
            RunTicket(session_id, run_id), content, command_id=item_id,
        )

    async def _reconcile_receipts(session_id: str) -> None:
        await socketio_handlers.get_engine().runner.client.request(
            "maintenance/consume-session", {"session_id": session_id},
        )

    queue_service.set_runner_delivery(_run_id, _send_input, _reconcile_receipts)

    async def _broadcast(snapshot: QueueSnapshot) -> None:
        await sio.emit(
            "chat:queue:updated", snapshot.to_payload(), room=snapshot.session_id
        )

    queue_service.set_broadcaster(_broadcast)
