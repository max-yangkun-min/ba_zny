"""Bounded shared file output; disk locks and rotation stay off the event loop."""
from __future__ import annotations

import atexit
import logging
from logging.handlers import QueueHandler, QueueListener
from pathlib import Path
from queue import Full, Queue

from concurrent_log_handler import ConcurrentRotatingFileHandler


class ServerFileHandler(QueueHandler):
    def __init__(self, path: Path, *, max_bytes: int = 20 * 1024 * 1024,
                 backups: int = 5) -> None:
        # Bound memory as well as disk.
        self.records: Queue[logging.LogRecord] = Queue(maxsize=4096)
        self.dropped_records = 0
        super().__init__(self.records)
        self.baseFilename = str(path)
        self.output = ConcurrentRotatingFileHandler(
            str(path), maxBytes=max_bytes, backupCount=backups, encoding="utf-8"
        )
        self.output.setFormatter(logging.Formatter(
            "%(asctime)s [%(levelname)s] %(name)s (%(filename)s:%(lineno)d): %(message)s"
        ))
        self.listener = QueueListener(self.records, self.output)
        self.listener.start()
        atexit.register(self.close)

    def enqueue(self, record: logging.LogRecord) -> None:
        try:
            super().enqueue(record)
        except Full:
            # Handler.handle serializes producers. Never wait for the disk writer
            # or invoke logging's synchronous stderr error reporting here.
            self.dropped_records += 1

    def flush(self) -> None:
        if getattr(self, "listener", None) is not None:
            self.records.join()

    def close(self) -> None:
        listener = getattr(self, "listener", None)
        if listener is not None:
            self.flush()
            listener.stop()
            self.listener = None
            self.output.close()
            atexit.unregister(self.close)
        super().close()
