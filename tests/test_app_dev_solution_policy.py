from __future__ import annotations

from fnmatch import fnmatch
from pathlib import Path

import yaml

from blade_agent.host.solutions.prompt_renderer import (
    PortMapping,
    SolutionRenderContext,
    compile_template,
    render,
)


APP_DEV = Path("host/src/blade_agent/host/solutions/builtin/app-dev")


def test_app_dev_port_prompt_explains_gateway_only_for_domain_url() -> None:
    path = APP_DEV / "roles/default/AGENTS.md.j2"
    template = compile_template(path.read_text(encoding="utf-8"), name=str(path))

    def rendered(via_gateway: bool) -> str:
        ctx = SolutionRenderContext(
            workspace_dir="/workspace",
            current_date="2026-09-23",
            sandbox_ports=(
                PortMapping(
                    container_port=21000,
                    host_port=21000,
                    access_url="https://21000-s-test.app.example.com",
                    via_gateway=via_gateway,
                    access_scheme="https",
                    access_host="app.example.com",
                    state="assigned",
                ),
            ),
        )
        return render(template, ctx)

    assert "WebSocket Origin" in rendered(True)
    assert "HMR/WebSocket 客户端连同源入口" in rendered(True)
    assert "WebSocket Origin" not in rendered(False)


def test_app_dev_has_no_unreferenced_local_skills() -> None:
    skill_dirs = {path.name for path in (APP_DEV / "skills").iterdir() if path.is_dir()}

    role = yaml.safe_load(
        (APP_DEV / "roles/default/role.yaml").read_text(encoding="utf-8")
    )
    assert skill_dirs == set(role["local_skills"])


def test_pocketbase_skill_keeps_data_and_admin_routes_out_of_public_deploy() -> None:
    content = (APP_DEV / "skills/pocketbase/SKILL.md").read_text(encoding="utf-8")

    assert "默认单容器，不要为了拦截管理端另起反代容器" in content
    assert "沙盒镜像不带 nginx" in content
    assert "用一个随机生成的高强度 superuser 密码顶上" in content
    # pb_data/.pb 的排除机制在服务端归档路径里(BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS)，
    # 不是 .dockerignore（那只对本地 docker build 生效，对 deploy.sh up 无效——
    # Codex review 在 #1642 指出的真实问题，不要回归）。
    assert "平台侧已经把这两个目录列进强制排除名单" in content
    assert "`.dockerignore` 排除 `pb_data/` 和 `.pb/`" not in content
    # 平台只支持发布一个对外访问入口（deploy/SKILL.md 同一条规则），自建后端默认
    # 只监听 loopback、跟 PocketBase 同容器转发，不单独声明 ports 映射——单独映射出去
    # 的端口，从应用真正对外的地址（域名/应用市场链接）根本连不到，不是"能连上但
    # 平台不管"（Codex review 两轮指出的问题：先是要求单独映射端口跟"单入口"规则
    # 冲突，之后又发现旧文案让它"只监听容器内地址"却又要求各自 ports 映射、自相
    # 矛盾——现在的写法是"只监听 loopback 且不声明端口映射"，两者不再同时出现）。
    assert "只监听 `127.0.0.1`（不在 `docker-compose.yaml` 的 `ports` 里单独声明映射）" in content
    assert "自建服务只监听容器内地址" not in content
    assert "只要这个服务需要被浏览器或外部直接访问，就必须和 PocketBase 一样监听 `0.0.0.0" not in content
    assert "`_superusers`" in content
    # 旧的"必须 nginx 反代拦截管理端 + 平台提供正式模板前不许部署"要求已废弃：
    # 沙盒镜像不带 nginx，这条路线走不通，不要回归。
    assert "在平台提供反向代理 + 多进程 supervisor 的正式发布模板前" not in content
    assert "blade-app.yaml" not in content
    # 公开表单的限流要求不能再依赖已经默认去掉的反代层；PocketBase v0.23+ 自带
    # 限流器（rateLimits 设置项），不要写成"PocketBase 没有内置限流"再让智能体
    # 自己造一个进程内计数器——都是 Codex review 指出的问题。
    assert "代理层必须配置限流" not in content
    assert "PocketBase 本身也没有内置的限流开关" not in content
    assert "PATCH /api/settings` 传 `rateLimits`" in content
    assert "它不会替你验证限流是否真的生效" in content
    assert "全新实例不会自动创建 `users`" in content
    assert "新实例会自动建一张 `users`" not in content
    assert "npm install pocketbase" not in content
    assert "不会解释任意自定义 rule" in content
    assert "普通用户 A" in content
    assert "普通用户 B" in content
    assert "伪造 owner 创建、转移 owner" in content
    assert "`200 + 空集`" in content
    assert "完整权限矩阵都通过，才可交付或发布" in content


def test_pocketbase_skill_vite_proxy_example_does_not_swallow_blade_agent_sdk_auth() -> None:
    """issue #1974：pocketbase skill 给的 Vite 代理示例把整个 /api 前缀都转发给
    PocketBase，而 intelligent-app/connect-blade-agent-frontend skill 的 SDK 登录
    跳转用绝对路径 <BA_URL>/api/auth/sdk/authorize 打开授权弹窗，同样落在 /api
    前缀下——两者在这一层撞车，同时接了两个 skill 的应用会遇到授权弹窗被
    PocketBase 吞掉（表现为空白页/404）。示例必须补一条更具体的 /api/auth
    规则、排在通用 /api 规则前面转发给 blade-agent 自己。"""
    content = (APP_DEV / "skills/pocketbase/SKILL.md").read_text(encoding="utf-8")

    auth_idx = content.index('"/api/auth"')
    generic_idx = content.index('"/api":')
    assert auth_idx < generic_idx, "/api/auth 代理规则必须排在通用 /api 规则前面"
    assert "process.env.BLADE_API_URL" in content


def test_start_app_ships_a_default_gitignore_and_tells_the_agent_to_copy_it() -> None:
    start_app = (APP_DEV / "skills/start-app/SKILL.md").read_text(encoding="utf-8")
    gitignore = (APP_DEV / "skills/start-app/assets/gitignore").read_text(
        encoding="utf-8"
    )

    assert "assets/gitignore" in start_app
    assert "git rm -r --cached" in start_app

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


def test_intelligent_app_skill_picks_a_mode_and_ships_one_example_each() -> None:
    skill = APP_DEV / "skills/intelligent-app"
    content = (skill / "SKILL.md").read_text(encoding="utf-8")

    # 三种模式的轴是"智能从哪来、谁持有连接"，不是任务形态；选错接法是最贵的返工。
    assert "直接调模型" in content
    assert "SDK 接前端" in content
    assert "SDK 接后端" in content
    # 三个示例都要是能跑的对话应用，不能有一个是命令行脚本或纯片段。
    assert "可运行" in content
    # 组件要能被 copy 走复用，技能里必须写清 copy 哪个文件
    assert "copy 一个文件就能用" in content
    assert "components/AgentChatPanel.tsx" in content
    # 首推前端接法，且编号固定为 1=前端 / 2=后端 / 3=直接调模型
    assert "**默认用 SDK 接前端**" in content
    assert content.index("## 模式1：SDK 接前端") < content.index("## 模式2：SDK 接后端")
    assert content.index("## 模式2：SDK 接后端") < content.index("## 模式3：直接调模型")
    # "要访问自己的系统"不该被误判成必须走后端
    assert "让 AI 访问你自己的系统" in content
    # 建会话时怎么把 Skill 传进去，是前端接法最常问的一步
    assert "Skill 在建会话时一起传进去" in content
    assert "组织/名称" in content
    # 三种接法各自怎么回调自己的系统，是这类需求最要紧的一步
    assert "function calling" in content
    assert "必须是它访问得到的" in content
    # 前端接入规则以全局技能为准，本技能只路由，不重复一份会各自漂移的说明。
    assert "connect-blade-agent-frontend" in content
    # 离线环境里模型服务地址只能问用户要，猜一个公网地址一定连不上。
    assert "问部署模型服务的同事要" in content
    assert "api.openai.com" in content
    assert "密钥不进浏览器" in content
    assert "假装能用" in content

    assert (skill / "examples/README.md").is_file()
    for mode in ("direct-llm", "agent-frontend", "agent-backend"):
        assert (skill / "examples" / mode).is_dir(), mode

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
    blade = (frontend / "src/blade.tsx").read_text(encoding="utf-8")
    assert "正式项目要用 connect-blade-agent-frontend" in blade
    assert len(blade.splitlines()) < 60, "blade.ts 超过 60 行说明在抄权威文档了"

    app = (frontend / "src/App.tsx").read_text(encoding="utf-8")
    assert 'from "./blade.tsx"' in app, "client 只能从 ./blade 拿，不许在组件里再 new 一个"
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

    # 接入规则的唯一来源仍然是全局技能，组件里要写明
    pane = (APP_DEV / "skills/intelligent-app/examples/components/AssistantPane.tsx").read_text(
        encoding="utf-8"
    )
    assert "connect-blade-agent-frontend" in pane
    assert "本组件只做聊天接线" in pane


def test_intelligent_app_makes_the_key_a_ui_setting_not_just_an_env_var() -> None:
    """目标用户改不了环境变量，只给环境变量等于交付之后没人能配这个应用。"""
    skill = APP_DEV / "skills/intelligent-app"
    content = (skill / "SKILL.md").read_text(encoding="utf-8")

    assert "密钥必须是界面上的配置项" in content
    # 模型密钥优先走授权跳转，别让业务用户自己去申请
    assert "优先让用户点一下登录，别让他去找 Key" in content
    assert "crypto.getRandomValues" in content
    assert "missing_request_origin" in content
    # 模式3 用 LlmAssistantPane，模式2 仍用 AgentChatPanel，两处都得有登录
    for name in ("LlmAssistantPane.tsx", "AgentChatPanel.tsx"):
        pane = (skill / f"examples/components/{name}").read_text(encoding="utf-8")
        assert "loginWithBlade" in pane and "getRandomValues" in pane, name
    llm_login = (skill / "examples/components/llm-chat.tsx").read_text(encoding="utf-8")
    assert "blade-login" in llm_login and "access_token" in llm_login
    # 令牌来源要指准，模型服务密钥和 Blade 令牌不是一回事。
    assert "19000" in content
    assert "我的令牌" in content
    # 模式二走浏览器登录，放密钥输入框会违反 connect-blade-agent-frontend 规则 14。
    assert "模式1 是例外，那里不许出现密钥输入框" in content

    # 配置项和掩码都在组件里，示例只负责声明字段
    for name in ("AgentChatPanel.tsx", "LlmAssistantPane.tsx"):
        panel = (skill / f"examples/components/{name}").read_text(encoding="utf-8")
        assert "settingsFields" in panel and "Masked" in panel, name
        assert "测试连接" in panel, name
    llm = (skill / "examples/components/llm-chat.tsx").read_text(encoding="utf-8")
    assert "/api/settings" in llm and "/api/settings/test" in llm
    assert "mask" in llm
    # 存密钥的目录必须被忽略，否则用户一提交就把密钥带进仓库
    assert ".data/" in (skill / "examples/direct-llm/.gitignore").read_text(encoding="utf-8")

    # 令牌来源写在组件的设置说明里，示例只声明字段
    backend_app = (skill / "examples/agent-backend/src/App.tsx").read_text(encoding="utf-8")
    assert "19000" in backend_app and "我的令牌" in backend_app


def test_intelligent_app_ships_copyable_single_file_components() -> None:
    """组件要 copy 一个文件就能用：样式内置，不许拆出配套的 css 让人漏带。"""
    components = APP_DEV / "skills/intelligent-app/examples/components"

    expected = {
        "AgentChatPanel.tsx",
        "AssistantPane.tsx",
        "LlmAssistantPane.tsx",
        "llm-chat.tsx",
        "agent-bridge.tsx",
    }
    assert {p.name for p in components.iterdir()} == expected

    for name in ("AgentChatPanel.tsx", "AssistantPane.tsx"):
        text = (components / name).read_text(encoding="utf-8")
        # 样式必须在组件文件里，否则 copy 走就是没样式的裸 HTML
        assert "STYLE_ID" in text and "document.head.append" in text, name
        assert "copy 走就能用" in text, name

    # 后端组件挂上去就能接管接口，事件格式和面板对齐
    pane = (components / "AssistantPane.tsx").read_text(encoding="utf-8")
    # 组件要支持建会话时带 Skill，否则技能里写了也用不上
    assert "sessions.create(" in pane and "skills" in pane

    bridge = (components / "agent-bridge.tsx").read_text(encoding="utf-8")
    assert "createAgentBridge" in bridge
    assert "waitForConnected" in bridge and "turnInFlight" in bridge
    assert 'send("step"' in bridge

    llm = (components / "llm-chat.tsx").read_text(encoding="utf-8")
    assert "createLlmChat" in llm
    # 模型请求是原样转发、只补密钥：协议保持标准 OpenAI，前端才能直接用官方组件
    assert "/api/llm/" in llm and "Authorization" in llm
    # 后端不再自己跑工具循环，也不再拼消息（注释里提到 tool_calls 不算）
    assert "systemPrompt" not in llm
    assert "for (const call of calls)" not in llm

    # 模式3 的聊天界面直接用 SDK 组件，不再手写第二套
    llm_pane = (components / "LlmAssistantPane.tsx").read_text(encoding="utf-8")
    assert "@blade-hq/agent-react" in llm_pane
    assert 'mode="llm"' in llm_pane
    # 密钥不进浏览器：组件只调自己后端的透传路径
    assert 'baseURL: API.llm' in llm_pane and "apiKey" not in llm_pane.split("PANE_CSS")[0].replace(
        'id: "apiKey"', ""
    ).replace("apiKeyMasked", "")


def test_intelligent_app_examples_are_all_runnable_chat_apps() -> None:
    """三种接法交付出来都是对话应用，且都由组件拼出来，不重新手写一遍。"""
    examples = APP_DEV / "skills/intelligent-app/examples"

    for mode in ("direct-llm", "agent-frontend", "agent-backend"):
        assert (examples / mode / "index.html").is_file(), mode
        app = (examples / mode / "src/App.tsx").read_text(encoding="utf-8")
        assert "components/" in app, f"{mode} 应该直接用组件，不要另写一份"
        # 统一用 .tsx，不要一半 .ts 一半 .tsx
        stray = [p.name for p in (examples / mode).rglob("*.ts")
                 if p.name not in {"vite.config.ts"} and "node_modules" not in str(p)]
        assert not stray, f"{mode} 还有没改成 .tsx 的文件：{stray}"

    assert "@blade-hq/agent-client" in (examples / "agent-backend/package.json").read_text(encoding="utf-8")

    # 三个示例都要带一个"回调自己的 API"的查询实现，光讲不给代码等于没有
    for mode in ("direct-llm", "agent-frontend", "agent-backend"):
        assert (examples / mode / "src/orders.tsx").is_file(), f"{mode} 缺业务查询接口"
    # 模式3 的工具走 OpenAI 标准多轮，声明和执行都在前端（浏览器直接调同源接口）
    direct_app = (examples / "direct-llm/src/App.tsx").read_text(encoding="utf-8")
    assert "onToolCall" in direct_app and "query_orders" in direct_app
    assert "/api/orders" in direct_app
    for mode in ("agent-frontend", "agent-backend"):
        skill = (examples / mode / "src/order-skill.tsx").read_text(encoding="utf-8")
        assert "SKILL.md" in skill and "demo/order-query" in skill, mode
        # 沙盒里的智能体连不到 localhost，地址必须由外面注进来
        assert "appBaseUrl" in skill, mode

    # 示例里的副本必须和 components/ 下的原件逐字节一致，否则改了原件示例还是旧的
    import filecmp

    for mode, files in [
        ("direct-llm", ["LlmAssistantPane.tsx", "llm-chat.tsx"]),
        ("agent-backend", ["AgentChatPanel.tsx", "agent-bridge.tsx"]),
        ("agent-frontend", ["AssistantPane.tsx"]),
    ]:
        for name in files:
            src = examples / "components" / name
            copy = examples / mode / "src/components" / name
            assert copy.is_file(), f"{mode}/{name}"
            assert filecmp.cmp(src, copy, shallow=False), f"{mode}/{name} 和 components/ 下的原件不一致"


def test_app_dev_skills_stay_within_the_file_read_threshold() -> None:
    """超过 Read 的大文件阈值时智能体永远读不到正文，只会收到"请用 rg 查询"。"""
    from blade_agent.host.tool_host._file_read_guidance import _LARGE_TEXT_THRESHOLD

    for path in sorted((APP_DEV / "skills").glob("*/SKILL.md")):
        text = path.read_text(encoding="utf-8")
        # Read 比较的是加了行号前缀之后的输出，每行多 7 个字符。
        numbered = len(text) + 7 * len(text.splitlines())
        assert numbered < _LARGE_TEXT_THRESHOLD, f"{path} 已超标：{numbered}"
