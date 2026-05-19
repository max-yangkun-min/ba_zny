from __future__ import annotations

from .models import (
    SoftwareFactorySharedFile,
    SoftwareFactoryTopic,
    SoftwareFactoryTopicModule,
)


def shared_row_to_record(row: tuple[object, ...]) -> SoftwareFactorySharedFile:
    return SoftwareFactorySharedFile(
        id=int(row[0]),
        software_id=int(row[1]),
        module_key=str(row[2]),
        module_name=str(row[3]),
        session_id=str(row[4]),
        file_path=str(row[5]),
        file_name=str(row[6]),
        created_at=str(row[7]),
        updated_at=str(row[8]),
    )


def topic_row_to_record(row: tuple[object, ...]) -> SoftwareFactoryTopic:
    return SoftwareFactoryTopic(
        id=int(row[0]),
        software_id=int(row[1]),
        topic_key=str(row[2]),
        title=str(row[3]),
        description=str(row[4] or ""),
        order_index=int(row[5]),
        created_at=str(row[6]),
        updated_at=str(row[7]),
    )


def topic_module_row_to_record(row: tuple[object, ...]) -> SoftwareFactoryTopicModule:
    return SoftwareFactoryTopicModule(
        software_id=int(row[0]),
        topic_key=str(row[1]),
        topic_title=str(row[2]),
        topic_description=str(row[3] or ""),
        module_key=str(row[4]),
        module_name=str(row[5]),
        required=bool(row[6]),
        enabled=bool(row[7]),
        order_index=int(row[8]),
        session_id=str(row[9]) if row[9] else None,
        sub_key=str(row[10]) if row[10] else "default",
        label=str(row[11]) if row[11] else "",
        opt=str(row[12]) if row[12] else "{}",
        assignee_name=str(row[13]) if row[13] else None,
        assignee_type=str(row[14]) if row[14] else None,
        timeline_json=str(row[15]) if row[15] else "[]",
        created_at=str(row[16]),
        updated_at=str(row[17]),
    )
