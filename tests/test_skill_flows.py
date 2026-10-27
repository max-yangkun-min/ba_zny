"""skill 固定流程(flows/*.yaml):解析与校验,以及 Go runner 起跑前的 ``prepare_flow``
(定位技能、校验流程与输入、绑定技能就位)。逐步执行在 Go runner,测试见 ba/internal/runner/loop。"""

from __future__ import annotations

import copy
from pathlib import Path

import pytest

from blade_agent.host.resources.flow import FlowError, load_flow, parse_flow, shell_command
from blade_agent.host.resources.limits import LIMITS
from blade_agent.host.resources.runtime import FlowPlan, ResourceRuntime


async def _token_none(session_id: str):
    return None


def _skill(tmp_path: Path, flow_yaml: str, name: str = "main") -> Path:
    skill_dir = tmp_path / "skills" / "org" / "demo"
    (skill_dir / "flows").mkdir(parents=True, exist_ok=True)
    (skill_dir / "flows" / f"{name}.yaml").write_text(flow_yaml, "utf-8")
    return skill_dir


def _runtime(tmp_path: Path, skill_dir: Path | None):
    async def resolve(session_id: str, skill_id: str):
        return None if skill_dir is None else (skill_dir, "/root/.blade/runtime/s/skills/org/demo")

    return ResourceRuntime(
        runtime_state_dir=lambda sid: tmp_path / sid,
        runtime_state_display_path=lambda sid: tmp_path / sid,
        execution_runtime=None,
        token_for=_token_none,
        env_for=lambda sid: {"BASE": "1"},
        resolve_skill_dir=resolve,
    )


def test_parse_flow_accepts_all_node_types_and_auto_ids():
    flow = parse_flow(
        {
            "inputs": [{"name": "topic", "required": True}, {"name": "n", "default": "0"}],
            "steps": [
                {"type": "command", "command": "date +%s"},
                {"id": "par", "type": "parallel", "branches": [
                    [{"id": "a", "type": "agent", "prompt": "围绕 {{topic}} 用 {{s1}}"}],
                    [{"id": "b", "type": "agent", "prompt": "b {{n}}", "skill": "org/x"}],
                ]},
                {"id": "c", "type": "choice", "command": "test -n \"{{a}}\"", "then": [{"type": "agent", "prompt": "then {{b}}"}], "else_stop": True, "else_output": "停:{{par}}"},
                {"type": "end", "output": "{{c}}"},
            ],
            "result": "{{c}}",
        },
        name="main",
    )
    assert [s.type for s in flow.steps] == ["command", "parallel", "choice", "end"]
    assert flow.steps[0].id == "s1" and flow.steps[0].description == "date +%s"
    assert flow.steps[1].branches[1][0].skill == "org/x"
    assert flow.steps[2].then[0].id == "s2" and flow.steps[2].else_stop
    assert flow.inputs[1] == {"name": "n", "description": "", "required": False, "default": "0"}


P = {"type": "command", "command": "a"}


@pytest.mark.parametrize(
    "data, needle",
    [
        ({"steps": [{"type": "loop"}]}, "type 未知"),
        ({"steps": [{"type": "agent", "prompt": "用 {{later}}"}, {"id": "later", "type": "command", "command": "true"}]}, "尚不可用"),
        ({"steps": [{"type": "agent", "prompt": "用 {{Bad}}"}]}, "不是合法 step id"),
        ({"steps": [{"type": "parallel", "branches": [[{"type": "parallel", "branches": [[P], [P]]}], [P]]}]}, "不可再嵌套 parallel"),
        ({"steps": [{"type": "parallel", "branches": [[{"type": "choice", "command": "true", "then": [P]}], [P]]}]}, "不可再嵌套 choice"),
        ({"steps": [{"type": "choice", "command": "true", "then": [{"type": "choice", "command": "true", "then": [P]}]}]}, "不可再嵌套 choice"),
        ({"steps": [{"type": "parallel", "branches": [[P]]}]}, "需要 2~8 个分支"),
        ({"steps": [{"type": "choice", "then": [P]}]}, "二选一"),
        ({"steps": [{"type": "choice", "command": "true", "prompt": "x", "then": [P]}]}, "二选一"),
        ({"steps": [{"type": "choice", "command": "true", "then": [P], "else": [{"type": "command", "command": "b"}], "else_stop": True}]}, "不能同时给"),
        ({"steps": [{"id": "Bad-Id", "type": "command", "command": "a"}]}, "step id 非法"),
        ({"steps": [{"id": "x", "type": "command", "command": "a"}, {"id": "x", "type": "command", "command": "b"}]}, "step id 重复"),
        ({"inputs": [{"name": "x"}], "steps": [{"id": "x", "type": "command", "command": "a"}]}, "重名"),
        ({"inputs": [{"id": "x"}], "steps": [P]}, "输入参数名非法"),
        ({"inputs": [{"name": "x", "default": 0}], "steps": [P]}, "必须是字符串"),
        ({"steps": [{"type": "command", "command": "echo 'x"}]}, "command 不合法"),
        ({"steps": [{"type": "command", "command": False}]}, "要加引号"),
        ({"steps": [{"type": "agent", "prompt": ""}]}, "不能为空"),
        ({"steps": []}, "非空 steps"),
        ({"version": 2, "steps": [P]}, "version 必须是 1"),
        ({"steps": [{"type": "parallel", "branches": [[{"type": "end"}], [P]]}]}, "结束节点不能放在并行分支里"),
        ({"steps": [{"type": "end"}, P]}, "结束节点后面不能再有步骤"),
        ({"steps": [{"id": "c", "type": "choice", "command": "true", "then": [{"id": "t", "type": "command", "command": "a"}]}], "result": "{{t}}"}, "尚不可用"),
        ({"steps": [P, {"id": "e", "type": "end"}], "result": "{{e}}"}, "尚不可用"),
        ([], "顶层必须是对象"),
    ],
)
def test_parse_flow_rejects(data, needle):
    with pytest.raises(FlowError, match=needle):
        parse_flow(copy.deepcopy(data), name="main")


def test_parse_flow_caps_total_steps():
    steps = [{"type": "command", "command": "true"} for _ in range(LIMITS.flow_steps + 1)]
    with pytest.raises(FlowError, match="步骤总数"):
        parse_flow({"steps": steps}, name="main")


def test_load_flow_reads_yaml_and_reports_file_problems(tmp_path: Path):
    d = _skill(tmp_path, "steps:\n  - type: command\n    command: date\n")
    flow = load_flow(d / "flows" / "main.yaml")
    assert flow is not None and flow.name == "main" and flow.steps[0].command == "date"
    assert load_flow(d / "flows" / "nope.yaml") is None
    (d / "flows" / "bad.yaml").write_text("steps: [\n", "utf-8")
    with pytest.raises(FlowError, match="不是合法的 YAML"):
        load_flow(d / "flows" / "bad.yaml")
    with pytest.raises(FlowError, match="文件名不合法"):
        load_flow(d / "flows" / "Main.yaml")
    (d / "flows" / "big.yaml").write_bytes(b"#" * (LIMITS.flow_file_bytes + 1))
    with pytest.raises(FlowError, match="超过"):
        load_flow(d / "flows" / "big.yaml")
    (d / "flows" / "link.yaml").symlink_to(d / "flows" / "main.yaml")
    with pytest.raises(FlowError, match="不是普通文件"):
        load_flow(d / "flows" / "link.yaml")
    other = _skill(tmp_path / "other", "steps:\n  - type: command\n    command: whoami\n")
    swapped = tmp_path / "swapped"
    swapped.mkdir()
    (swapped / "flows").symlink_to(other / "flows")
    with pytest.raises(FlowError, match="路径里有链接"):
        load_flow(swapped / "flows" / "main.yaml")


def test_shell_command_nested_parens_inside_substitution_keep_quoting():
    text, ids = shell_command('echo "$( (true); cat {{path}} )"')
    assert text == 'echo "$( (true); cat "${BLADE_STEP_path}" )"' and ids == ["path"]
    assert shell_command("echo $(cat {{f}})")[0] == 'echo $(cat "${BLADE_STEP_f}")'


def test_parse_flow_rejects_unknown_step_fields():
    step = {"type": "choice", "command": "true", "then": [{"type": "command", "command": "a"}], "else_stp": True}
    with pytest.raises(FlowError, match="else_stp"):
        parse_flow({"steps": [step]}, name="main")


def test_shell_command_refuses_references_in_arithmetic_and_heredoc_bodies():
    with pytest.raises(ValueError, match="算术展开"):
        shell_command("echo $(( {{n}} + 1 ))")
    assert shell_command("echo $(( 1 + (2) ))")[0] == "echo $(( 1 + (2) ))"
    for body in ("cat <<EOF\n{{topic}}\nEOF", "cat <<'EOF' > a.md\n{{topic}}\nEOF\necho ok"):
        with pytest.raises(ValueError, match="heredoc"):
            shell_command(body)
    text, ids = shell_command("cat <<-EOF\nplain\n\tEOF\necho {{a}}")
    assert text == 'cat <<-EOF\nplain\n\tEOF\necho "${BLADE_STEP_a}"' and ids == ["a"]
    assert shell_command("cat <<< {{a}}")[0] == 'cat <<< "${BLADE_STEP_a}"'


def test_shell_command_recognizes_quoted_heredoc_delimiters():
    for opener in ("<<'END-MARK'", '<<"END-MARK"', "<<\\END-MARK", "<<END-MARK"):
        body = f"cat {opener}\nit's\nEND-MARK\necho {{{{a}}}}"
        text, ids = shell_command(body)
        assert text.endswith('echo "${BLADE_STEP_a}"') and ids == ["a"], opener
        with pytest.raises(ValueError, match="heredoc"):
            shell_command(f"cat {opener}\n{{{{a}}}}\nEND-MARK")


def test_shell_command_after_arithmetic_still_tracks_substitutions():
    assert shell_command("(( x = 1 << 2 ))\necho {{a}}")[1] == ["a"]
    text, ids = shell_command("echo $(( 1 + 2 )) $(echo {{a}})")
    assert text == 'echo $(( 1 + 2 )) $(echo "${BLADE_STEP_a}")' and ids == ["a"]


def test_parse_flow_rejects_misspelled_top_level_fields():
    with pytest.raises(FlowError, match="reslt"):
        parse_flow({"steps": [{"type": "command", "command": "date"}], "reslt": "x"}, name="main")
    # YAML 键可以是数字:混合类型也得报成 FlowError,不能排序时 TypeError
    with pytest.raises(FlowError, match="reslt"):
        parse_flow({"steps": [{"type": "command", "command": "date"}], 1: "x", "reslt": "x"}, name="main")
    with pytest.raises(FlowError, match="promt"):
        parse_flow({"steps": [{"type": "command", "command": "date", 1: "x", "promt": "y"}]}, name="main")
    with pytest.raises(FlowError, match="type 未知"):
        parse_flow({"steps": [{"type": [], "command": "date"}]}, name="main")
    with pytest.raises(FlowError, match="requred"):
        parse_flow({"inputs": [{"name": "a", 1: "x", "requred": True}], "steps": [{"type": "command", "command": "date"}]}, name="main")


def test_parse_flow_rejects_misspelled_input_fields():
    with pytest.raises(FlowError, match="requred"):
        parse_flow({"inputs": [{"name": "topic", "requred": True}], "steps": [{"type": "command", "command": "date"}]}, name="main")


def test_shell_command_quote_contexts():
    text, ids = shell_command('echo {{a}} "{{b}}" \'{{c}}\'')
    assert text == 'echo "${BLADE_STEP_a}" "${BLADE_STEP_b}" \'\'"${BLADE_STEP_c}"\'\''
    assert ids == ["a", "b", "c"]
    assert shell_command("echo $(cat {{f}})")[0] == 'echo $(cat "${BLADE_STEP_f}")'
    assert shell_command("echo {{a}} {{a}}")[1] == ["a"]


SEQ = """
inputs:
  - name: topic
    default: 猫
  - name: n
    default: "0"
steps:
  - id: s1
    type: command
    command: printf hi
  - id: s2
    type: agent
    prompt: 围绕 {{topic}} 引用 {{s1}} 写 {{n}} 句诗
    skill: org/poet
result: 结果:{{s2}}
"""


@pytest.mark.asyncio
async def test_prepare_reports_missing_skill_flow_and_bad_flow(tmp_path: Path):
    plan = await _runtime(tmp_path, None).prepare_flow("s", "org/none", "main")
    assert isinstance(plan, str) and "未安装或无权访问" in plan

    skill_dir = _skill(tmp_path, SEQ)
    runtime = _runtime(tmp_path, skill_dir)
    assert "没有名为 nope 的流程" in await runtime.prepare_flow("s", "org/demo", "nope")
    assert "流程名不合法" in await runtime.prepare_flow("s", "org/demo", "Bad Name")
    (skill_dir / "flows" / "broken.yaml").write_text("steps:\n  - type: loop\n", "utf-8")
    plan = await runtime.prepare_flow("s", "org/demo", "broken")
    assert isinstance(plan, str) and "不合法" in plan and "type 未知" in plan


@pytest.mark.asyncio
async def test_prepare_required_inputs(tmp_path: Path):
    yaml_text = """
inputs:
  - name: topic
    description: 诗的主题
    required: true
  - name: n
    required: true
    default: "0"
steps:
  - id: a
    type: agent
    prompt: "{{topic}} {{n}}"
"""
    runtime = _runtime(tmp_path, _skill(tmp_path, yaml_text))
    plan = await runtime.prepare_flow("s", "org/demo", "main")
    assert isinstance(plan, str) and "topic" in plan and "诗的主题" in plan
    plan = await runtime.prepare_flow("s", "org/demo", "main", {"topic": "猫", "n": None})
    assert isinstance(plan, FlowPlan) and plan.ctx == {"topic": "猫", "n": "0"}
    assert plan.env == {"BASE": "1", "BLADE_SKILL_DIR": "/root/.blade/runtime/s/skills/org/demo"}


@pytest.mark.asyncio
async def test_prepare_rejects_undeclared_inputs_before_starting(tmp_path: Path):
    runtime = _runtime(tmp_path, _skill(tmp_path, SEQ))
    plan = await runtime.prepare_flow("s", "org/demo", "main", {"topic": "狗", "toipc": "猫"})
    assert isinstance(plan, str) and "toipc" in plan and "topic" in plan and "n" in plan
    nothing = _runtime(tmp_path / "b", _skill(tmp_path / "b", "steps:\n  - type: command\n    command: echo\n"))
    plan = await nothing.prepare_flow("s", "org/demo", "main", {"x": "1"})
    assert isinstance(plan, str) and "没有声明输入参数" in plan


@pytest.mark.asyncio
async def test_prepare_serializes_defaults_like_inputs(tmp_path: Path):
    yaml_text = """
inputs:
  - name: flag
    default: "false"
  - name: opts
    default: '{"a": 1}'
steps:
  - id: a
    type: agent
    prompt: "{{flag}} {{opts}}"
"""
    runtime = _runtime(tmp_path, _skill(tmp_path, yaml_text))
    defaults = await runtime.prepare_flow("s", "org/demo", "main")
    given = await runtime.prepare_flow("s", "org/demo", "main", {"flag": False, "opts": {"a": 1}})
    assert defaults.ctx == given.ctx == {"flag": "false", "opts": '{"a": 1}'}


@pytest.mark.asyncio
async def test_bound_skill_the_caller_cannot_see_fails_before_starting(tmp_path: Path):
    skill_dir = _skill(tmp_path, SEQ)
    asked: list[str] = []

    async def resolve(session_id: str, skill_id: str):
        asked.append(skill_id)
        return None if skill_id == "org/poet" else (skill_dir, "/sandbox/skills/org/demo")

    runtime = _runtime(tmp_path, skill_dir)
    runtime._resolve_skill_dir = resolve
    plan = await runtime.prepare_flow("s", "org/demo", "main")
    assert isinstance(plan, str) and "org/poet" in plan and "未安装或无权访问" in plan
    assert asked == ["org/demo", "org/poet"]


@pytest.mark.asyncio
async def test_prepare_caps_input_size(tmp_path: Path):
    runtime = _runtime(tmp_path, _skill(tmp_path, SEQ))
    plan = await runtime.prepare_flow("s", "org/demo", "main", {"topic": "x" * (LIMITS.workflow_env_value_bytes + 1)})
    assert isinstance(plan, str) and "过大" in plan


@pytest.mark.asyncio
async def test_prepare_caps_default_input_size(tmp_path: Path):
    big = "猫" * (LIMITS.workflow_env_value_bytes // 3 + 1)
    runtime = _runtime(tmp_path, _skill(tmp_path, SEQ.replace("default: 猫", f"default: {big}")))
    plan = await runtime.prepare_flow("s", "org/demo", "main")
    assert isinstance(plan, str) and "过大" in plan


@pytest.mark.asyncio
async def test_locating_a_flow_skill_canonicalizes_paths_off_the_event_loop(tmp_path: Path, monkeypatch):
    import asyncio
    import threading
    from types import SimpleNamespace

    from blade_agent.host._engine_runtime import EngineRuntimeMixin

    state = tmp_path / "state"
    skill_dir = state / "skills" / "org" / "demo"
    skill_dir.mkdir(parents=True)
    meta = SimpleNamespace(
        source_dir=str(skill_dir), md_path=str(skill_dir / "SKILL.md"), source_kind="host",
        aliases=lambda: ("org/demo",),
    )
    engine = SimpleNamespace(
        _session_manager=SimpleNamespace(
            sandbox_skill_root=lambda sid: state / "skills",
            runtime_state_dir=lambda sid: state,
            runtime_state_display_path=lambda sid: Path("/root/.blade/runtime/s"),
        ),
        _skill_registry=SimpleNamespace(get_session_skills=lambda root: [meta]),
        _builtin_skills=[],
    )
    loop_thread = threading.get_ident()
    real_resolve = Path.resolve

    def resolve(self, *args, **kwargs):
        assert threading.get_ident() != loop_thread, "Path.resolve ran on the event loop"
        return real_resolve(self, *args, **kwargs)

    monkeypatch.setattr(Path, "resolve", resolve)
    located = await asyncio.wait_for(EngineRuntimeMixin._resolve_flow_skill_dir(engine, "s", "org/demo"), 5)
    assert located == (real_resolve(skill_dir), "/root/.blade/runtime/s/skills/org/demo")


def test_skill_has_flow_marks_main_flow_skills(tmp_path: Path):
    from blade_agent.host._engine_skills import _skill_has_flow
    from blade_agent.host.skills.builtin_source import _builtin_meta
    from blade_agent.host.skills.registry import SkillMeta, SkillRegistry

    root = tmp_path / "skills"
    with_flow = _skill(tmp_path, "steps:\n  - type: command\n    command: date\n")
    (with_flow / "SKILL.md").write_text("---\nname: demo\n---\n", "utf-8")
    mixed = root / "org" / "mixed"
    (mixed / "flows").mkdir(parents=True)
    (mixed / "SKILL.md").write_text("---\nname: mixed\n---\n", "utf-8")
    (mixed / "flows" / "risk-scan.yaml").write_text("steps: []\n", "utf-8")

    metas = {m.dir_name: m for m in SkillRegistry(registry_url="").get_session_skills(root)}
    assert _skill_has_flow(metas["org/demo"]) is True
    assert _skill_has_flow(metas["org/mixed"]) is False
    assert _builtin_meta(with_flow).has_flow is True
    assert _skill_has_flow(SkillMeta(skill_id="hub/x", local=False, has_flow=True)) is True
    assert _skill_has_flow(SkillMeta(skill_id="b")) is False


def test_hub_search_hit_for_a_local_flow_skill_keeps_the_badge(tmp_path: Path):
    from types import SimpleNamespace

    from blade_agent.host._engine_skills import EngineSkillMixin
    from blade_agent.host.skills.builtin_source import _builtin_meta
    from blade_agent.host.skills.registry import SkillMeta

    skill_dir = _skill(tmp_path, "steps:\n  - type: command\n    command: date\n")
    (skill_dir / "SKILL.md").write_text("---\nname: org/demo\ndescription: 演示\n---\n", "utf-8")
    local = _builtin_meta(skill_dir)
    hub = SkillMeta(skill_id=local.skill_id, description="Hub 上的新描述", local=False)
    engine = SimpleNamespace(
        _builtin_skills=[local],
        _skill_registry=SimpleNamespace(search_hub=lambda *_a, **_k: [hub]),
    )
    engine._local_skill_candidates = lambda: EngineSkillMixin._local_skill_candidates(engine)
    engine._skill_search_result = lambda meta: {"skill_id": meta.skill_id, "has_flow": meta.has_flow}
    hits = EngineSkillMixin.search_skills(engine, "新描述")
    hit = next(item for item in hits if item["skill_id"] == local.skill_id)
    assert hit["has_flow"] is True


def test_parse_flow_rejects_guessed_env_var_for_step_value():
    agent = {"id": "quote", "type": "agent", "prompt": "写一句名言"}
    guessed = {"id": "check", "type": "command", "command": "printf '%s' \"$QUOTE\" | wc -m"}
    with pytest.raises(FlowError, match=r"\{\{quote\}\}"):
        parse_flow({"steps": [agent, guessed]}, name="main")
    # 自己赋值的同名变量、未知变量照常放行
    ok = {"id": "check", "type": "command", "command": "quote={{quote}}; printf '%s' \"$quote\" \"$HOME\" | wc -m"}
    parse_flow({"steps": [agent, ok]}, name="main")
    # 步骤叫 path/home 时，真环境变量 $PATH/$HOME 不算猜名
    path = {"id": "path", "type": "agent", "prompt": "给个路径"}
    env = {"id": "run", "type": "command", "command": "command -v python && printf '%s' \"$PATH\" \"$BLADE_SESSION_ID\""}
    parse_flow({"steps": [path, env]}, name="main")
    # for / read 绑定的同名变量是命令自己的
    file = {"id": "file", "type": "agent", "prompt": "给个文件名"}
    loop = {"id": "loop", "type": "command", "command": "for file in *.csv; do printf '%s\\n' \"$file\"; done; ls | while read -r file; do echo \"$file\"; done"}
    parse_flow({"steps": [file, loop]}, name="main")
    # 单引号里、\$ 转义的 $quote 只是字面文本
    literal = {"id": "lit", "type": "command", "command": "sed 's/$quote/x/g' t.txt; echo \\$quote"}
    parse_flow({"steps": [agent, literal]}, name="main")


def test_default_desc_never_cuts_inside_ref():
    from blade_agent.host.resources.flow import _snippet

    assert _snippet("以「{{quote}}」（语言：{{language}}）写一首五言律诗，不要解释") == "以「{{quote}}」（语言：{{language}}…"
    assert _snippet("短的 {{x}}") == "短的 {{x}}"
    assert _snippet("一二三四五六七八九十一二三四五六七八九十一二三四五六") == "一二三四五六七八九十一二三四五六七八九十一二三…"
