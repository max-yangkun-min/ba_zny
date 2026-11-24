"""Extract task IDs from session metadata for the index and SQLite bootstrap."""


def extract_task_ids(value: object) -> set[str]:
    task_ids: set[str] = set()
    if isinstance(value, dict):
        for key, item in value.items():
            if key == "task_id":
                task_id = str(item or "").strip()
                if task_id:
                    task_ids.add(task_id)
            task_ids.update(extract_task_ids(item))
    if isinstance(value, list):
        for item in value:
            task_ids.update(extract_task_ids(item))
    return task_ids
