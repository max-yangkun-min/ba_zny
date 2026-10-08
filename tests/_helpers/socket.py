"""In-memory transport double for business-handler tests."""
import socketio


class BusinessSocketStub(socketio.AsyncServer):
    async def control(self, op, sid=None, **fields):
        return True

    async def rooms(self, sid, namespace=None):
        return super().rooms(sid, namespace)

    async def is_connected(self, sid, namespace=None):
        return self.manager.is_connected(sid, namespace or "/")
