"""Bounded shared file output; disk locks and rotation stay off the event loop."""
from __future__ import annotations

import atexit
import logging
from logging.handlers import QueueHandler, QueueListener
from pathlib import Path
from queue import Queue

from concurrent_log_handler import ConcurrentRotatingFileHandler


class ServerFileHandler(QueueHandler):
    def __init__(self, path: Path, *, max_bytes: int = 20 * 1024 * 1024,
                 backups: int = 5) -> None:
        # Bound memory as well as disk. QueueHandler reports overflow to stderr.
        super().__init__(Queue(maxsize=4096))
        self.baseFilename = str(path)
        self.output = ConcurrentRotatingFileHandler(
            str(path), maxBytes=max_bytes, backupCount=backups, encoding="utf-8"
        )
        self.output.setFormatter(logging.Formatter(
            "%(asctime)s [%(levelname)s] %(name)s (%(filename)s:%(lineno)d): %(message)s"
        ))
        self.listener = QueueListener(self.queue, self.output)
        self.listener.start()
        atexit.register(self.close)

    def flush(self) -> None:
        if getattr(self, "listener", None) is not None:
            self.queue.join()

    def close(self) -> None:
        if getattr(self, "listener", None) is not None:
            self.flush()
            self.listener.stop()
            self.listener = None
            self.output.close()
            atexit.unregister(self.close)
        super().close()
