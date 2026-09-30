"""Public conflict type shared by manual compaction endpoints."""

class ManualCompactionConflictError(ValueError):
    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.status_code = 409
