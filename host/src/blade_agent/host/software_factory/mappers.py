from __future__ import annotations

from typing import Any

import sqlalchemy as sa

from ..db_models import SoftwareFactorySharedFile as SharedFileRow
from ..db_models import SoftwareFactorySoftware as SoftwareRow
from ..db_models import SoftwareFactoryTopic as TopicRow
from ..db_models import SoftwareFactoryTopicModule as TopicModuleRow
from .models import (
    SoftwareFactorySharedFile,
    SoftwareFactoryTopic,
    SoftwareFactoryTopicModule,
)

SOFTWARE_COLUMNS = (
    SoftwareRow.id,
    SoftwareRow.user_id,
    SoftwareRow.name,
    SoftwareRow.description,
    SoftwareRow.issue_session_id,
    SoftwareRow.created_at,
    SoftwareRow.updated_at,
)

SHARED_FILE_COLUMNS = (
    SharedFileRow.id,
    SharedFileRow.software_id,
    SharedFileRow.module_key,
    SharedFileRow.module_name,
    SharedFileRow.session_id,
    SharedFileRow.file_path,
    SharedFileRow.file_name,
    SharedFileRow.created_at,
    SharedFileRow.updated_at,
)

TOPIC_COLUMNS = (
    TopicRow.id,
    TopicRow.software_id,
    TopicRow.topic_key,
    TopicRow.title,
    TopicRow.description,
    TopicRow.order_index,
    TopicRow.created_at,
    TopicRow.updated_at,
)

TOPIC_MODULE_JOIN_COLUMNS = (
    TopicModuleRow.software_id,
    TopicModuleRow.topic_key,
    TopicRow.title,
    TopicRow.description,
    TopicModuleRow.module_key,
    TopicModuleRow.module_name,
    TopicModuleRow.required,
    TopicModuleRow.enabled,
    TopicModuleRow.order_index,
    TopicModuleRow.session_id,
    TopicModuleRow.sub_key,
    TopicModuleRow.label,
    TopicModuleRow.opt,
    TopicModuleRow.assignee_name,
    TopicModuleRow.assignee_type,
    TopicModuleRow.timeline_json,
    TopicModuleRow.created_at,
    TopicModuleRow.updated_at,
)


def topic_module_join_stmt(software_id: int) -> sa.Select[Any]:
    return (
        sa.select(*TOPIC_MODULE_JOIN_COLUMNS)
        .select_from(TopicModuleRow)
        .join(
            TopicRow,
            sa.and_(
                TopicRow.software_id == TopicModuleRow.software_id,
                TopicRow.topic_key == TopicModuleRow.topic_key,
            ),
        )
        .where(TopicModuleRow.software_id == software_id)
        .order_by(TopicRow.order_index.asc(), TopicModuleRow.order_index.asc())
    )


def shared_row_to_record(row: Any) -> SoftwareFactorySharedFile:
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


def topic_row_to_record(row: Any) -> SoftwareFactoryTopic:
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


def topic_module_row_to_record(row: Any) -> SoftwareFactoryTopicModule:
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
