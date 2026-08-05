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
    assert "agent_board" in start_app
    assert "用户已明确要求直接完整开发" in start_app
    assert "紧接着必须读取\n`agent_board`" in start_app
    assert "不要先由主智能体串行调查完再决定是否委派" in start_app
    assert "blade task" not in start_app

    pocketbase = (APP_DEV / "skills/pocketbase/SKILL.md").read_text(
        encoding="utf-8"
    )
    assert "软件工厂“快速看效果”路径" in pocketbase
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


def test_app_dev_keeps_workflow_out_of_role_prompt() -> None:
    prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")
    page = APP_DEV_PAGE.read_text(encoding="utf-8")

    assert not (APP_DEV / "_templates").exists()
    assert "FACTORY_TEMPLATES" not in page
    assert "start-app" in prompt
    assert "functional-test" in prompt
    assert "当前会话不属于任何项目时" in prompt
    assert "不再询问用户" in prompt
    assert "`start-app` 判定满足并行条件" in prompt
    assert "必须读取 `agent_board`" in prompt
    assert "不受“如无必要，不要使用子智能体”的默认原则限制" in prompt
    assert "数据源、图源、依赖和环境调查" not in prompt
    assert "紧接着必须读取" not in prompt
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

    assert "blade port acquire <service>" in prompt
    assert "--strictPort" in prompt
    assert "平台不会自动" in prompt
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

    assert "2～4" in product_design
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
