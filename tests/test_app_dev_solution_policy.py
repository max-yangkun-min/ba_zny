from __future__ import annotations

from fnmatch import fnmatch
from pathlib import Path

import yaml


APP_DEV = Path("host/src/blade_agent/host/solutions/builtin/app-dev")
APP_DEV_PAGE = Path("web/apps/web/src/components/studio/app-dev/AppDevPage.tsx")
WORKSPACE_IMPORT_DIALOG = Path(
    "web/apps/web/src/components/studio/app-dev/WorkspaceImportDialog.tsx"
)
CLI_COMMANDS = Path("cli/internal/cmd")
SANDBOX_DOCKERFILE = Path("docker/sandbox-images/default/Dockerfile")


def test_app_dev_role_registers_skill_driven_application_flow() -> None:
    solution = yaml.safe_load(
        (APP_DEV / "solution.yaml").read_text(encoding="utf-8")
    )
    role = yaml.safe_load(
        (APP_DEV / "roles/default/role.yaml").read_text(encoding="utf-8")
    )

    assert solution["version"] == role["version"] == "0.2.0"
    assert role["local_skills"] == [
        "start-app",
        "project-management",
        "agent_board",
        "product-design",
        "functional-test",
        "intelligent-app",
        "deploy",
        "publish",
        "pocketbase",
    ]
    assert role["imported_skills"] == []


def test_app_dev_has_no_unreferenced_local_skills() -> None:
    skill_dirs = {path.name for path in (APP_DEV / "skills").iterdir() if path.is_dir()}

    assert skill_dirs == {
        "agent_board",
        "start-app",
        "project-management",
        "product-design",
        "functional-test",
        "intelligent-app",
        "deploy",
        "publish",
        "pocketbase",
    }


def test_pocketbase_skill_keeps_data_and_admin_routes_out_of_public_deploy() -> None:
    content = (APP_DEV / "skills/pocketbase/SKILL.md").read_text(encoding="utf-8")

    assert "禁止使用 `pocketbase serve --http=0.0.0.0:<port>`" in content
    assert "PocketBase 应只监听 `127.0.0.1:<内部端口>`" in content
    assert "代理必须默认拒绝" in content
    assert "禁止整段转发 `/api`" in content
    assert "`_superusers`" in content
    assert "`/api/backups`" in content
    assert "在平台提供反向代理 + 多进程 supervisor 的正式发布模板前" in content
    assert "- pb_data/**" in content
    assert "- .pb/**" in content
    assert "`volumes` 只负责运行时持久化，不会自动把目录移出发布快照" in content
    assert "全新实例不会自动创建 `users`" in content
    assert "新实例会自动建一张 `users`" not in content
    assert "pocketbase-0.27.0.tgz" in content
    assert "npm install pocketbase" not in content
    assert "不会解释任意自定义 rule" in content
    assert "普通用户 A" in content
    assert "普通用户 B" in content
    assert "伪造 owner 创建、转移 owner" in content
    assert "`200 + 空集`" in content
    assert "完整权限矩阵都通过，才可交付或发布" in content

    dockerfile = SANDBOX_DOCKERFILE.read_text(encoding="utf-8")
    assert "ARG POCKETBASE_SDK_VERSION=0.27.0" in dockerfile
    assert (
        "ARG POCKETBASE_SDK_SHA256="
        "de8a2656810af9cb95a9a73314a8222f6723dea2845b2c85beb0df638c7f86be"
        in dockerfile
    )
    assert "/opt/blade/offline-npm" in dockerfile


def test_start_app_ships_a_default_gitignore_and_tells_the_agent_to_copy_it() -> None:
    start_app = (APP_DEV / "skills/start-app/SKILL.md").read_text(encoding="utf-8")
    gitignore = (APP_DEV / "skills/start-app/assets/gitignore").read_text(
        encoding="utf-8"
    )

    assert "assets/gitignore" in start_app
    assert "git rm -r --cached" in start_app
    assert 'git commit -m "init"' in start_app
    assert "小步高频提交" in start_app
    assert "不要把多个阶段积攒到最后一次" in start_app

    ignored = {
        line.strip()
        for line in gitignore.splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    }
    # 依赖、构建产物、运行数据和密钥是最容易误入库的四类。
    assert {"node_modules/", "dist/", ".venv/", "__pycache__/"} <= ignored
    assert {"pb_data/", ".pb/", ".env"} <= ignored
    # pb_migrations 是表结构唯一来源，vendor 存离线安装包，两者都必须保持可提交。
    assert not {entry for entry in ignored if entry.startswith(("pb_migrations", "vendor"))}

    # SQLite 开 WAL 后主库文件旁边还有附属文件，漏掉任意一个都会把运行数据带进代码库。
    sqlite_files = [
        f"app.{suffix}{sidecar}"
        for suffix in ("db", "sqlite", "sqlite3")
        for sidecar in ("", "-journal", "-wal", "-shm")
    ]
    for name in sqlite_files:
        assert any(fnmatch(name, pattern) for pattern in ignored), name


def test_app_dev_new_flow_skills_have_distinct_responsibilities() -> None:
    start_app = (APP_DEV / "skills/start-app/SKILL.md").read_text(encoding="utf-8")
    project_management = (
        APP_DEV / "skills/project-management/SKILL.md"
    ).read_text(
        encoding="utf-8"
    )
    agent_board = (APP_DEV / "skills/agent_board/SKILL.md").read_text(
        encoding="utf-8"
    )

    assert "快速看效果" in start_app
    assert "先梳理需求" in start_app
    # 实现前必须停一次让用户过目需求，需求完备时也只是换成弱语气，不能直接开工。
    assert "AskUserQuestion" in start_app
    assert "需求感觉已经完备" in start_app
    assert "这一次问完就够了" in start_app
    assert "提问只描述业务体验" in start_app
    assert "快速路径一律使用" in start_app
    assert "读取 `pocketbase` 的完整说明" in start_app
    assert "不得退回纯 HTML、内存数组或 `localStorage`" in start_app
    assert "刷新或重新读取后仍然存在" in start_app
    assert "product-design" in start_app
    assert "functional-test" in start_app
    assert "project-management" in start_app
    assert "不再询问用户是否保存" in start_app
    assert "blade task" not in start_app

    pocketbase = (APP_DEV / "skills/pocketbase/SKILL.md").read_text(
        encoding="utf-8"
    )
    assert "快速路径必须从第一份可操作成果开始接入 PocketBase" in pocketbase

    assert "blade project create" in project_management
    assert '--name "<业务名称>"' in project_management
    assert "禁止原地保存" in project_management
    assert "当前 Workspace 不能作为目标项目路径" in project_management
    assert "Session ID" in project_management
    assert "缺失时只创建父目录" in project_management
    assert "从新 Workspace 重启并复验" in project_management
    assert "平台保存时会排除" in project_management
    assert "`.pb` 和 `pb_data`" in project_management
    assert "`pb_migrations`" in project_management
    assert "不复用原 Workspace 的管理员凭据" in project_management
    assert "不属于任何项目时直接创建" in project_management
    assert "原地登记当前成果" not in start_app
    assert "Kanban CLI" in project_management
    assert "不调用" in project_management
    assert "blade kanban" not in project_management
    assert "快速看效果" not in project_management

    assert "blade kanban project current" in agent_board
    assert "blade kanban create" in agent_board
    assert "blade kanban update" in agent_board
    assert "blade kanban stop" in agent_board
    assert "--agent default" in agent_board
    assert '--human "<负责人>"' in agent_board
    assert "--status todo" not in agent_board
    assert "blade task" not in agent_board
    assert "不要调用 `blade kanban start`" in agent_board
    assert "保存项目" in agent_board
    assert "不负责" in agent_board


def test_agent_board_reuses_existing_kanban_cli() -> None:
    root = (CLI_COMMANDS / "root.go").read_text(encoding="utf-8")

    assert not (CLI_COMMANDS / "task.go").exists()
    assert not (CLI_COMMANDS / "task_test.go").exists()
    assert "newTaskCmd" not in root
    assert "newKanbanCmd" in root


def test_app_dev_functional_test_skill_requires_business_evidence() -> None:
    content = (APP_DEV / "skills/functional-test/SKILL.md").read_text(encoding="utf-8")

    assert "命令返回成功都不是通过证据" in content
    assert "正常路径" in content
    assert "关键异常路径" in content
    assert "测试数据" in content
    assert "回归" in content


def test_intelligent_app_skill_picks_a_mode_and_ships_one_example_each() -> None:
    skill = APP_DEV / "skills/intelligent-app"
    content = (skill / "SKILL.md").read_text(encoding="utf-8")

    # 三种模式的轴是"智能从哪来、谁持有连接"，不是任务形态；选错接法是最贵的返工。
    assert "直接调模型" in content
    assert "SDK 接前端" in content
    assert "SDK 接后端" in content
    # 三个示例都要是能跑的对话应用，不能有一个是命令行脚本或纯片段。
    assert "都是能跑的对话应用" in content
    # 前端接入规则以全局技能为准，本技能只路由，不重复一份会各自漂移的说明。
    assert "connect-blade-agent-frontend" in content
    # 离线环境里模型服务地址只能问用户要，猜一个公网地址一定连不上。
    assert "问部署模型服务的同事要" in content
    assert "api.openai.com" in content
    assert "密钥不进浏览器" in content
    assert "假装能用" in content

    for mode in ("direct-llm", "agent-frontend", "agent-backend"):
        example = skill / "examples" / mode
        assert example.is_dir(), mode
        assert (example / "README.md").is_file(), mode

    # 路由入口有两处，漏一处智能体就绕过选模式直接开写。
    role_prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")
    start_app = (APP_DEV / "skills/start-app/SKILL.md").read_text(encoding="utf-8")
    assert "intelligent-app" in role_prompt
    assert "intelligent-app" in start_app
    assert "connect-blade-agent-frontend" not in start_app


def test_intelligent_app_frontend_example_does_not_compete_with_the_global_skill() -> None:
    """模板可运行，但只写聊天接线；接入流程仍只有 connect-blade-agent-frontend 一份。"""
    frontend = APP_DEV / "skills/intelligent-app/examples/agent-frontend"

    # blade.ts 只是为了开箱能跑的最小版，不许长成第二份接入说明。
    blade = (frontend / "src/blade.ts").read_text(encoding="utf-8")
    assert "正式项目要用 connect-blade-agent-frontend" in blade
    assert len(blade.splitlines()) < 60, "blade.ts 超过 60 行说明在抄权威文档了"

    app = (frontend / "src/App.tsx").read_text(encoding="utf-8")
    assert 'from "./blade"' in app, "client 只能从 ./blade 拿，不许在组件里再 new 一个"
    assert "new BladeClient" not in app

    for path in sorted(frontend.rglob("*")):
        if not path.is_file():
            continue
        # 只看真正会被复制走的代码行；注释里提醒"不要传 createOptions"是应该留着的。
        code = "\n".join(
            line
            for line in path.read_text(encoding="utf-8").splitlines()
            if not line.lstrip().startswith(("//", "#", "*", "/*"))
        )
        # createOptions 会在已建会话之外再建一个，全局技能明令禁止。
        assert "createOptions" not in code, path
        # onSessionReady 只能保存实例，不许顺手把页面数据塞进上下文。
        if "onSessionReady" in code:
            assert "attach(" not in code.split("onSessionReady")[1].split("\n")[0], path

    readme = (frontend / "README.md").read_text(encoding="utf-8")
    assert "connect-blade-agent-frontend" in readme
    assert "本目录不复制一份" in readme


def test_intelligent_app_makes_the_key_a_ui_setting_not_just_an_env_var() -> None:
    """目标用户改不了环境变量，只给环境变量等于交付之后没人能配这个应用。"""
    skill = APP_DEV / "skills/intelligent-app"
    content = (skill / "SKILL.md").read_text(encoding="utf-8")

    assert "密钥必须是界面上的配置项" in content
    # 令牌来源要指准，模型服务密钥和 Blade 令牌不是一回事。
    assert "19000" in content
    assert "我的令牌" in content
    # 模式二走浏览器登录，放密钥输入框会违反 connect-blade-agent-frontend 规则 14。
    assert "模式二是例外，那里不许出现密钥输入框" in content

    direct_llm = skill / "examples/direct-llm"
    server = (direct_llm / "server.mjs").read_text(encoding="utf-8")
    page = (direct_llm / "index.html").read_text(encoding="utf-8")
    # 有配置接口、有测试连接、密钥只回掩码
    assert "/api/settings" in server and "/api/settings/test" in server
    assert "maskKey" in server
    assert "apiKeyMasked" in server and "apiKeyMasked" in page
    assert "测试连接" in page
    # 存密钥的目录必须被忽略，否则用户一提交就把密钥带进仓库
    assert ".data/" in (direct_llm / ".gitignore").read_text(encoding="utf-8")

    backend_readme = (skill / "examples/agent-backend/README.md").read_text(encoding="utf-8")
    assert "19000" in backend_readme and "我的令牌" in backend_readme
    assert "要做成界面上的配置项" in backend_readme


def test_intelligent_app_examples_are_all_runnable_chat_apps() -> None:
    """三种接法交付出来都是对话应用；缺依赖声明会让 README 的命令在干净目录直接失败。"""
    examples = APP_DEV / "skills/intelligent-app/examples"

    for mode in ("direct-llm", "agent-frontend", "agent-backend"):
        page = examples / mode / ("index.html")
        assert page.is_file(), mode
        html = page.read_text(encoding="utf-8")
        # 对话应用至少要有输入框和消息区，纯按钮页不算
        assert "root" in html or ('id="input"' in html and 'id="log"' in html), mode

    backend = examples / "agent-backend"
    assert "@blade-hq/agent-client" in (backend / "package.json").read_text(encoding="utf-8")
    assert "npm install" in (backend / "README.md").read_text(encoding="utf-8")

    # 后端接法的价值在于令牌不出服务端、历史归会话管
    server = (backend / "server.mjs").read_text(encoding="utf-8")
    assert "maskToken" in server
    assert "createSession" in server and "connect(" in server

    # 直接调模型那份要自己拼历史，并且能流式
    direct = (examples / "direct-llm/server.mjs").read_text(encoding="utf-8")
    assert "SYSTEM_PROMPT" in direct and "MAX_TURNS" in direct
    assert "text/event-stream" in direct


def test_app_dev_skills_stay_within_the_file_read_threshold() -> None:
    """超过 Read 的大文件阈值时智能体永远读不到正文，只会收到"请用 rg 查询"。"""
    from blade_agent.host.tool_host._file_read_guidance import _LARGE_TEXT_THRESHOLD

    for path in sorted((APP_DEV / "skills").glob("*/SKILL.md")):
        text = path.read_text(encoding="utf-8")
        # Read 比较的是加了行号前缀之后的输出，每行多 7 个字符。
        numbered = len(text) + 7 * len(text.splitlines())
        assert numbered < _LARGE_TEXT_THRESHOLD, f"{path} 已超标：{numbered}"


def test_app_dev_keeps_workflow_out_of_role_prompt() -> None:
    prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")
    page = APP_DEV_PAGE.read_text(encoding="utf-8")

    assert not (APP_DEV / "_templates").exists()
    assert "FACTORY_TEMPLATES" not in page
    assert "start-app" in prompt
    assert "functional-test" in prompt
    assert "当前会话不属于任何项目时" in prompt
    assert "不再询问用户" in prompt
    assert "blade hub template materialize" not in prompt
    assert "blade task" not in prompt
    assert "chrome " not in prompt
    assert "Context, not control" not in prompt
    assert "后端状态机" not in prompt


def test_app_dev_role_routes_existing_apps_without_restarting_new_app_flow() -> None:
    prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")

    assert "现有应用" in prompt
    assert "先检查并启动现有成果" not in prompt
    assert "不重新" in prompt
    assert "start-app" in prompt
    assert "functional-test" in prompt


def test_app_dev_role_requires_explicit_stable_port_acquisition() -> None:
    prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")

    assert "blade port acquire" in prompt
    assert "blade port release <端口>" in prompt
    assert "--strictPort" in prompt
    # 端口不再按服务名寻址，重启已有服务直接用原端口
    assert "重启已有服务时直接使用它原来的端口" in prompt
    assert "<service>" not in prompt
    assert ".blade/runtime.env" not in prompt


def test_factory_entry_exposes_three_business_sources() -> None:
    page = APP_DEV_PAGE.read_text(encoding="utf-8")
    import_dialog = WORKSPACE_IMPORT_DIALOG.read_text(encoding="utf-8")

    assert 'inputLabel="描述你想要的软件"' in page
    # 首页只留一个「导入项目」入口，三种来源在弹窗里选——它们本来就是同一件事的
    # 三个来源，摊在首页会和提示词按钮挤成一行。所以来源的断言落在弹窗上。
    assert "导入项目" in page
    assert 'setWorkspaceImportMode("cloud")' in page
    assert "从文件夹创建" not in page
    assert "从 Git 地址创建" not in page
    assert "选择云电脑文件夹" in import_dialog
    assert "上传本地文件夹" in import_dialog
    assert "从 Git 地址导入" in import_dialog


def test_product_design_and_functional_test_keep_their_stage_boundaries() -> None:
    product_design = (APP_DEV / "skills/product-design/SKILL.md").read_text(
        encoding="utf-8"
    )
    functional_test = (APP_DEV / "skills/functional-test/SKILL.md").read_text(
        encoding="utf-8"
    )

    assert "产品决策预算" in product_design
    assert "合理假设" in product_design
    assert "整个阶段只提出" in product_design
    assert "首版范围" in product_design
    assert "明确不做" in product_design
    assert "start-app" in product_design
    assert "browser" in functional_test
    assert "正常路径" in functional_test
    assert "关键异常路径" in functional_test
    assert "未通过" in functional_test
