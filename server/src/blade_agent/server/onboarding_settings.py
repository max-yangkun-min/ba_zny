"""Platform questionnaire storage and one-time import from unified login."""

from __future__ import annotations

from collections.abc import Callable

from blade_agent.host.questionnaire import Questionnaire
from blade_agent.server.auth import PLATFORM_USER_ID, UserDB
from blade_agent.server.customization import CustomizationUnavailable

QUESTIONNAIRE_KEY = "operations.onboarding"


def default_questionnaire() -> Questionnaire:
    return Questionnaire.model_validate(
        {
            "title": "先让 {product_name} 更懂你",
            "description": "告诉我们你的工作方式，{product_name} 会更懂你的需求，回复也会更贴合你。\n之后可以在“设置 → 我的资料”中修改。",
            "questions": [
                {
                    "id": "work_identity",
                    "kind": "multiple",
                    "title": "你主要从事哪类工作？",
                    "options": [
                        "财务",
                        "法务",
                        "市场 / 运营",
                        "产品 / 项目管理",
                        "研发 / 工程",
                        "管理 / 经营",
                    ],
                    "prompt_label": "工作类型",
                    "allow_other": True,
                },
                {
                    "id": "primary_goal",
                    "kind": "multiple",
                    "title": "你最希望 {product_name} 帮你完成哪类工作？",
                    "options": [
                        "分析和整理信息",
                        "写文档、方案或汇报材料",
                        "审查合同、材料或风险",
                        "整理数据和报表",
                        "开发或修改应用",
                        "自动化重复工作",
                    ],
                    "prompt_label": "主要工作内容",
                    "allow_other": True,
                },
                {
                    "id": "coding_experience",
                    "kind": "single",
                    "title": "你的工作中会写代码吗？",
                    "options": ["我经常写代码", "我偶尔会写", "我不写代码"],
                    "prompt_label": "写代码情况",
                },
                {
                    "id": "result_preference",
                    "kind": "single",
                    "title": "你更希望看到哪种结果？",
                    "options": [
                        "具体代码和实现过程",
                        "最终实现效果和使用方法",
                        "两者都看",
                    ],
                    "prompt_label": "结果偏好",
                },
                {
                    "id": "response_effort",
                    "kind": "scale",
                    "title": "你希望回答有多快、多深入？",
                    "prompt_label": "回答速度与质量偏好",
                    "help_text": "0 表示优先尽快得到结果，10 表示优先质量、接受更长等待。",
                    "prompt_hint": "0 表示优先尽快给出可用结果；5 表示平衡速度与质量；10 表示尽可能追求最高质量，接受更长等待及更高模型消耗。高质量复杂任务可增加搜索、核验、候选比较和子智能体协作，简单任务直接完成。",
                },
            ],
        }
    )


class QuestionnaireSettingsStore:
    def __init__(
        self, user_db: UserDB, legacy_reader: Callable[[], Questionnaire | None]
    ) -> None:
        self._db = user_db
        self._legacy_reader = legacy_reader

    def questionnaire(self) -> Questionnaire | None:
        raw = self._db.get_preference(PLATFORM_USER_ID, QUESTIONNAIRE_KEY)
        if raw is not None:
            return Questionnaire.model_validate_json(raw)

        try:
            initial = self._legacy_reader()
        except CustomizationUnavailable:
            return None
        if initial is None:
            return None

        if self._db.compare_and_set_preference(
            PLATFORM_USER_ID, QUESTIONNAIRE_KEY, None, initial.model_dump_json()
        ):
            return initial

        # An admin save or another worker's import won the insert.
        raw = self._db.get_preference(PLATFORM_USER_ID, QUESTIONNAIRE_KEY)
        if raw is None:
            raise RuntimeError("Questionnaire initialization did not persist a value")
        return Questionnaire.model_validate_json(raw)

    def save(self, definition: Questionnaire) -> Questionnaire:
        self._db.set_preference(
            PLATFORM_USER_ID, QUESTIONNAIRE_KEY, definition.model_dump_json()
        )
        return definition
