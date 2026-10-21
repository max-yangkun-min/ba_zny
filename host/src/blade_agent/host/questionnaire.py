"""One questionnaire contract for form validation and saved prompt snapshots."""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class Question(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[a-z][a-z0-9_]{0,63}$")
    kind: Literal["single", "multiple", "text", "scale"]
    title: str = Field(min_length=1, max_length=200)
    options: list[str] = Field(default_factory=list, max_length=20)
    prompt_label: str = Field(default="", max_length=200)
    prompt_hint: str = Field(default="", max_length=2000)
    help_text: str = Field(default="", max_length=2000)
    allow_other: bool = False

    @model_validator(mode="after")
    def check_options(self) -> "Question":
        if not self.prompt_label.strip():
            self.prompt_label = self.title
        if self.kind in {"single", "multiple"} and not self.options:
            raise ValueError("choice questions require options")
        if len(set(self.options)) != len(self.options) or any(
            not o.strip() or len(o) > 200 for o in self.options
        ):
            raise ValueError("invalid questionnaire options")
        return self


class Questionnaire(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = True
    title: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=2000)
    questions: list[Question] = Field(default_factory=list, max_length=20)

    @field_validator("questions")
    @classmethod
    def unique_ids(cls, questions: list[Question]) -> list[Question]:
        if len({q.id for q in questions}) != len(questions):
            raise ValueError("duplicate question IDs")
        return questions

    @property
    def revision(self) -> str:
        definition = self.model_dump()
        for question in definition["questions"]:
            if not question["help_text"]:
                del question["help_text"]
        raw = json.dumps(
            definition, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
        return hashlib.sha256(raw.encode()).hexdigest()[:24]

    def snapshot(self, answers: dict[str, object]) -> dict[str, object]:
        questions = {q.id: q for q in self.questions}
        if not answers.keys() <= questions.keys():
            raise ValueError("unknown question")
        cleaned: dict[str, object] = {}
        for key, value in answers.items():
            q = questions[key]
            if q.kind == "scale":
                if (
                    isinstance(value, bool)
                    or not isinstance(value, int)
                    or not 0 <= value <= 10
                ):
                    raise ValueError("scale answers must be integers from 0 to 10")
                cleaned[key] = value
                continue
            values = value if q.kind == "multiple" else [value]
            if not isinstance(values, list) or len(values) > 20:
                raise ValueError("too many answers")
            result: list[str] = []
            for item in values:
                if (
                    not isinstance(item, str)
                    or len(item) > 200
                    or re.search(r"[\x00-\x1f\x7f]", item)
                ):
                    raise ValueError("invalid answer text")
                item = item.strip()
                if not item:
                    continue
                if (
                    q.kind in {"single", "multiple"}
                    and not q.allow_other
                    and item not in q.options
                ):
                    raise ValueError("answer is not an allowed option")
                if item not in result:
                    result.append(item)
            if result:
                cleaned[key] = result if q.kind == "multiple" else result[0]
        return {
            "revision": self.revision,
            "definition": self.model_dump(),
            "answers": cleaned,
        }


def render_questionnaire_response(snapshot: dict[str, object]) -> list[str]:
    definition = Questionnaire.model_validate(snapshot["definition"])
    answers = snapshot.get("answers", {})
    checked = definition.snapshot(answers if isinstance(answers, dict) else {})[
        "answers"
    ]
    assert isinstance(checked, dict)
    lines = []
    for question in definition.questions:
        if question.id not in checked:
            continue
        # Saved meaning is authoritative; never look up today's definition here.
        text = json.dumps(
            {
                "含义": question.prompt_label,
                "答案": checked[question.id],
                "补充解释": question.prompt_hint,
            },
            ensure_ascii=False,
        )
        text = "".join(json.dumps(char, ensure_ascii=True)[1:-1] if unicodedata.category(char) in {"Cf", "Zl", "Zp"} else char for char in text)
        lines.append(
            "- "
            + text.replace("<", "\\u003c")
            .replace(">", "\\u003e")
            .replace("&", "\\u0026")
        )
    return lines
