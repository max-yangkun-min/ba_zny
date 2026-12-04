"""In-memory transport double for business-handler tests."""
import socketio

from blade_agent.server.socketio_bridge import BusinessSocket


class BusinessSocketStub(socketio.AsyncServer):
    subscribe_status_batch = BusinessSocket.subscribe_status_batch

    async def control(self, op, sid=None, **fields):
        return True

    async def rooms(self, sid, namespace=None):
        return super().rooms(sid, namespace)

    async def is_connected(self, sid, namespace=None):
        return self.manager.is_connected(sid, namespace or "/")
